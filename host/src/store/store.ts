// The SQLite store (PRD-01). Events can be added and read, never changed.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { types } from "node:util";
import { SCHEMA, SCHEMA_VERSION } from "./schema.js";
import type {
  Chat,
  ChatChanges,
  EventRecord,
  HandoffPacket,
  NewChat,
  NewEvent,
  NewHandoffPacket,
  NewProject,
  NewSegment,
  Project,
  ProjectChanges,
  Segment,
  SegmentChanges,
} from "./types.js";

export type StoreOptions = {
  // Removes keys from caller text before it is written (TDM-SEC-001).
  redact?: (text: string) => string;
  now?: () => number;
};

// Thrown when the work given to `transaction` is asynchronous.
export class AsyncWorkError extends Error {
  // Resolves when the refused work ends: to its redacted error text, or to undefined if it did not
  // fail. It never rejects, so a caller may ignore it.
  readonly failure: Promise<string | undefined>;

  constructor(failure: Promise<string | undefined>) {
    super("transaction work must be synchronous");
    this.name = "AsyncWorkError";
    this.failure = failure;
  }
}

// One call to `transaction`. `refused` is set when its work turned out to be asynchronous.
type Scope = { refused: boolean; parent: Scope | undefined };

const PROJECT = `SELECT id, name, repo_path AS repoPath, default_provider AS defaultProvider
  FROM project`;
const CHAT = `SELECT id, project_id AS projectId, title, current_provider AS currentProvider,
  staged_provider AS stagedProvider, status, worktree_path AS worktreePath, branch,
  base_commit AS baseCommit, last_activity_at AS lastActivityAt FROM chat`;
const SEGMENT = `SELECT id, chat_id AS chatId, position, provider, provider_ref AS providerRef,
  start_event_id AS startEventId, end_event_id AS endEventId FROM segment`;
const EVENT = `SELECT id, chat_id AS chatId, segment_id AS segmentId, seq, type, body, raw, time
  FROM event`;
const PACKET = `SELECT id, chat_id AS chatId, from_segment_id AS fromSegmentId,
  to_segment_id AS toSegmentId, kind, packet, time FROM handoff_packet`;

export class Store {
  readonly #db: DatabaseSync;
  readonly #redact: (text: string) => string;
  readonly #now: () => number;
  // Follows work across an await, so a refused transaction can block the writes that come later.
  readonly #scope = new AsyncLocalStorage<Scope>();
  #depth = 0;

  constructor(path: string, options: StoreOptions = {}) {
    this.#redact = options.redact ?? ((text) => text);
    this.#now = options.now ?? Date.now;
    this.#db = new DatabaseSync(path);
    try {
      this.#open();
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }

  // Runs `work` as one unit: an error rolls back all of its writes. It may be nested. The work must
  // be synchronous, because a transaction cannot stay open across an await.
  transaction<T>(work: () => T extends PromiseLike<unknown> ? never : T): T {
    if (types.isAsyncFunction(work)) throw new AsyncWorkError(Promise.resolve(undefined));
    this.#checkScope();
    const scope: Scope = { refused: false, parent: this.#scope.getStore() };
    const depth = this.#depth;
    const savepoint = `level_${depth}`;
    this.#db.exec(depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${savepoint}`);
    this.#depth += 1;
    try {
      const result: T = this.#scope.run(scope, work);
      if (isThenable(result)) {
        // Rolling back does not stop the work, so its later writes must fail too.
        scope.refused = true;
        throw new AsyncWorkError(this.#failureOf(result));
      }
      this.#db.exec(depth === 0 ? "COMMIT" : `RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      try {
        this.#db.exec(depth === 0 ? "ROLLBACK" : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
      } catch {
        // SQLite already rolled back, as it does when the disk is full. Keep the first error.
      }
      throw error;
    } finally {
      this.#depth = depth;
    }
  }

  createProject(input: NewProject): Project {
    const id = this.#newId(input.id);
    this.#run(
      "INSERT INTO project (id, name, repo_path, default_provider) VALUES (?, ?, ?, ?)",
      id,
      this.#redact(input.name),
      this.#redact(input.repoPath),
      input.defaultProvider,
    );
    return found(this.getProject(id), "project", id);
  }

  getProject(id: string): Project | undefined {
    return this.#get<Project>(`${PROJECT} WHERE id = ?`, id);
  }

  listProjects(): Project[] {
    return this.#all<Project>(`${PROJECT} ORDER BY rowid`);
  }

  updateProject(id: string, changes: ProjectChanges): Project {
    this.#update("project", id, {
      name: this.#redactOptional(changes.name),
      default_provider: changes.defaultProvider,
    });
    return found(this.getProject(id), "project", id);
  }

  createChat(input: NewChat): Chat {
    const id = this.#newId(input.id);
    this.#run(
      `INSERT INTO chat (id, project_id, title, current_provider, status, worktree_path, branch,
        base_commit, last_activity_at) VALUES (?, ?, ?, ?, 'idle', ?, ?, ?, ?)`,
      id,
      input.projectId,
      this.#redact(input.title),
      input.currentProvider,
      this.#redact(input.worktreePath),
      this.#redact(input.branch),
      this.#redact(input.baseCommit),
      this.#now(),
    );
    return found(this.getChat(id), "chat", id);
  }

  getChat(id: string): Chat | undefined {
    return this.#get<Chat>(`${CHAT} WHERE id = ?`, id);
  }

  // Newest activity first.
  listChats(projectId: string): Chat[] {
    return this.#all<Chat>(
      `${CHAT} WHERE project_id = ? ORDER BY last_activity_at DESC, rowid DESC`,
      projectId,
    );
  }

  updateChat(id: string, changes: ChatChanges): Chat {
    this.#update("chat", id, {
      title: this.#redactOptional(changes.title),
      current_provider: changes.currentProvider,
      staged_provider: changes.stagedProvider,
      status: changes.status,
    });
    return found(this.getChat(id), "chat", id);
  }

  createSegment(input: NewSegment): Segment {
    const id = this.#newId(input.id);
    this.#run(
      `INSERT INTO segment (id, chat_id, position, provider, provider_ref)
        SELECT ?, ?, coalesce(max(position), 0) + 1, ?, ? FROM segment WHERE chat_id = ?`,
      id,
      input.chatId,
      input.provider,
      this.#redactOptional(input.providerRef) ?? null,
      input.chatId,
    );
    return found(this.getSegment(id), "segment", id);
  }

  getSegment(id: string): Segment | undefined {
    return this.#get<Segment>(`${SEGMENT} WHERE id = ?`, id);
  }

  listSegments(chatId: string): Segment[] {
    return this.#all<Segment>(`${SEGMENT} WHERE chat_id = ? ORDER BY position`, chatId);
  }

  updateSegment(id: string, changes: SegmentChanges): Segment {
    this.#update("segment", id, {
      provider_ref: this.#redactOptional(changes.providerRef),
      start_event_id: changes.startEventId,
      end_event_id: changes.endEventId,
    });
    return found(this.getSegment(id), "segment", id);
  }

  appendEvent(input: NewEvent): EventRecord {
    const body = this.#json(input.body);
    const raw = this.#json(input.raw);
    return this.transaction(() => {
      const time = this.#now();
      // The transaction holds the write lock, so no one else can take the same number.
      const { lastInsertRowid } = this.#run(
        `INSERT INTO event (chat_id, segment_id, seq, type, body, raw, time)
          SELECT ?, ?, coalesce(max(seq), 0) + 1, ?, ?, ?, ? FROM event WHERE chat_id = ?`,
        input.chatId,
        input.segmentId,
        input.type,
        body,
        raw,
        time,
        input.chatId,
      );
      this.#run(
        "UPDATE segment SET start_event_id = ? WHERE id = ? AND start_event_id IS NULL",
        lastInsertRowid,
        input.segmentId,
      );
      this.#run("UPDATE chat SET last_activity_at = ? WHERE id = ?", time, input.chatId);
      const row = this.#get<EventRow>(`${EVENT} WHERE id = ?`, lastInsertRowid);
      return toEvent(found(row, "event", String(lastInsertRowid)));
    });
  }

  // In sequence order, starting at `fromSeq` itself.
  listEvents(chatId: string, fromSeq = 1): EventRecord[] {
    return this.#all<EventRow>(
      `${EVENT} WHERE chat_id = ? AND seq >= ? ORDER BY seq`,
      chatId,
      fromSeq,
    ).map(toEvent);
  }

  createPacket(input: NewHandoffPacket): HandoffPacket {
    const id = randomUUID();
    const packet = this.#json(input.packet);
    const time = this.#now();
    this.#run(
      `INSERT INTO handoff_packet (id, chat_id, from_segment_id, to_segment_id, kind, packet, time)
        VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.chatId,
      input.fromSegmentId,
      input.toSegmentId,
      input.kind,
      packet,
      time,
    );
    return { ...input, id, packet: JSON.parse(packet), time };
  }

  // Oldest first.
  listPackets(chatId: string): HandoffPacket[] {
    return this.#all<HandoffPacket & { packet: string }>(
      `${PACKET} WHERE chat_id = ? ORDER BY rowid`,
      chatId,
    ).map((row) => ({ ...row, packet: JSON.parse(row.packet) }));
  }

  #open(): void {
    // Checked before anything that writes, so a newer file is left as it was.
    this.#checkVersion();
    this.#db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
    `);
    this.transaction(() => {
      // Read again under the write lock, in case another process got here first.
      if (this.#checkVersion() === 0) {
        this.#db.exec(`${SCHEMA} PRAGMA user_version = ${SCHEMA_VERSION};`);
      }
    });
  }

  #checkVersion(): number {
    const { user_version: version } = this.#db.prepare("PRAGMA user_version").get() as {
      user_version: number;
    };
    if (version > SCHEMA_VERSION) {
      throw new Error(
        `the database has schema version ${version}, newer than ${SCHEMA_VERSION}: update Tandem`,
      );
    }
    return version;
  }

  // Redacts each string and key before serializing. Redacting the serialized text instead would
  // miss a key that JSON escapes, and could leave text that no longer parses.
  #json(value: unknown): string {
    const clean = (item: unknown): unknown => {
      if (typeof item === "string") return this.#redact(item);
      if (Array.isArray(item)) return item.map(clean);
      if (item === null || typeof item !== "object") return item;
      const entries = Object.entries(item);
      const names = this.#redactKeys(entries.map(([key]) => key));
      return Object.fromEntries(entries.map(([, entry], i) => [names[i], clean(entry)]));
    };
    // The first round trip applies toJSON and drops what JSON cannot hold.
    return JSON.stringify(clean(JSON.parse(JSON.stringify(value ?? null))));
  }

  // Numbers a redacted key whose name is taken, so that no entry replaces another. Keys that
  // redaction leaves alone keep their names.
  #redactKeys(keys: string[]): string[] {
    const redacted = keys.map((key) => this.#redact(key));
    const taken = new Set(redacted.filter((name, i) => name === keys[i]));
    return redacted.map((name, i) => {
      if (name === keys[i]) return name;
      let free = name;
      for (let n = 2; taken.has(free); n += 1) free = `${name} (${n})`;
      taken.add(free);
      return free;
    });
  }

  // An id is refused rather than redacted, because the caller goes on using the one it chose.
  #newId(chosen: string | undefined): string {
    if (chosen === undefined) return randomUUID();
    if (this.#redact(chosen) !== chosen) {
      throw new Error("the id contains text that must be redacted");
    }
    return chosen;
  }

  // Handles the rejection here, because the caller may hold no reference to the promise and an
  // unhandled one ends the process.
  #failureOf(work: unknown): Promise<string | undefined> {
    return Promise.resolve(work)
      .then(
        () => undefined,
        (error: unknown) => this.#redact(String(error)),
      )
      .catch(() => "unknown error");
  }

  #checkScope(): void {
    for (let scope = this.#scope.getStore(); scope !== undefined; scope = scope.parent) {
      if (scope.refused) throw new Error("this write belongs to a transaction that was refused");
    }
  }

  #redactOptional<T extends string | null | undefined>(text: T): T {
    return (typeof text === "string" ? this.#redact(text) : text) as T;
  }

  // Sets the columns that have a value. Column names come from this file, never from a caller.
  #update(
    table: "project" | "chat" | "segment",
    id: string,
    columns: Record<string, SQLInputValue | undefined>,
  ): void {
    const set = Object.entries(columns).filter(
      (entry): entry is [string, SQLInputValue] => entry[1] !== undefined,
    );
    if (set.length === 0) return;
    this.#run(
      `UPDATE ${table} SET ${set.map(([column]) => `${column} = ?`).join(", ")} WHERE id = ?`,
      ...set.map(([, value]) => value),
      id,
    );
  }

  #run(sql: string, ...values: SQLInputValue[]) {
    this.#checkScope();
    return this.#db.prepare(sql).run(...values);
  }

  // Rows are copied because node:sqlite returns objects without a prototype.
  #get<T>(sql: string, ...values: SQLInputValue[]): T | undefined {
    const row = this.#db.prepare(sql).get(...values);
    return row === undefined ? undefined : ({ ...row } as T);
  }

  #all<T>(sql: string, ...values: SQLInputValue[]): T[] {
    return this.#db
      .prepare(sql)
      .all(...values)
      .map((row) => ({ ...row }) as T);
  }
}

function isThenable(value: unknown): boolean {
  return typeof (value as { then?: unknown } | null | undefined)?.then === "function";
}

type EventRow = Omit<EventRecord, "body" | "raw"> & { body: string; raw: string };

function toEvent(row: EventRow): EventRecord {
  return { ...row, body: JSON.parse(row.body), raw: JSON.parse(row.raw) } as EventRecord;
}

function found<T>(record: T | undefined, kind: string, id: string): T {
  if (record === undefined) throw new Error(`no ${kind} with id ${id}`);
  return record;
}
