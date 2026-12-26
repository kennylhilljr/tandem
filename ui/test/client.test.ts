import type { HostMethod, Push, RequestMessage } from "@tandem/host/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HostCallError, HostClient, HostStoppedError, type HostStatus } from "../src/host/client";
import { tauriTransport } from "../src/host/tauri-transport";
import { FakeHost } from "./fakes/fake-host";

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  handlers: new Map<string, (event: { payload: unknown }) => void>(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauri.listen }));

describe("HostClient", () => {
  let host: FakeHost;
  let client: HostClient;

  beforeEach(() => {
    host = new FakeHost();
    client = new HostClient(host);
  });

  it("sends every method under its own name with its params", async () => {
    const chat = host.addChat();
    const chatId = chat.id;
    const calls: { [M in HostMethod]: Parameters<HostClient[M]>[0] } = {
      "projects.list": {},
      "projects.add": { repoPath: "/fake/repo" },
      "chats.list": { projectId: "project-1" },
      "chats.get": { chatId },
      "chats.create": { projectId: "project-1", provider: "codex" },
      "chats.send": { chatId, text: "hello" },
      "chats.interrupt": { chatId },
      "chats.stageMove": { chatId, provider: "codex" },
      "chats.cancelMove": { chatId },
      "approvals.pending": { chatId },
      "approvals.answer": { approvalId: "a", decision: "allow" },
      "packets.get": { chatId, toSegmentId: "s" },
      "keys.status": {},
      "keys.set": { provider: "claude", key: "test-value" },
      "keys.remove": { provider: "claude" },
    };
    for (const [method, params] of Object.entries(calls)) {
      await (client[method as HostMethod] as (params: unknown) => Promise<unknown>).call(
        client,
        params,
      );
    }

    expect(host.calls).toEqual(
      Object.entries(calls).map(([method, params]) => ({ method, params })),
    );
  });

  it("matches responses by id, in any order", async () => {
    const sent: RequestMessage[] = [];
    let reply!: (message: unknown) => void;
    const other = new HostClient({
      listen: (listeners) => {
        reply = listeners.message;
        return () => {};
      },
      send: async (message) => {
        sent.push(message);
      },
    });
    const first = other["chats.list"]({ projectId: "one" });
    const second = other["chats.list"]({ projectId: "two" });

    reply({ kind: "response", id: "nobody", result: ["stray"] });
    reply({ kind: "response", id: sent[1]?.id, result: ["second"] });
    reply({ kind: "response", id: sent[0]?.id, result: ["first"] });

    await expect(first).resolves.toEqual(["first"]);
    await expect(second).resolves.toEqual(["second"]);
  });

  it("rejects with the host's reason", async () => {
    host.fail("chats.send", { code: "failed", reason: "turn_running", message: "busy" });

    const error = await client["chats.send"]({ chatId: "c", text: "t" }).catch((e) => e);

    expect(error).toBeInstanceOf(HostCallError);
    expect(error).toMatchObject({ code: "failed", reason: "turn_running", message: "busy" });
  });

  it("rejects when the request cannot be sent, without quoting it", async () => {
    const other = new HostClient({
      listen: () => () => {},
      send: (message) => Promise.reject(new Error(JSON.stringify(message))),
    });

    await expect(other["keys.set"]({ provider: "claude", key: "test-value" })).rejects.toThrow(
      /^The request keys.set could not reach the agent host\.$/,
    );
  });

  it("rejects pending calls when the host stops and signals when it is ready again", async () => {
    const statuses: HostStatus[] = [];
    client.onStatus((status) => statuses.push(status));
    host.hold();
    const pending = client["projects.list"]({});

    host.stop();

    await expect(pending).rejects.toThrow("The agent host stopped before it answered");
    await expect(client["projects.list"]({})).rejects.toBeInstanceOf(HostStoppedError);

    host.ready();

    await expect(client["projects.list"]({})).resolves.toEqual([]);
    expect(statuses).toEqual(["stopped", "ready"]);
  });

  it("passes pushes to subscribers until they unsubscribe", () => {
    const chat = host.addChat();
    const pushes: Push[] = [];
    const unsubscribe = client.subscribe((push) => pushes.push(push));

    const event = host.emit(chat.id, "user_message", { text: "one" });
    host.deliver({ kind: "push", type: "chat_changed", chat });
    host.deliver({ kind: "keychain_request", id: "keychain-1", action: "get" });
    unsubscribe();
    host.emit(chat.id, "user_message", { text: "two" });

    expect(pushes).toEqual([
      { type: "event_added", event },
      { type: "chat_changed", chat },
    ]);
  });
});

describe("Tauri transport", () => {
  beforeEach(() => {
    tauri.handlers.clear();
    tauri.invoke.mockReset().mockResolvedValue(undefined);
  });

  // Registers the message listener only when `register` is called.
  function delayed() {
    let register!: () => void;
    const registered = new Promise<void>((resolve) => {
      register = resolve;
    });
    tauri.listen.mockImplementation(async (name, handler) => {
      if (name === "host-message") await registered;
      tauri.handlers.set(name, handler);
      return () => {};
    });
    return { client: new HostClient(tauriTransport()), register };
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("never sends a request that was still waiting when the client closed", async () => {
    const { client, register } = delayed();
    const result = client["chats.send"]({ chatId: "c", text: "t" });
    const rejected = expect(result).rejects.toBeInstanceOf(HostStoppedError);

    client.close();
    register();
    await settle();

    await rejected;
    expect(tauri.invoke).not.toHaveBeenCalled();
  });

  it("never sends a request that was waiting when the host stopped, even once ready", async () => {
    const { client, register } = delayed();
    const old = client["chats.send"]({ chatId: "c", text: "old" });
    const rejected = expect(old).rejects.toBeInstanceOf(HostStoppedError);
    await settle();

    tauri.handlers.get("host-status")?.({ payload: { state: "failed", message: "gone" } });
    tauri.handlers.get("host-status")?.({ payload: { state: "ready" } });
    void client["chats.send"]({ chatId: "c", text: "new" });
    register();
    await settle();

    await rejected;
    expect(tauri.invoke).toHaveBeenCalledTimes(1);
    const [command, { line }] = tauri.invoke.mock.calls[0] as [string, { line: string }];
    expect(command).toBe("host_send");
    expect(JSON.parse(line)).toMatchObject({ params: { text: "new" } });
  });

  it("takes a restart as a stop, but not the first start", async () => {
    tauri.listen.mockImplementation(async (name, handler) => {
      tauri.handlers.set(name, handler);
      return () => {};
    });
    const client = new HostClient(tauriTransport());
    const statuses: HostStatus[] = [];
    client.onStatus((status) => statuses.push(status));
    const report = (state: string) => tauri.handlers.get("host-status")?.({ payload: { state } });

    report("starting");
    expect(statuses).toEqual([]);
    report("ready");
    const lost = expect(client["projects.list"]({})).rejects.toBeInstanceOf(HostStoppedError);
    report("starting");
    await lost;
    report("ready");
    expect(statuses).toEqual(["ready", "stopped", "ready"]);
  });

  it("knows from a message that a host it did not see start has run", async () => {
    tauri.listen.mockImplementation(async (name, handler) => {
      tauri.handlers.set(name, handler);
      return () => {};
    });
    const client = new HostClient(tauriTransport());
    const statuses: HostStatus[] = [];
    client.onStatus((status) => statuses.push(status));

    tauri.handlers.get("host-message")?.({ payload: '{"kind":"push"}' });
    tauri.handlers.get("host-status")?.({ payload: { state: "starting" } });

    expect(statuses).toEqual(["stopped"]);
  });

  // Answers `host_status` with the given promise. The window misses every earlier event.
  function late(answer: Promise<unknown>) {
    tauri.listen.mockImplementation(async (name, handler) => {
      tauri.handlers.set(name, handler);
      return () => {};
    });
    tauri.invoke.mockImplementation(async (command) =>
      command === "host_status" ? answer : undefined,
    );
    const client = new HostClient(tauriTransport());
    const statuses: HostStatus[] = [];
    client.onStatus((status) => statuses.push(status));
    const report = (state: string) => tauri.handlers.get("host-status")?.({ payload: { state } });
    const sent = () => tauri.invoke.mock.calls.filter(([command]) => command === "host_send");
    return { client, statuses, report, sent };
  }

  it("rejects a request lost in a restart when the host was ready before the window", async () => {
    const { client, statuses, report, sent } = late(Promise.resolve({ state: "ready" }));
    let error: unknown;
    client["projects.list"]({}).catch((reason) => (error = reason));
    await settle();
    expect(sent()).toHaveLength(1);

    report("starting");
    await settle();

    expect(error).toBeInstanceOf(HostStoppedError);
    report("ready");
    expect(statuses).toEqual(["stopped", "ready"]);
  });

  it("holds requests until the first status is known, and keeps an event over it", async () => {
    let answer!: (status: unknown) => void;
    const { client, statuses, report, sent } = late(new Promise((resolve) => (answer = resolve)));
    const failed = vi.fn();
    client["projects.list"]({}).catch(failed);
    await settle();
    expect(tauri.invoke).toHaveBeenCalledWith("host_status");
    expect(sent()).toHaveLength(0);

    // The host stopped after the shell answered. The request was not sent yet, so it is not lost.
    report("starting");
    answer({ state: "ready" });
    await settle();
    expect(sent()).toHaveLength(1);

    // The old answer must not make the host that is starting look like one that has run.
    report("starting");
    await settle();
    expect(failed).not.toHaveBeenCalled();
    expect(statuses).toEqual([]);
  });

  it("still sends when the shell cannot tell the status", async () => {
    const { client, sent } = late(Promise.reject(new Error("no answer")));
    void client["projects.list"]({});
    await settle();

    expect(sent()).toHaveLength(1);
  });

  it("listens before it sends, and uses host_send and the two events", async () => {
    const order: string[] = [];
    const unlisten = vi.fn();
    tauri.listen.mockImplementation(async (name, handler) => {
      await Promise.resolve();
      order.push(name);
      tauri.handlers.set(name, handler);
      return unlisten;
    });
    tauri.invoke.mockImplementation(async (command) => {
      order.push(command);
    });
    const client = new HostClient(tauriTransport());

    const result = client["projects.list"]({});
    await vi.waitFor(() => expect(order).toContain("host_send"));

    expect(order).toEqual(["host-message", "host-status", "host_status", "host_send"]);
    const [, { line }] = tauri.invoke.mock.calls[1] as [string, { line: string }];
    const message = JSON.parse(line) as RequestMessage;
    expect(message).toMatchObject({ kind: "request", method: "projects.list", params: {} });
    tauri.handlers.get("host-message")?.({
      payload: JSON.stringify({ kind: "response", id: message.id, result: [] }),
    });
    await expect(result).resolves.toEqual([]);

    tauri.handlers.get("host-status")?.({ payload: { state: "failed", message: "gone" } });
    await expect(client["projects.list"]({})).rejects.toBeInstanceOf(HostStoppedError);

    client.close();
    await vi.waitFor(() => expect(unlisten).toHaveBeenCalledTimes(2));
  });
});
