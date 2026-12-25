// The transport under the Codex adapter. Every child here is made of in-memory streams.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CodexProcess,
  findCodex,
  type CodexChild,
  type CodexProcessOptions,
} from "../../src/adapters/codex/process.js";
import { RpcClient, RpcError } from "../../src/adapters/codex/rpc-client.js";

type Message = { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: unknown };

// Reads what the client wrote, one message per line.
function collect(stream: PassThrough) {
  const messages: Message[] = [];
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) messages.push(JSON.parse(line) as Message);
  });
  return messages;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function until(condition: () => boolean) {
  for (let turns = 0; !condition(); turns += 1) {
    if (turns > 100) throw new Error("condition never became true");
    await tick();
  }
}

function connect() {
  const input = new PassThrough();
  const output = new PassThrough();
  const sent = collect(output);
  const warnings: string[] = [];
  const client = new RpcClient({ input, output }, { warn: (text) => warnings.push(text) });
  const receive = (message: object) => input.write(`${JSON.stringify(message)}\n`);
  return { client, input, output, sent, warnings, receive };
}

describe("Codex JSON-RPC client", () => {
  it("writes one message per line and matches responses by id, in any order", async () => {
    const { client, sent, receive } = connect();
    const first = client.request("thread/resume", { threadId: "a" });
    const second = client.request("thread/fork", { threadId: "b" });
    await tick();

    expect(sent.map((message) => message.method)).toEqual(["thread/resume", "thread/fork"]);
    receive({ id: sent[1]?.id, result: "second" });
    receive({ id: sent[0]?.id, result: "first" });
    await expect(first).resolves.toBe("first");
    await expect(second).resolves.toBe("second");
  });

  it("rejects a request that gets an error response", async () => {
    const { client, sent, receive } = connect();
    const request = client.request("turn/interrupt", { threadId: "a", turnId: "t" });
    await tick();
    receive({ id: sent[0]?.id, error: { code: -32600, message: "no such turn" } });

    await expect(request).rejects.toThrow(RpcError);
    await expect(request).rejects.toMatchObject({ code: -32600, message: "no such turn" });
  });

  it("delivers notifications until the listener unsubscribes", async () => {
    const { client, receive } = connect();
    const seen: [string, unknown][] = [];
    const stop = client.onNotification((method, params) => seen.push([method, params]));
    receive({ method: "turn/started", params: { threadId: "a" } });
    await tick();
    stop();
    receive({ method: "turn/completed", params: {} });
    await tick();

    expect(seen).toEqual([["turn/started", { threadId: "a" }]]);
  });

  it("handles lines split across chunks, including inside a character", async () => {
    const { client, input } = connect();
    const seen: unknown[] = [];
    client.onNotification((_method, params) => seen.push(params));
    const bytes = Buffer.from('{"method":"a","params":"h\u00e9 \u2028 llo"}\r\n{"method":"b","params":2}\n');
    for (const byte of bytes) input.write(Buffer.from([byte]));
    await tick();

    expect(seen).toEqual(["h\u00e9 \u2028 llo", 2]);
  });

  it("skips malformed lines with a warning that leaves out their content", async () => {
    const { client, input, warnings, receive } = connect();
    const seen: string[] = [];
    client.onNotification((method) => seen.push(method));
    input.write('private-text {not json\n["private-text"]\nnull\n{"note":"private-text"}\n\n');
    receive({ id: 99, result: "private-text" });
    receive({ method: "item/started" });
    await tick();

    expect(seen).toEqual(["item/started"]);
    expect(warnings).toHaveLength(5);
    expect(warnings.join()).not.toContain("private-text");
  });

  it.each([
    { id: false, method: "private-text" },
    { id: null, method: "private-text" },
    { id: {}, method: "private-text" },
    { id: 1, method: 5, result: "private-text" },
    { id: 1, method: "private-text", result: {} },
    { id: 1 },
    { id: "1", result: "private-text" },
    { id: 1, result: "private-text", error: null },
    { id: 1, result: "private-text", error: { code: 1, message: "private-text" } },
    { id: 1, error: null },
    { id: 1, error: "private-text" },
    { id: 1, error: { message: "private-text" } },
    { id: 1, error: { code: 1.5, message: "private-text" } },
    { id: 1, error: { code: 1 } },
  ])("skips the invalid envelope %j and keeps the request waiting", async (envelope) => {
    const { client, sent, warnings, receive } = connect();
    const seen: string[] = [];
    client.onNotification((method) => seen.push(method));
    client.setServerRequestHandler(async (method) => seen.push(method));
    const request = client.request("thread/start", {});
    receive(envelope);
    receive({ id: 1, result: "valid" });

    await expect(request).resolves.toBe("valid");
    expect(seen).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain("private-text");
  });

  it("keeps reading after a listener throws", async () => {
    const { client, warnings, receive } = connect();
    const seen: string[] = [];
    client.onNotification(() => {
      throw new Error("private-text");
    });
    client.onNotification((method) => seen.push(method));
    receive({ method: "a" });
    receive({ method: "b" });
    await tick();

    expect(seen).toEqual(["a", "b"]);
    expect(warnings.join()).not.toContain("private-text");
  });

  it("lets the caller answer a server request later", async () => {
    const { client, sent, receive } = connect();
    let answer!: (value: unknown) => void;
    client.setServerRequestHandler(() => new Promise((resolve) => (answer = resolve)));
    receive({ id: "req-1", method: "item/commandExecution/requestApproval", params: {} });
    await tick();
    expect(sent).toEqual([]);

    answer({ decision: "accept" });
    await until(() => sent.length === 1);
    expect(sent[0]).toEqual({ id: "req-1", result: { decision: "accept" } });
  });

  it("answers a server request with an error when it cannot be handled", async () => {
    const { client, sent, receive } = connect();
    receive({ id: 1, method: "item/fileChange/requestApproval" });
    await until(() => sent.length === 1);
    client.setServerRequestHandler(async () => {
      throw new Error("private-text");
    });
    receive({ id: 2, method: "item/fileChange/requestApproval" });
    await until(() => sent.length === 2);

    expect(sent[0]).toMatchObject({ id: 1, error: { code: -32601 } });
    expect(sent[1]).toMatchObject({ id: 2, error: { code: -32603 } });
    expect(JSON.stringify(sent)).not.toContain("private-text");
  });

  it("rejects pending and later requests once closed", async () => {
    const { client } = connect();
    const pending = client.request("thread/start", {});
    client.close(new Error("gone"));

    await expect(pending).rejects.toThrow("gone");
    await expect(client.request("thread/start", {})).rejects.toThrow("gone");
  });

  it.each(["input", "output"] as const)("closes when the %s stream fails", async (name) => {
    const streams = connect();
    const pending = streams.client.request("thread/start", {});
    streams[name].destroy(new Error("broken pipe"));

    await expect(pending).rejects.toThrow("codex app-server");
  });
});

class FakeChild implements CodexChild {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly received = collect(this.stdin);
  readonly signals: (NodeJS.Signals | undefined)[] = [];
  readonly #listeners: Record<string, ((...args: never[]) => void)[]> = {};
  ignoresTerm = false;

  constructor(private readonly initialize: "answer" | "refuse" | "silent" = "answer") {
    this.stdin.on("data", () => queueMicrotask(() => this.#reply()));
  }

  #replied = false;
  #reply(): void {
    const first = this.received[0];
    if (this.#replied || first?.method !== "initialize" || this.initialize === "silent") return;
    this.#replied = true;
    this.send(
      this.initialize === "answer"
        ? { id: first.id, result: { userAgent: "codex" } }
        : { id: first.id, error: { code: -32000, message: "refused" } },
    );
  }

  send(message: object): void {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }

  // Answers the latest request with this method.
  async answer(method: string, result: unknown): Promise<void> {
    await until(() => this.received.some((message) => message.method === method));
    this.send({ id: this.received.findLast((message) => message.method === method)?.id, result });
  }

  on(event: string, listener: (...args: never[]) => void): this {
    (this.#listeners[event] ??= []).push(listener);
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.#listeners[event] ?? []) listener(...(args as never[]));
  }

  exit(code: number): void {
    this.stdout.end();
    this.emit("exit", code, null);
    this.emit("close", code, null);
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.signals.push(signal);
    if (signal === "SIGKILL" || !this.ignoresTerm) queueMicrotask(() => this.exit(0));
    return true;
  }
}

function owner(children: FakeChild[], options: Partial<CodexProcessOptions> = {}) {
  const spawned: { command: string; args: readonly string[] }[] = [];
  const codex = new CodexProcess({
    spawn: (command, args) => {
      const child = children[spawned.length];
      spawned.push({ command, args });
      if (!child) throw new Error("no more children");
      return child;
    },
    env: { TANDEM_CODEX: "/fake/codex" },
    isExecutable: () => true,
    warn: () => {},
    ...options,
  });
  return { codex, spawned };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Codex process owner", () => {
  it("starts no child until the first request, then handshakes once", async () => {
    const child = new FakeChild();
    const { codex, spawned } = owner([child]);
    expect(spawned).toEqual([]);

    const first = codex.request("thread/start", { cwd: "/work" });
    const second = codex.request("thread/resume", { threadId: "a" });
    await child.answer("thread/start", 1);
    await child.answer("thread/resume", 2);

    await expect(Promise.all([first, second])).resolves.toEqual([1, 2]);
    expect(spawned).toEqual([{ command: "/fake/codex", args: ["app-server"] }]);
    expect(child.received.map((message) => message.method)).toEqual([
      "initialize",
      "initialized",
      "thread/start",
      "thread/resume",
    ]);
    expect(child.received[0]?.params).toMatchObject({ clientInfo: { name: "tandem" } });
  });

  it("rejects pending requests on a crash and starts a new child on the next request", async () => {
    const children = [new FakeChild(), new FakeChild()] as const;
    const { codex, spawned } = owner([...children]);
    const exits: string[] = [];
    codex.onExit((error) => exits.push(error.message));
    const pending = codex.request("turn/start", { threadId: "a", input: [] });
    await until(() => children[0].received.length === 3);

    children[0].exit(1);
    await expect(pending).rejects.toThrow("codex app-server");
    expect(exits).toHaveLength(1);

    const next = codex.request("thread/resume", { threadId: "a" });
    await children[1].answer("thread/resume", "ok");
    await expect(next).resolves.toBe("ok");
    expect(spawned).toHaveLength(2);
    expect(children[1].received[0]?.method).toBe("initialize");
  });

  it("closes a child that exited but left its output open", async () => {
    const child = new FakeChild();
    const { codex } = owner([child]);
    const pending = codex.request("thread/start", {});
    await until(() => child.received.length === 3);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    child.emit("exit", null, "SIGSEGV");
    vi.advanceTimersByTime(1000);
    await expect(pending).rejects.toThrow("SIGSEGV");
  });

  it("reports a lost child before starting the next one", async () => {
    const children = [new FakeChild(), new FakeChild()] as const;
    const order: string[] = [];
    const { codex } = owner([], {
      spawn: () => {
        const child = children[order.filter((entry) => entry === "spawn").length]!;
        order.push("spawn");
        return child;
      },
    });
    codex.onExit(() => order.push("lost"));
    const pending = codex.request("thread/start", {});
    const rejected = expect(pending).rejects.toThrow("code 1");
    await until(() => children[0].received.length === 3);

    // The output of the first child stays open.
    children[0].emit("exit", 1, null);
    const next = codex.request("thread/start", {});
    await children[1].answer("thread/start", "ok");

    await rejected;
    await expect(next).resolves.toBe("ok");
    expect(order).toEqual(["spawn", "lost", "spawn"]);
  });

  it("starts no child for a request made by an exit listener during close", async () => {
    const child = new FakeChild();
    const { codex, spawned } = owner([child, new FakeChild()]);
    const reentrant: Promise<unknown>[] = [];
    codex.onExit(() => {
      const request = codex.request("thread/resume", { threadId: "a" });
      reentrant.push(expect(request).rejects.toThrow("closed"), codex.close());
    });
    const request = codex.request("thread/start", {});
    await child.answer("thread/start", 0);
    await request;

    await codex.close();

    expect(reentrant).toHaveLength(2);
    await Promise.all(reentrant);
    expect(spawned).toHaveLength(1);
    expect(child.signals).toEqual([undefined]);
  });

  it("shares one replacement with an exit listener that makes a request", async () => {
    const children = [new FakeChild(), new FakeChild(), new FakeChild()] as const;
    const { codex, spawned } = owner([...children]);
    let fromListener: Promise<unknown> | undefined;
    codex.onExit(() => {
      fromListener ??= codex.request("thread/resume", { threadId: "a" });
    });
    const first = codex.request("turn/interrupt", { threadId: "a", turnId: "t" });
    const rejected = expect(first).rejects.toThrow("code 1");
    await until(() => children[0].received.length === 3);

    // The output of the first child stays open.
    children[0].emit("exit", 1, null);
    const next = codex.request("thread/start", {});
    await children[1].answer("thread/resume", "resumed");
    await children[1].answer("thread/start", "started");

    await rejected;
    await expect(fromListener).resolves.toBe("resumed");
    await expect(next).resolves.toBe("started");
    expect(spawned).toHaveLength(2);
  });

  it("starts no child when an exit listener closes during a restart", async () => {
    const child = new FakeChild();
    const { codex, spawned } = owner([child, new FakeChild()]);
    codex.onExit(() => void codex.close());
    const first = codex.request("thread/start", {});
    const rejected = expect(first).rejects.toThrow("code 1");
    await until(() => child.received.length === 3);

    child.emit("exit", 1, null);
    await expect(codex.request("thread/start", {})).rejects.toThrow("closed");
    await rejected;
    expect(spawned).toHaveLength(1);
  });

  it("survives an error on the diagnostics pipe", async () => {
    const child = new FakeChild();
    const warnings: string[] = [];
    const { codex } = owner([child], { warn: (text) => warnings.push(text) });
    const request = codex.request("thread/start", {});
    await until(() => child.received.length === 3);

    child.stderr.destroy(new Error("private-text"));
    await tick();
    await child.answer("thread/start", "ok");

    await expect(request).resolves.toBe("ok");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain("private-text");
  });

  it("keeps telling the other listeners after one throws", async () => {
    const child = new FakeChild();
    const warnings: string[] = [];
    const { codex } = owner([child], { warn: (text) => warnings.push(text) });
    const seen: string[] = [];
    const fail = () => {
      throw new Error("private-text");
    };
    codex.onNotification(fail);
    codex.onNotification((method) => seen.push(method));
    codex.onExit(fail);
    codex.onExit(() => seen.push("exit"));
    const request = codex.request("thread/start", {});
    await child.answer("thread/start", 0);
    await request;

    child.send({ method: "turn/started" });
    await tick();
    child.exit(1);
    await tick();

    expect(seen).toEqual(["turn/started", "exit"]);
    expect(warnings).toHaveLength(2);
    expect(warnings.join()).not.toContain("private-text");
  });

  it("answers method not found while no handler is set", async () => {
    const child = new FakeChild();
    const { codex } = owner([child]);
    const request = codex.request("thread/start", {});
    await child.answer("thread/start", 0);
    await request;
    child.send({ id: 7, method: "item/fileChange/requestApproval" });
    await until(() => child.received.some((message) => message.id === 7));

    expect(child.received.at(-1)).toMatchObject({ error: { code: -32601 } });
  });

  it("delivers notifications and server requests from every child", async () => {
    const children = [new FakeChild(), new FakeChild()] as const;
    const { codex } = owner([...children]);
    const seen: string[] = [];
    codex.onNotification((method) => seen.push(method));
    codex.setServerRequestHandler(async () => ({ decision: "decline" }));

    for (const [index, child] of children.entries()) {
      const request = codex.request("thread/start", {});
      await child.answer("thread/start", index);
      await request;
      child.send({ method: "turn/started", params: {} });
      child.send({ id: 7, method: "item/fileChange/requestApproval", params: {} });
      await until(() => child.received.some((message) => message.id === 7));
      child.exit(1);
    }

    expect(seen).toEqual(["turn/started", "turn/started"]);
  });

  it("tries again after a failed handshake", async () => {
    const children = [new FakeChild("refuse"), new FakeChild()] as const;
    const { codex } = owner([...children]);

    await expect(codex.request("thread/start", {})).rejects.toThrow("refused");
    expect(children[0].signals).not.toEqual([]);
    const next = codex.request("thread/start", {});
    await children[1].answer("thread/start", "ok");
    await expect(next).resolves.toBe("ok");
  });

  it("reports a child that cannot be started", async () => {
    const child = new FakeChild("silent");
    const { codex } = owner([child]);
    const pending = codex.request("thread/start", {});
    await tick();
    child.emit("error", new Error("spawn ENOENT"));

    await expect(pending).rejects.toThrow("spawn ENOENT");
  });

  it("stops the child on close and takes no more requests", async () => {
    const child = new FakeChild();
    const { codex, spawned } = owner([child]);
    const pending = codex.request("thread/start", {});
    const rejected = expect(pending).rejects.toThrow("closed");
    await until(() => child.received.length === 3);

    await codex.close();
    await codex.close();

    await rejected;
    expect(child.signals).toEqual([undefined]);
    expect(child.stdin.writableEnded).toBe(true);
    await expect(codex.request("thread/start", {})).rejects.toThrow("closed");
    expect(spawned).toHaveLength(1);
  });

  it("kills a child that ignores the first signal", async () => {
    const child = new FakeChild();
    child.ignoresTerm = true;
    const { codex } = owner([child]);
    const request = codex.request("thread/start", {});
    await child.answer("thread/start", 0);
    await request;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const closed = codex.close();
    await vi.advanceTimersByTimeAsync(2000);
    await closed;
    expect(child.signals).toEqual([undefined, "SIGKILL"]);
  });

  it("closes without ever starting a child", async () => {
    const { codex, spawned } = owner([]);
    await codex.close();
    expect(spawned).toEqual([]);
  });

  it("fails a request with a clear error when the binary is missing", async () => {
    const { codex, spawned } = owner([], { env: {}, isExecutable: () => false });
    await expect(codex.request("thread/start", {})).rejects.toThrow("Codex was not found");
    expect(spawned).toEqual([]);
  });

  it("accepts the child that node:child_process returns", () => {
    // Checked by the type checker only. Nothing is spawned.
    const accepts = (child: ChildProcessWithoutNullStreams): CodexChild => child;
    expect(accepts).toBeTypeOf("function");
  });
});

describe("Codex binary lookup", () => {
  const only =
    (...paths: string[]) =>
    (path: string) =>
      paths.includes(path);

  it("prefers TANDEM_CODEX, then PATH, then the Homebrew and local folders", () => {
    const env = { TANDEM_CODEX: "/mine/codex", PATH: "/one:/two" };
    const all = ["/mine/codex", "/two/codex", "/opt/homebrew/bin/codex", "/usr/local/bin/codex"];

    expect(findCodex(env, only(...all))).toBe("/mine/codex");
    expect(findCodex({ PATH: env.PATH }, only(...all))).toBe("/two/codex");
    expect(findCodex({}, only(...all))).toBe("/opt/homebrew/bin/codex");
    expect(findCodex({}, only("/usr/local/bin/codex"))).toBe("/usr/local/bin/codex");
  });

  it("ignores relative PATH entries", () => {
    expect(() => findCodex({ PATH: ".::bin" }, only("codex", "bin/codex"))).toThrow("Codex was not found");
  });

  it("does not fall back when TANDEM_CODEX is wrong", () => {
    expect(() => findCodex({ TANDEM_CODEX: "/typo" }, only("/usr/local/bin/codex"))).toThrow(
      "TANDEM_CODEX",
    );
  });

  it("takes only an executable file", () => {
    const root = mkdtempSync(join(tmpdir(), "tandem-codex-"));
    try {
      const file = join(root, "codex");
      mkdirSync(join(root, "folder"));
      writeFileSync(file, "");

      chmodSync(file, 0o644);
      expect(() => findCodex({ TANDEM_CODEX: file })).toThrow("TANDEM_CODEX");
      expect(() => findCodex({ TANDEM_CODEX: join(root, "folder") })).toThrow("TANDEM_CODEX");
      chmodSync(file, 0o755);
      expect(findCodex({ TANDEM_CODEX: file })).toBe(file);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
