// The whole unified chat, driven only through the protocol, with fake adapters, a fake Keychain,
// a temporary repository and a temporary data folder. Proves TDM-CHAT-001, TDM-TOG-001,
// TDM-TOG-003 and TDM-MOVE-001 to TDM-MOVE-004 together, across a host restart.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Provider } from "../../src/adapters/contract.js";
import type { ChatDetail, ChatEvent, HandoffPacket } from "../../src/protocol/types.js";
import { createGate, type Call } from "../fakes/fake-adapter.js";
import { FakeKeychain } from "../fakes/fake-keychain.js";
import { makeFolder, reaches, say, startHost, type Running } from "../host/harness.js";

// Fails the test if anything reaches the real Claude.
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: () => {
    throw new Error("the real provider must not be used");
  },
}));

const KEY = "sk-e2e-marker-key";

let folder: ReturnType<typeof makeFolder>;
let keychain: FakeKeychain;
let started: Running[];

function start(): Running {
  const running = startHost(folder.data, { keychain });
  started.push(running);
  return running;
}

beforeEach(() => {
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  folder = makeFolder();
  keychain = new FakeKeychain();
  keychain.entries.set("claude", KEY);
  started = [];
});

afterEach(async () => {
  await Promise.all(started.map(({ host }) => host.close()));
  folder.remove();
  vi.restoreAllMocks();
});

type TurnCall = Extract<Call, { op: "start" | "send" }>;

function lastTurn(running: Running, provider: Provider): TurnCall {
  const call = running.fakes[provider].calls.findLast(
    (item): item is TurnCall => item.op === "start" || item.op === "send",
  );
  if (!call) throw new Error(`${provider} took no turn`);
  return call;
}

const load = (running: Running, chatId: string) => running.call("chats.get", { chatId });

// Sends a message, has the provider answer, and waits for the turn to end.
async function turn(running: Running, chatId: string, text: string, answer: string) {
  const { chat } = await load(running, chatId);
  running.fakes[chat.stagedProvider ?? chat.currentProvider].script({ steps: [say(answer)] });
  await running.call("chats.send", { chatId, text });
  return reaches(running, chatId, "idle");
}

// Everything the earlier load held is still there, byte for byte (TDM-MOVE-001).
function expectKept(before: ChatDetail, after: ChatDetail): ChatEvent[] {
  expect(after.events.slice(0, before.events.length)).toEqual(before.events);
  return after.events.slice(before.events.length);
}

// Every event names a segment of the chat, and every segment names its first and last events.
function expectSound({ chat, segments, events }: ChatDetail) {
  expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
  expect(segments.map((segment) => segment.position)).toEqual(segments.map((_, i) => i + 1));
  expect(segments.at(-1)?.provider).toBe(chat.currentProvider);
  const inOrder = segments.flatMap((segment) => {
    const own = events.filter((event) => event.segmentId === segment.id);
    expect(own[0]?.id).toBe(segment.startEventId);
    // The last segment is still open.
    expect(segment.endEventId).toBe(segment === segments.at(-1) ? null : own.at(-1)?.id);
    return own;
  });
  expect(inOrder).toEqual(events);
}

// The divider that starts the newest segment, and its packet (TDM-MOVE-002).
async function expectMove(
  running: Running,
  detail: ChatDetail,
  added: ChatEvent[],
  from: Provider,
  to: Provider,
): Promise<HandoffPacket & { packet: { kind: string } }> {
  const [previous, segment] = detail.segments.slice(-2);
  const packet = await running.call("packets.get", {
    chatId: detail.chat.id,
    toSegmentId: segment?.id ?? "",
  });
  expect(packet).toMatchObject({ fromSegmentId: previous?.id, toSegmentId: segment?.id });
  expect(added[0]).toMatchObject({
    type: "provider_moved",
    segmentId: segment?.id,
    body: { from, to, packetId: packet?.id, movedBy: "user" },
  });
  expect(added[1]?.type).toBe("user_message");
  expect(added.filter((event) => event.type === "provider_moved")).toHaveLength(1);
  expect(detail.chat).toMatchObject({ currentProvider: to, stagedProvider: null });
  expectSound(detail);
  return packet as HandoffPacket & { packet: { kind: string } };
}

describe("unified chat end to end", () => {
  it("keeps one transcript through moves, flips during a turn and a restart", async () => {
    let running = start();
    const project = await running.call("projects.add", { repoPath: folder.repo });
    const create = (provider: Provider) =>
      running.call("chats.create", { projectId: project.id, provider });
    const { id: chatId } = await create("claude");
    const { id: otherId } = await create("codex");
    const first = await turn(running, chatId, "Use tabs, not spaces.", "Tabs it is.");
    const other = await turn(running, otherId, "A Codex question", "A Codex answer");

    expect(first.segments).toMatchObject([{ provider: "claude" }]);
    expect(other.segments).toMatchObject([{ provider: "codex" }]);
    expect(lastTurn(running, "claude")).toMatchObject({ op: "start", keySupplied: true });
    const claudeRef = first.segments[0]?.providerRef;
    expect(claudeRef).toEqual(expect.any(String));
    const listed = await running.call("chats.list", { projectId: project.id });
    expect(listed.map((chat) => chat.id).sort()).toEqual([chatId, otherId].sort());
    expectSound(first);
    expectSound(other);

    // Staging and cancelling writes nothing (TDM-TOG-003).
    const staged = await running.call("chats.stageMove", { chatId, provider: "codex" });
    expect(staged).toMatchObject({ currentProvider: "claude", stagedProvider: "codex" });
    await running.call("chats.cancelMove", { chatId });
    expect(await load(running, chatId)).toEqual(first);

    // Claude to Codex: a full handoff to a new conversation.
    await running.call("chats.stageMove", { chatId, provider: "codex" });
    const moved = await turn(running, chatId, "Carry on.", "Carrying on.");
    const handoff = await expectMove(
      running,
      moved,
      expectKept(first, moved),
      "claude",
      "codex",
    );
    expect(handoff.kind).toBe("handoff");
    expect(lastTurn(running, "codex")).toMatchObject({
      op: "start",
      message: "Carry on.",
      seed: expect.stringContaining("Use tabs, not spaces."),
    });
    const codexRef = moved.segments[1]?.providerRef;
    expect(codexRef).toEqual(expect.any(String));
    expect(codexRef).not.toBe(other.segments[0]?.providerRef);

    // Back to Claude: the earlier conversation with only what it missed (TDM-MOVE-003).
    await running.call("chats.stageMove", { chatId, provider: "claude" });
    const back = await turn(running, chatId, "And back.", "Welcome back.");
    const catchUp = await expectMove(running, back, expectKept(moved, back), "codex", "claude");
    expect(catchUp.kind).toBe("catch_up");
    expect(back.segments[2]?.providerRef).toBe(claudeRef);
    const claudeSend = lastTurn(running, "claude");
    expect(claudeSend).toMatchObject({ op: "send", ref: claudeRef });
    expect(claudeSend.seed).toContain("Carry on.");
    expect(claudeSend.seed).not.toContain("Use tabs, not spaces.");

    // Flip during a turn and move after it (TDM-MOVE-004).
    const gate = createGate();
    running.fakes.claude.script({ steps: [{ wait: gate }, say("Slow answer.")] });
    await running.call("chats.send", { chatId, text: "Take your time." });
    await gate.reached;
    expect(await running.refused("chats.stageMove", { chatId, provider: "codex" })).toMatchObject({
      reason: "choice_required",
    });
    await running.call("chats.stageMove", {
      chatId,
      provider: "codex",
      whenRunning: "after_turn",
    });
    expect((await load(running, chatId)).chat).toMatchObject({
      status: "running",
      currentProvider: "claude",
      stagedProvider: "codex",
    });
    gate.open();
    const after = await reaches(running, chatId, "idle");
    expect(expectKept(back, after).map((event) => event.type)).toEqual([
      "user_message",
      "message_done",
      "turn_done",
    ]);
    expect(after.events.at(-1)).toMatchObject({ body: { status: "completed" } });
    expect(after.segments).toHaveLength(3);
    expect(after.chat.stagedProvider).toBe("codex");

    const second = await turn(running, chatId, "Now on Codex.", "On Codex.");
    const toCodex = await expectMove(
      running,
      second,
      expectKept(after, second),
      "claude",
      "codex",
    );
    expect(toCodex.kind).toBe("catch_up");
    expect(second.segments[3]?.providerRef).toBe(codexRef);
    expect(lastTurn(running, "codex")).toMatchObject({
      op: "send",
      ref: codexRef,
      seed: expect.stringContaining("Take your time."),
    });

    // Flip during a turn that waits for an approval, and stop it now.
    const request = { requestId: "r1", kind: "command", command: "ls", cwd: "/work" } as const;
    running.fakes.codex.script({ steps: [{ approval: request }, say("Never said.")] });
    await running.call("chats.send", { chatId, text: "Run something." });
    await reaches(running, chatId, "awaiting_approval");
    await running.call("chats.stageMove", { chatId, provider: "claude", whenRunning: "stop_now" });
    const stopped = await reaches(running, chatId, "idle");
    const cut = expectKept(second, stopped);
    expect(cut.map((event) => event.type)).toEqual([
      "user_message",
      "approval_requested",
      "approval_resolved",
      "turn_done",
    ]);
    expect(cut[2]).toMatchObject({ body: { requestId: "r1", decision: "cancel" } });
    expect(cut[3]).toMatchObject({ body: { status: "interrupted" } });
    expect(await running.call("approvals.pending", { chatId })).toEqual([]);
    expect(stopped.chat.stagedProvider).toBe("claude");

    const last = await turn(running, chatId, "Claude again.", "Here.");
    const toClaude = await expectMove(
      running,
      last,
      expectKept(stopped, last),
      "codex",
      "claude",
    );
    expect(toClaude.kind).toBe("catch_up");
    expect(last.segments.map((segment) => segment.providerRef)).toEqual([
      claudeRef,
      codexRef,
      claudeRef,
      codexRef,
      claudeRef,
    ]);

    // Restart, then read the whole transcript again.
    const list = await running.call("chats.list", { projectId: project.id });
    const packets = [handoff, catchUp, toCodex, toClaude];
    await running.host.close();
    running = start();

    expect(await running.call("projects.list", {})).toMatchObject([{ id: project.id }]);
    expect(await running.call("chats.list", { projectId: project.id })).toEqual(list);
    const reread = await load(running, chatId);
    expect(reread).toEqual(last);
    expectSound(reread);
    // The other chat was never touched.
    expect(await load(running, otherId)).toEqual(other);
    for (const packet of packets) {
      const params = { chatId, toSegmentId: packet.toSegmentId };
      expect(await running.call("packets.get", params)).toEqual(packet);
    }
    expect(JSON.stringify([reread, packets])).not.toContain(KEY);

    // The stored reference still reaches the conversation.
    const resumed = await turn(running, chatId, "Still there?", "Still here.");
    expect(lastTurn(running, "claude")).toMatchObject({ op: "send", ref: claudeRef });
    expectKept(reread, resumed);
    expect(resumed.segments).toHaveLength(5);
  });
});
