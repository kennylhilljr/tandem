// The Claude adapter: one Agent SDK query() call per turn (parent PRD section 6.1).
import { randomUUID } from "node:crypto";
import {
  query as sdkQuery,
  type CanUseTool,
  type McpServerConfig,
  type Options,
  type PermissionResult,
  type SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  AdapterOptions,
  ProviderAdapter,
  SummarizeInput,
  Turn,
  TurnInput,
} from "../contract.js";
import { endsTurn, type AgentEvent } from "../events.js";
import { approvalFor, createMapper, resultFailure } from "./map-events.js";

export type QueryFunction = (params: {
  prompt: string;
  options?: Options;
}) => AsyncIterable<SDKMessage>;

export const SUMMARY_MODEL = "claude-haiku-5-5";

const SUMMARY_PROMPT = "Summarize the text in the user message. Reply with the summary only.";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A fork that has not had a turn yet. The SDK branches a conversation only as part of a turn, so
// the ref records the parent and, when known, the message to branch after.
type Branch = { resume: string; resumeSessionAt?: string };

function forkRef({ resume, resumeSessionAt }: Branch): string {
  return ["fork", resume, resumeSessionAt ?? "", randomUUID()].join("/");
}

// Checks a ref and says how to continue from it.
function parseRef(ref: string): Branch & { forkSession?: true } {
  if (UUID.test(ref)) return { resume: ref };
  const [kind, parent = "", at = "", id = "", ...rest] = ref.split("/");
  if (kind !== "fork" || !UUID.test(parent) || !(at === "" || UUID.test(at)) || !UUID.test(id)) {
    throw new Error("not a Claude conversation reference");
  }
  if (rest.length > 0) throw new Error("not a Claude conversation reference");
  return { resume: parent, forkSession: true, ...(at === "" ? {} : { resumeSessionAt: at }) };
}

// The random tag means the seed cannot close its own block.
function prompt({ message, seed }: TurnInput): string {
  if (seed === undefined) return message;
  const tag = `context-${randomUUID()}`;
  return `Read this context before the message that follows it.\n<${tag}>\n${seed}\n</${tag}>\n\n${message}`;
}

function mcpServers({ shared }: TurnInput): Record<string, McpServerConfig> {
  return Object.fromEntries(
    shared.mcpServers.map((server): [string, McpServerConfig] => [
      server.name,
      "url" in server
        ? { type: "http", url: server.url }
        : { type: "stdio", command: server.command, args: [...(server.args ?? [])] },
    ]),
  );
}

// `env` replaces the whole environment of the Claude process, so the rest is copied.
function keyOptions(key: string | undefined): Options {
  return key ? { env: { ...process.env, ANTHROPIC_API_KEY: key } } : {};
}

// Removes the key from anything that leaves the adapter, for example the output of a command that
// printed its environment.
function redact<T>(value: T, key: string | undefined): T {
  if (!key) return value;
  if (typeof value === "string") return value.replaceAll(key, "[redacted]") as T;
  if (Array.isArray(value)) return value.map((item) => redact(item, key)) as T;
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [name, redact(item, key)]),
  ) as T;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

class EventStream implements AsyncIterable<AgentEvent> {
  readonly #events: AgentEvent[] = [];
  // Per message, the end of the streamed text that could be the start of the key.
  readonly #held = new Map<string, string>();
  #changed = deferred<void>();
  ended = false;
  key: string | undefined;

  // Events after the one that ends the turn are dropped.
  push(event: AgentEvent): void {
    if (this.ended) return;
    const safe = this.#safe(event);
    if (!safe) return;
    this.#events.push(safe);
    if (endsTurn(safe)) this.ended = true;
    this.#changed.resolve();
    this.#changed = deferred<void>();
  }

  // The key can arrive split over several deltas, so a possible start of it waits for the rest.
  #safe(event: AgentEvent): AgentEvent | undefined {
    const key = this.key;
    if (!key || event.type !== "message_delta") return redact(event, key);
    const { messageId } = event.body;
    const joined = redact((this.#held.get(messageId) ?? "") + event.body.text, key);
    let keep = Math.min(key.length - 1, joined.length);
    while (keep > 0 && !key.startsWith(joined.slice(-keep))) keep -= 1;
    this.#held.set(messageId, joined.slice(joined.length - keep));
    const text = joined.slice(0, joined.length - keep);
    if (!text) return undefined;
    const raw = event.raw as { event: { delta: object } };
    return {
      type: "message_delta",
      body: { messageId, text },
      raw: redact({ ...raw, event: { ...raw.event, delta: { type: "text_delta", text } } }, key),
    };
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<AgentEvent> {
    for (let next = 0; ; ) {
      const event = this.#events[next];
      if (event) {
        next += 1;
        yield event;
      } else if (this.ended) {
        return;
      } else {
        await this.#changed.promise;
      }
    }
  }
}

class RunningTurn {
  readonly controller = new AbortController();
  readonly stream = new EventStream();
  readonly accepted = deferred<Turn>();
  readonly stopped = deferred<void>();
  ref: string | undefined;

  stop(): void {
    // A turn that has ended may still have a process to stop.
    this.controller.abort();
    this.stopped.resolve();
    // Both do nothing if the turn was already accepted or has already ended.
    this.accepted.reject(new Error("the turn was interrupted before Claude accepted it"));
    this.stream.push({ type: "turn_done", body: { status: "interrupted" }, raw: null });
  }
}

export class ClaudeAdapter implements ProviderAdapter {
  readonly provider = "claude";
  readonly #query: QueryFunction;
  readonly #options: AdapterOptions;
  readonly #running = new Map<string, RunningTurn>();
  // Every query that has not finished, so close can stop it.
  readonly #live = new Set<AbortController | RunningTurn>();
  // The last message of each conversation's latest completed turn, where a fork branches.
  readonly #tips = new Map<string, string>();
  #closed = false;

  constructor({ query, ...options }: AdapterOptions & { query: QueryFunction }) {
    this.#query = query;
    this.#options = options;
  }

  async start(input: TurnInput): Promise<Turn> {
    return this.#turn(input);
  }

  async send(ref: string, input: TurnInput): Promise<Turn> {
    const branch = parseRef(ref);
    const running = this.#running.get(ref);
    if (running && !running.stream.ended) throw new Error(`a turn is already running on ${ref}`);
    return this.#turn(input, ref, branch);
  }

  async interrupt(ref: string): Promise<void> {
    const turn = this.#running.get(ref);
    if (!turn || turn.stream.ended) return;
    // The next fork takes the interrupted turn too.
    this.#tips.delete(ref);
    turn.stop();
  }

  // The SDK reattaches on the next send, so there is only the ref to check.
  async resume(ref: string): Promise<void> {
    this.#checkOpen();
    parseRef(ref);
  }

  async fork(ref: string): Promise<string> {
    this.#checkOpen();
    const { resume, resumeSessionAt, forkSession } = parseRef(ref);
    const at = forkSession ? resumeSessionAt : this.#tips.get(resume);
    return forkRef({ resume, ...(at === undefined ? {} : { resumeSessionAt: at }) });
  }

  async summarize({ cwd, text }: SummarizeInput): Promise<string> {
    this.#checkOpen();
    const controller = new AbortController();
    this.#live.add(controller);
    let key: string | undefined;
    try {
      key = await this.#options.keySupplier?.();
      this.#checkOpen();
      const messages = this.#query({
        prompt: text,
        options: {
          cwd,
          model: SUMMARY_MODEL,
          systemPrompt: SUMMARY_PROMPT,
          tools: [],
          mcpServers: {},
          strictMcpConfig: true,
          settingSources: [],
          permissionMode: "dontAsk",
          maxTurns: 1,
          persistSession: false,
          abortController: controller,
          ...keyOptions(key),
        },
      });
      for await (const message of messages) {
        if (message.type !== "result") continue;
        const failure = resultFailure(message);
        if (failure !== undefined) throw new Error(failure);
        if (message.subtype === "success") return redact(message.result, key);
      }
      throw new Error("Claude returned no summary");
    } catch (error) {
      throw new Error(redact(messageOf(error), key));
    } finally {
      this.#live.delete(controller);
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const item of this.#live) {
      if (item instanceof RunningTurn) item.stop();
      else item.abort();
    }
  }

  #checkOpen(): void {
    if (this.#closed) throw new Error("the adapter is closed");
  }

  async #turn(input: TurnInput, ref?: string, branch?: Partial<Options>): Promise<Turn> {
    this.#checkOpen();
    const turn = new RunningTurn();
    // Claimed before the first await, so a second send sees it.
    this.#live.add(turn);
    if (ref !== undefined) this.#claim(ref, turn);
    void this.#run(turn, input, branch);
    return turn.accepted.promise;
  }

  #claim(ref: string, turn: RunningTurn): void {
    turn.ref = ref;
    this.#running.set(ref, turn);
  }

  // Never rejects: a failure rejects `accepted`, or ends the stream once the turn is accepted.
  async #run(turn: RunningTurn, input: TurnInput, branch?: Partial<Options>): Promise<void> {
    const { stream, controller } = turn;
    const claimed = turn.ref;
    let key: string | undefined;
    let sessionId: string | undefined;
    try {
      key = await this.#options.keySupplier?.();
      if (controller.signal.aborted) return;
      stream.key = key;
      const map = createMapper();
      let tip: string | undefined;

      const messages = this.#query({
        prompt: prompt(input),
        options: {
          ...branch,
          cwd: input.cwd,
          systemPrompt: { type: "preset", preset: "claude_code" },
          mcpServers: mcpServers(input),
          strictMcpConfig: true,
          // Settings files hold allow rules, which would answer before the approval gate is asked.
          settingSources: [],
          permissionMode: "acceptEdits",
          disallowedTools: ["AskUserQuestion"],
          includePartialMessages: true,
          canUseTool: this.#canUseTool(turn, input),
          abortController: controller,
          ...keyOptions(key),
        },
      });

      // Read to the end even after the result, so the Claude process can exit by itself.
      for await (const message of messages) {
        if (sessionId === undefined) {
          if (message.type === "system" && message.subtype === "init") {
            sessionId = message.session_id;
            this.#claim(sessionId, turn);
            turn.accepted.resolve({ ref: sessionId, events: stream });
          } else if (message.type === "result") {
            throw new Error(resultFailure(message) ?? "Claude finished without starting the turn");
          }
          continue;
        }
        if (stream.ended) continue;
        if (message.type === "assistant" && !message.parent_tool_use_id) tip = message.uuid;
        for (const event of map(message)) {
          if (event.type === "error") this.#tips.delete(sessionId);
          if (event.type === "turn_done" && tip) this.#tips.set(sessionId, tip);
          stream.push(event);
        }
      }
      if (sessionId === undefined) throw new Error("Claude ended before it started the turn");
      if (!stream.ended) throw new Error("Claude ended the turn without a result");
    } catch (error) {
      const message = redact(messageOf(error), key);
      turn.accepted.reject(new Error(message));
      if (sessionId !== undefined && !stream.ended) {
        this.#tips.delete(sessionId);
        stream.push({ type: "error", body: { message }, raw: null });
      }
    } finally {
      // An interrupted turn may have stopped part way, so a later fork takes all of it.
      if (controller.signal.aborted && sessionId !== undefined) this.#tips.delete(sessionId);
      this.#live.delete(turn);
      for (const ref of [claimed, sessionId]) {
        if (ref !== undefined && this.#running.get(ref) === turn) this.#running.delete(ref);
      }
    }
  }

  #canUseTool(turn: RunningTurn, input: TurnInput): CanUseTool {
    const stopped: PermissionResult = {
      behavior: "deny",
      message: "The turn was stopped.",
      interrupt: true,
    };
    return async (toolName, toolInput, options) => {
      if (turn.stream.ended || options.signal.aborted) return stopped;
      const reason = options.title ?? options.decisionReason;
      const request = approvalFor(toolName, toolInput, {
        requestId: options.requestId,
        cwd: input.cwd,
        ...(reason === undefined ? {} : { reason }),
      });
      turn.stream.push({
        type: "approval_requested",
        body: request,
        raw: { toolName, input: toolInput, toolUseID: options.toolUseID, reason },
      });

      const abandoned = new Promise<void>((resolve) => {
        options.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      let decision;
      try {
        const answer = input.onApproval(redact(request, turn.stream.key));
        decision = await Promise.race([answer, turn.stopped.promise, abandoned]);
      } catch {
        // No answer is a refusal.
        decision = "deny" as const;
      }
      if (turn.controller.signal.aborted || decision === undefined) return stopped;
      if (decision === "allow") return { behavior: "allow" };
      if (decision === "cancel") {
        turn.stop();
        return stopped;
      }
      return { behavior: "deny", message: "The user denied this action." };
    };
  }
}

// The only place the real query() is wired in. Tests build ClaudeAdapter with a fake instead.
export function createClaudeAdapter(options: AdapterOptions = {}): ClaudeAdapter {
  return new ClaudeAdapter({ ...options, query: sdkQuery });
}
