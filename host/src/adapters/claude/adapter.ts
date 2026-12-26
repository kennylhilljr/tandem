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

// Environment variables that can hold a provider key the host inherited. The adapter reads them
// only to remove their values from what it emits.
export const INHERITED_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_AWS_API_KEY",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
  "ANTHROPIC_IDENTITY_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "CLAUDE_CODE_ARTIFACTS_API_TOKEN",
  "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
  "CLAUDE_CODE_GATEWAY_HINT_HEADERS",
  "CLAUDE_CODE_HFI_BEARER_TOKEN",
  "CLAUDE_CODE_MCP_SERVE_AUTH_TOKEN",
  "CLAUDE_CODE_MEMORY_API_TOKEN",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_SESSIONS_OAUTH_TOKEN",
  "CLAUDE_CODE_SESSION_ACCESS_TOKEN",
  "CLAUDE_CODE_SESSION_IDENTITY_TOKEN",
  "CLAUDE_CODE_SLACK_TAG_TOKEN",
  "CODEX_API_KEY",
  "OPENAI_API_KEY",
];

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

const REDACTED = "[redacted]";

// Fields that say what an event or message is. Claude and the SDK set them, so they hold no key,
// and a short key must not change them.
const STRUCTURE = new Set([
  "type",
  "subtype",
  "role",
  "kind",
  "status",
  "change",
  "id",
  "uuid",
  "session_id",
  "parent_tool_use_id",
  "tool_use_id",
  "messageId",
  "toolId",
  "toolUseID",
  "requestId",
]);

// Fields whose content a tool or the model shapes, so nothing inside them counts as structure.
const PAYLOADS = new Set(["input", "tool_input", "tool_use_result", "structured_output"]);

function isPayload(parent: object, name: string): boolean {
  if (PAYLOADS.has(name)) return true;
  // The content of a block, such as a tool result, but not the list of blocks in a message.
  const type = "type" in parent ? parent.type : undefined;
  return name === "content" && typeof type === "string" && type !== "message";
}

// Headers that never hold a key. Their values are ordinary words that should stay readable.
const PLAIN_HEADER = /^(accept|content-type|user-agent|anthropic-beta|anthropic-version)$/i;

// The parts of a "Name: value" line that would reveal a key.
function headerKeys(line: string): string[] {
  const colon = line.indexOf(":");
  if (colon < 0) return [line];
  const name = line.slice(0, colon).trim();
  if (PLAIN_HEADER.test(name)) return [];
  const value = line.slice(colon + 1).trim();
  const [, scheme = "", token = ""] = /^([A-Za-z][\w-]*)\s+(.+)$/.exec(value) ?? [];
  const keys = [line, value, token];
  if (scheme.toLowerCase() === "basic") {
    const pair = Buffer.from(token, "base64").toString("utf8");
    keys.push(pair, pair.slice(pair.indexOf(":") + 1));
  }
  if (name.toLowerCase() === "cookie") {
    for (const cookie of value.split(";")) {
      // Without an equals sign the whole cookie is its value. Quotes are not part of the key.
      keys.push(cookie.slice(cookie.indexOf("=") + 1).trim().replace(/^"(.*)"$/, "$1"));
    }
  }
  return keys;
}

// Removes keys from anything that leaves the adapter, for example the output of a command that
// printed its environment. The keys stay in private fields, so no caller can reach them.
class Redactor {
  #keys: string[] = [];
  #pattern: RegExp | undefined;

  constructor() {
    for (const name of INHERITED_KEYS) {
      for (const line of process.env[name]?.split(/[\r\n]+/) ?? []) {
        for (const key of name.endsWith("_HEADERS") ? headerKeys(line) : [line]) this.add(key);
      }
    }
  }

  add(key: string | undefined): void {
    if (!key?.trim()) return;
    // Longest first, so a key that starts with another key is removed whole.
    this.#keys = [...this.#keys, key].sort((a, b) => b.length - a.length);
    const escaped = this.#keys.map((item) => item.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"));
    this.#pattern = new RegExp(escaped.join("|"), "g");
  }

  // Redacts every string in a value except the structure of an event or message.
  apply<T>(value: T, payload = false): T {
    if (!this.#pattern) return value;
    if (typeof value === "string") {
      const end = this.safeLength(value);
      return (this.mask(value.slice(0, end)) + this.release(value.slice(end))) as T;
    }
    if (Array.isArray(value)) return value.map((item) => this.apply(item, payload)) as T;
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => {
        if (payload) return [this.apply(name), this.apply(item, true)];
        if (typeof item === "string" && STRUCTURE.has(name)) return [name, item];
        return [name, this.apply(item, isPayload(value, name))];
      }),
    ) as T;
  }

  // Replaces whole keys. One pass, so a short key cannot match inside the marker.
  mask(text: string): string {
    return this.#pattern ? text.replace(this.#pattern, REDACTED) : text;
  }

  // How much of a text can be shown as it is. The rest could be the start of a key.
  safeLength(text: string): number {
    let end = text.length;
    for (const key of this.#keys) {
      let keep = Math.min(key.length - 1, text.length);
      while (keep > 0 && !key.startsWith(text.slice(-keep))) keep -= 1;
      end = Math.min(end, text.length - keep);
    }
    // Never cut through a whole key, or neither half would be recognized.
    for (let moved = true; moved; ) {
      moved = false;
      for (const key of this.#keys) {
        const at = text.lastIndexOf(key, end - 1);
        if (end > 0 && at >= 0 && at + key.length > end) {
          end = at;
          moved = true;
        }
      }
    }
    return end;
  }

  // The end of a text, which did not grow into a key. Most of a key is still worth hiding.
  release(rest: string): string {
    const text = this.mask(rest);
    const revealing = this.#keys.some((key) => key.startsWith(text) && text.length * 2 > key.length);
    return revealing ? REDACTED : text;
  }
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

type Delta = AgentEvent & { type: "message_delta" };

function withText(event: Delta, text: string): Delta {
  if (text === event.body.text) return event;
  const raw = event.raw as { event: object };
  return {
    type: "message_delta",
    body: { messageId: event.body.messageId, text },
    raw: { ...raw, event: { ...raw.event, delta: { type: "text_delta", text } } },
  };
}

class EventStream implements AsyncIterable<AgentEvent> {
  readonly #events: AgentEvent[] = [];
  readonly #redactor: Redactor;
  // The end of the streaming message that could be the start of a key, not yet redacted. `event`
  // is the redacted delta it came from.
  #held: { event: Delta; text: string } | undefined;
  #changed = deferred<void>();
  ended = false;

  constructor(redactor: Redactor) {
    this.#redactor = redactor;
  }

  // Events after the one that ends the turn are dropped.
  push(event: AgentEvent): void {
    if (this.ended) return;
    if (event.type === "message_delta") {
      this.#pushDelta(event);
      return;
    }
    const heldId = this.#held?.event.body.messageId;
    // Other events, such as a subagent's tools, can arrive in the middle of a message.
    if (endsTurn(event) || (event.type === "message_done" && event.body.messageId === heldId)) {
      this.#release();
    }
    this.#add(this.#redactor.apply(event));
  }

  // A key can arrive split over several deltas, so a possible start of one waits for the rest.
  #pushDelta(event: Delta): void {
    if (this.#held?.event.body.messageId !== event.body.messageId) this.#release();
    const text = (this.#held?.text ?? "") + event.body.text;
    const end = this.#redactor.safeLength(text);
    const safe = this.#redactor.apply(event);
    this.#held = end < text.length ? { event: safe, text: text.slice(end) } : undefined;
    if (end > 0) this.#add(withText(safe, this.#redactor.mask(text.slice(0, end))));
  }

  #release(): void {
    const held = this.#held;
    this.#held = undefined;
    if (held) this.#add(withText(held.event, this.#redactor.release(held.text)));
  }

  // Takes an event that is already redacted.
  #add(event: AgentEvent): void {
    this.#events.push(event);
    if (endsTurn(event)) this.ended = true;
    this.#changed.resolve();
    this.#changed = deferred<void>();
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
  readonly redactor = new Redactor();
  readonly stream = new EventStream(this.redactor);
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
    this.#stop(turn);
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
    const redactor = new Redactor();
    try {
      const key = await this.#options.keySupplier?.();
      redactor.add(key);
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
        if (message.subtype === "success") return redactor.apply(message.result);
      }
      throw new Error("Claude returned no summary");
    } catch (error) {
      throw new Error(redactor.apply(messageOf(error)));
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

  // An interrupted turn may have stopped part way, so a later fork takes all of it. This is done
  // now, because a newer turn may be running by the time the old query finishes.
  #stop(turn: RunningTurn): void {
    if (turn.ref !== undefined) this.#tips.delete(turn.ref);
    turn.stop();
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
    const { stream, controller, redactor } = turn;
    const claimed = turn.ref;
    let sessionId: string | undefined;
    try {
      const key = await this.#options.keySupplier?.();
      if (controller.signal.aborted) return;
      redactor.add(key);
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
        // Messages queued before the abort must not touch a conversation that has moved on.
        if (controller.signal.aborted) return;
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
      const message = messageOf(error);
      turn.accepted.reject(new Error(redactor.apply(message)));
      if (sessionId !== undefined && !stream.ended) {
        this.#tips.delete(sessionId);
        stream.push({ type: "error", body: { message }, raw: null });
      }
    } finally {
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
        const answer = input.onApproval(turn.redactor.apply(request));
        decision = await Promise.race([answer, turn.stopped.promise, abandoned]);
      } catch {
        // No answer is a refusal.
        decision = "deny" as const;
      }
      if (turn.controller.signal.aborted || decision === undefined) return stopped;
      if (decision === "allow") return { behavior: "allow" };
      if (decision === "cancel") {
        this.#stop(turn);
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
