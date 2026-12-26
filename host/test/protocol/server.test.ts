import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { Console } from "node:console";
import type { ChatEvent, FailureReason, HostApi as ExportedApi } from "@tandem/host/protocol";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { claimStdout, HostError, MAX_LINE_BYTES, serve } from "../../src/protocol/server.js";
import type { HostApi, HostMethod, HostParams } from "../../src/protocol/types.js";

const KEY = "sk-marker-0123456789";

const chat = { chatId: "c1" };
const VALID: { [M in HostMethod]: HostParams<M> } = {
  "projects.list": {},
  "projects.add": { repoPath: "/tmp/repo", name: "repo", defaultProvider: "codex" },
  "chats.list": { projectId: "p1" },
  "chats.get": chat,
  "chats.create": { projectId: "p1", provider: "claude" },
  "chats.send": { chatId: "c1", text: "hello" },
  "chats.interrupt": chat,
  "chats.stageMove": { chatId: "c1", provider: "codex", whenRunning: "after_turn" },
  "chats.cancelMove": chat,
  "approvals.pending": chat,
  "approvals.answer": { approvalId: "a1", decision: "allow" },
  "packets.get": { chatId: "c1", toSegmentId: "s2" },
  "keys.status": {},
  "keys.set": { provider: "claude", key: KEY },
  "keys.remove": { provider: "codex" },
};

// Every method echoes its name and params unless a test replaces it.
function stubApi(overrides: Partial<Record<HostMethod, (params: any) => unknown>> = {}) {
  const entries = Object.keys(VALID).map((method) => [
    method,
    vi.fn(overrides[method as HostMethod] ?? (async (params: unknown) => ({ method, params }))),
  ]);
  return Object.fromEntries(entries) as unknown as ExportedApi & HostApi;
}

function start(api: HostApi = stubApi()) {
  const input = new PassThrough();
  const output = new PassThrough();
  const onShutdown = vi.fn();
  let written = "";
  output.on("data", (chunk: Buffer) => (written += chunk.toString("utf8")));
  const server = serve({ api, input, output, onShutdown });
  const messages = () => written.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const send = (message: unknown) => input.write(`${JSON.stringify(message)}\n`);
  return { server, input, output, onShutdown, messages, send, written: () => written };
}

const request = (id: number, method: string, params?: unknown) => ({
  kind: "request",
  id,
  method,
  params,
});
const settled = () => new Promise((resolve) => setImmediate(resolve));

describe("protocol server requests", () => {
  it.each(Object.entries(VALID))("calls %s with its params", async (method, params) => {
    const api = stubApi();
    const { send, messages } = start(api);

    send(request(7, method, params));
    await settled();

    expect(api[method as HostMethod]).toHaveBeenCalledExactlyOnceWith(params);
    expect(messages()).toEqual([{ kind: "response", id: 7, result: { method, params } }]);
  });

  it("answers null for no result and allows params to be left out", async () => {
    const { send, messages } = start(stubApi({ "projects.list": async () => undefined }));

    send(request(1, "projects.list"));
    await settled();

    expect(messages()).toEqual([{ kind: "response", id: 1, result: null }]);
  });

  it("handles split lines, joined lines and a split character", async () => {
    const { input, messages } = start();
    const line = (id: number) =>
      `${JSON.stringify(request(id, "chats.send", { chatId: "c1", text: "caf\u00e9" }))}\n`;
    const bytes = Buffer.from(line(1) + line(2) + line(3));

    const middle = bytes.indexOf(0xc3) + 1;
    input.write(bytes.subarray(0, 5));
    input.write(bytes.subarray(5, middle));
    input.write(bytes.subarray(middle));
    await settled();

    expect(messages().map((m) => [m.id, m.result.params.text])).toEqual([
      [1, "caf\u00e9"],
      [2, "caf\u00e9"],
      [3, "caf\u00e9"],
    ]);
  });

  it("answers concurrent requests as each one finishes", async () => {
    let release = () => {};
    const slow = new Promise<void>((resolve) => (release = resolve));
    const { send, messages } = start(stubApi({ "chats.get": () => slow }));

    send(request(1, "chats.get", chat));
    send(request(2, "keys.status"));
    await settled();
    expect(messages().map((m) => m.id)).toEqual([2]);

    release();
    await settled();
    expect(messages().map((m) => m.id)).toEqual([2, 1]);
  });
});

describe("protocol server errors", () => {
  it.each([
    ["bad JSON", `{"kind":"request","params":{"key":"${KEY}`, null, "parse_error"],
    ["a non-object", `["${KEY}"]`, null, "invalid_request"],
    ["no id", `{"kind":"request","method":"keys.status"}`, null, "invalid_request"],
    ["no method", `{"kind":"request","id":3}`, 3, "invalid_request"],
    ["another kind", `{"kind":"push","id":3,"method":"keys.status"}`, 3, "invalid_request"],
  ])("TDM-SEC-001 reports %s and goes on", async (_name, line, id, code) => {
    const { input, send, messages, written } = start();

    input.write(`${line}\n`);
    send(request(9, "keys.status"));
    await settled();

    expect(messages()[0]).toMatchObject({ kind: "response", id, error: { code } });
    expect(messages()[1]).toMatchObject({ id: 9, result: {} });
    expect(written()).not.toContain(KEY);
  });

  it.each(["chats.delete", "toString", "__proto__"])("refuses the method %s", async (method) => {
    const { send, messages } = start();

    send(request(1, method, {}));
    await settled();

    expect(messages()).toMatchObject([{ id: 1, error: { code: "unknown_method" } }]);
  });

  it.each([
    ["keys.set", { provider: "other", key: KEY }],
    ["keys.set", { provider: "claude", key: KEY, extra: 1 }],
    ["keys.set", [KEY]],
    ["keys.set", { provider: "claude" }],
    ["chats.stageMove", { chatId: "c1", provider: "codex", whenRunning: "later" }],
    ["approvals.answer", { approvalId: "a1", decision: "cancel" }],
    ["chats.send", { chatId: "c1", text: 4 }],
    ["projects.list", null],
  ])("TDM-SEC-001 refuses bad params for %s: %j", async (method, params) => {
    const api = stubApi();
    const { send, messages, written } = start(api);

    send(request(1, method, params));
    await settled();

    expect(messages()).toMatchObject([{ id: 1, error: { code: "invalid_params" } }]);
    expect(api[method as HostMethod]).not.toHaveBeenCalled();
    expect(written()).not.toContain(KEY);
  });

  it.each([
    ["an Error", new Error(`bad key ${KEY}`)],
    ["a HostError", new HostError(`bad key ${KEY}` as FailureReason)],
  ])("TDM-SEC-001 keeps the text of %s from keys.set to itself", async (_name, error) => {
    const api = stubApi({
      "keys.set": () => {
        throw error;
      },
    });
    const { send, messages, written } = start(api);

    send(request(1, "keys.set", VALID["keys.set"]));
    await settled();

    expect(messages()).toMatchObject([{ id: 1, error: { code: "internal" } }]);
    expect(written()).not.toContain(KEY);
  });

  it("answers a HostError with the protocol's own message and no other error's text", async () => {
    const { send, messages } = start(
      stubApi({
        "chats.send": async () => Promise.reject(new HostError("turn_running")),
        "chats.get": async () => Promise.reject(new Error("internal detail")),
      }),
    );

    send(request(1, "chats.send", VALID["chats.send"]));
    send(request(2, "chats.get", chat));
    await settled();

    expect(messages()).toEqual([
      {
        kind: "response",
        id: 1,
        error: { code: "failed", reason: "turn_running", message: "a turn is running in this chat" },
      },
      { kind: "response", id: 2, error: { code: "internal", message: "chats.get failed" } },
    ]);
  });

  it("never sends the text a HostError was given or changed to", async () => {
    const text = "private chat text";
    const { send, messages, written } = start(
      stubApi({
        "chats.send": async ({ text }) => {
          throw new HostError(`Cannot send: ${text}` as FailureReason);
        },
        "chats.interrupt": async () => {
          const error = new HostError("not_found");
          error.message = text;
          throw error;
        },
      }),
    );

    send(request(1, "chats.send", { chatId: "c1", text }));
    send(request(2, "chats.interrupt", chat));
    await settled();

    expect(messages()).toMatchObject([
      { id: 1, error: { code: "internal" } },
      { id: 2, error: { code: "failed", reason: "not_found" } },
    ]);
    expect(written()).not.toContain(text);
  });

  it("answers a result that cannot be written as JSON with an error", async () => {
    const { send, messages } = start(stubApi({ "chats.get": async () => 1n }));

    send(request(1, "chats.get", chat));
    await settled();

    expect(messages()).toMatchObject([{ id: 1, error: { code: "internal" } }]);
  });

  it("accepts a line of 8 MB and drops a longer one without stopping", async () => {
    const { input, send, messages } = start(stubApi({ "chats.send": async () => null }));
    const line = (length: number) => {
      const empty = JSON.stringify(request(1, "chats.send", { chatId: "c1", text: "" }));
      const filler = "a".repeat(length - empty.length);
      return empty.replace('"text":""', `"text":"${filler}"`);
    };

    input.write(`${line(MAX_LINE_BYTES)}\n`);
    const long = line(MAX_LINE_BYTES + 1);
    input.write(long.slice(0, 100));
    input.write(long.slice(100));
    input.write("x".repeat(1000));
    input.write("\n");
    send(request(2, "keys.status"));
    await settled();

    expect(MAX_LINE_BYTES).toBe(8 * 1024 * 1024);
    expect(messages()).toMatchObject([
      { id: null, error: { code: "line_too_long" } },
      { id: 1, result: null },
      { id: 2 },
    ]);
  });
});

describe("protocol server pushes, Keychain and shutdown", () => {
  it("writes a push as one line", () => {
    const { server, messages, written } = start();
    const changed = { id: "c1", title: "two\nlines" } as never;

    server.push({ type: "chat_changed", chat: changed });

    expect(messages()).toEqual([{ kind: "push", type: "chat_changed", chat: changed }]);
    expect(written().indexOf("\n")).toBe(written().length - 1);
  });

  const stored = {
    id: 1,
    type: "message_done",
    body: { messageId: "m1", text: "kept" },
    raw: { marker: "raw-provider-payload" },
  } as unknown as ChatEvent;
  const { raw: _raw, ...shown } = stored as ChatEvent & { raw: unknown };

  it("leaves the raw provider payload out of chats.get", async () => {
    const detail = { chat: { id: "c1" }, segments: [], events: [stored, stored] };
    const { send, messages, written } = start(stubApi({ "chats.get": async () => detail }));

    send(request(1, "chats.get", chat));
    await settled();

    expect(messages()[0].result).toEqual({ ...detail, events: [shown, shown] });
    expect(written()).not.toContain("raw-provider-payload");
    expect(stored).toHaveProperty("raw");
  });

  it("leaves the raw provider payload out of an event_added push", () => {
    const { server, messages, written } = start();

    server.push({ type: "event_added", event: stored });

    expect(messages()).toEqual([{ kind: "push", type: "event_added", event: shown }]);
    expect(written()).not.toContain("raw-provider-payload");
  });

  it.each(["destroyed with an error", "destroyed", "ended"])(
    "runs no request once the output is %s",
    async (how) => {
      const api = stubApi();
      const { input, output, send, onShutdown } = start(api);
      const add = request(1, "projects.add", VALID["projects.add"]);

      if (how === "ended") output.end();
      else output.destroy(how === "destroyed" ? undefined : new Error("broken"));
      // Before the stream has reported it, and after.
      send(add);
      await settled();
      send(add);
      await settled();

      expect(onShutdown).toHaveBeenCalledOnce();
      expect(api["projects.add"]).not.toHaveBeenCalled();
      expect(input.listenerCount("data")).toBe(0);
    },
  );

  it("matches Keychain replies to requests and never answers them", async () => {
    const { server, send, messages } = start();

    const got = server.keychain({ action: "get", provider: "claude" });
    const set = server.keychain({ action: "set", provider: "codex", key: KEY });
    const [first, second] = messages();
    expect(first).toEqual({ kind: "keychain_request", id: first.id, action: "get", provider: "claude" });
    expect(second).toMatchObject({ kind: "keychain_request", action: "set", key: KEY });
    expect(second.id).not.toBe(first.id);

    send({ kind: "keychain_response", id: "unknown", ok: true });
    send({ kind: "keychain_response", id: second.id, ok: false, error: { code: "x", message: KEY } });
    send({ kind: "keychain_response", id: first.id, ok: true, key: KEY });

    await expect(got).resolves.toBe(KEY);
    await expect(set).rejects.toThrow(/^the Keychain request failed$/);
    expect(messages()).toHaveLength(2);
  });

  it.each(["end", "error", "output"])("shuts down once when %s closes the channel", async (how) => {
    const { server, input, output, onShutdown } = start();
    const open = server.keychain({ action: "get", provider: "claude" });
    const refused = expect(open).rejects.toThrow("the shell is gone");

    if (how === "end") input.end();
    else (how === "error" ? input : output).destroy(new Error("broken"));
    await settled();

    expect(onShutdown).toHaveBeenCalledOnce();
    await refused;
    await expect(server.keychain({ action: "get", provider: "codex" })).rejects.toThrow();
  });

  it("keeps stdout for itself", async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const out: string[] = [];
    const err: string[] = [];
    stdout.on("data", (chunk: Buffer) => out.push(chunk.toString()));
    stderr.on("data", (chunk: Buffer) => err.push(chunk.toString()));

    const claimed = claimStdout(stdout, stderr);
    new Console(stdout, stderr).log("stray");
    stdout.write("also stray\n");
    claimed.write("protocol\n");
    await settled();

    expect(out).toEqual(["protocol\n"]);
    expect(err).toEqual(["stray\n", "also stray\n"]);
  });
});

describe("protocol types", () => {
  it("refuse params for methods that take none", () => {
    // Never called: the type check in tools/ci.sh is what fails.
    const misuse = (api: ExportedApi) => {
      // @ts-expect-error a property is not allowed
      void api["keys.status"]({ provider: "claude" });
      // @ts-expect-error a string is not allowed
      void api["projects.list"]("unexpected");
      void api["projects.list"]({});
    };
    expect(misuse).toBeTypeOf("function");
  });

  it("are exported with no runtime code", () => {
    const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    expect(manifest.name).toBe("@tandem/host");
    expect(manifest.exports).toEqual({ "./protocol": { types: "./src/protocol/types.ts" } });

    const source = readFileSync(new URL("../../src/protocol/types.ts", import.meta.url), "utf8");
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true },
    });
    expect(outputText.replace(/^\/\/.*$/gm, "").trim()).toBe("export {};");
  });
});
