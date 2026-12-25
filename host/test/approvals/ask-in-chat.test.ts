// The interim approval prompt (TDM-APR-001).
import { describe, expect, it } from "vitest";
import { AskInChat, type ApprovalUpdate } from "../../src/approvals/ask-in-chat.js";
import type { DeciderInput } from "../../src/approvals/decider.js";

function input(chatId: string, requestId = "r1"): DeciderInput {
  return {
    chatId,
    segmentId: `${chatId}-segment`,
    provider: "claude",
    request: { requestId, kind: "command", command: "rm -rf build", cwd: "/work" },
  };
}

function setup() {
  const updates: ApprovalUpdate[] = [];
  const decider = new AskInChat((update) => updates.push(update));
  return { decider, updates };
}

// The decision of a promise that has settled, or "open" for one that has not.
function state(decision: Promise<string>): Promise<string> {
  return Promise.race([decision, new Promise<string>((done) => setImmediate(done, "open"))]);
}

describe("AskInChat (TDM-APR-001)", () => {
  it.each(["allow", "deny"] as const)("settles a request as %s when answered", async (answer) => {
    const { decider, updates } = setup();
    const decision = decider.request(input("a"));
    const [open] = decider.pending("a");
    expect(open).toMatchObject(input("a"));
    expect(updates).toEqual([{ type: "opened", approval: open }]);

    decider.answer(open!.id, answer);

    await expect(decision).resolves.toBe(answer);
    expect(decider.pending("a")).toEqual([]);
    expect(updates[1]).toEqual({ type: "settled", approval: open, decision: answer });
  });

  it("stays open until someone answers (TDM-APR-001)", async () => {
    const { decider } = setup();
    const decision = decider.request(input("a"));
    await expect(state(decision)).resolves.toBe("open");
  });

  it("cancels every request of one chat only (TDM-APR-001)", async () => {
    const { decider, updates } = setup();
    const first = decider.request(input("a", "r1"));
    const second = decider.request(input("a", "r2"));
    const other = decider.request(input("b"));
    const cancelled = decider.pending("a");

    decider.cancelAll("a");

    await expect(first).resolves.toBe("cancel");
    await expect(second).resolves.toBe("cancel");
    await expect(state(other)).resolves.toBe("open");
    expect(decider.pending("a")).toEqual([]);
    expect(decider.pending("b")).toHaveLength(1);
    expect(updates.filter((update) => update.type === "settled")).toEqual(
      cancelled.map((approval) => ({ type: "settled", approval, decision: "cancel" })),
    );
  });

  it("rejects a second answer and an unknown ID without changing anything (TDM-APR-001)", async () => {
    const { decider, updates } = setup();
    const decision = decider.request(input("a", "r1"));
    const other = decider.request(input("a", "r2"));
    const [first, second] = decider.pending("a");
    decider.answer(first!.id, "deny");

    expect(() => decider.answer(first!.id, "allow")).toThrow(/unknown or already settled/);
    expect(() => decider.answer("nope", "allow")).toThrow(/unknown or already settled/);

    await expect(decision).resolves.toBe("deny");
    await expect(state(other)).resolves.toBe("open");
    expect(decider.pending("a")).toEqual([second]);
    expect(updates.map((update) => update.type)).toEqual(["opened", "opened", "settled"]);
  });

  it("keeps several open requests apart, with stable IDs (TDM-APR-001)", async () => {
    const { decider } = setup();
    // Providers only keep requestId unique within a turn, so it can repeat.
    const first = decider.request(input("a"));
    const second = decider.request(input("a"));
    const third = decider.request(input("a"));
    const ids = decider.pending("a").map((approval) => approval.id);
    expect(new Set(ids).size).toBe(3);

    decider.answer(ids[1]!, "allow");

    await expect(second).resolves.toBe("allow");
    await expect(state(first)).resolves.toBe("open");
    await expect(state(third)).resolves.toBe("open");
    expect(decider.pending("a").map((approval) => approval.id)).toEqual([ids[0], ids[2]]);
  });

  it("drops a request that the listener could not be told about (TDM-APR-001)", async () => {
    const decider = new AskInChat(() => {
      throw new Error("cannot record");
    });
    await expect(decider.request(input("a"))).rejects.toThrow("cannot record");
    expect(decider.pending("a")).toEqual([]);
  });

  it("keeps its records apart from the objects callers see (TDM-APR-001)", async () => {
    const { decider, updates } = setup();
    const given = input("a");
    const decision = decider.request(given);
    const id = decider.pending("a")[0]!.id;
    const opened = updates[0]!.approval;

    for (const exposed of [given, opened, decider.pending("a")[0]!]) {
      Object.assign(exposed, { id: "changed", chatId: "b" });
      Object.assign(exposed.request, { command: "changed" });
    }

    expect(decider.pending("b")).toEqual([]);
    expect(decider.pending("a")).toEqual([{ ...input("a"), id }]);
    decider.answer(id, "deny");
    await expect(decision).resolves.toBe("deny");
    expect(updates[1]!.approval).toEqual({ ...input("a"), id });
    expect(decider.pending("a")).toEqual([]);
    expect(() => decider.answer(id, "allow")).toThrow(/unknown or already settled/);
  });

  it("notifies every cancellation even if the listener fails (TDM-APR-001)", async () => {
    const notified: string[] = [];
    const decider = new AskInChat((update) => {
      if (update.type !== "settled") return;
      notified.push(update.approval.id);
      if (notified.length === 1) throw new Error("cannot record");
    });
    const first = decider.request(input("a", "r1"));
    const second = decider.request(input("a", "r2"));
    const ids = decider.pending("a").map((approval) => approval.id);

    expect(() => decider.cancelAll("a")).toThrow(AggregateError);

    expect(notified).toEqual(ids);
    await expect(first).resolves.toBe("cancel");
    await expect(second).resolves.toBe("cancel");
  });
});
