import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ApprovalDecision, SharedContext, TurnInput } from "../../src/adapters/contract.js";
import type { AgentEvent } from "../../src/adapters/events.js";
import { createGate, FakeAdapter, type Step } from "../fakes/fake-adapter.js";

const shared: SharedContext = { mcpServers: [] };

function turn(overrides: Partial<TurnInput> = {}): TurnInput {
  return { cwd: "/work", message: "hello", shared, onApproval: async () => "allow", ...overrides };
}

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const seen: AgentEvent[] = [];
  for await (const event of events) seen.push(event);
  return seen;
}

const types = (events: AgentEvent[]) => events.map((event) => event.type);
const command = { kind: "command", requestId: "a1", command: "npm test", cwd: "/work" } as const;

describe("events", () => {
  it("is a union of exactly the eight types in parent section 6.2", () => {
    // The type check fails if a type is added to or removed from the union.
    const all: Record<AgentEvent["type"], true> = {
      message_delta: true,
      message_done: true,
      tool_started: true,
      tool_finished: true,
      file_changed: true,
      approval_requested: true,
      turn_done: true,
      error: true,
    };

    expect(Object.keys(all)).toHaveLength(8);
  });
});

describe("fake adapter", () => {
  it("replays a scripted sequence and ends after turn_done", async () => {
    const fake = new FakeAdapter("codex");
    fake.script({
      steps: [
        { emit: { type: "message_delta", body: { messageId: "m1", text: "Hi" } } },
        { emit: { type: "message_done", body: { messageId: "m1", text: "Hi" } } },
        { emit: { type: "tool_started", body: { toolId: "t1", name: "shell", input: {} } } },
        { emit: { type: "tool_finished", body: { toolId: "t1", status: "ok" } } },
        { emit: { type: "file_changed", body: { path: "a.ts", change: "modified" } } },
        { emit: { type: "turn_done", body: { status: "completed" } } },
        { emit: { type: "message_delta", body: { messageId: "m2", text: "late" } } },
      ],
    });

    const { ref, events } = await fake.start(turn());

    expect(typeof ref).toBe("string");
    expect(types(await collect(events))).toEqual([
      "message_delta",
      "message_done",
      "tool_started",
      "tool_finished",
      "file_changed",
      "turn_done",
    ]);
  });

  it("completes a turn when the script has no terminal event", async () => {
    const fake = new FakeAdapter("claude");

    const { events } = await fake.start(turn());

    expect(await collect(events)).toMatchObject([
      { type: "turn_done", body: { status: "completed" } },
    ]);
  });

  it("echoes the supplied text in raw payloads", async () => {
    const fake = new FakeAdapter("claude");

    const { events } = await fake.start(turn({ message: "do it", seed: "packet" }));

    expect((await collect(events))[0]?.raw).toMatchObject({ message: "do it", seed: "packet" });
  });

  // TDM-CTX-001
  it("records every call, with seeds, references and the shared context", async () => {
    const claude = new FakeAdapter("claude");
    const codex = new FakeAdapter("codex");

    const first = await claude.start(turn({ seed: "packet" }));
    await collect(first.events);
    const second = await claude.send(first.ref, turn({ message: "again" }));
    await collect(second.events);
    await claude.interrupt(first.ref);
    await claude.resume(first.ref);
    const branch = await claude.fork(first.ref);
    await claude.summarize({ cwd: "/work", text: "long chat" });
    await claude.close();
    await codex.start(turn());

    expect(second.ref).toBe(first.ref);
    expect(branch).not.toBe(first.ref);
    expect(claude.calls).toMatchObject([
      { op: "start", ref: first.ref, cwd: "/work", message: "hello", seed: "packet" },
      { op: "send", ref: first.ref, message: "again" },
      { op: "interrupt", ref: first.ref },
      { op: "resume", ref: first.ref },
      { op: "fork", ref: first.ref },
      { op: "summarize", cwd: "/work", text: "long chat" },
      { op: "close" },
    ]);
    for (const call of [claude.calls[0], claude.calls[1], codex.calls[0]]) {
      expect(call).toHaveProperty("shared", shared);
    }
  });

  it.each<ApprovalDecision>(["allow", "deny"])("reports a %s approval and goes on", async (decision) => {
    const fake = new FakeAdapter("codex");
    fake.script({
      steps: [
        { approval: command },
        { emit: { type: "message_done", body: { messageId: "m1", text: "after" } } },
      ],
    });
    const asked: unknown[] = [];

    const { ref, events } = await fake.start(
      turn({ onApproval: async (request) => (asked.push(request), decision) }),
    );

    expect(types(await collect(events))).toEqual(["approval_requested", "message_done", "turn_done"]);
    expect(asked).toEqual([command]);
    expect(fake.calls).toContainEqual({ op: "approval", ref, request: command, decision });
  });

  it("interrupts the turn when an approval is cancelled", async () => {
    const fake = new FakeAdapter("codex");
    fake.script({
      steps: [
        { approval: command },
        { emit: { type: "message_done", body: { messageId: "m1", text: "never" } } },
      ],
    });

    const { events } = await fake.start(turn({ onApproval: async () => "cancel" }));

    expect(await collect(events)).toMatchObject([
      { type: "approval_requested" },
      { type: "turn_done", body: { status: "interrupted" } },
    ]);
  });

  it("ends an interrupted turn that is still waiting for an approval", async () => {
    const fake = new FakeAdapter("claude");
    fake.script({ steps: [{ approval: command }] });
    const asked = createGate();

    const { ref, events } = await fake.start(
      turn({ onApproval: () => (asked.open(), new Promise<ApprovalDecision>(() => {})) }),
    );
    await asked.opened;
    await fake.interrupt(ref);

    expect(await collect(events)).toMatchObject([
      { type: "approval_requested" },
      { type: "turn_done", body: { status: "interrupted" } },
    ]);
  });

  it("ends with an error event when the approval handler fails", async () => {
    const fake = new FakeAdapter("claude");
    fake.script({ steps: [{ approval: command }] });

    const { events } = await fake.start(
      turn({
        onApproval: async () => {
          throw new Error("gate broke");
        },
      }),
    );

    expect(await collect(events)).toMatchObject([
      { type: "approval_requested" },
      { type: "error", body: { message: "gate broke" } },
    ]);
  });

  it("rejects when scripted to fail before acceptance", async () => {
    const fake = new FakeAdapter("codex");
    fake.script({ reject: "not signed in" });

    await expect(fake.start(turn({ seed: "packet" }))).rejects.toThrow("not signed in");
    expect(fake.calls).toMatchObject([{ op: "start", seed: "packet" }]);
    expect(fake.calls[0]).not.toHaveProperty("ref");
  });

  it("ends the stream after an error in the middle of a turn", async () => {
    const fake = new FakeAdapter("claude");
    fake.script({
      steps: [
        { emit: { type: "message_delta", body: { messageId: "m1", text: "par" } } },
        { emit: { type: "error", body: { message: "lost connection" } } },
        { emit: { type: "turn_done", body: { status: "completed" } } },
      ],
    });

    const { events } = await fake.start(turn());

    expect(types(await collect(events))).toEqual(["message_delta", "error"]);
  });

  it("holds a slow turn until the test opens its gate", async () => {
    const fake = new FakeAdapter("claude");
    const gate = createGate();
    fake.script({
      steps: [
        { wait: gate },
        { emit: { type: "message_done", body: { messageId: "m1", text: "done" } } },
      ],
    });

    const { ref, events } = await fake.start(turn());
    await gate.reached;

    expect(fake.isRunning(ref)).toBe(true);
    await expect(fake.send(ref, turn())).rejects.toThrow("already running");
    gate.open();
    expect(types(await collect(events))).toEqual(["message_done", "turn_done"]);
    expect(fake.isRunning(ref)).toBe(false);
  });

  it.each(["interrupt", "close"] as const)("ends a slow turn on %s", async (how) => {
    const fake = new FakeAdapter("codex");
    const gate = createGate();
    fake.script({
      steps: [
        { wait: gate },
        { emit: { type: "message_done", body: { messageId: "m1", text: "never" } } },
      ],
    });

    const { ref, events } = await fake.start(turn());
    await gate.reached;
    await (how === "close" ? fake.close() : fake.interrupt(ref));
    gate.open();

    expect(await collect(events)).toMatchObject([
      { type: "turn_done", body: { status: "interrupted" } },
    ]);
  });

  it("refuses work after close", async () => {
    const fake = new FakeAdapter("claude");
    await fake.close();

    await expect(fake.start(turn())).rejects.toThrow("closed");
    await expect(fake.resume("r")).rejects.toThrow("closed");
    await expect(fake.fork("r")).rejects.toThrow("closed");
    await expect(fake.summarize({ cwd: "/work", text: "t" })).rejects.toThrow("closed");
  });

  it("summarizes without touching any chat", async () => {
    const fake = new FakeAdapter("claude");
    const gate = createGate();
    fake.script({ steps: [{ wait: gate }] });
    const running = await fake.start(turn());

    await expect(fake.summarize({ cwd: "/work", text: "long chat" })).resolves.toBe(
      "summary: long chat",
    );
    expect(fake.isRunning(running.ref)).toBe(true);
    gate.open();
    expect(types(await collect(running.events))).toEqual(["turn_done"]);
  });

  it("gives a fork of a resumed conversation a new ref", async () => {
    const earlier = await new FakeAdapter("claude").start(turn());
    const restarted = new FakeAdapter("claude");

    await restarted.resume(earlier.ref);

    expect(await restarted.fork(earlier.ref)).not.toBe(earlier.ref);
  });

  it("keeps a resumed turn reachable when another chat starts", async () => {
    const earlier = await new FakeAdapter("claude").start(turn());
    const restarted = new FakeAdapter("claude");
    const gate = createGate();
    restarted.script({ steps: [{ wait: gate }] });
    const resumed = await restarted.send(earlier.ref, turn());
    await gate.reached;

    const other = await restarted.start(turn());
    await collect(other.events);

    expect(other.ref).not.toBe(resumed.ref);
    expect(restarted.isRunning(resumed.ref)).toBe(true);
    await restarted.interrupt(resumed.ref);
    expect(await collect(resumed.events)).toMatchObject([
      { type: "turn_done", body: { status: "interrupted" } },
    ]);
  });

  it("records a start and a send whose key lookup fails", async () => {
    const fake = new FakeAdapter("claude", {
      keySupplier: async () => {
        throw new Error("key unavailable");
      },
    });

    await expect(fake.start(turn({ seed: "packet" }))).rejects.toThrow("key unavailable");
    await expect(fake.send("r", turn({ seed: "catch-up" }))).rejects.toThrow("key unavailable");

    expect(fake.calls).toMatchObject([
      { op: "start", seed: "packet", keySupplied: false },
      { op: "send", ref: "r", seed: "catch-up", keySupplied: false },
    ]);
    expect(fake.calls[0]).not.toHaveProperty("ref");
  });

  it("scripts an approval only through the step that asks the handler", () => {
    // The type check fails if emit accepts this event, because it would skip onApproval.
    // @ts-expect-error approval_requested must be scripted with an approval step
    const step: Step = { emit: { type: "approval_requested", body: command } };

    expect(step).toBeDefined();
  });

  it("asks the key supplier and never records the key", async () => {
    const fake = new FakeAdapter("claude", { keySupplier: async () => "test-key-value" });

    const { events } = await fake.start(turn());

    expect(fake.calls).toMatchObject([{ op: "start", keySupplied: true }]);
    expect(JSON.stringify([fake.calls, await collect(events)])).not.toContain("test-key-value");
  });
});

describe("pinned versions", () => {
  it("records the Claude SDK version that the host depends on", () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
    const { dependencies } = JSON.parse(read("../../package.json")) as {
      dependencies: Record<string, string>;
    };

    expect(read("../../src/adapters/VERSIONS.md")).toContain(
      dependencies["@anthropic-ai/claude-agent-sdk"],
    );
  });
});
