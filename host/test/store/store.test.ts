import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AsyncWorkError, Store, type StoreOptions } from "../../src/store/store.js";
import { EVENT_TYPES, type Chat, type Segment } from "../../src/store/types.js";

const KEY = 'sk-test-"marker"\\123';
const redact = (text: string) => text.replaceAll(KEY, "[redacted]");

let folder: string;
let file: string;
const open: { close(): void }[] = [];

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "tandem-store-"));
  file = join(folder, "tandem.db");
});

afterEach(() => {
  for (const handle of open.splice(0).reverse()) handle.close();
  rmSync(folder, { recursive: true, force: true });
});

function openStore(options?: StoreOptions): Store {
  const store = new Store(file, options);
  open.push(store);
  return store;
}

function openRaw(): DatabaseSync {
  const db = new DatabaseSync(file);
  open.push(db);
  return db;
}

function seed(store: Store, title = "First"): { chat: Chat; segment: Segment } {
  const project =
    store.listProjects()[0] ??
    store.createProject({ name: "Demo", repoPath: "/repo", defaultProvider: "claude" });
  const chat = store.createChat({
    projectId: project.id,
    title,
    currentProvider: "claude",
    worktreePath: `/trees/${title}`,
    branch: `tandem/${title}`,
    baseCommit: "abc123",
  });
  const segment = store.createSegment({ chatId: chat.id, provider: "claude" });
  return { chat, segment };
}

function say(store: Store, { chat, segment }: { chat: Chat; segment: Segment }, text: string) {
  return store.appendEvent({
    chatId: chat.id,
    segmentId: segment.id,
    type: "user_message",
    body: { text },
  });
}

describe("records", () => {
  it("round-trips projects, chats, segments and packets", () => {
    const store = openStore();
    const { chat, segment } = seed(store);

    expect(store.getProject(chat.projectId)).toMatchObject({ repoPath: "/repo" });
    expect(chat).toMatchObject({ status: "idle", stagedProvider: null });
    expect(segment).toMatchObject({ position: 1, providerRef: null, startEventId: null });

    const moved = store.updateChat(chat.id, { stagedProvider: "codex", status: "moving" });
    expect(moved).toMatchObject({ stagedProvider: "codex", status: "moving" });
    expect(store.updateChat(chat.id, { stagedProvider: null }).stagedProvider).toBeNull();

    const first = say(store, { chat, segment }, "one");
    const last = say(store, { chat, segment }, "two");
    const next = store.createSegment({ chatId: chat.id, provider: "codex", providerRef: "t-1" });
    expect(next.position).toBe(2);
    expect(store.updateSegment(segment.id, { endEventId: last.id, providerRef: "s-1" })).toEqual({
      ...segment,
      providerRef: "s-1",
      startEventId: first.id,
      endEventId: last.id,
    });
    expect(store.listSegments(chat.id).map((s) => s.id)).toEqual([segment.id, next.id]);

    const packet = store.createPacket({
      chatId: chat.id,
      fromSegmentId: segment.id,
      toSegmentId: next.id,
      kind: "handoff",
      packet: { summary: "done" },
    });
    expect(store.listPackets(chat.id)).toEqual([packet]);
  });

  it("refuses a second project for one repo path", () => {
    const store = openStore();
    seed(store);

    expect(() =>
      store.createProject({ name: "Again", repoPath: "/repo", defaultProvider: "codex" }),
    ).toThrow(/UNIQUE/);
  });

  it("refuses an event whose segment belongs to another chat", () => {
    const store = openStore();
    const a = seed(store, "a");
    const b = seed(store, "b");

    expect(() => say(store, { chat: a.chat, segment: b.segment }, "x")).toThrow(/FOREIGN KEY/);
  });

  it("accepts every event type and no other", () => {
    const store = openStore();
    const { chat, segment } = seed(store);
    const ids = { chatId: chat.id, segmentId: segment.id };

    expect(EVENT_TYPES).toHaveLength(12);
    for (const type of EVENT_TYPES) store.appendEvent({ ...ids, type, body: {} } as never);
    expect(store.listEvents(chat.id).map((e) => e.type)).toEqual([...EVENT_TYPES]);
    expect(() => store.appendEvent({ ...ids, type: "other", body: {} } as never)).toThrow(/CHECK/);
  });
});

describe("ordering", () => {
  it("numbers events per chat and lists them from a sequence number", () => {
    const store = openStore();
    const a = seed(store, "a");
    const b = seed(store, "b");
    say(store, a, "a1");
    say(store, b, "b1");
    say(store, a, "a2");
    say(store, a, "a3");

    expect(store.listEvents(a.chat.id).map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(store.listEvents(b.chat.id).map((e) => e.seq)).toEqual([1]);
    expect(store.listEvents(a.chat.id, 2).map((e) => e.body)).toEqual([
      { text: "a2" },
      { text: "a3" },
    ]);
  });

  it("TDM-CHAT-001: lists a project's chats of both providers, newest activity first", () => {
    let time = 0;
    const store = openStore({ now: () => ++time });
    const a = seed(store, "a");
    const b = seed(store, "b");
    store.updateChat(b.chat.id, { currentProvider: "codex" });
    const titles = () => store.listChats(a.chat.projectId).map((c) => c.title);

    expect(titles()).toEqual(["b", "a"]);
    say(store, a, "hello");
    expect(titles()).toEqual(["a", "b"]);
    expect(store.getChat(a.chat.id)?.lastActivityAt).toBe(time);
  });
});

describe("append-only events", () => {
  it.each([
    "UPDATE event SET body = '{}'",
    "UPDATE OR REPLACE event SET seq = 1",
    "DELETE FROM event",
    "INSERT OR REPLACE INTO event SELECT id, chat_id, segment_id, seq, type, '{}', raw, time FROM event",
    "INSERT OR REPLACE INTO event SELECT NULL, chat_id, segment_id, seq, type, '{}', raw, time FROM event",
    "REPLACE INTO event SELECT id, chat_id, segment_id, seq + 10, type, '{}', raw, time FROM event",
  ])("TDM-MOVE-001: rejects %s from direct SQL", (sql) => {
    const store = openStore();
    const seeded = seed(store);
    say(store, seeded, "kept");
    const before = store.listEvents(seeded.chat.id);

    expect(() => openRaw().exec(sql)).toThrow(/append-only/);
    expect(store.listEvents(seeded.chat.id)).toEqual(before);
  });

  it("offers no method that changes or removes an event", () => {
    const names = Object.getOwnPropertyNames(Store.prototype);

    expect(names.filter((n) => /(update|delete|remove).*event/i.test(n))).toEqual([]);
  });
});

describe("transaction", () => {
  it("rolls back every write when one fails", () => {
    const store = openStore();
    const seeded = seed(store);

    expect(() =>
      store.transaction(() => {
        say(store, seeded, "gone");
        store.updateChat(seeded.chat.id, { status: "running" });
        store.createSegment({ chatId: seeded.chat.id, provider: "codex" });
        throw new Error("boom");
      }),
    ).toThrow("boom");

    expect(store.listEvents(seeded.chat.id)).toEqual([]);
    expect(store.listSegments(seeded.chat.id)).toEqual([seeded.segment]);
    expect(store.getChat(seeded.chat.id)).toEqual(seeded.chat);
    expect(say(store, seeded, "next").seq).toBe(1);
  });

  it("returns the result and lets a caller recover from a nested failure", () => {
    const store = openStore();
    const seeded = seed(store);

    const result = store.transaction(() => {
      say(store, seeded, "outer");
      expect(() =>
        store.transaction(() => {
          say(store, seeded, "inner");
          throw new Error("inner");
        }),
      ).toThrow("inner");
      return 7;
    });

    expect(result).toBe(7);
    expect(store.listEvents(seeded.chat.id).map((e) => e.body)).toEqual([{ text: "outer" }]);
  });

  it("refuses an async function without running it", async () => {
    const store = openStore();
    const seeded = seed(store);
    let ran = false;

    expect(() =>
      // @ts-expect-error The signature excludes work that returns a promise.
      store.transaction(async () => {
        ran = true;
        say(store, seeded, "early");
        await Promise.resolve();
        say(store, seeded, "late");
      }),
    ).toThrow(/synchronous/);
    await new Promise((resolve) => setImmediate(resolve));

    expect(ran).toBe(false);
    expect(store.listEvents(seeded.chat.id)).toEqual([]);
  });

  it.each(["directly", "in a nested transaction"])(
    "refuses a promise returned %s, and the writes that follow it",
    async (how) => {
      const store = openStore();
      const seeded = seed(store);
      let pending: Promise<unknown> = Promise.resolve();
      const later = async () => {
        say(store, seeded, "early");
        await Promise.resolve();
        say(store, seeded, "late");
      };
      const start = () => {
        pending = later();
      };

      expect(() =>
        // @ts-expect-error The signature excludes work that returns a promise.
        store.transaction(() => {
          if (how === "directly") start();
          else store.transaction(start);
          return pending;
        }),
      ).toThrow(/synchronous/);

      await expect(pending).rejects.toThrow(/refused/);
      expect(store.listEvents(seeded.chat.id)).toEqual([]);
      expect(say(store, seeded, "unrelated").seq).toBe(1);
    },
  );

  it("handles the failure of refused work when the caller keeps no promise", async () => {
    const store = openStore({ redact });
    const seeded = seed(store);
    const unhandled: unknown[] = [];
    const listen = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", listen);
    const refuse = (work: () => unknown): AsyncWorkError => {
      try {
        store.transaction(work);
      } catch (error) {
        if (error instanceof AsyncWorkError) return error;
        throw error;
      }
      throw new Error("the work was not refused");
    };

    try {
      const write = refuse(() => Promise.resolve().then(() => say(store, seeded, "late")));
      const leak = refuse(() => Promise.reject(new Error(`bad ${KEY}`)));
      const odd = refuse(() => Promise.reject(Object.create(null)));
      const fine = refuse(() => Promise.resolve(1));
      // Unhandled rejections are reported before this resolves.
      await new Promise((resolve) => setImmediate(resolve));

      expect(unhandled).toEqual([]);
      expect(await write.failure).toMatch(/refused/);
      expect(await leak.failure).toBe("Error: bad [redacted]");
      expect(await odd.failure).toBe("unknown error");
      expect(await fine.failure).toBeUndefined();
      expect(store.listEvents(seeded.chat.id)).toEqual([]);
    } finally {
      process.off("unhandledRejection", listen);
    }
  });
});

describe("the file", () => {
  it("keeps committed data and numbering after reopening", () => {
    const first = new Store(file);
    const seeded = seed(first);
    const event = say(first, seeded, "kept");
    first.close();

    const store = openStore();
    expect(store.listEvents(seeded.chat.id)).toEqual([event]);
    expect(say(store, seeded, "more").seq).toBe(2);
    expect(openRaw().prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "wal" });
    expect(openRaw().prepare("PRAGMA user_version").get()).toMatchObject({ user_version: 1 });
  });

  it("refuses a newer schema version and leaves the file alone", () => {
    const raw = openRaw();
    raw.exec("PRAGMA user_version = 2");

    expect(() => new Store(file)).toThrow(/newer/);
    expect(raw.prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "delete" });
    expect(raw.prepare("SELECT count(*) AS n FROM sqlite_schema").get()).toMatchObject({ n: 0 });
  });
});

describe("redaction", () => {
  it("TDM-SEC-001: keeps a key out of every text column", () => {
    const store = openStore({ redact });
    const project = store.createProject({
      name: KEY,
      repoPath: `/repo/${KEY}`,
      defaultProvider: "claude",
    });
    const chat = store.createChat({
      projectId: project.id,
      title: KEY,
      currentProvider: "claude",
      worktreePath: `/trees/${KEY}`,
      branch: KEY,
      baseCommit: KEY,
    });
    const from = store.createSegment({ chatId: chat.id, provider: "claude", providerRef: KEY });
    const to = store.createSegment({ chatId: chat.id, provider: "codex" });
    store.updateSegment(to.id, { providerRef: KEY });
    store.updateProject(project.id, { name: `again ${KEY}` });
    store.updateChat(chat.id, { title: `again ${KEY}` });
    const event = store.appendEvent({
      chatId: chat.id,
      segmentId: from.id,
      type: "tool_started",
      body: { toolId: "1", name: "run", input: { [KEY]: [KEY] } },
      raw: { nested: [{ value: `Bearer ${KEY}` }] },
    });
    store.createPacket({
      chatId: chat.id,
      fromSegmentId: from.id,
      toSegmentId: to.id,
      kind: "catch_up",
      packet: { turns: [KEY] },
    });

    expect(event.raw).toEqual({ nested: [{ value: "Bearer [redacted]" }] });
    const raw = openRaw();
    for (const table of ["project", "chat", "segment", "event", "handoff_packet"]) {
      const rows = raw.prepare(`SELECT * FROM ${table}`).all();
      expect(rows, table).not.toEqual([]);
      for (const value of rows.flatMap((row) => Object.values(row))) {
        expect(String(value), table).not.toContain("marker");
      }
    }
  });

  it("TDM-SEC-001: refuses a caller's id that holds a key", () => {
    const store = openStore({ redact });
    const { chat } = seed(store);
    const id = `id-${KEY}`;
    const attempts = [
      () => store.createProject({ id, name: "P", repoPath: "/other", defaultProvider: "claude" }),
      () => store.createChat({ ...chat, id }),
      () => store.createSegment({ id, chatId: chat.id, provider: "codex" }),
    ];

    for (const attempt of attempts) {
      expect(attempt).toThrow(/id contains text that must be redacted/);
      expect(attempt).not.toThrow(/marker/);
    }
    const raw = openRaw();
    for (const table of ["project", "chat", "segment"]) {
      const rows = raw.prepare(`SELECT * FROM ${table}`).all();
      expect(rows, table).toHaveLength(1);
      expect(rows.flatMap((row) => Object.values(row)).join(), table).not.toContain("marker");
    }
    expect(store.createChat({ ...chat, id: "chosen" }).id).toBe("chosen");
  });

  it("keeps every entry when redacted keys collide", () => {
    const store = openStore({ redact: (text) => text.replace(/sk-\w+/g, "[redacted]") });
    const { chat, segment } = seed(store);
    const payload = {
      list: [{ "sk-a": 1, "sk-b": { "sk-c": 2, "[redacted]": 3 }, "[redacted]": 4, "[redacted] (2)": 5 }],
    };
    const stored = {
      list: [
        {
          "[redacted] (3)": 1,
          "[redacted] (4)": { "[redacted] (2)": 2, "[redacted]": 3 },
          "[redacted]": 4,
          "[redacted] (2)": 5,
        },
      ],
    };

    store.appendEvent({
      chatId: chat.id,
      segmentId: segment.id,
      type: "tool_started",
      body: { toolId: "1", name: "run", input: payload },
      raw: payload,
    });
    store.createPacket({
      chatId: chat.id,
      fromSegmentId: segment.id,
      toSegmentId: segment.id,
      kind: "handoff",
      packet: payload,
    });

    const [event] = store.listEvents(chat.id);
    expect(event?.raw).toEqual(stored);
    expect(event?.body).toMatchObject({ input: stored });
    expect(store.listPackets(chat.id)[0]?.packet).toEqual(stored);
  });

  it("changes nothing by default", () => {
    const store = openStore();
    const seeded = seed(store);

    expect(say(store, seeded, KEY).body).toEqual({ text: KEY });
  });
});
