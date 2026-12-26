// Typed calls to the agent host over a small transport. Nothing here logs: request params and
// errors can hold keys (TDM-SEC-001).
import type {
  HostApi,
  HostMethod,
  HostParams,
  HostResult,
  ProtocolError,
  Push,
  RequestMessage,
} from "@tandem/host/protocol";

export type HostStatus = "ready" | "stopped";

export type TransportListeners = {
  // A message from the host, not yet checked.
  message(message: unknown): void;
  status(status: HostStatus): void;
};

export interface Transport {
  // Returns the function that stops listening.
  listen(listeners: TransportListeners): () => void;
  // Rejects if the request could not be handed to the host.
  send(message: RequestMessage): Promise<void>;
}

// The host refused a request or could not do it.
export class HostCallError extends Error {
  readonly code: ProtocolError["code"];
  readonly reason: Extract<ProtocolError, { code: "failed" }>["reason"] | undefined;

  constructor(error: ProtocolError) {
    super(error.message);
    this.name = "HostCallError";
    this.code = error.code;
    this.reason = error.code === "failed" ? error.reason : undefined;
  }
}

export class HostStoppedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostStoppedError";
  }
}

type Waiting = { resolve(result: unknown): void; reject(error: Error): void };

export class HostClient implements HostApi {
  readonly #transport: Transport;
  readonly #waiting = new Map<string, Waiting>();
  readonly #pushListeners = new Set<(push: Push) => void>();
  readonly #statusListeners = new Set<(status: HostStatus) => void>();
  readonly #unlisten: () => void;
  // The host is taken to be running until the transport says otherwise.
  #stopped = false;
  #closed = false;

  constructor(transport: Transport) {
    this.#transport = transport;
    this.#unlisten = transport.listen({
      message: (message) => this.#receive(message),
      status: (status) => this.#setStatus(status),
    });
  }

  // Pushed messages, in the order they arrive. Returns the function that ends the subscription.
  subscribe(listener: (push: Push) => void): () => void {
    this.#pushListeners.add(listener);
    return () => {
      this.#pushListeners.delete(listener);
    };
  }

  // "stopped" comes after the pending calls are rejected. On "ready", views should reload.
  onStatus(listener: (status: HostStatus) => void): () => void {
    this.#statusListeners.add(listener);
    return () => {
      this.#statusListeners.delete(listener);
    };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#unlisten();
    this.#rejectAll("The connection to the agent host was closed.");
  }

  "projects.list"(params: HostParams<"projects.list">) {
    return this.#call("projects.list", params);
  }

  "projects.add"(params: HostParams<"projects.add">) {
    return this.#call("projects.add", params);
  }

  "chats.list"(params: HostParams<"chats.list">) {
    return this.#call("chats.list", params);
  }

  "chats.get"(params: HostParams<"chats.get">) {
    return this.#call("chats.get", params);
  }

  "chats.create"(params: HostParams<"chats.create">) {
    return this.#call("chats.create", params);
  }

  "chats.send"(params: HostParams<"chats.send">) {
    return this.#call("chats.send", params);
  }

  "chats.interrupt"(params: HostParams<"chats.interrupt">) {
    return this.#call("chats.interrupt", params);
  }

  "chats.stageMove"(params: HostParams<"chats.stageMove">) {
    return this.#call("chats.stageMove", params);
  }

  "chats.cancelMove"(params: HostParams<"chats.cancelMove">) {
    return this.#call("chats.cancelMove", params);
  }

  "approvals.pending"(params: HostParams<"approvals.pending">) {
    return this.#call("approvals.pending", params);
  }

  "approvals.answer"(params: HostParams<"approvals.answer">) {
    return this.#call("approvals.answer", params);
  }

  "packets.get"(params: HostParams<"packets.get">) {
    return this.#call("packets.get", params);
  }

  "keys.status"(params: HostParams<"keys.status">) {
    return this.#call("keys.status", params);
  }

  "keys.set"(params: HostParams<"keys.set">) {
    return this.#call("keys.set", params);
  }

  "keys.remove"(params: HostParams<"keys.remove">) {
    return this.#call("keys.remove", params);
  }

  #call<M extends HostMethod>(method: M, params: HostParams<M>): Promise<HostResult<M>> {
    if (this.#closed || this.#stopped) {
      return Promise.reject(new HostStoppedError("The agent host is not running."));
    }
    // Random, so that a late answer to a page that was reloaded cannot match a new request.
    const id = crypto.randomUUID();
    const request = { kind: "request", id, method, params } as RequestMessage;
    return new Promise((resolve, reject) => {
      this.#waiting.set(id, { resolve: resolve as (result: unknown) => void, reject });
      const unsent = () => {
        this.#waiting.delete(id);
        // The transport's own error is dropped, because it could quote the request.
        reject(new Error(`The request ${method} could not reach the agent host.`));
      };
      try {
        this.#transport.send(request).catch(unsent);
      } catch {
        unsent();
      }
    });
  }

  #receive(message: unknown): void {
    if (this.#closed || typeof message !== "object" || message === null) return;
    const { kind, id, result, error, ...push } = message as Record<string, unknown>;
    if (kind === "push") {
      for (const listener of this.#pushListeners) listener(push as Push);
      return;
    }
    if (kind !== "response" || typeof id !== "string") return;
    const waiting = this.#waiting.get(id);
    if (!waiting) return;
    this.#waiting.delete(id);
    if (error === undefined) waiting.resolve(result);
    else waiting.reject(new HostCallError(error as ProtocolError));
  }

  #setStatus(status: HostStatus): void {
    if (this.#closed) return;
    this.#stopped = status === "stopped";
    if (this.#stopped) {
      this.#rejectAll(
        "The agent host stopped before it answered. The action may or may not have happened.",
      );
    }
    for (const listener of this.#statusListeners) listener(status);
  }

  #rejectAll(message: string): void {
    const waiting = [...this.#waiting.values()];
    this.#waiting.clear();
    for (const { reject } of waiting) reject(new HostStoppedError(message));
  }
}
