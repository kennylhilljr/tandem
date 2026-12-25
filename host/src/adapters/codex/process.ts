// Owns the one long-lived `codex app-server` child (parent PRD section 6.3).
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { ClientNotifications, ClientRequests } from "./protocol.js";
import {
  METHOD_NOT_FOUND,
  RpcClient,
  RpcError,
  type NotificationListener,
  type ServerRequestHandler,
  type Warn,
} from "./rpc-client.js";

// The part of a Node child process that is used here.
export interface CodexChild {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr?: Readable | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "exit" | "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export type SpawnCodex = (command: string, args: readonly string[]) => CodexChild;

export type CodexProcessOptions = {
  spawn: SpawnCodex;
  env?: NodeJS.ProcessEnv;
  isExecutable?: (path: string) => boolean;
  warn?: Warn;
};

// How long to wait for output after an exit, and for an exit after a signal.
const GRACE_MS = 1000;
const FALLBACK_FOLDERS = ["/opt/homebrew/bin", "/usr/local/bin"];

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function findCodex(
  env: NodeJS.ProcessEnv,
  isExecutable: (path: string) => boolean = isExecutableFile,
): string {
  const chosen = env.TANDEM_CODEX;
  if (chosen) {
    if (isExecutable(chosen)) return chosen;
    throw new Error(`TANDEM_CODEX is set to ${chosen}, which is not an executable file`);
  }
  // Relative PATH entries are skipped: they would depend on the current folder.
  const folders = [...(env.PATH ?? "").split(delimiter).filter(isAbsolute), ...FALLBACK_FOLDERS];
  const found = folders.map((folder) => join(folder, "codex")).find(isExecutable);
  if (found) return found;
  throw new Error(
    `Codex was not found on PATH or in ${FALLBACK_FOLDERS.join(" or ")}. ` +
      "Set TANDEM_CODEX to the path of the codex program.",
  );
}

type Connection = {
  client: RpcClient;
  // Resolves when the handshake is done.
  ready: Promise<void>;
  // Resolves when the process is gone.
  exited: Promise<void>;
  stop: () => void;
};

export class CodexProcess {
  readonly #options: CodexProcessOptions;
  readonly #warn: Warn;
  readonly #listeners = new Set<NotificationListener>();
  readonly #exitListeners = new Set<(error: Error) => void>();
  #handler: ServerRequestHandler | undefined;
  #connection: Connection | undefined;
  // Finishes with a child that exited while its output was still being read.
  #finishLast: (() => void) | undefined;
  #closing: Promise<void> | undefined;

  constructor(options: CodexProcessOptions) {
    this.#options = options;
    this.#warn = options.warn ?? ((message) => console.warn(message));
  }

  // Starts a child if none is running. A request that was pending when a child ended is not retried.
  async request<M extends keyof ClientRequests>(
    method: M,
    params: ClientRequests[M]["params"],
  ): Promise<ClientRequests[M]["result"]> {
    const connection = this.#connect();
    await connection.ready;
    return (await connection.client.request(method, params)) as ClientRequests[M]["result"];
  }

  onNotification(listener: NotificationListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  setServerRequestHandler(handler: ServerRequestHandler): void {
    this.#handler = handler;
  }

  // Called when a child is lost, so running turns can be ended and threads resumed on the next one.
  onExit(listener: (error: Error) => void): () => void {
    this.#exitListeners.add(listener);
    return () => this.#exitListeners.delete(listener);
  }

  close(): Promise<void> {
    if (!this.#closing) {
      // Set before the teardown starts, because it runs exit listeners that may call back in.
      let done!: (stopped: Promise<void>) => void;
      this.#closing = new Promise((resolve) => (done = resolve));
      done(this.#stop());
    }
    return this.#closing;
  }

  #connect(): Connection {
    if (!this.#connection) this.#finishLastChild();
    // Checked afterwards: an exit listener may have closed this, or already started a new child.
    if (this.#closing) throw new Error("codex app-server is closed");
    return (this.#connection ??= this.#start());
  }

  // Taken before it is called, so a request made by an exit listener does not run it again.
  #finishLastChild(): void {
    const finish = this.#finishLast;
    this.#finishLast = undefined;
    finish?.();
  }

  async #stop(): Promise<void> {
    this.#finishLastChild();
    const connection = this.#connection;
    if (!connection) return;
    connection.client.close(new Error("codex app-server is closed"));
    await connection.exited;
  }

  #start(): Connection {
    const { spawn, env = process.env, isExecutable } = this.#options;
    const child = spawn(findCodex(env, isExecutable), ["app-server"]);
    // Unread diagnostics would fill the pipe and stall the child. They may hold chat content.
    child.stderr?.on("error", () => this.#warn("Reading codex app-server diagnostics failed"));
    child.stderr?.resume();
    const client = new RpcClient({ input: child.stdout, output: child.stdin }, { warn: this.#warn });

    let gone = false;
    let killTimer: NodeJS.Timeout | undefined;
    let markExited!: () => void;
    const exited = new Promise<void>((resolve) => (markExited = resolve));
    const stop = () => {
      if (gone) return;
      child.stdin.end();
      child.kill();
      killTimer = setTimeout(() => {
        child.kill("SIGKILL");
        markExited();
      }, GRACE_MS);
    };
    const onGone = () => {
      gone = true;
      clearTimeout(killTimer);
      markExited();
    };

    const connection = { client, exited, stop } as Connection;
    client.onClose((error) => {
      if (this.#connection === connection) this.#connection = undefined;
      stop();
      this.#tell(this.#exitListeners, "exits", error);
    });
    client.onNotification((method, params) => {
      this.#tell(this.#listeners, "notifications", method, params);
    });
    client.setServerRequestHandler(async (method, params) => {
      if (!this.#handler) throw new RpcError(METHOD_NOT_FOUND, "method not handled");
      return this.#handler(method, params);
    });

    child.on("exit", (code, signal) => {
      onGone();
      // The next request gets a new child, while the last output of this one is still read.
      if (this.#connection === connection) this.#connection = undefined;
      const error = new Error(`codex app-server exited (${signal ?? `code ${code}`})`);
      this.#finishLast = () => client.close(error);
      setTimeout(this.#finishLast, GRACE_MS).unref();
    });
    child.on("close", () => {
      onGone();
      client.close(new Error("codex app-server exited"));
    });
    child.on("error", (error) => {
      client.close(new Error(`codex app-server failed: ${error.message}`));
    });

    connection.ready = this.#handshake(client);
    return connection;
  }

  // One listener that throws must not keep the others from hearing, or escape into a stream event.
  #tell<A extends unknown[]>(listeners: Set<(...args: A) => void>, what: string, ...args: A): void {
    for (const listener of listeners) {
      try {
        listener(...args);
      } catch {
        this.#warn(`A listener for codex app-server ${what} failed`);
      }
    }
  }

  async #handshake(client: RpcClient): Promise<void> {
    const params: ClientRequests["initialize"]["params"] = {
      clientInfo: { name: "tandem", title: "Tandem", version: "0.1.0" },
    };
    try {
      await client.request("initialize", params);
    } catch (error) {
      // A child that refused the handshake is of no use. The next request starts another.
      client.close(error as Error);
      throw error;
    }
    client.notify("initialized" satisfies keyof ClientNotifications, {});
  }
}
