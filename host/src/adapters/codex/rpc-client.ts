// JSON-RPC over a pair of streams, one JSON message per line, as `codex app-server` speaks it.
// Messages can hold chat content, so no warning or error raised here quotes one.
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

export type Transport = { input: Readable; output: Writable };

export type Warn = (message: string) => void;

export type NotificationListener = (method: string, params: unknown) => void;

// The resolved value is sent back as the result. A rejection is sent back as an error.
export type ServerRequestHandler = (method: string, params: unknown) => Promise<unknown>;

export const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

type Id = number | string;
type Pending = { resolve: (result: unknown) => void; reject: (error: Error) => void };

export class RpcClient {
  readonly #output: Writable;
  readonly #warn: Warn;
  readonly #pending = new Map<Id, Pending>();
  readonly #listeners = new Set<NotificationListener>();
  readonly #closeListeners = new Set<(error: Error) => void>();
  readonly #decoder = new StringDecoder("utf8");
  #handler: ServerRequestHandler | undefined;
  // The start of a line whose end has not arrived.
  #partial: string[] = [];
  #nextId = 0;
  #closed: Error | undefined;

  constructor({ input, output }: Transport, options: { warn?: Warn } = {}) {
    this.#output = output;
    this.#warn = options.warn ?? ((message) => console.warn(message));
    input.on("data", (chunk: Buffer | string) => {
      this.#read(typeof chunk === "string" ? chunk : this.#decoder.write(chunk));
    });
    input.on("end", () => this.close(new Error("codex app-server closed its output")));
    input.on("error", () => this.close(new Error("reading from codex app-server failed")));
    output.on("error", () => this.close(new Error("writing to codex app-server failed")));
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.#closed) return Promise.reject(this.#closed);
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#write({ id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.#write({ method, params });
  }

  // Listeners run as lines are read, so subscribe before sending the request that causes them.
  onNotification(listener: NotificationListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  setServerRequestHandler(handler: ServerRequestHandler): void {
    this.#handler = handler;
  }

  onClose(listener: (error: Error) => void): void {
    this.#closeListeners.add(listener);
  }

  // Rejects every pending request. Only the first call counts.
  close(error: Error): void {
    if (this.#closed) return;
    this.#closed = error;
    for (const { reject } of this.#pending.values()) reject(error);
    this.#pending.clear();
    for (const listener of this.#closeListeners) listener(error);
  }

  #write(message: object): void {
    if (this.#closed) return;
    this.#output.write(`${JSON.stringify(message)}\n`);
  }

  #read(text: string): void {
    const [first = "", ...rest] = text.split("\n");
    this.#partial.push(first);
    for (const next of rest) {
      const line = this.#partial.join("");
      this.#partial = [next];
      // A listener may have closed the client.
      if (this.#closed) return;
      this.#receive(line.trim());
    }
  }

  #receive(line: string): void {
    if (!line) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      // The parser's own message quotes the line, so it is dropped.
      this.#skip(line, "it is not JSON");
      return;
    }
    if (!isObject(message)) {
      this.#skip(line, "it is not a message");
      return;
    }

    const { id, method, params, result, error } = message;
    if ("id" in message && typeof id !== "number" && typeof id !== "string") {
      this.#skip(line, "its id is not a number or text");
      return;
    }
    const hasResult = "result" in message;
    const hasError = "error" in message;

    if ("method" in message) {
      if (typeof method !== "string" || hasResult || hasError) {
        this.#skip(line, "it is not a valid request or notification");
      } else if (id === undefined) {
        this.#deliver(method, params);
      } else {
        void this.#answer(id as Id, method, params);
      }
      return;
    }

    const failure = hasError ? toRpcError(error) : undefined;
    if (id === undefined || hasResult === hasError || (hasError && !failure)) {
      this.#skip(line, "it is not a valid response");
      return;
    }
    const pending = this.#pending.get(id as Id);
    if (!pending) {
      this.#skip(line, "no request is waiting for it");
      return;
    }
    this.#pending.delete(id as Id);
    if (failure) pending.reject(failure);
    else pending.resolve(result);
  }

  #skip(line: string, why: string): void {
    this.#warn(`Skipped a line of ${line.length} characters from codex app-server: ${why}`);
  }

  #deliver(method: string, params: unknown): void {
    for (const listener of this.#listeners) {
      try {
        listener(method, params);
      } catch {
        this.#warn("A listener for codex app-server notifications failed");
      }
    }
  }

  async #answer(id: Id, method: string, params: unknown): Promise<void> {
    try {
      if (!this.#handler) throw new RpcError(METHOD_NOT_FOUND, "method not handled");
      const result = await this.#handler(method, params);
      this.#write({ id, result: result ?? null });
    } catch (error) {
      const reply =
        error instanceof RpcError
          ? { code: error.code, message: error.message }
          : { code: INTERNAL_ERROR, message: "the request could not be handled" };
      this.#write({ id, error: reply });
    }
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Nothing when the value is not a JSON-RPC error object.
function toRpcError(error: unknown): RpcError | undefined {
  if (!isObject(error)) return undefined;
  const { code, message } = error;
  if (!Number.isInteger(code) || typeof message !== "string") return undefined;
  return new RpcError(code as number, message);
}
