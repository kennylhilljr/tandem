import { chmodSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Provider } from "../../src/adapters/contract.js";
import { createAdapters } from "../../src/adapters/registry.js";
import { KeychainBridge } from "../../src/keychain/bridge.js";
import { KeychainError } from "../../src/keychain/keychain.js";
import { dataFolder, makeDataFolder } from "../../src/main.js";
import { createGate } from "../fakes/fake-adapter.js";
import { makeFolder, reaches, say, startHost, type Running } from "./harness.js";

// The real modules stay in use, so git works, and every start of a process is counted.
const { spawned, queried } = vi.hoisted(() => ({
  spawned: [] as string[],
  queried: [] as unknown[],
}));
vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  const spawn = (...args: Parameters<typeof real.spawn>) => {
    spawned.push(args[0]);
    return real.spawn(...args);
  };
  return { ...real, spawn };
});
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: (params: unknown) => {
    queried.push(params);
    throw new Error("the real provider must not be used");
  },
}));

let folder: ReturnType<typeof makeFolder>;
let started: Running[];

function start(options: Parameters<typeof startHost>[1] = {}): Running {
  const running = startHost(folder.data, options);
  started.push(running);
  return running;
}

async function newChat(running: Running, provider: Provider = "claude", title?: string) {
  const project = await running.call("projects.add", { repoPath: folder.repo });
  return running.call("chats.create", {
    projectId: project.id,
    provider,
    ...(title === undefined ? {} : { title }),
  });
}

beforeEach(() => {
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  folder = makeFolder();
  started = [];
  spawned.length = 0;
  queried.length = 0;
});

afterEach(async () => {
  await Promise.all(started.map(({ host }) => host.close()));
  folder.remove();
  vi.restoreAllMocks();
});

describe("host requests", () => {
  it("adds a repository once and lists it", async () => {
    const running = start();

    const project = await running.call("projects.add", { repoPath: folder.repo });
    const again = await running.call("projects.add", { repoPath: folder.repo });

    expect(project).toMatchObject({ name: "repo", defaultProvider: "claude" });
    expect(again).toEqual(project);
    expect(await running.call("projects.list", {})).toEqual([project]);
  });

  it("refuses a folder that is not a repository", async () => {
    expect(await start().refused("projects.add", { repoPath: folder.data })).toMatchObject({
      reason: "not_a_repository",
    });
  });

  it("creates and streams a chat through the protocol", async () => {
    const running = start();
    const chat = await newChat(running, "codex");
    expect(chat).toMatchObject({ status: "idle", title: "", currentProvider: "codex" });
    expect(running.fakes.codex.calls).toEqual([]);
    running.fakes.codex.script({
      steps: [{ emit: { type: "message_delta", body: { messageId: "m", text: "Hi" } } }, say("Hi")],
    });

    expect(await running.call("chats.send", { chatId: chat.id, text: "hello\nthere" })).toBeNull();
    const { chat: after, events, segments } = await reaches(running, chat.id, "idle");

    const types = ["user_message", "message_delta", "message_done", "turn_done"];
    expect(events.map((event) => event.type)).toEqual(types);
    expect(segments).toMatchObject([{ provider: "codex", providerRef: "codex-ref-1" }]);
    expect(after.title).toBe("hello");
    const pushed = running.pushes();
    expect(pushed.flatMap((p) => (p.type === "event_added" ? [p.event] : []))).toEqual(events);
    expect(pushed.at(-1)).toMatchObject({ type: "chat_changed", chat: { status: "idle" } });
    expect(running.written()).not.toContain('"raw"');
    // The last provider is remembered for the project.
    expect(await running.call("projects.list", {})).toMatchObject([{ defaultProvider: "codex" }]);
  });

  it("keeps a title that was given", async () => {
    const running = start();
    const { id } = await newChat(running, "claude", "My title");

    await running.call("chats.send", { chatId: id, text: "hello" });

    expect((await reaches(running, id, "idle")).chat.title).toBe("My title");
  });

  it("carries an approval to the user and the answer back", async () => {
    const running = start();
    const { id } = await newChat(running);
    const request = { requestId: "r1", kind: "command", command: "ls", cwd: "/work" } as const;
    running.fakes.claude.script({ steps: [{ approval: request }] });
    await running.call("chats.send", { chatId: id, text: "hello" });
    await reaches(running, id, "awaiting_approval");

    const [pending] = await vi.waitFor(async () => {
      const found = await running.call("approvals.pending", { chatId: id });
      expect(found).toHaveLength(1);
      return found;
    });
    const answer = { approvalId: pending?.id ?? "", decision: "allow" } as const;
    expect(await running.call("approvals.answer", answer)).toBeNull();
    await reaches(running, id, "idle");

    expect(running.fakes.claude.calls).toContainEqual(
      expect.objectContaining({ op: "approval", decision: "allow" }),
    );
    expect(await running.refused("approvals.answer", answer)).toMatchObject({
      reason: "approval_settled",
    });
  });

  it("interrupts a turn, and refuses a second one meanwhile", async () => {
    const running = start();
    const { id } = await newChat(running);
    running.fakes.claude.script({ steps: [{ wait: createGate() }] });
    await running.call("chats.send", { chatId: id, text: "hello" });

    expect(await running.refused("chats.send", { chatId: id, text: "more" })).toMatchObject({
      reason: "turn_running",
    });
    await running.call("chats.interrupt", { chatId: id });

    const { events } = await reaches(running, id, "idle");
    expect(events.at(-1)).toMatchObject({ type: "turn_done", body: { status: "interrupted" } });
  });

  it("says that moves and packets are not available yet", async () => {
    const running = start();
    const { id: chatId } = await newChat(running);

    const refusals = [
      await running.refused("chats.stageMove", { chatId, provider: "codex" }),
      await running.refused("chats.cancelMove", { chatId }),
      await running.refused("packets.get", { chatId, toSegmentId: "s" }),
    ];

    for (const error of refusals) {
      expect(error).toMatchObject({ code: "failed", reason: "not_available" });
    }
  });

  it("answers not_found for an unknown project or chat", async () => {
    const running = start();
    const chatId = "nope";

    const refusals = [
      await running.refused("chats.list", { projectId: "nope" }),
      await running.refused("chats.create", { projectId: "nope", provider: "claude" }),
      await running.refused("chats.get", { chatId }),
      await running.refused("chats.send", { chatId, text: "hello" }),
      await running.refused("chats.interrupt", { chatId }),
      await running.refused("approvals.pending", { chatId }),
    ];

    for (const error of refusals) expect(error).toMatchObject({ reason: "not_found" });
  });

  it("saves, reports and removes keys, and reports a Keychain that fails", async () => {
    const running = start();

    await running.call("keys.set", { provider: "claude", key: "sk-one" });
    expect(await running.call("keys.status", {})).toEqual({ claude: true, codex: false });
    await running.call("keys.remove", { provider: "claude" });
    expect(await running.call("keys.status", {})).toEqual({ claude: false, codex: false });
    running.keychain.fail("get", new KeychainError("locked"));

    expect(await running.refused("keys.status", {})).toMatchObject({ reason: "keychain_failed" });
  });

  it("still runs a chat when the Keychain cannot be read", async () => {
    const running = start({
      adapters: () => ({
        adapters: new Map(),
        shared: { mcpServers: [] },
      }),
    });
    running.keychain.fail("get", new KeychainError("denied"));
    const { id } = await newChat(running);

    // The request got past the Keychain and as far as the missing adapter.
    expect(await running.refused("chats.send", { chatId: id, text: "hello" })).toMatchObject({
      reason: "provider_failed",
    });
  });
});

describe("host restart", () => {
  it("keeps committed events, marks the chat interrupted and takes a new message", async () => {
    const first = start();
    const { id, projectId } = await newChat(first);
    const gate = createGate();
    first.fakes.claude.script({ steps: [say("before the crash"), { wait: gate }] });
    await first.call("chats.send", { chatId: id, text: "hello" });
    await gate.reached;
    const before = await vi.waitFor(async () => {
      const { events } = await first.call("chats.get", { chatId: id });
      expect(events).toHaveLength(2);
      return events;
    });

    // The first host is left as it is: nothing is closed or interrupted.
    const second = start();
    const { chat, events } = await second.call("chats.get", { chatId: id });

    expect(chat.status).toBe("interrupted");
    expect(events.slice(0, 2)).toEqual(before);
    expect(events.slice(2).map((event) => event.type)).toEqual(["turn_interrupted"]);
    expect(await second.call("chats.list", { projectId })).toMatchObject([{ id }]);

    second.fakes.claude.script({ steps: [say("after")] });
    await second.call("chats.send", { chatId: id, text: "again" });
    const after = await reaches(second, id, "idle");
    expect(after.events.slice(3).map((event) => event.type)).toEqual([
      "user_message",
      "message_done",
      "turn_done",
    ]);
    // It goes on with the same provider conversation.
    expect(second.fakes.claude.calls).toMatchObject([{ op: "send", ref: "claude-ref-1" }]);
  });
});

describe("host shutdown", () => {
  it("interrupts running turns, closes the adapters and the store, then exits", async () => {
    const running = start();
    const { id } = await newChat(running);
    running.fakes.claude.script({ steps: [{ wait: createGate() }] });
    await running.call("chats.send", { chatId: id, text: "hello" });

    running.input.end();
    await vi.waitFor(() => expect(running.exit).toHaveBeenCalledExactlyOnceWith(0));

    expect(running.fakes.claude.calls.slice(-2).map((call) => call.op)).toEqual([
      "interrupt",
      "close",
    ]);
    expect(running.fakes.codex.calls).toEqual([{ op: "close" }]);
    const { chat, events } = await start().call("chats.get", { chatId: id });
    expect(chat.status).toBe("idle");
    expect(events.at(-1)).toMatchObject({ type: "turn_done", body: { status: "interrupted" } });
  });

  it("stops once and takes no more requests, however often it is asked", async () => {
    const running = start();

    await Promise.all([running.host.close(), running.host.close()]);
    running.input.end();

    expect(running.input.destroyed).toBe(true);
    expect(running.exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("finishes a chat that was being created", async () => {
    const running = start();
    const { projectId } = await newChat(running);
    running.send({
      kind: "request",
      id: "late",
      method: "chats.create",
      params: { projectId, provider: "claude" },
    });
    await new Promise((resolve) => setImmediate(resolve));

    await running.host.close();

    expect(await start().call("chats.list", { projectId })).toHaveLength(2);
  });

  it("forces the exit when an adapter does not close", async () => {
    const running = start({ forceExitMs: 50 });
    running.fakes.claude.close = () => new Promise(() => {});

    await running.host.close();

    expect(running.exit).toHaveBeenCalledExactlyOnceWith(1);
  });
});

describe("real adapters", () => {
  it("start no provider when the host is constructed", async () => {
    const shared = { mcpServers: [], skillFolder: "/skills" };
    let set: ReturnType<typeof createAdapters> | undefined;
    const running = start({ adapters: (parts) => (set = createAdapters({ ...parts, shared })) });
    await running.call("projects.list", {});

    expect([...(set?.adapters ?? [])].map(([name, adapter]) => [name, adapter.provider])).toEqual([
      ["claude", "claude"],
      ["codex", "codex"],
    ]);
    expect(set?.shared).toBe(shared);
    expect(running.keychain.calls).toEqual([]);
    await running.host.close();
    expect(spawned).toEqual([]);
    expect(queried).toEqual([]);
  });
});

describe("Keychain bridge", () => {
  const reply = (running: Running, id: string, rest: object) =>
    running.send({ kind: "keychain_response", id, ...rest });
  const asked = (running: Running, action: string) =>
    vi.waitFor(() => {
      const found = running
        .messages()
        .find((message) => message.kind === "keychain_request" && message.action === action);
      expect(found).toBeDefined();
      return found;
    });

  it("asks the shell when the host is given no Keychain", async () => {
    const running = start({ keychain: undefined });

    const saved = running.call("keys.set", { provider: "codex", key: "sk-one" });
    const request = await asked(running, "set");
    expect(request).toMatchObject({ provider: "codex", key: "sk-one" });
    reply(running, request.id, { ok: true });
    expect(await saved).toBeNull();

    const removed = running.refused("keys.remove", { provider: "codex" });
    const { id } = await asked(running, "delete");
    reply(running, id, { ok: false, error: { code: "x", message: "sk-one" } });
    expect(await removed).toMatchObject({ reason: "keychain_failed" });
  });

  it("maps each operation and returns the stored key", async () => {
    const ask = vi.fn(async () => "sk-one");
    const bridge = new KeychainBridge(ask);

    expect(await bridge.get("claude")).toBe("sk-one");
    expect(await bridge.set("claude", "sk-two")).toBeUndefined();
    expect(await bridge.remove("codex")).toBeUndefined();

    expect(ask.mock.calls).toEqual([
      [{ action: "get", provider: "claude" }],
      [{ action: "set", provider: "claude", key: "sk-two" }],
      [{ action: "delete", provider: "codex" }],
    ]);
  });

  it("gives up after the timeout, and hides why the shell failed", async () => {
    const unavailable = new KeychainError("unavailable");

    await expect(new KeychainBridge(() => new Promise(() => {}), 10).get("claude")).rejects.toEqual(
      unavailable,
    );
    const failing = new KeychainBridge(() => Promise.reject(new Error("sk-one")));
    await expect(failing.set("claude", "sk-one")).rejects.toEqual(unavailable);
  });
});

describe("data folder", () => {
  it("is the TANDEM_DATA_DIR value, or the one in Application Support", () => {
    const usual = "/Users/a/Library/Application Support/Tandem";

    expect(dataFolder({ TANDEM_DATA_DIR: "/data" }, "/Users/a")).toBe("/data");
    expect(dataFolder({}, "/Users/a")).toBe(usual);
    expect(dataFolder({ TANDEM_DATA_DIR: "" }, "/Users/a")).toBe(usual);
  });

  it("is readable only by the user, also when it already exists", () => {
    const mode = (path: string) => statSync(path).mode & 0o777;
    const fresh = join(folder.folder, "a", "fresh");
    const open = join(folder.folder, "open");
    mkdirSync(open);
    chmodSync(open, 0o755);

    makeDataFolder(fresh);
    makeDataFolder(open);

    expect(mode(fresh)).toBe(0o700);
    expect(mode(open)).toBe(0o700);
  });
});
