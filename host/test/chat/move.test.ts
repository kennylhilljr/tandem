import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Provider, Turn, TurnInput } from "../../src/adapters/contract.js";
import type { ApprovalRequest } from "../../src/adapters/events.js";
import { renderPacket, type Packet } from "../../src/chat/packet.js";
import { WorktreeManager } from "../../src/worktrees/manager.js";
import { createGate, FakeAdapter, type Call } from "../fakes/fake-adapter.js";
import { makeFolder, reaches, say, startHost, type Running } from "../host/harness.js";

const request: ApprovalRequest = { requestId: "r1", kind: "command", command: "ls", cwd: "/work" };
const DECISION = "We decided to keep the store in SQLite.";

let folder: ReturnType<typeof makeFolder>;
let started: Running[];
let running: Running;
let chatId: string;

function start(options: Parameters<typeof startHost>[1] = {}): Running {
  const next = startHost(folder.data, options);
  started.push(next);
  return next;
}

beforeEach(async () => {
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  folder = makeFolder();
  started = [];
  running = start();
  const project = await running.call("projects.add", { repoPath: folder.repo });
  chatId = (await running.call("chats.create", { projectId: project.id, provider: "claude" })).id;
});

afterEach(async () => {
  await Promise.all(started.map(({ host }) => host.close()));
  folder.remove();
  vi.restoreAllMocks();
});

const detail = () => running.call("chats.get", { chatId });
const idle = () => reaches(running, chatId, "idle");
const send = (text: string) => running.call("chats.send", { chatId, text });
const refusedSend = (text: string) => running.refused("chats.send", { chatId, text });
const stage = (provider: Provider) => running.call("chats.stageMove", { chatId, provider });
const packetFor = (toSegmentId: string) =>
  running.call("packets.get", { chatId, toSegmentId });

async function turn(text: string, answer = "ok") {
  const chat = (await detail()).chat;
  running.fakes[chat.stagedProvider ?? chat.currentProvider].script({ steps: [say(answer)] });
  await send(text);
  return idle();
}

async function move(provider: Provider, text: string) {
  await stage(provider);
  return turn(text);
}

type Sent = Extract<Call, { op: "start" | "send" }>;
const turns = (adapter: FakeAdapter): Sent[] =>
  adapter.calls.filter((call): call is Sent => call.op === "start" || call.op === "send");

function database<T>(work: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(folder.data, "tandem.db"));
  try {
    return work(db);
  } finally {
    db.close();
  }
}

// The stored rows themselves, so that a changed byte in any column shows.
const eventRows = () => database((db) => db.prepare("SELECT * FROM event ORDER BY id").all());

// Asserts that the move did not happen and is still staged.
async function expectNotMoved(message: RegExp) {
  const { chat, events, segments } = await idle();
  expect(chat).toMatchObject({ currentProvider: "claude", stagedProvider: "codex" });
  expect(segments).toMatchObject([{ provider: "claude", endEventId: null }]);
  expect(events.map((event) => event.type)).toEqual([
    "user_message",
    "message_done",
    "turn_done",
    "error",
  ]);
  expect(events.at(-1)).toMatchObject({
    segmentId: segments[0]?.id,
    body: { message: expect.stringMatching(message) },
  });
  expect(database((db) => db.prepare("SELECT * FROM handoff_packet").all())).toEqual([]);
}

describe("moving on the next send", () => {
  it("TDM-MOVE-001: earlier event rows are byte-identical and one divider is written", async () => {
    await turn(DECISION);
    const before = eventRows();

    const after = await move("codex", "carry on");

    expect(eventRows().slice(0, before.length)).toEqual(before);
    const dividers = after.events.filter((event) => event.type === "provider_moved");
    expect(dividers).toHaveLength(1);
    const [old, next] = after.segments;
    const [packet] = [await packetFor(next?.id ?? "")];
    expect(dividers[0]).toMatchObject({
      segmentId: next?.id,
      body: { from: "claude", to: "codex", packetId: packet?.id, movedBy: "user" },
      time: expect.any(Number),
    });
    expect(packet).toMatchObject({ fromSegmentId: old?.id, kind: "handoff" });
    expect(old).toMatchObject({ endEventId: after.events[2]?.id });
    expect(next).toMatchObject({ provider: "codex", providerRef: "codex-ref-1" });
    expect(after.events.slice(3).map((event) => event.type)).toEqual([
      "provider_moved",
      "user_message",
      "message_done",
      "turn_done",
    ]);
    expect(after.chat).toMatchObject({ currentProvider: "codex", stagedProvider: null });
  });

  it("TDM-MOVE-002: the seed matches the stored packet and holds an earlier decision", async () => {
    await turn(DECISION);

    const after = await move("codex", "carry on");

    const [sent] = turns(running.fakes.codex);
    expect(sent).toMatchObject({ op: "start", message: "carry on" });
    const stored = await packetFor(after.segments[1]?.id ?? "");
    expect(sent?.seed).toBe(renderPacket(stored?.packet as Packet));
    expect(sent?.seed).toContain(DECISION);
    expect(sent?.seed).not.toContain("carry on");
  });

  it("TDM-MOVE-002: the outgoing provider summarizes a long history", async () => {
    await turn(DECISION);
    for (let i = 0; i < 6; i += 1) await turn(`step ${i}`);

    await move("codex", "carry on");

    const summaries = running.fakes.claude.calls.filter((call) => call.op === "summarize");
    expect(summaries).toMatchObject([{ text: expect.stringContaining(DECISION) }]);
    expect(running.fakes.codex.calls.filter((call) => call.op === "summarize")).toEqual([]);
    expect(turns(running.fakes.codex)[0]?.seed).toContain("## Summary of older turns");
  });

  it("TDM-MOVE-003: moving back reuses the reference and catches up on the gap", async () => {
    await turn(DECISION);
    await move("codex", "only codex heard this");

    const after = await move("claude", "back again");

    const sent = turns(running.fakes.claude).at(-1);
    expect(sent).toMatchObject({ op: "send", ref: "claude-ref-1", message: "back again" });
    expect(sent?.seed).toContain("only codex heard this");
    expect(sent?.seed).not.toContain(DECISION);
    expect(after.segments).toMatchObject([
      { provider: "claude", providerRef: "claude-ref-1" },
      { provider: "codex", providerRef: "codex-ref-1" },
      { provider: "claude", providerRef: "claude-ref-1" },
    ]);
    const stored = await packetFor(after.segments[2]?.id ?? "");
    expect(stored).toMatchObject({ kind: "catch_up" });
    expect(sent?.seed).toBe(renderPacket(stored?.packet as Packet));
  });

  it("moves a chat that no provider has worked in, with no divider", async () => {
    const after = await move("codex", "hello");

    expect(after.events.map((event) => event.type)).toEqual([
      "user_message",
      "message_done",
      "turn_done",
    ]);
    expect(after.chat).toMatchObject({ currentProvider: "codex", title: "hello" });
    expect(turns(running.fakes.codex)[0]).not.toHaveProperty("seed");
  });

  it("leaves the pushed chat with its title while the first turn runs", async () => {
    await stage("codex");
    const gate = createGate();
    // The send resolves at the first sign of work, and the turn then goes on.
    running.fakes.codex.script({ steps: [say("working"), { wait: gate }] });

    await send("hello");
    await gate.reached;

    const pushed = running.pushes().filter((push) => push.type === "chat_changed");
    expect(pushed.at(-1)).toMatchObject({ chat: { status: "running", title: "hello" } });
    gate.open();
    await idle();
  });

  it("passes approvals to the user only after the move is written", async () => {
    await turn(DECISION);
    await stage("codex");
    running.fakes.codex.script({ steps: [{ approval: request }] });

    await send("carry on");

    const [pending] = await vi.waitFor(async () => {
      const found = await running.call("approvals.pending", { chatId });
      expect(found).toHaveLength(1);
      return found;
    });
    const { chat, segments } = await detail();
    expect(chat).toMatchObject({ currentProvider: "codex", status: "awaiting_approval" });
    expect(pending).toMatchObject({ provider: "codex", segmentId: segments[1]?.id });
  });
});

describe("a move does not overlap a turn or an approval", () => {
  it("TDM-MOVE-004: a send during a turn or a pending approval moves nothing", async () => {
    running.fakes.claude.script({ steps: [{ approval: request }] });
    await send("hello");
    await reaches(running, chatId, "awaiting_approval");
    await running.call("chats.stageMove", {
      chatId,
      provider: "codex",
      whenRunning: "after_turn",
    });

    expect(await refusedSend("now")).toMatchObject({ reason: "turn_running" });

    expect(running.fakes.codex.calls).toEqual([]);
    expect((await detail()).segments).toHaveLength(1);
  });

  it("TDM-MOVE-004: nothing else starts while the chat is moving", async () => {
    await turn(DECISION);
    await stage("codex");
    const gate = createGate();
    const codex = running.fakes.codex;
    const accept = codex.start.bind(codex);
    codex.start = async (input: TurnInput): Promise<Turn> => {
      gate.arrive();
      await gate.opened;
      return accept(input);
    };
    const moving = send("carry on");
    await gate.reached;

    expect((await detail()).chat).toMatchObject({ status: "moving", currentProvider: "claude" });
    for (const error of [
      await refusedSend("again"),
      await running.refused("chats.stageMove", { chatId, provider: "codex" }),
      await running.refused("chats.cancelMove", { chatId }),
    ]) {
      expect(error).toMatchObject({ reason: "turn_running" });
    }
    gate.open();
    await moving;
    expect((await idle()).segments).toHaveLength(2);
  });

  it("gives the move up when interrupted before the provider is called", async () => {
    for (let i = 0; i < 7; i += 1) await turn(`step ${i}`);
    await stage("codex");
    const gate = createGate();
    running.fakes.claude.summarize = () => {
      gate.arrive();
      return new Promise<string>(() => {});
    };
    const moving = refusedSend("carry on");
    await gate.reached;

    await running.call("chats.interrupt", { chatId });

    expect(await moving).toMatchObject({ reason: "provider_failed" });
    expect((await idle()).chat).toMatchObject({
      currentProvider: "claude",
      stagedProvider: "codex",
    });
    expect(running.fakes.codex.calls).toEqual([]);
  });
});

describe("a stopped move does no more work", () => {
  it("starts no summary or turn when stopped while the git state is read", async () => {
    for (let i = 0; i < 7; i += 1) await turn(`step ${i}`);
    await stage("codex");
    const gate = createGate();
    const read = WorktreeManager.prototype.gitState;
    let reading: Promise<unknown> | undefined;
    vi.spyOn(WorktreeManager.prototype, "gitState").mockImplementation(async function (
      this: WorktreeManager,
      ...args
    ) {
      gate.arrive();
      await gate.opened;
      const result = read.apply(this, args);
      reading = result;
      return result;
    });
    const moving = refusedSend("carry on");
    await gate.reached;

    await running.call("chats.interrupt", { chatId });
    await moving;
    gate.open();
    await vi.waitFor(() => expect(reading).toBeDefined());
    await reading;
    // Lets whatever the abandoned move would do next run.
    await new Promise((resolve) => setImmediate(resolve));

    expect(running.fakes.claude.calls.filter((call) => call.op === "summarize")).toEqual([]);
    expect(running.fakes.codex.calls).toEqual([]);
  });

  it("starts no further summary part once stopped", async () => {
    // Two older turns that together need two summarizer calls.
    for (let i = 0; i < 2; i += 1) await turn(`${i}`.repeat(60_000));
    for (let i = 0; i < 6; i += 1) await turn(`step ${i}`);
    await stage("codex");
    const gate = createGate();
    let parts = 0;
    let first: Promise<string> | undefined;
    running.fakes.claude.summarize = () => {
      parts += 1;
      gate.arrive();
      first = gate.opened.then(() => "short");
      return first;
    };
    const moving = refusedSend("carry on");
    await gate.reached;

    await running.call("chats.interrupt", { chatId });
    await moving;
    gate.open();
    await first;
    await new Promise((resolve) => setImmediate(resolve));

    expect(parts).toBe(1);
  });
});

describe("a move that does not happen", () => {
  it("keeps the provider and the staged move when the start fails, and can be retried", async () => {
    await turn(DECISION);
    await stage("codex");
    running.fakes.codex.script({ reject: "not signed in" });

    expect(await refusedSend("carry on")).toMatchObject({ reason: "provider_failed" });
    await expectNotMoved(/could not move: not signed in/);

    await send("carry on");
    expect((await idle()).chat).toMatchObject({ currentProvider: "codex", stagedProvider: null });
  });

  it("records the failure when the staged provider has no adapter", async () => {
    await turn(DECISION);
    await stage("codex");
    await running.host.close();
    running = start({
      adapters: () => ({
        adapters: new Map([["claude", new FakeAdapter("claude")]]),
        shared: { mcpServers: [] },
      }),
    });

    expect(await refusedSend("carry on")).toMatchObject({ reason: "provider_failed" });

    await expectNotMoved(/could not move: no adapter for codex/);
  });

  it("interrupts the new turn when the move cannot be written", async () => {
    await turn(DECISION);
    await stage("codex");
    database((db) =>
      db.exec(`CREATE TRIGGER no_packet BEFORE INSERT ON handoff_packet
        BEGIN SELECT RAISE(ABORT, 'disk trouble'); END`),
    );
    running.fakes.codex.script({ steps: [{ approval: request }] });

    expect(await refusedSend("carry on")).toMatchObject({ reason: "provider_failed" });

    await expectNotMoved(/disk trouble/);
    // The request is what showed the work, so it is also answered.
    expect(running.fakes.codex.calls.slice(-2)).toMatchObject([
      { op: "interrupt", ref: "codex-ref-1" },
      { op: "approval", ref: "codex-ref-1", decision: "cancel" },
    ]);
    expect(await running.call("approvals.pending", { chatId })).toEqual([]);
  });

  it("keeps the old provider when the app stops while moving", async () => {
    await turn(DECISION);
    await stage("codex");
    const gate = createGate();
    running.fakes.codex.start = async () => {
      gate.arrive();
      await gate.opened;
      throw new Error("gone");
    };
    const moving = refusedSend("carry on");
    await gate.reached;

    // A second host on the same folder finds what a crash at this point would leave.
    const { chat, events, segments } = await start().call("chats.get", { chatId });

    expect(chat).toMatchObject({
      status: "interrupted",
      currentProvider: "claude",
      stagedProvider: "codex",
    });
    expect(segments).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({
      type: "turn_interrupted",
      body: { reason: "the app closed during the move" },
    });
    expect(events.map((event) => event.type)).not.toContain("provider_moved");
    gate.open();
    await moving;
  });
});

// PRD-04: a provider that accepts the turn has not started until it does some work.
describe("a move waits for the incoming provider's first work", () => {
  const failed = { emit: { type: "error", body: { message: "not signed in" } } } as const;

  async function waiting() {
    await turn(DECISION);
    await stage("codex");
    const gate = createGate();
    running.fakes.codex.script({ steps: [{ wait: gate }] });
    const moving = running.refused("chats.send", { chatId, text: "carry on" });
    await gate.reached;
    return { gate, moving };
  }

  it("keeps the provider when the turn fails before any work, and can be retried", async () => {
    await turn(DECISION);
    await stage("codex");
    running.fakes.codex.script({ steps: [failed] });

    expect(await refusedSend("carry on")).toMatchObject({ reason: "provider_failed" });
    await expectNotMoved(/could not move: not signed in/);

    await send("carry on");
    expect((await idle()).chat).toMatchObject({ currentProvider: "codex", stagedProvider: null });
  });

  it("keeps the move when the turn fails after output", async () => {
    await turn(DECISION);
    await stage("codex");
    running.fakes.codex.script({ steps: [say("working"), failed] });

    await send("carry on");

    const { chat, events, segments } = await idle();
    expect(chat).toMatchObject({ currentProvider: "codex", stagedProvider: null });
    expect(segments).toMatchObject([{ provider: "claude" }, { provider: "codex" }]);
    expect(events.slice(3).map((event) => event.type)).toEqual([
      "provider_moved",
      "user_message",
      "message_done",
      "error",
    ]);
  });

  it("gives the move up when stopped before any work", async () => {
    const { moving } = await waiting();
    expect((await detail()).chat).toMatchObject({ status: "moving", currentProvider: "claude" });

    await running.call("chats.interrupt", { chatId });

    expect(await moving).toMatchObject({ reason: "provider_failed" });
    await expectNotMoved(/could not move: the move was stopped/);
    expect(running.fakes.codex.calls.at(-1)).toEqual({ op: "interrupt", ref: "codex-ref-1" });
  });

  it("goes on waiting, and shows why, when the provider refuses to stop", async () => {
    const { gate, moving } = await waiting();
    running.fakes.codex.interrupt = async () => {
      throw new Error("busy");
    };

    await running.refused("chats.interrupt", { chatId });

    const held = await detail();
    expect(held.chat).toMatchObject({ status: "moving", currentProvider: "claude" });
    expect(held.events.at(-1)).toMatchObject({ body: { message: "could not stop: busy" } });
    gate.open();
    expect(await moving).toBeUndefined();
    expect((await idle()).chat).toMatchObject({ currentProvider: "codex", stagedProvider: null });
  });

  it("lets an approval that is the first event of a moved turn be answered", async () => {
    await turn(DECISION);
    await stage("codex");
    running.fakes.codex.script({ steps: [{ approval: request }] });

    await send("carry on");
    const [pending] = await vi.waitFor(async () => {
      const found = await running.call("approvals.pending", { chatId });
      expect(found).toHaveLength(1);
      return found;
    });
    await running.call("approvals.answer", { approvalId: pending!.id, decision: "allow" });

    expect((await idle()).segments).toHaveLength(2);
    expect(running.fakes.codex.calls.at(-1)).toMatchObject({ op: "approval", decision: "allow" });
  });
});
