// The host side of the local protocol (see types.ts). Nothing here logs: request lines and
// Keychain replies can hold keys (TDM-SEC-001).
import type { Readable, Writable } from "node:stream";
import { Writable as WritableStream } from "node:stream";
import type {
  ChatEvent,
  ErrorCode,
  FailureReason,
  HostApi,
  HostMethod,
  HostParams,
  HostToShellMessage,
  KeychainOperation,
  ProtocolError,
  Push,
  RequestId,
} from "./types.js";

export const MAX_LINE_BYTES = 8 * 1024 * 1024;

const FAILURES: Record<FailureReason, string> = {
  not_found: "that item no longer exists",
  not_a_repository: "that folder is not a git repository",
  turn_running: "a turn is running in this chat",
  choice_required: "choose whether to move after this turn or stop it now",
  approval_settled: "that approval request is already settled",
  provider_failed: "the provider could not start",
  keychain_failed: "the Keychain could not be used",
  not_available: "that is not available yet",
};

// Thrown by a HostApi implementation to tell the user why a request failed. Only the reason is used:
// no text of any error reaches the UI, so none can carry the request's params.
export class HostError extends Error {
  readonly reason: FailureReason;

  constructor(reason: FailureReason) {
    super(FAILURES[reason]);
    this.name = "HostError";
    this.reason = reason;
  }
}

export type ServerOptions = {
  api: HostApi;
  input: Readable;
  output: Writable;
  // Called once, when the input ends or either stream fails.
  onShutdown: () => void | Promise<void>;
};

export type Server = {
  push(push: Push): void;
  // Asks the shell to use the Keychain. Resolves to the stored key for "get", if there is one.
  // Aborting the signal rejects the request and forgets it, so a late reply is ignored.
  keychain(operation: KeychainOperation, signal?: AbortSignal): Promise<string | undefined>;
};

type Check = (value: unknown) => boolean;

const text: Check = (value) => typeof value === "string";
const filled: Check = (value) => typeof value === "string" && value !== "";
const oneOf =
  (...values: string[]): Check =>
  (value) =>
    values.includes(value as string);
const optional =
  (check: Check): Check =>
  (value) =>
    value === undefined || check(value);
const provider = oneOf("claude", "codex");

// Typed by HostApi, so the compiler reports a method or a param that is missing here.
const PARAMS: { [M in HostMethod]: { [K in keyof HostParams<M>]-?: Check } } = {
  "projects.list": {},
  "projects.add": {
    repoPath: filled,
    name: optional(filled),
    defaultProvider: optional(provider),
  },
  "chats.list": { projectId: filled },
  "chats.get": { chatId: filled },
  "chats.create": { projectId: filled, provider, title: optional(text) },
  "chats.send": { chatId: filled, text: filled },
  "chats.interrupt": { chatId: filled },
  "chats.stageMove": {
    chatId: filled,
    provider,
    whenRunning: optional(oneOf("after_turn", "stop_now")),
  },
  "chats.cancelMove": { chatId: filled },
  "approvals.pending": { chatId: filled },
  "approvals.answer": { approvalId: filled, decision: oneOf("allow", "deny") },
  "packets.get": { chatId: filled, toSegmentId: filled },
  "keys.status": {},
  "keys.set": { provider, key: filled },
  "keys.remove": { provider },
};

type Waiting = {
  resolve: (key: string | undefined) => void;
  reject: (error: Error) => void;
};

export function serve({ api, input, output, onShutdown }: ServerOptions): Server {
  const waiting = new Map<string, Waiting>();
  let keychainCount = 0;
  let closed = false;

  // The line being read, in the pieces it arrived in.
  let pieces: Buffer[] = [];
  let size = 0;
  let tooLong = false;

  function write(message: HostToShellMessage): void {
    const line = `${JSON.stringify(message)}\n`;
    if (output.writable) output.write(line);
  }

  function respond(id: RequestId | null, error: ProtocolError): void {
    write({ kind: "response", id, error });
  }

  function fail(id: RequestId | null, code: Exclude<ErrorCode, "failed">, message: string): void {
    respond(id, { code, message });
  }

  function take(piece: Buffer): void {
    if (tooLong) return;
    size += piece.length;
    if (size > MAX_LINE_BYTES) {
      tooLong = true;
      pieces = [];
      fail(null, "line_too_long", "the line is longer than 8 MB");
    } else {
      pieces.push(piece);
    }
  }

  function endLine(): void {
    const line = tooLong ? "" : Buffer.concat(pieces).toString("utf8");
    pieces = [];
    size = 0;
    tooLong = false;
    if (line.trim() !== "") receive(line);
  }

  function receive(line: string): void {
    // A request whose response cannot be delivered must not run. A destroyed output says so here
    // before it emits any event.
    if (!output.writable) shutDown();
    if (closed) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      // The parser's own message quotes the line.
      return fail(null, "parse_error", "the line is not valid JSON");
    }
    if (!isObject(message)) return fail(null, "invalid_request", "the message is not an object");
    // Never answered: its id belongs to the host, and could match a request id of the UI.
    if (message.kind === "keychain_response") return settle(message);

    const { kind, id, method, params = {} } = message;
    const known = typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
    if (kind !== "request" || !known || typeof method !== "string") {
      return fail(known ? id : null, "invalid_request", "the message is not a request");
    }
    if (!Object.hasOwn(PARAMS, method)) return fail(id, "unknown_method", "unknown method");
    const name = method as HostMethod;
    if (!matches(PARAMS[name], params)) {
      return fail(id, "invalid_params", `the params do not fit ${name}`);
    }
    void answer(id, name, params);
  }

  async function answer(id: RequestId, method: HostMethod, params: unknown): Promise<void> {
    try {
      const call = api[method] as (params: unknown) => Promise<unknown>;
      const result = await call.call(api, params);
      const shown = method === "chats.get" ? detailWithoutRaw(result) : result;
      write({ kind: "response", id, result: shown ?? null });
    } catch (error) {
      if (error instanceof HostError && Object.hasOwn(FAILURES, error.reason)) {
        const { reason } = error;
        respond(id, { code: "failed", reason, message: FAILURES[reason] });
      } else {
        fail(id, "internal", `${method} failed`);
      }
    }
  }

  function settle(message: Record<string, unknown>): void {
    const { id, ok, key } = message;
    if (typeof id !== "string") return;
    const request = waiting.get(id);
    if (!request) return;
    waiting.delete(id);
    if (ok === true && (key === undefined || typeof key === "string")) request.resolve(key);
    else request.reject(new Error("the Keychain request failed"));
  }

  function shutDown(): void {
    if (closed) return;
    closed = true;
    input.off("data", read);
    input.pause();
    pieces = [];
    for (const { reject } of waiting.values()) reject(new Error("the shell is gone"));
    waiting.clear();
    // A failing callback must not crash the host, and its error has nowhere safe to go.
    void new Promise((resolve) => resolve(onShutdown())).catch(() => {});
  }

  function read(chunk: Buffer | string): void {
    let rest = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    for (let end = rest.indexOf(10); end >= 0; end = rest.indexOf(10)) {
      take(rest.subarray(0, end));
      endLine();
      rest = rest.subarray(end + 1);
    }
    if (rest.length > 0) take(rest);
  }

  input.on("data", read);
  input.on("end", shutDown);
  input.on("close", shutDown);
  input.on("error", shutDown);
  output.on("error", shutDown);
  output.on("close", shutDown);
  output.on("finish", shutDown);

  return {
    push(push) {
      const shown =
        push.type === "event_added" ? { ...push, event: withoutRaw(push.event) } : push;
      write({ kind: "push", ...shown });
    },
    keychain(operation, signal) {
      if (closed) return Promise.reject(new Error("the shell is gone"));
      const id = `keychain-${++keychainCount}`;
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject });
        const giveUp = () => {
          if (waiting.delete(id)) reject(new Error("the Keychain request was given up"));
        };
        signal?.addEventListener("abort", giveUp, { once: true });
        write({ ...operation, kind: "keychain_request", id });
      });
    },
  };
}

// Keeps stdout for the server alone: returns a stream that writes to it, and sends whatever else
// writes to `stdout`, console.log included, to `stderr`.
export function claimStdout(stdout: Writable, stderr: Writable): Writable {
  const write = stdout.write.bind(stdout);
  stdout.write = stderr.write.bind(stderr);
  const claimed = new WritableStream({
    write(chunk: Buffer, _encoding, done) {
      write(chunk, done);
    },
  });
  stdout.on("error", (error) => claimed.destroy(error));
  return claimed;
}

// Serves the protocol on the process's own stdin and stdout.
export function serveStdio(api: HostApi, onShutdown: ServerOptions["onShutdown"]): Server {
  const output = claimStdout(process.stdout, process.stderr);
  return serve({ api, input: process.stdin, output, onShutdown });
}

// A stored event is assignable to ChatEvent, so the type alone does not keep `raw` in the host.
function withoutRaw(event: ChatEvent): ChatEvent {
  const { raw: _raw, ...shown } = event as ChatEvent & { raw?: unknown };
  return shown as ChatEvent;
}

function detailWithoutRaw(detail: unknown): unknown {
  if (!isObject(detail) || !Array.isArray(detail.events)) return detail;
  return { ...detail, events: (detail.events as ChatEvent[]).map(withoutRaw) };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Every listed param passes its check, and there is no other param.
function matches(checks: Record<string, Check>, params: unknown): boolean {
  return (
    isObject(params) &&
    Object.keys(params).every((name) => Object.hasOwn(checks, name)) &&
    Object.entries(checks).every(([name, check]) => check(params[name]))
  );
}
