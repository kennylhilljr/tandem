// Handoff and catch-up packets (PRD-04).
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildPacket, renderPacket, type PacketInput } from "../../src/chat/packet.js";
import { AdapterSummarizer } from "../../src/chat/summarizer.js";
import type { EventRecord, StoredEventBodies, StoredEventType } from "../../src/store/types.js";
import { FakeAdapter } from "../fakes/fake-adapter.js";
import { FakeSummarizer } from "../fakes/fake-summarizer.js";

type Entry = {
  [T in StoredEventType]: { type: T; body: StoredEventBodies[T] };
}[StoredEventType];

const user = (text: string): Entry => ({ type: "user_message", body: { text } });
const agent = (text: string): Entry => ({ type: "message_done", body: { messageId: "m", text } });

function history(entries: Entry[]): EventRecord[] {
  return entries.map(
    (entry, index) =>
      ({
        ...entry,
        id: index + 1,
        chatId: "chat",
        segmentId: "segment",
        seq: index + 1,
        raw: { hidden: "RAW-PAYLOAD" },
        time: index + 1,
      }) as EventRecord,
  );
}

// `count` turns of two events each, numbered from 1.
const turns = (count: number): Entry[] =>
  Array.from({ length: count }, (_, index) => [
    user(`question ${index + 1}`),
    agent(`answer ${index + 1}`),
  ]).flat();

const gitState = {
  branch: "tandem/chat",
  head: "a".repeat(40),
  status: " M src/a.ts\n?? notes.txt",
  diffStat: " src/a.ts | 2 +-",
};

const decision = "Decision: keep the store append-only";

function input(events: EventRecord[], extra: Partial<PacketInput> = {}): PacketInput {
  return {
    kind: "handoff",
    events,
    gitState,
    summarizer: new FakeSummarizer(),
    cwd: "/work",
    ...extra,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("handoff packet", () => {
  it("TDM-MOVE-002 keeps a decision made before the 6 recent turns in the rendered packet", async () => {
    const summarizer = new FakeSummarizer();
    const events = history([user(decision), agent("agreed"), ...turns(6)]);

    const packet = await buildPacket(input(events, { summarizer }));
    const seed = renderPacket(packet);

    expect(packet.recentTurns).toHaveLength(6);
    expect(packet.recentTurns[0]?.text).toBe("User: question 1\n\nAgent: answer 1");
    expect(summarizer.calls).toEqual([{ cwd: "/work", text: `User: ${decision}\n\nAgent: agreed` }]);
    expect(packet.summaryMade).toEqual({ method: "summarizer", parts: 1 });
    expect(seed).toContain(decision);
    expect(seed).toContain("earlier history from another agent that worked in this same worktree");
    expect(seed).toContain("provided as context");
    expect(seed.endsWith("The user's new message follows.")).toBe(true);
    for (const part of ["question 6", "answer 6", "tandem/chat", "a".repeat(40), "?? notes.txt"]) {
      expect(seed).toContain(part);
    }
    expect(seed).toContain("src/a.ts | 2 +-");
    expect(packet).toMatchObject({
      kind: "handoff",
      gitState,
      ctxdRefs: [],
      firstSeq: 1,
      lastSeq: 14,
    });
  });

  it("TDM-MOVE-002 calls no summarizer when nothing is older than the recent turns", async () => {
    const summarizer = new FakeSummarizer();

    const packet = await buildPacket(input(history(turns(6)), { summarizer }));

    expect(summarizer.calls).toEqual([]);
    expect(packet.summary).toBe("");
    expect(packet.summaryMade).toEqual({ method: "none" });
  });

  it("TDM-MOVE-002 uses messages, tool names and changed files only", async () => {
    const events = history([
      user("edit the file"),
      { type: "message_delta", body: { messageId: "m", text: "DELTA" } },
      { type: "tool_started", body: { toolId: "t", name: "Edit", input: { x: "TOOL-INPUT" } } },
      { type: "tool_finished", body: { toolId: "t", status: "ok", output: "TOOL-OUTPUT" } },
      { type: "file_changed", body: { path: "src/a.ts", change: "modified", diff: "DIFF" } },
      agent("done"),
      { type: "turn_done", body: { status: "completed" } },
    ]);

    const packet = await buildPacket(input(events));

    expect(packet.recentTurns).toEqual([
      {
        firstSeq: 1,
        lastSeq: 7,
        cut: false,
        text: "User: edit the file\n\nTool: Edit\n\nChanged file: src/a.ts (modified)\n\nAgent: done",
      },
    ]);
    expect(renderPacket(packet)).not.toMatch(/DELTA|TOOL-INPUT|TOOL-OUTPUT|DIFF|RAW-PAYLOAD/);
  });

  it("TDM-MOVE-002 cuts a long turn to 8,000 characters with a visible note", async () => {
    const long = `START ${"\u{1f600}".repeat(9000)} END`;
    const packet = await buildPacket(input(history([user("go"), agent(long), user("short")])));

    const [cut, whole] = packet.recentTurns;
    expect(cut?.cut).toBe(true);
    expect(cut?.text.length).toBeLessThanOrEqual(8000);
    expect(cut?.text.length).toBeGreaterThan(7900);
    expect(cut?.text).toContain("characters left out: too long to keep in full");
    expect(cut?.text.startsWith("User: go")).toBe(true);
    expect(cut?.text.endsWith(" END")).toBe(true);
    expect(/\p{Surrogate}/u.test(cut?.text ?? "")).toBe(false);
    expect(whole).toMatchObject({ cut: false, text: "User: short" });
    expect(renderPacket(packet)).toContain("characters left out: too long to keep in full");
  });

  it("TDM-MOVE-002 summarizes a long history in parts without dropping the oldest", async () => {
    const summarizer = new FakeSummarizer();
    const older = Array.from({ length: 10 }, (_, index) => [
      user(`older ${index + 1}`),
      agent("x".repeat(150)),
    ]).flat();
    const events = history([...older, ...turns(6)]);

    const packet = await buildPacket(input(events, { summarizer, partLimit: 400 }));

    const sent = summarizer.calls.map((call) => call.text);
    expect(sent.length).toBeGreaterThan(1);
    for (const text of sent) expect(text.length).toBeLessThanOrEqual(400);
    for (let n = 1; n <= 10; n += 1) expect(packet.summary).toContain(`older ${n}`);
    expect(packet.summary.indexOf("older 1")).toBeLessThan(packet.summary.indexOf("older 10"));
    expect(packet.summaryMade).toEqual({ method: "summarizer", parts: sent.length });
  });

  it("TDM-MOVE-002 summarizes the summaries when together they are still too long", async () => {
    const summarizer = new FakeSummarizer();
    summarizer.script("a".repeat(60), "b".repeat(60), "both", "rest");
    const events = history([user("y".repeat(80)), user("z".repeat(80)), ...turns(6)]);

    const packet = await buildPacket(input(events, { summarizer, partLimit: 100 }));

    // Two parts, then the two summaries again because together they pass the limit.
    expect(summarizer.calls.map((call) => call.text)).toEqual([
      `User: ${"y".repeat(80)}`,
      `User: ${"z".repeat(80)}`,
      "a".repeat(60),
      "b".repeat(60),
    ]);
    expect(packet.summary).toBe("both\n\nrest");
    expect(packet.summaryMade).toEqual({ method: "summarizer", parts: 4 });
  });

  it.each([0, 1, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "TDM-MOVE-002 refuses a part limit of %s",
    async (partLimit) => {
      const summarizer = new FakeSummarizer();
      const events = history([user("\u{1f600}".repeat(3)), ...turns(6)]);

      await expect(buildPacket(input(events, { summarizer, partLimit }))).rejects.toThrow(
        "partLimit must be a whole number of at least 2",
      );
      expect(summarizer.calls).toEqual([]);
    },
  );

  it("TDM-MOVE-002 finishes at the smallest part limit with characters outside the BMP", async () => {
    const summarizer = new FakeSummarizer();
    const events = history([user("\u{1f600}".repeat(3)), ...turns(6)]);

    await buildPacket(input(events, { summarizer, partLimit: 2 }));

    const sent = summarizer.calls.map((call) => call.text);
    expect(sent.join("")).toBe(`User: ${"\u{1f600}".repeat(3)}`);
    for (const text of sent) expect(/\p{Surrogate}/u.test(text)).toBe(false);
  });

  it("TDM-MOVE-002 reports the range it read, not events added while summarizing", async () => {
    const events = history(turns(7));
    let answer: (summary: string) => void = () => {};
    const summarizer = {
      summarize: () =>
        new Promise<string>((resolve) => {
          answer = resolve;
        }),
    };

    const building = buildPacket(input(events, { summarizer }));
    events.push(...history([...turns(7), user("late")]).slice(-1));
    answer("short");
    const packet = await building;

    expect(packet).toMatchObject({ firstSeq: 1, lastSeq: 14 });
    expect(renderPacket(packet)).not.toContain("late");
  });

  it("TDM-MOVE-002 gives identical output for identical input", async () => {
    const events = history([user(decision), ...turns(8)]);

    const first = await buildPacket(input(events));
    const second = await buildPacket(input(events));

    expect(second).toEqual(first);
    expect(renderPacket(second)).toBe(renderPacket(first));
  });
});

describe("catch-up packet", () => {
  it("TDM-MOVE-002 covers exactly the range it is given", async () => {
    const events = history(turns(12));
    // The target provider's last segment ended at event 6.
    const range = events.filter((event) => event.seq > 6);
    const summarizer = new FakeSummarizer();

    const packet = await buildPacket(input(range, { kind: "catch_up", summarizer }));
    const seed = renderPacket(packet);

    expect(packet).toMatchObject({ kind: "catch_up", firstSeq: 7, lastSeq: 24 });
    expect(summarizer.calls.map((call) => call.text)).toEqual([
      "User: question 4\n\nAgent: answer 4\n\nUser: question 5\n\nAgent: answer 5\n\nUser: question 6\n\nAgent: answer 6",
    ]);
    expect(seed).not.toMatch(/(question|answer) 3\b/);
    expect(seed).toContain("since you last worked on this chat");
  });
});

describe("summary fallback", () => {
  const events = () => history([user(decision), ...turns(6)]);

  it.each([
    ["fails", new Error("overloaded"), "the summarizer failed: overloaded"],
    ["is empty", "  \n", "the summarizer returned nothing"],
  ])("TDM-MOVE-002 uses a plain extract when the summarizer %s", async (_, reply, reason) => {
    const summarizer = new FakeSummarizer();
    summarizer.script(reply);

    const packet = await buildPacket(input(events(), { summarizer }));

    expect(packet.summaryMade).toEqual({ method: "extract", reason, cut: false });
    expect(packet.summary).toBe(`User: ${decision}`);
    expect(renderPacket(packet)).toContain("plain extract");
    expect(renderPacket(packet)).toContain(decision);
  });

  it("TDM-MOVE-002 waits 60 seconds for the summarizer and no longer", async () => {
    vi.useFakeTimers();
    const summarizer = new FakeSummarizer();
    summarizer.script("hang");
    let done = false;

    const building = buildPacket(input(events(), { summarizer })).then((packet) => {
      done = true;
      return packet;
    });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await expect(building).resolves.toMatchObject({
      summaryMade: { method: "extract", reason: "the summarizer took over 60 seconds" },
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("TDM-MOVE-002 keeps both ends of a long extract and says what it left out", async () => {
    const summarizer = new FakeSummarizer();
    summarizer.script(new Error("overloaded"));
    const older = [user("OLDEST"), agent("x".repeat(50_000)), user("NEWEST-OLDER")];

    const packet = await buildPacket(input(history([...older, ...turns(6)]), { summarizer }));

    expect(packet.summaryMade).toMatchObject({ method: "extract", cut: true });
    expect(packet.summary.length).toBeLessThanOrEqual(24_000);
    expect(packet.summary).toContain("OLDEST");
    expect(packet.summary).toContain("NEWEST-OLDER");
    expect(packet.summary).toContain("characters left out");
  });
});

describe("adapter summarizer", () => {
  it("TDM-MOVE-002 asks the outgoing adapter to keep decisions, open problems and constraints", async () => {
    const adapter = new FakeAdapter("claude");
    adapter.scriptSummary("short");

    await expect(
      new AdapterSummarizer(adapter).summarize({ cwd: "/work", text: "long chat" }),
    ).resolves.toBe("short");

    const [call] = adapter.calls;
    expect(call).toMatchObject({ op: "summarize", cwd: "/work" });
    const text = call?.op === "summarize" ? call.text : "";
    expect(text).toMatch(/decisions.*open problems.*constraints/i);
    expect(text.endsWith("long chat")).toBe(true);
  });
});
