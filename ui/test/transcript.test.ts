import { beforeEach, describe, expect, it, vi } from "vitest";
import { HostClient } from "../src/host/client";
import { buildTranscript, type DisplayItem } from "../src/transcript/build-transcript";
import { followChat, mergeEvents } from "../src/transcript/merge-events";
import { FakeHost } from "./fakes/fake-host";

let host: FakeHost;
let client: HostClient;
let chatId: string;

beforeEach(() => {
  host = new FakeHost();
  client = new HostClient(host);
  chatId = host.addChat("claude").id;
});

function follow(id = chatId) {
  const view = { items: [] as DisplayItem[], changes: 0, errors: [] as unknown[] };
  const stop = followChat(
    client,
    id,
    ({ events, segments }) => {
      view.items = buildTranscript(events, segments);
      view.changes += 1;
    },
    (error) => view.errors.push(error),
  );
  return { view, stop };
}

// Lets every queued response and load finish.
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const loads = () => host.calls.filter(({ method }) => method === "chats.get").length;

const say = (text: string, messageId = "m1") =>
  host.emit(chatId, "message_delta", { messageId, text });

const texts = (items: DisplayItem[]) => items.map((item) => ("text" in item ? item.text : ""));

describe("buildTranscript", () => {
  it("grows one message from deltas and lets message_done replace its text", async () => {
    host.addSegment(chatId, "claude");
    const { view } = follow();
    await settle();

    say("Hel");
    say("lo");
    expect(view.items).toMatchObject([
      { kind: "agent_message", provider: "claude", text: "Hello", done: false },
    ]);

    host.emit(chatId, "message_done", { messageId: "m1", text: "Hello!" });

    expect(view.items).toMatchObject([{ kind: "agent_message", text: "Hello!", done: true }]);
    expect(view.items).toHaveLength(1);
  });

  it("shows each kind of event, with the provider on each side of a move", () => {
    host.store(chatId, "user_message", { text: "go" });
    host.store(chatId, "tool_started", { toolId: "t", name: "shell", input: { a: 1 } });
    host.store(chatId, "tool_finished", { toolId: "t", status: "ok", output: "done" });
    host.store(chatId, "file_changed", { path: "a.ts", change: "modified", diff: "+1" });
    const request = { requestId: "r", kind: "command", command: "ls", cwd: "/fake" };
    host.store(chatId, "approval_requested", request);
    host.store(chatId, "approval_resolved", { requestId: "r", decision: "deny" });
    host.store(chatId, "error", { message: "broke" });
    host.store(chatId, "turn_done", { status: "interrupted" });
    host.addSegment(chatId, "codex");
    host.store(chatId, "provider_moved", { from: "claude", to: "codex" });
    host.store(chatId, "message_done", { messageId: "m", text: "hi" });
    host.store(chatId, "turn_interrupted", { reason: "the app closed" });

    const items = buildTranscript(host.events, host.segments);

    expect(items).toMatchObject([
      { kind: "user_message", text: "go" },
      { kind: "tool", name: "shell", status: "ok", output: "done", provider: "claude" },
      { kind: "file_change", path: "a.ts", change: "modified", diff: "+1" },
      { kind: "approval", request, answer: "deny" },
      { kind: "error", message: "broke" },
      { kind: "interruption" },
      { kind: "divider", from: "claude", to: "codex" },
      { kind: "agent_message", text: "hi", provider: "codex" },
      { kind: "interruption", reason: "the app closed" },
    ]);
    expect(items).toHaveLength(9);
    // The dividers alone are enough once there has been a move.
    expect(buildTranscript(host.events)).toEqual(items);
  });

  it("closes what a turn left open, and keeps reused ids apart", () => {
    const request = { requestId: "r", kind: "file_change", paths: ["a"] };
    host.store(chatId, "tool_started", { toolId: "t", name: "shell", input: null });
    host.store(chatId, "approval_requested", request);
    host.store(chatId, "message_delta", { messageId: "m", text: "first" });

    expect(buildTranscript(host.events)).toMatchObject([
      { status: "running" },
      { answer: null },
      { done: false },
    ]);

    host.store(chatId, "turn_interrupted", {});
    host.store(chatId, "user_message", { text: "again" });
    host.store(chatId, "message_delta", { messageId: "m", text: "second" });

    expect(buildTranscript(host.events)).toMatchObject([
      { status: "stopped" },
      { answer: "cancel" },
      { text: "first", done: true },
      { kind: "interruption" },
      { text: "again" },
      { text: "second" },
    ]);
  });

  it("keeps tools and requests open after an error that does not end the turn", () => {
    host.store(chatId, "tool_started", { toolId: "t", name: "shell", input: null });
    host.store(chatId, "approval_requested", { requestId: "r", kind: "file_change", paths: [] });
    host.store(chatId, "error", { message: "could not stop" });

    expect(buildTranscript(host.events)).toMatchObject([
      { status: "running" },
      { answer: null },
      { kind: "error" },
    ]);

    host.store(chatId, "turn_done", { status: "completed" });

    expect(buildTranscript(host.events)).toMatchObject([
      { status: "stopped" },
      { answer: "cancel" },
      { kind: "error" },
    ]);
  });

  it("shows an unknown event type as a neutral line", () => {
    host.store(chatId, "from_the_future", { anything: true });

    expect(buildTranscript(host.events)).toMatchObject([
      { kind: "unknown", type: "from_the_future", key: 1 },
    ]);
  });
});

describe("following a chat", () => {
  it("shows the same after a replay as while streaming", async () => {
    const live = follow();
    await settle();
    await client["chats.send"]({ chatId, text: "go" });
    say("one ");
    say("two");
    host.emit(chatId, "message_done", { messageId: "m1", text: "one two" });
    host.emit(chatId, "turn_done", { status: "completed" });
    await settle();

    const replay = follow();
    await settle();

    expect(replay.view.items).toEqual(live.view.items);
    expect(texts(replay.view.items)).toEqual(["go", "one two"]);
    expect(replay.view.items[1]).toMatchObject({ provider: "claude" });
  });

  it("is not harmed by duplicates or by pushes that arrive during loading", async () => {
    host.store(chatId, "user_message", { text: "go" });
    const first = say("a");
    host.hold();
    const { view } = follow();
    await settle();

    host.push(first);
    say("b");
    host.release();
    await settle();
    const changes = view.changes;
    host.push(first);

    expect(texts(view.items)).toEqual(["go", "ab"]);
    expect(view.changes).toBe(changes);
    expect(loads()).toBe(1);
    expect(view.errors).toEqual([]);
  });

  it("reloads the chat when a number is missing", async () => {
    say("a");
    const { view } = follow();
    await settle();

    host.store(chatId, "message_delta", { messageId: "m1", text: "b" });
    say("c");
    // Nothing past the gap is shown.
    expect(texts(view.items)).toEqual(["a"]);
    await settle();

    expect(texts(view.items)).toEqual(["abc"]);
    expect(loads()).toBe(2);
    expect(view.errors).toEqual([]);
  });

  it("reloads again when a number goes missing during a load", async () => {
    say("a");
    host.hold();
    const { view } = follow();
    await settle();

    host.store(chatId, "message_delta", { messageId: "m1", text: "b" });
    say("c");
    host.release();
    await settle();

    expect(texts(view.items)).toEqual(["abc"]);
    expect(loads()).toBe(2);
  });

  it("asks again when a gap opens after a reload was requested", async () => {
    say("a");
    const { view } = follow();
    await settle();

    host.hold();
    host.ready();
    await settle();
    // The held answer holds only the first event.
    host.store(chatId, "message_delta", { messageId: "m1", text: "b" });
    say("c");
    host.release();
    await settle();

    expect(texts(view.items)).toEqual(["abc"]);
    expect(loads()).toBe(3);
    expect(view.errors).toEqual([]);
  });

  it("asks again when a gap opens during a reload that then fails", async () => {
    say("a");
    const { view } = follow();
    await settle();

    host.fail("chats.get", { code: "internal", message: "chats.get failed" });
    host.hold();
    host.ready();
    await settle();
    host.store(chatId, "message_delta", { messageId: "m1", text: "b" });
    say("c");
    host.release();
    await settle();

    // One fresh request, and no more after it fails too.
    expect(loads()).toBe(3);
    expect(view.errors).toHaveLength(2);
  });

  it("stops reloading and reports a gap the host cannot fill", async () => {
    say("a");
    say("b");
    host.events.splice(0, 1);

    const { view } = follow();
    await settle();

    expect(loads()).toBe(1);
    expect(view.items).toEqual([]);
    expect(view.errors).toHaveLength(1);
  });

  it("loads the segments again for the first event of a new one", async () => {
    const { view } = follow();
    await settle();

    say("a");
    await settle();

    expect(view.items).toMatchObject([{ provider: "claude" }]);
    expect(loads()).toBe(2);
  });

  it("reloads after a host restart", async () => {
    say("a");
    host.hold();
    const { view } = follow();
    await settle();

    host.stop();
    host.store(chatId, "turn_interrupted", { reason: "the app closed" });
    // Ready before the rejected load has been handled.
    host.ready();
    await settle();

    expect(view.items).toMatchObject([{ text: "a" }, { kind: "interruption" }]);
    expect(view.errors).toHaveLength(1);
    expect(loads()).toBe(2);
  });

  it("ignores other chats, and everything once stopped", async () => {
    const { view, stop } = follow();
    await settle();
    host.emit(host.addChat().id, "user_message", { text: "elsewhere" });
    expect(view.items).toEqual([]);

    stop();
    const changed = vi.spyOn(host, "send");
    say("a");
    host.ready();

    expect(view.items).toEqual([]);
    expect(changed).not.toHaveBeenCalled();
  });
});

describe("mergeEvents", () => {
  it("orders by number, keeps one of each and counts the unbroken run", () => {
    const one = host.store(chatId, "user_message", { text: "1" });
    const two = host.store(chatId, "user_message", { text: "2" });
    host.store(chatId, "user_message", { text: "3" });
    const four = host.store(chatId, "user_message", { text: "4" });

    expect(mergeEvents([four, two], [one, two])).toEqual({
      events: [one, two, four],
      unbroken: 2,
    });
  });
});
