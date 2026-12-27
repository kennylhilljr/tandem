// The Codex adapter (PRD-02), on one `codex app-server` child. See "Codex adapter" in docs/decisions.md.
import { spawn as spawnChild } from "node:child_process";
import type {
  AdapterOptions,
  ApprovalDecision,
  ApprovalHandler,
  ProviderAdapter,
  SharedContext,
  SummarizeInput,
  Turn,
  TurnInput,
} from "../contract.js";
import { endsTurn, type AgentEvent, type NormalizedEvent } from "../events.js";
import {
  COMMAND_APPROVAL,
  FILE_APPROVAL,
  mapApproval,
  mapNotification,
  type ApprovalParams,
  type CodexItem,
  type CodexParams,
} from "./map-events.js";
import { CodexProcess, type CodexChild } from "./process.js";
import type { ThreadOptions } from "./protocol.js";
import { METHOD_NOT_FOUND, RpcError, type Warn } from "./rpc-client.js";

export type SpawnCodexWithEnv = (
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv },
) => CodexChild;

export type CodexAdapterOptions = AdapterOptions & {
  spawn?: SpawnCodexWithEnv;
  env?: NodeJS.ProcessEnv;
  isExecutable?: (path: string) => boolean;
  warn?: Warn;
  // Seed with `thread/inject_items` in place of the first-turn prompt (PRD-04). Off by default.
  injectSeed?: boolean;
  // The model that summarizes. Codex's default when missing.
  summaryModel?: string;
  // How long an interrupted turn may take to report that it stopped.
  interruptGraceMs?: number;
};

const KEY_VARIABLES = ["CODEX_API_KEY", "OPENAI_API_KEY"];
const DECISIONS = { allow: "accept", deny: "decline", cancel: "cancel" } as const;

const defaultSpawn: SpawnCodexWithEnv = (command, args, { env }) =>
  spawnChild(command, [...args], { env, stdio: ["pipe", "pipe", "pipe"] });

type Settings = { cwd: string; shared: SharedContext };

// The events of one turn, in order. It is read once.
class EventStream implements AsyncIterable<AgentEvent> {
  readonly #events: AgentEvent[] = [];
  #wake: (() => void) | undefined;
  ended = false;

  push(event: AgentEvent): void {
    this.#events.push(event);
    this.ended = endsTurn(event);
    this.#wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<AgentEvent> {
    for (;;) {
      const event = this.#events.shift();
      if (event) yield event;
      else if (this.ended) return;
      else await new Promise<void>((resolve) => (this.#wake = resolve));
    }
  }
}

type Run = {
  readonly threadId: string;
  readonly cwd: string;
  readonly onApproval: ApprovalHandler;
  readonly stream: EventStream;
  readonly items: Map<string, CodexItem>;
  // Resolves when the turn is interrupted or over, so a waiting approval is given up.
  // Replaced when Codex refuses the interrupt.
  stopped: Promise<void>;
  markStopped: () => void;
  // True once `turn/start` is on its way, so notifications and a lost child concern this turn.
  live: boolean;
  turnId?: string;
  interrupted: boolean;
  timer?: NodeJS.Timeout;
};

function stopSignal(): Pick<Run, "stopped" | "markStopped"> {
  let markStopped!: () => void;
  const stopped = new Promise<void>((resolve) => (markStopped = resolve));
  return { stopped, markStopped };
}

export class CodexAdapter implements ProviderAdapter {
  readonly provider = "codex";
  readonly #options: CodexAdapterOptions;
  readonly #process: CodexProcess;
  // Running turns by thread ID, which keeps parallel chats apart.
  readonly #runs = new Map<string, Run>();
  // Threads the current child has loaded, with the settings they were loaded with.
  readonly #loaded = new Map<string, Settings>();
  // Turns that are over, so their late messages are not taken for a newer turn's.
  readonly #finished = new Set<string>();
  // Every key seen, to remove from anything that leaves the adapter.
  readonly #keys = new Set<string>();
  #key: string | undefined;
  #child: CodexChild | undefined;
  // True when the latest child was given a key, which it holds until it exits.
  #childHasKey = false;
  // The skill folder the current child was told about.
  #skills: { folder: string | undefined; applied: Promise<unknown> } | undefined;
  #closed = false;

  constructor(options: CodexAdapterOptions = {}) {
    this.#options = options;
    const { env = process.env, isExecutable, warn } = options;
    this.#process = new CodexProcess({
      env,
      spawn: (command, args) => this.#spawn(command, args, env),
      ...(isExecutable ? { isExecutable } : {}),
      ...(warn ? { warn } : {}),
    });
    this.#process.onNotification((method, params) => this.#notified(method, params as CodexParams));
    this.#process.setServerRequestHandler((method, params) => this.#asked(method, params));
    this.#process.onExit((error) => this.#lost(error));
  }

  async start(input: TurnInput): Promise<Turn> {
    return this.#guard(async () => {
      await this.#prepare(input.shared);
      const { thread } = await this.#process.request("thread/start", this.#threadOptions(input));
      this.#loaded.set(thread.id, { cwd: input.cwd, shared: input.shared });
      return this.#startTurn(this.#reserve(thread.id, input), input);
    });
  }

  async send(ref: string, input: TurnInput): Promise<Turn> {
    return this.#guard(async () => {
      // Reserved before anything is awaited, so a second send cannot slip in.
      const run = this.#reserve(ref, input);
      try {
        await this.#prepare(input.shared);
        if (!this.#loaded.has(ref)) {
          const options = { ...this.#threadOptions(input), threadId: ref };
          await this.#process.request("thread/resume", options);
          this.#loaded.set(ref, { cwd: input.cwd, shared: input.shared });
        }
        return await this.#startTurn(run, input);
      } catch (error) {
        this.#discard(run);
        throw error;
      }
    });
  }

  async interrupt(ref: string): Promise<void> {
    const run = this.#runs.get(ref);
    if (!run || run.interrupted) return;
    run.interrupted = true;
    run.markStopped();
    // Without a turn ID the turn is interrupted as soon as one arrives, or is never started.
    if (run.turnId) await this.#guard(() => this.#stop(run));
  }

  // The thread is reloaded by the next send, which has the folder and shared context to load it
  // with. `thread/resume` here would load it without them.
  async resume(_ref: string): Promise<void> {
    this.#checkOpen();
  }

  async fork(ref: string): Promise<string> {
    return this.#guard(async () => {
      this.#checkOpen();
      const known = this.#loaded.get(ref);
      await this.#prepare(known?.shared);
      const { thread } = await this.#process.request("thread/fork", {
        ...this.#threadOptions(known),
        threadId: ref,
      });
      // Without its settings, leave it to the next send to load it with them.
      if (known) this.#loaded.set(thread.id, known);
      return thread.id;
    });
  }

  async summarize({ cwd, text }: SummarizeInput): Promise<string> {
    return this.#guard(async () => {
      this.#checkOpen();
      await this.#prepare(undefined);
      const { summaryModel } = this.#options;
      const { thread } = await this.#process.request("thread/start", {
        cwd,
        sandbox: "read-only",
        approvalPolicy: "never",
        config: { ...this.#config(), model_reasoning_effort: "low" },
        ...(summaryModel ? { model: summaryModel } : {}),
      });
      const input: TurnInput = {
        cwd,
        message:
          "Summarize the text between the markers. Reply with the summary only and use no tools.\n" +
          `<text_to_summarize>\n${text}\n</text_to_summarize>`,
        shared: { mcpServers: [] },
        onApproval: async () => "deny",
      };
      const run = this.#reserve(thread.id, input);
      const turn = await this.#startTurn(run, input, "never");
      const messages: string[] = [];
      for await (const event of turn.events) {
        if (event.type === "message_done") messages.push(event.body.text);
        if (event.type === "error") throw new Error(event.body.message);
        if (event.type === "turn_done" && event.body.status !== "completed") {
          throw new Error("the summary was interrupted");
        }
      }
      return messages.join("\n\n");
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const run of this.#runs.values()) {
      this.#emit(run, { type: "turn_done", body: { status: "interrupted" } }, {});
    }
    await this.#process.close();
  }

  #spawn(command: string, args: readonly string[], env: NodeJS.ProcessEnv): CodexChild {
    // A new child has loaded nothing.
    this.#forget();
    const key = this.#key;
    this.#childHasKey = key !== undefined;
    const spawn = this.#options.spawn ?? defaultSpawn;
    const child =
      key === undefined
        ? spawn(command, args, { env })
        : // The shell snapshot feature writes the environment, and so the key, to a file.
          spawn(command, [...args, "--disable", "shell_snapshot"], {
            env: { ...env, ...Object.fromEntries(KEY_VARIABLES.map((name) => [name, key])) },
          });
    this.#child = child;
    // A replaced child may exit late, and says nothing about the one that runs now.
    child.on("exit", () => {
      if (this.#child === child) this.#forget();
    });
    return child;
  }

  #forget(): void {
    this.#loaded.clear();
    this.#skills = undefined;
    this.#childHasKey = false;
  }

  // What has to happen before a thread request: the key is known and the skill folder is set.
  async #prepare(shared: SharedContext | undefined): Promise<void> {
    this.#key = (await this.#options.keySupplier?.()) || undefined;
    if (this.#key) this.#keys.add(this.#key);
    if (!shared) return;
    const folder = shared.skillFolder;
    if (this.#skills ? this.#skills.folder === folder : folder === undefined) return this.#applied();
    const applied = this.#process.request("skills/extraRoots/set", {
      extraRoots: folder === undefined ? [] : [folder],
    });
    // Set after the request, which may have started the child and cleared this.
    this.#skills = { folder, applied };
    return this.#applied();
  }

  async #applied(): Promise<void> {
    const skills = this.#skills;
    try {
      await skills?.applied;
    } catch (error) {
      if (this.#skills === skills) this.#skills = undefined;
      throw error;
    }
  }

  // Overrides of the user's Codex configuration that keep the limits Tandem promises.
  #config(): Record<string, unknown> {
    return {
      approvals_reviewer: "user",
      "sandbox_workspace_write.network_access": false,
      "sandbox_workspace_write.writable_roots": [],
      // Commands the agent runs do not get the key. The running child may hold one that is no longer
      // supplied, and a child about to start gets the current one.
      ...(this.#childHasKey || this.#key
        ? { "shell_environment_policy.exclude": KEY_VARIABLES }
        : {}),
    };
  }

  #threadOptions(settings: Settings | undefined): ThreadOptions {
    const config = this.#config();
    for (const server of settings?.shared.mcpServers ?? []) {
      // The name becomes part of a dotted configuration path.
      if (!/^[\w-]+$/.test(server.name)) {
        throw new Error(`MCP server name ${server.name} may hold only letters, digits, - and _`);
      }
      const { name, ...entry } = server;
      config[`mcp_servers.${name}`] = entry;
    }
    return {
      ...(settings ? { cwd: settings.cwd } : {}),
      sandbox: "workspace-write",
      approvalPolicy: "on-request",
      config,
    };
  }

  #reserve(threadId: string, input: TurnInput): Run {
    this.#checkOpen();
    if (this.#runs.has(threadId)) throw new Error(`a turn is already running on ${threadId}`);
    const run: Run = {
      threadId,
      cwd: input.cwd,
      onApproval: input.onApproval,
      stream: new EventStream(),
      items: new Map(),
      ...stopSignal(),
      live: false,
      interrupted: false,
    };
    this.#runs.set(threadId, run);
    return run;
  }

  async #startTurn(
    run: Run,
    { cwd, message, seed }: TurnInput,
    approvalPolicy: "on-request" | "never" = "on-request",
  ): Promise<Turn> {
    const { threadId, stream } = run;
    try {
      let text = message;
      if (seed !== undefined) {
        const marked = `<context_from_earlier>\n${seed}\n</context_from_earlier>`;
        if (this.#options.injectSeed) {
          await this.#process.request("thread/inject_items", {
            threadId,
            items: [
              { type: "message", role: "user", content: [{ type: "input_text", text: marked }] },
            ],
          });
        } else {
          text = `${marked}\n\n${message}`;
        }
      }
      if (run.interrupted) {
        this.#emit(run, { type: "turn_done", body: { status: "interrupted" } }, {});
      } else {
        const request = this.#process.request("turn/start", {
          threadId,
          input: [{ type: "text", text }],
          cwd,
          approvalPolicy,
        });
        // Only now: making the request may first report the loss of an earlier child.
        run.live = true;
        const { turn } = await request;
        if (!stream.ended) {
          run.turnId ??= turn.id;
          if (run.interrupted) {
            this.#stop(run).catch(() => this.#options.warn?.("Interrupting a Codex turn failed"));
          }
        }
      }
      return { ref: threadId, events: stream };
    } catch (error) {
      this.#discard(run);
      throw error;
    }
  }

  async #stop(run: Run): Promise<void> {
    const { threadId, turnId, stream } = run;
    // A timer means Codex has already been told to stop.
    if (!turnId || stream.ended || run.timer) return;
    this.#expectStop(run);
    try {
      await this.#process.request("turn/interrupt", { threadId, turnId });
    } catch (error) {
      // A turn that ended meanwhile has nothing left to interrupt.
      if (stream.ended) return;
      // Codex is still running it, so keep reporting what it does.
      clearTimeout(run.timer);
      delete run.timer;
      run.interrupted = false;
      Object.assign(run, stopSignal());
      throw error;
    }
  }

  // Ends the stream if Codex does not report the end of a turn it was told to stop.
  #expectStop(run: Run): void {
    run.interrupted = true;
    run.timer ??= setTimeout(() => {
      this.#emit(run, { type: "turn_done", body: { status: "interrupted" } }, {});
    }, this.#options.interruptGraceMs ?? 5000);
  }

  #discard(run: Run): void {
    clearTimeout(run.timer);
    run.markStopped();
    if (this.#runs.get(run.threadId) === run) this.#runs.delete(run.threadId);
  }

  #emit(run: Run, event: NormalizedEvent, raw: unknown): void {
    if (run.stream.ended) return;
    run.stream.push(this.#clean({ ...event, raw }));
    if (!run.stream.ended) return;
    if (run.turnId) this.#finished.add(run.turnId);
    this.#discard(run);
  }

  // The turn a message belongs to, if it is running.
  #find(threadId: string | undefined, turnId: string | undefined): Run | undefined {
    const run = threadId === undefined ? undefined : this.#runs.get(threadId);
    if (!run?.live || (turnId !== undefined && this.#finished.has(turnId))) return undefined;
    if (turnId !== undefined && run.turnId !== undefined && run.turnId !== turnId) return undefined;
    return run;
  }

  #notified(method: string, params: CodexParams): void {
    const turnId = params?.turnId ?? params?.turn?.id;
    const run = this.#find(params?.threadId, turnId);
    if (!run) return;
    const first = run.turnId === undefined && turnId !== undefined;
    run.turnId ??= turnId;
    if (params.item) run.items.set(params.item.id, params.item);
    for (const event of mapNotification(method, params)) {
      this.#emit(run, event, { method, params });
    }
    if (first && run.interrupted) {
      this.#stop(run).catch(() => this.#options.warn?.("Interrupting a Codex turn failed"));
    }
  }

  async #asked(method: string, params: unknown): Promise<unknown> {
    if (method !== COMMAND_APPROVAL && method !== FILE_APPROVAL) {
      throw new RpcError(METHOD_NOT_FOUND, "method not handled");
    }
    const asked = params as ApprovalParams;
    const run = this.#find(asked.threadId, asked.turnId);
    if (!run) return { decision: "decline" };
    run.turnId ??= asked.turnId;
    if (run.interrupted) return { decision: "cancel" };
    const item = run.items.get(asked.itemId);
    const request = this.#clean(mapApproval(method, asked, item, run.cwd));
    this.#emit(run, { type: "approval_requested", body: request }, { method, params });
    let decision: ApprovalDecision | undefined;
    try {
      // No decision means the turn was interrupted or ended while waiting.
      decision = await Promise.race([run.onApproval(request), run.stopped.then(() => undefined)]);
    } catch {
      decision = "deny";
    }
    if (decision === "cancel") this.#expectStop(run);
    return { decision: DECISIONS[decision ?? "cancel"] };
  }

  #lost(error: Error): void {
    this.#forget();
    for (const run of this.#runs.values()) {
      if (run.live) this.#emit(run, { type: "error", body: { message: error.message } }, {});
    }
  }

  #checkOpen(): void {
    if (this.#closed) throw new Error("the adapter is closed");
  }

  async #guard<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      const message = this.#clean(error.message);
      throw message === error.message ? error : new Error(message);
    }
  }

  // Removes the key from a value, in case the provider repeats it.
  #clean<T>(value: T): T {
    if (this.#keys.size === 0) return value;
    let text = JSON.stringify(value);
    for (const key of this.#keys) {
      text = text.replaceAll(JSON.stringify(key).slice(1, -1), "[key removed]");
    }
    return JSON.parse(text) as T;
  }
}
