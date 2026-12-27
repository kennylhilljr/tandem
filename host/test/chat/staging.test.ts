import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalRequest } from "../../src/adapters/events.js";
import { Store } from "../../src/store/store.js";
import type { ChatChanges } from "../../src/store/types.js";
import { createGate, FakeAdapter, type Gate } from "../fakes/fake-adapter.js";
import { makeFolder, reaches, say, startHost, type Running } from "../host/harness.js";

const request: ApprovalRequest = { requestId: "r1", kind: "command", command: "ls", cwd: "/work" };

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
  const chat = await running.call("chats.create", { projectId: project.id, provider: "claude" });
  chatId = chat.id;
});

afterEach(async () => {
  await Promise.all(started.map(({ host }) => host.close()));
  folder.remove();
  vi.restoreAllMocks();
});

const detail = () => running.call("chats.get", { chatId });
const send = (text = "hello") => running.call("chats.send", { chatId, text });
const stage = (whenRunning?: "after_turn" | "stop_now") =>
  running.call("chats.stageMove", {
    chatId,
    provider: "codex",
    ...(whenRunning === undefined ? {} : { whenRunning }),
  });
const cancel = () => running.call("chats.cancelMove", { chatId });
const ops = () => running.fakes.claude.calls.map((call) => call.op);

// Sends a message whose turn stays open until the gate does.
async function runTurn(): Promise<Gate> {
  const gate = createGate();
  running.fakes.claude.script({ steps: [{ wait: gate }, say("done")] });
  await send();
  await gate.reached;
  return gate;
}

async function awaitApproval(): Promise<void> {
  running.fakes.claude.script({ steps: [{ approval: request }, say("never")] });
  await send();
  await vi.waitFor(async () => {
    expect(await running.call("approvals.pending", { chatId })).toHaveLength(1);
  });
}

// Writes what only a move, or a cut off turn, would leave in the store.
function changeStored(changes: ChatChanges): void {
  const store = new Store(join(folder.data, "tandem.db"), { redact: (text) => text });
  store.updateChat(chatId, changes);
  store.close();
}

describe("staging a move in a chat with no turn", () => {
  it("TDM-TOG-003: staging then cancelling leaves events and segments identical", async () => {
    await send();
    const before = await reaches(running, chatId, "idle");
    const pushed = running.pushes().length;

    const staged = await stage();
    expect(staged).toMatchObject({ currentProvider: "claude", stagedProvider: "codex" });
    expect(running.pushes().slice(pushed)).toMatchObject([
      { type: "chat_changed", chat: { stagedProvider: "codex" } },
    ]);
    expect((await detail()).events).toEqual(before.events);
    expect((await detail()).segments).toEqual(before.segments);

    expect(await cancel()).toMatchObject({ stagedProvider: null });
    const after = await detail();
    expect(after.events).toEqual(before.events);
    expect(after.segments).toEqual(before.segments);
    expect(running.fakes.codex.calls).toEqual([]);
  });

  it("TDM-TOG-003: staging the current provider cancels, and cancelling nothing is harmless", async () => {
    const untouched = (await detail()).chat;
    expect(await cancel()).toEqual(untouched);

    await stage();
    const back = await running.call("chats.stageMove", { chatId, provider: "claude" });

    expect(back.stagedProvider).toBeNull();
    expect(await cancel()).toEqual(back);
  });

  it("stages on an interrupted chat", async () => {
    await runTurn();
    await running.host.close();
    running = start();
    // A host that stopped cleanly leaves the chat idle, so make the next one find it cut off.
    changeStored({ status: "interrupted" });

    expect(await stage()).toMatchObject({ status: "interrupted", stagedProvider: "codex" });
  });

  it("keeps a staged move across a host restart, and makes it on the next send", async () => {
    await stage();
    await running.host.close();
    running = start();

    expect((await detail()).chat.stagedProvider).toBe("codex");
    await send("go");
    const moved = await reaches(running, chatId, "idle");
    expect(moved.chat).toMatchObject({ currentProvider: "codex", stagedProvider: null });
  });

  it("refuses to stage or cancel while the chat is moving", async () => {
    changeStored({ status: "moving", stagedProvider: "codex" });

    for (const error of [
      await running.refused("chats.stageMove", { chatId, provider: "codex" }),
      await running.refused("chats.cancelMove", { chatId }),
    ]) {
      expect(error).toMatchObject({ reason: "turn_running" });
    }
    expect((await detail()).chat.stagedProvider).toBe("codex");
  });

  it("TDM-TOG-003: staging the current provider cancels even when it has no adapter", async () => {
    await stage();
    await running.host.close();
    running = start({
      adapters: () => ({
        adapters: new Map([["codex", new FakeAdapter("codex")]]),
        shared: { mcpServers: [] },
      }),
    });

    expect(
      await running.call("chats.stageMove", { chatId, provider: "claude" }),
    ).toMatchObject({ stagedProvider: null });
  });

  it("answers not_found for an unknown chat", async () => {
    for (const error of [
      await running.refused("chats.stageMove", { chatId: "nope", provider: "codex" }),
      await running.refused("chats.cancelMove", { chatId: "nope" }),
    ]) {
      expect(error).toMatchObject({ reason: "not_found" });
    }
  });
});

describe("staging a move while a turn runs", () => {
  it("TDM-MOVE-004: asks for a choice and changes nothing without one", async () => {
    const gate = await runTurn();
    const before = await detail();

    expect(await running.refused("chats.stageMove", { chatId, provider: "codex" })).toMatchObject({
      code: "failed",
      reason: "choice_required",
    });

    expect(await detail()).toEqual(before);
    expect(ops()).toEqual(["start"]);
    gate.open();
  });

  it("TDM-MOVE-004: asks for a choice while an approval is pending", async () => {
    await awaitApproval();

    expect(await running.refused("chats.stageMove", { chatId, provider: "codex" })).toMatchObject({
      reason: "choice_required",
    });

    expect((await detail()).chat).toMatchObject({
      status: "awaiting_approval",
      stagedProvider: null,
    });
    expect(await running.call("approvals.pending", { chatId })).toHaveLength(1);
  });

  it("TDM-MOVE-004: after_turn stages the move and lets the turn finish", async () => {
    const gate = await runTurn();

    expect(await stage("after_turn")).toMatchObject({
      status: "running",
      stagedProvider: "codex",
    });
    gate.open();
    const after = await reaches(running, chatId, "idle");

    expect(after.chat.stagedProvider).toBe("codex");
    expect(after.events.at(-1)).toMatchObject({ body: { status: "completed" } });
    expect(after.segments).toHaveLength(1);
    expect(ops()).toEqual(["start"]);
    expect(running.fakes.codex.calls).toEqual([]);
  });

  it("TDM-MOVE-004: stop_now cancels the pending approval, stops the turn, then stages", async () => {
    await awaitApproval();

    expect(await stage("stop_now")).toMatchObject({ status: "idle", stagedProvider: "codex" });

    expect(await running.call("approvals.pending", { chatId })).toEqual([]);
    const { events, segments } = await detail();
    expect(events.map((event) => event.type)).toEqual([
      "user_message",
      "approval_requested",
      "approval_resolved",
      "turn_done",
    ]);
    expect(events.at(-2)).toMatchObject({ body: { decision: "cancel" } });
    expect(events.at(-1)).toMatchObject({ body: { status: "interrupted" } });
    expect(segments).toHaveLength(1);
  });

  it("TDM-MOVE-004: stop_now stages nothing when the turn cannot be stopped", async () => {
    const gate = await runTurn();
    running.fakes.claude.interrupt = async () => {
      throw new Error("refused");
    };

    expect(
      await running.refused("chats.stageMove", {
        chatId,
        provider: "codex",
        whenRunning: "stop_now",
      }),
    ).toMatchObject({ code: "internal" });

    expect((await detail()).chat).toMatchObject({ status: "running", stagedProvider: null });
    gate.open();
  });

  it("stages normally when the turn finishes while the stop is being made", async () => {
    const gate = await runTurn();
    // The stop reaches the provider only after the turn has ended by itself.
    const finished = createGate();
    const interrupt = running.fakes.claude.interrupt.bind(running.fakes.claude);
    running.fakes.claude.interrupt = async (ref) => {
      gate.open();
      await finished.opened;
      await interrupt(ref);
      throw new Error("there is no turn to stop");
    };
    const staging = stage("stop_now");
    await vi.waitFor(async () => {
      expect((await detail()).events.at(-1)).toMatchObject({ type: "turn_done" });
    });
    finished.open();

    expect(await staging).toMatchObject({ status: "idle", stagedProvider: "codex" });
    expect((await detail()).events.map((event) => event.type)).not.toContain("error");
  });

  it("stages normally when the turn finished before the request was handled", async () => {
    const gate = await runTurn();
    gate.open();
    await reaches(running, chatId, "idle");

    expect(await stage()).toMatchObject({ stagedProvider: "codex" });
  });

  it("holds stage, cancel, send and a second interrupt until an interrupt has ended", async () => {
    await runTurn();
    const stopping = createGate();
    const interrupt = running.fakes.claude.interrupt.bind(running.fakes.claude);
    running.fakes.claude.interrupt = async (ref) => {
      await stopping.opened;
      await interrupt(ref);
    };
    const settled: string[] = [];
    const note = (name: string) => () => settled.push(name);
    const first = running.call("chats.interrupt", { chatId }).then(note("interrupt"));
    const staged = stage("after_turn").then(note("stage"));
    const cancelled = cancel().then(note("cancel"));
    const second = running.call("chats.interrupt", { chatId }).then(note("interrupt again"));

    const sent = send("more").then(note("send"));
    // Answered after the requests above have been read.
    await detail();
    expect(settled).toEqual([]);
    expect(ops()).toEqual(["start"]);
    stopping.open();
    await Promise.all([first, staged, cancelled, second, sent]);

    expect(settled).toEqual(["interrupt", "stage", "cancel", "interrupt again", "send"]);
    const { events } = await reaches(running, chatId, "idle");
    expect(events.map((event) => event.type)).toEqual([
      "user_message",
      "turn_done",
      "user_message",
      "turn_done",
    ]);
    expect(ops()).toEqual(["start", "interrupt", "send"]);
  });

  it("holds a send and a cancel until a stop has ended, without blocking approvals", async () => {
    const gate = createGate();
    running.fakes.claude.script({ steps: [{ approval: request }, { wait: gate }] });
    await send();
    const [pending] = await vi.waitFor(async () => {
      const found = await running.call("approvals.pending", { chatId });
      expect(found).toHaveLength(1);
      return found;
    });
    // Staging and answering both work during the turn.
    await stage("after_turn");
    await running.call("approvals.answer", { approvalId: pending?.id ?? "", decision: "allow" });
    await gate.reached;

    const stopping = createGate();
    const interrupt = running.fakes.claude.interrupt.bind(running.fakes.claude);
    running.fakes.claude.interrupt = async (ref) => {
      await stopping.opened;
      await interrupt(ref);
    };
    const settled: string[] = [];
    const staged = stage("stop_now").then(() => settled.push("stage"));
    const cancelled = cancel().then(() => settled.push("cancel"));
    const sent = send("again").then(() => settled.push("send"));
    // Answered at once, and after the three requests above have been read.
    await detail();
    expect(settled).toEqual([]);
    stopping.open();
    await Promise.all([staged, cancelled, sent]);

    expect(settled).toEqual(["stage", "cancel", "send"]);
    await reaches(running, chatId, "idle");
  });
});
