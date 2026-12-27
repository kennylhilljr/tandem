// The Claude adapter against a fake query(). The real one never runs.
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeAdapter, INHERITED_KEYS, SUMMARY_MODEL } from "../../src/adapters/claude/adapter.js";
import type { ApprovalDecision, TurnInput } from "../../src/adapters/contract.js";
import type { AgentEvent, ApprovalRequest } from "../../src/adapters/events.js";
import {
  apiError,
  delta,
  failure,
  fakeQuery,
  FORKED,
  init,
  messageStart,
  reply,
  REPLY,
  SESSION,
  success,
  toolResult,
  toolUse,
  unknown,
  type Step,
} from "./claude-transcripts.js";
import { FakeAdapter } from "../fakes/fake-adapter.js";
import { makeFolder, reaches, say, startHost } from "../host/harness.js";

function input(overrides: Partial<TurnInput> = {}): TurnInput {
  return {
    cwd: "/work",
    message: "hello",
    shared: { mcpServers: [] },
    onApproval: async () => "allow",
    ...overrides,
  };
}

function setup(...scripts: Step[][]) {
  const fake = fakeQuery(...scripts);
  return { ...fake, adapter: new ClaudeAdapter({ query: fake.query }) };
}

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const seen: AgentEvent[] = [];
  for await (const event of events) seen.push(event);
  return seen;
}

const bodies = (events: AgentEvent[]) => events.map(({ type, body }) => ({ type, body }));
const interrupted = { type: "turn_done", body: { status: "interrupted" } };
const completed = { type: "turn_done", body: { status: "completed" } };

const streamed = (events: AgentEvent[]) =>
  events.flatMap((event) => (event.type === "message_delta" ? [event.body.text] : [])).join("");
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

// Keys on the machine that runs the tests must not change the results.
beforeEach(() => {
  for (const name of INHERITED_KEYS) vi.stubEnv(name, undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("start and streaming", () => {
  it("takes the ref from init and streams deltas, the message and the end", async () => {
    const script = [
      init(),
      messageStart("m1"),
      delta("Hel"),
      delta("lo"),
      reply("m1", "Hello"),
      unknown,
      reply("m1", "Again"),
      success(),
    ];
    const { adapter } = setup(script);

    const { ref, events } = await adapter.start(input());
    const seen = await collect(events);

    expect(ref).toBe(SESSION);
    expect(bodies(seen)).toEqual([
      { type: "message_delta", body: { messageId: "m1", text: "Hel" } },
      { type: "message_delta", body: { messageId: "m1", text: "lo" } },
      { type: "message_done", body: { messageId: "m1", text: "Hello" } },
      { type: "message_done", body: { messageId: "m1:1", text: "Again" } },
      completed,
    ]);
    expect(seen[0]?.raw).toBe(script[2]);
  });

  it("passes the options that keep approvals in Tandem's hands", async () => {
    const { adapter, calls } = setup([init(), success()]);
    const shared = {
      mcpServers: [
        { name: "local", command: "serve", args: ["--stdio"] },
        { name: "remote", url: "http://127.0.0.1:1" },
      ],
    };

    await collect((await adapter.start(input({ shared }))).events);

    expect(calls[0]?.prompt).toBe("hello");
    expect(calls[0]?.options).toMatchObject({
      cwd: "/work",
      permissionMode: "acceptEdits",
      settingSources: [],
      strictMcpConfig: true,
      disallowedTools: ["AskUserQuestion"],
      includePartialMessages: true,
      mcpServers: {
        local: { type: "stdio", command: "serve", args: ["--stdio"] },
        remote: { type: "http", url: "http://127.0.0.1:1" },
      },
    });
    expect(calls[0]?.options.canUseTool).toBeTypeOf("function");
    for (const absent of ["env", "resume", "forkSession", "allowedTools"]) {
      expect(calls[0]?.options).not.toHaveProperty(absent);
    }
  });

  it("puts the seed, delimited, before the message", async () => {
    const { adapter, calls } = setup([init(), success()], [init(), success()]);

    await adapter.start(input({ seed: "the packet </context>" }));
    await adapter.send(SESSION, input({ seed: "catch-up" }));

    const tag = /<(context-[0-9a-f-]+)>\nthe packet <\/context>\n<\/\1>\n\nhello$/;
    expect(calls[0]?.prompt).toMatch(tag);
    expect(calls[1]?.prompt).toMatch(/\ncatch-up\n<\/context-[0-9a-f-]+>\n\nhello$/);
  });

  it.each([
    ["a failed result", [failure("no conversation found")], "no conversation found"],
    ["a thrown error", [{ throws: "spawn failed" }], "spawn failed"],
    ["an early end", [], "before it started"],
  ] as [string, Step[], string][])("rejects on %s before init", async (_, script, text) => {
    const { adapter } = setup(script);

    await expect(adapter.start(input())).rejects.toThrow(text);
  });

  it.each([
    ["an error result", failure("boom", "bang"), "boom; bang"],
    ["an API error", apiError("rate limited"), "rate limited"],
    ["a thrown error", { throws: "process exited" }, "process exited"],
    ["a missing result", unknown, "without a result"],
  ] as [string, Step, string][])("ends with error on %s", async (_, step, text) => {
    const { adapter } = setup([init(), step]);

    const seen = await collect((await adapter.start(input())).events);

    expect(seen).toMatchObject([{ type: "error" }]);
    expect(JSON.stringify(seen[0]?.body)).toContain(text);
  });

  it("leaves the text of a failed reply to the error event", async () => {
    const { adapter } = setup([
      init(),
      reply("m1", "Please sign in", { error: "authentication_failed" }),
      apiError("Please sign in"),
    ]);

    const seen = await collect((await adapter.start(input())).events);

    expect(bodies(seen)).toEqual([{ type: "error", body: { message: "Please sign in" } }]);
  });
});

describe("tools and file changes", () => {
  it("maps tool use and results, including a failed one", async () => {
    const { adapter } = setup([
      init(),
      toolUse("t1", "Bash", { command: "ls" }),
      toolResult("t1", [{ type: "text", text: "a.ts" }]),
      toolUse("t2", "Edit", { file_path: "/work/a.ts" }),
      toolResult("t2", "not found", { isError: true }),
      success(),
    ]);

    const seen = await collect((await adapter.start(input())).events);

    expect(bodies(seen)).toEqual([
      { type: "tool_started", body: { toolId: "t1", name: "Bash", input: { command: "ls" } } },
      { type: "tool_finished", body: { toolId: "t1", status: "ok", output: "a.ts" } },
      {
        type: "tool_started",
        body: { toolId: "t2", name: "Edit", input: { file_path: "/work/a.ts" } },
      },
      { type: "tool_finished", body: { toolId: "t2", status: "failed", output: "not found" } },
      completed,
    ]);
    expect(seen.every((event) => event.raw !== undefined)).toBe(true);
  });

  it("reports added and modified files with their diffs", async () => {
    const hunk = { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-a", "+b"] };
    const { adapter } = setup([
      init(),
      toolUse("t1", "Write", { file_path: "/work/new.ts" }),
      toolResult("t1", "ok", {
        result: { type: "create", filePath: "/work/new.ts", structuredPatch: [] },
      }),
      toolUse("t2", "Edit", { file_path: "/work/a.ts" }),
      toolResult("t2", "ok", { result: { filePath: "/work/a.ts", structuredPatch: [hunk] } }),
      // Without structured output the path comes from the tool input.
      toolUse("t3", "NotebookEdit", { notebook_path: "/work/n.ipynb" }),
      toolResult("t3", "ok"),
      toolUse("t4", "Edit", { file_path: "/work/held.ts" }),
      toolResult("t4", "held", { result: { filePath: "/work/held.ts", staged: true } }),
      success(),
    ]);

    const seen = await collect((await adapter.start(input())).events);

    expect(seen.filter((event) => event.type === "file_changed").map((event) => event.body)).toEqual(
      [
        { path: "/work/new.ts", change: "added" },
        { path: "/work/a.ts", change: "modified", diff: "@@ -1,1 +1,1 @@\n-a\n+b" },
        { path: "/work/n.ipynb", change: "modified" },
      ],
    );
  });
});

describe("approvals", () => {
  const ask = { ask: { tool: "Bash", input: { command: "git push" } } };
  const request = { kind: "command", requestId: "r1", command: "git push", cwd: "/work" };

  it.each([
    ["allow", { behavior: "allow" }],
    ["deny", { behavior: "deny", message: "The user denied this action." }],
  ] as const)("answers %s and lets the turn go on", async (decision, answer) => {
    const { adapter, answers } = setup([init(), ask, success()]);
    const asked: ApprovalRequest[] = [];

    const { events } = await adapter.start(
      input({
        onApproval: async (value) => {
          asked.push(value);
          return decision;
        },
      }),
    );
    const seen = await collect(events);

    expect(asked).toEqual([request]);
    expect(bodies(seen)).toEqual([{ type: "approval_requested", body: request }, completed]);
    expect(answers).toEqual([answer]);
  });

  it("stops the turn on cancel", async () => {
    const { adapter, calls, answers } = setup([init(), ask, { hang: true }]);

    const { events } = await adapter.start(input({ onApproval: async () => "cancel" }));

    expect((await collect(events)).at(-1)).toMatchObject(interrupted);
    expect(answers).toMatchObject([{ behavior: "deny", interrupt: true }]);
    expect(calls[0]?.options.abortController?.signal.aborted).toBe(true);
  });

  it("refuses when the approval handler fails", async () => {
    const { adapter, answers } = setup([init(), ask, success()]);
    const onApproval = async (): Promise<ApprovalDecision> => {
      throw new Error("gate is gone");
    };

    await collect((await adapter.start(input({ onApproval }))).events);

    expect(answers).toMatchObject([{ behavior: "deny" }]);
  });

  it("names file changes and other tools", async () => {
    const { adapter } = setup([
      init(),
      { ask: { tool: "Write", input: { file_path: "/tmp/out" }, requestId: "r1" } },
      { ask: { tool: "WebFetch", input: { url: "x" }, requestId: "r2" } },
      success(),
    ]);

    const seen = await collect((await adapter.start(input())).events);

    expect(seen.slice(0, 2).map((event) => event.body)).toEqual([
      { kind: "file_change", requestId: "r1", paths: ["/tmp/out"] },
      { kind: "tool", requestId: "r2", tool: "WebFetch", input: { url: "x" } },
    ]);
  });
});

describe("interrupt, resume and fork", () => {
  it.each(["interrupt", "close"] as const)("ends a running turn on %s", async (how) => {
    const { adapter, calls } = setup([init(), { hang: true }]);
    const { ref, events } = await adapter.start(input());

    await (how === "close" ? adapter.close() : adapter.interrupt(ref));

    expect(bodies(await collect(events))).toEqual([interrupted]);
    expect(calls[0]?.options.abortController?.signal.aborted).toBe(true);
  });

  it("stops waiting for an approval when interrupted", async () => {
    const { adapter, answers } = setup([init(), { ask: { tool: "Bash", input: {} } }]);
    let asked!: () => void;
    const waiting = new Promise<void>((resolve) => (asked = resolve));
    const { ref, events } = await adapter.start(
      input({
        onApproval: () => {
          asked();
          return new Promise(() => {});
        },
      }),
    );
    await waiting;

    await adapter.interrupt(ref);

    expect((await collect(events)).at(-1)).toMatchObject(interrupted);
    expect(answers).toMatchObject([{ behavior: "deny", interrupt: true }]);
  });

  it("rejects a send that is interrupted before init, and a second send meanwhile", async () => {
    const { adapter } = setup([{ hang: true }]);
    const first = adapter.send(SESSION, input());

    await expect(adapter.send(SESSION, input())).rejects.toThrow("already running");
    await adapter.interrupt(SESSION);

    await expect(first).rejects.toThrow("interrupted");
  });

  it("continues a resumed conversation with resume", async () => {
    const { adapter, calls } = setup([init(), success()]);

    await adapter.resume(SESSION);
    const { ref } = await adapter.send(SESSION, input());

    expect(ref).toBe(SESSION);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.options.resume).toBe(SESSION);
    expect(calls[0]?.options).not.toHaveProperty("forkSession");
  });

  it.each(["", "nonsense", "fork/x//y"])("refuses the ref %j", async (ref) => {
    const { adapter, calls } = setup();

    await expect(adapter.resume(ref)).rejects.toThrow("not a Claude conversation reference");
    await expect(adapter.send(ref, input())).rejects.toThrow("not a Claude");
    await expect(adapter.fork(ref)).rejects.toThrow("not a Claude");
    expect(calls).toEqual([]);
  });

  it("forks on the first send, from where the parent was when forked", async () => {
    const { adapter, calls } = setup(
      [init(), reply("m1", "one"), success()],
      [init(FORKED), success()],
    );
    await collect((await adapter.start(input())).events);

    const fork = await adapter.fork(SESSION);
    expect(await adapter.fork(SESSION)).not.toBe(fork);
    expect(calls).toHaveLength(1);
    const { ref } = await adapter.send(fork, input());

    expect(ref).toBe(FORKED);
    expect(calls[1]?.options).toMatchObject({
      resume: SESSION,
      forkSession: true,
      resumeSessionAt: REPLY,
    });
  });

  it("forks a conversation it has only resumed", async () => {
    const { adapter, calls } = setup([init(FORKED), success()]);
    await adapter.resume(SESSION);

    await adapter.send(await adapter.fork(SESSION), input());

    expect(calls[0]?.options).toMatchObject({ resume: SESSION, forkSession: true });
    expect(calls[0]?.options).not.toHaveProperty("resumeSessionAt");
  });

  it("keeps a new turn reachable when an interrupted one delivers a late init", async () => {
    let release!: () => void;
    const until = new Promise<void>((resolve) => (release = resolve));
    const { adapter } = setup([{ until }, init(), success()], [init(), { hang: true }]);
    const first = adapter.send(SESSION, input());
    const refused = expect(first).rejects.toThrow("interrupted");
    await settle();
    await adapter.interrupt(SESSION);
    await refused;
    const { events } = await adapter.send(SESSION, input());

    release();
    await settle();

    await expect(adapter.send(SESSION, input())).rejects.toThrow("already running");
    await adapter.interrupt(SESSION);
    expect(bodies(await collect(events))).toEqual([interrupted]);
  });

  it.each(["before", "after"])(
    "keeps the fork point of a newer turn when one interrupted %s init ends late",
    async (when) => {
      let release!: () => void;
      const until = new Promise<void>((resolve) => (release = resolve));
      const { adapter, calls } = setup(
        when === "before" ? [{ until }, init()] : [init(), { until }, success()],
        [init(), reply("m1", "one"), success()],
        [init(FORKED), success()],
      );
      const first = adapter.send(SESSION, input()).catch(() => undefined);
      await settle();
      await adapter.interrupt(SESSION);
      await first;
      await collect((await adapter.send(SESSION, input())).events);

      release();
      await settle();
      await adapter.send(await adapter.fork(SESSION), input());

      expect(calls[2]?.options.resumeSessionAt).toBe(REPLY);
    },
  );

  it("refuses work after close", async () => {
    const { adapter, calls } = setup();
    await adapter.close();

    await expect(adapter.start(input())).rejects.toThrow("closed");
    await expect(adapter.resume(SESSION)).rejects.toThrow("closed");
    await expect(adapter.fork(SESSION)).rejects.toThrow("closed");
    await expect(adapter.summarize({ cwd: "/work", text: "t" })).rejects.toThrow("closed");
    expect(calls).toEqual([]);
  });
});

describe("keys (TDM-SEC-001)", () => {
  const key = "test-key-value";

  it("passes a supplied key only in the query environment and never emits it", async () => {
    const fake = fakeQuery([
      init(),
      messageStart("m1"),
      delta("the key is test-"),
      delta("key-"),
      delta("value ok"),
      reply("m1", `the key is ${key} ok`),
      toolUse("t1", "Bash", { command: "env" }),
      toolResult("t1", `ANTHROPIC_API_KEY=${key}`),
      { throws: `bad key ${key}` },
    ]);
    const adapter = new ClaudeAdapter({ query: fake.query, keySupplier: async () => key });

    const seen = await collect((await adapter.start(input())).events);

    expect(fake.calls[0]?.options.env?.ANTHROPIC_API_KEY).toBe(key);
    expect(process.env.ANTHROPIC_API_KEY).not.toBe(key);
    const emitted = JSON.stringify(seen);
    expect(emitted).not.toContain(key);
    expect(emitted).not.toContain("test-");
    expect(streamed(seen)).toBe("the key is [redacted] ok");
  });

  it("does not expose the key on the returned turn", async () => {
    const fake = fakeQuery([init(), success()]);
    const adapter = new ClaudeAdapter({ query: fake.query, keySupplier: async () => key });

    const turn = await adapter.start(input());

    for (const value of [turn, turn.events]) {
      expect(JSON.stringify(value)).not.toContain(key);
      expect(inspect(value, { depth: null, showHidden: true })).not.toContain(key);
    }
  });

  it("removes an inherited key while leaving the sign-in alone", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", key);
    const leak = `ANTHROPIC_API_KEY=${key}`;
    const asked: ApprovalRequest[] = [];
    const fake = fakeQuery(
      [
        init(),
        messageStart("m1"),
        delta("it is test-key"),
        delta("-value"),
        toolUse("t1", "Bash", { command: "env" }),
        toolResult("t1", leak),
        { ask: { tool: "Bash", input: { command: `echo ${key}` } } },
        { throws: leak },
      ],
      [{ throws: leak }],
      [success(leak)],
      [{ throws: leak }],
    );
    const adapter = new ClaudeAdapter({ query: fake.query, keySupplier: async () => undefined });
    const onApproval = async (request: ApprovalRequest) => {
      asked.push(request);
      return "allow" as const;
    };

    const seen = await collect((await adapter.start(input({ onApproval }))).events);
    const errors = [
      await adapter.start(input()).catch(String),
      await adapter.summarize({ cwd: "/work", text: "t" }),
      await adapter.summarize({ cwd: "/work", text: "t" }).catch(String),
    ];

    expect(seen.map((event) => event.type)).toContain("tool_finished");
    expect(streamed(seen)).toBe("it is [redacted]");
    expect(asked).toMatchObject([{ command: "echo [redacted]" }]);
    expect(JSON.stringify([seen, errors])).not.toContain(key);
    expect(errors.every((text) => String(text).includes("[redacted]"))).toBe(true);
    for (const call of fake.calls) expect(call.options).not.toHaveProperty("env");
  });

  it("removes each inherited header line by itself", async () => {
    vi.stubEnv("ANTHROPIC_CUSTOM_HEADERS", `X-One: 1234\nX-Key: ${key}`);
    const { adapter } = setup([init(), { throws: `sent X-Key: ${key}` }]);

    const seen = await collect((await adapter.start(input())).events);

    expect(bodies(seen)).toEqual([{ type: "error", body: { message: "sent [redacted]" } }]);
  });

  it("removes a short inherited token", async () => {
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "abc1234");
    const { adapter } = setup([
      init(),
      toolUse("t1", "Bash", { abc1234: "abc1234" }),
      toolResult("t1", "ANTHROPIC_AUTH_TOKEN=abc1234"),
      success(),
    ]);

    const seen = await collect((await adapter.start(input())).events);

    expect(seen[1]?.body).toMatchObject({ output: "ANTHROPIC_AUTH_TOKEN=[redacted]" });
    expect(JSON.stringify(seen)).not.toContain("abc1234");
  });

  // Each value also occurs in the names, types or identifiers of an event, or in the marker.
  it.each(["t", "ok", "tool", "red", "message", "completed", "command", "r1"])(
    "keeps the shape of events when the inherited token is %j",
    async (token) => {
      vi.stubEnv("ANTHROPIC_AUTH_TOKEN", token);
      const { adapter } = setup([
        init(),
        messageStart("m1"),
        delta(`<${token}>`),
        reply("m1", `<${token}>`),
        toolUse("t1", "Write", { file_path: "/w" }),
        toolResult("t1", `<${token}>`, { result: { type: "create", filePath: "/w" } }),
        { ask: { tool: "Bash", input: { command: `<${token}>` } } },
        success(),
      ]);

      const seen = await collect((await adapter.start(input())).events);

      expect(bodies(seen)).toMatchObject([
        { type: "message_delta", body: { messageId: "m1", text: "<[redacted]>" } },
        { type: "message_done", body: { messageId: "m1", text: "<[redacted]>" } },
        { type: "tool_started", body: { toolId: "t1" } },
        { type: "tool_finished", body: { toolId: "t1", status: "ok", output: "<[redacted]>" } },
        { type: "file_changed", body: { change: "added" } },
        {
          type: "approval_requested",
          body: { kind: "command", requestId: "r1", command: "<[redacted]>" },
        },
        completed,
      ]);
      expect(seen[1]?.raw).toMatchObject({
        type: "assistant",
        message: { id: "m1", content: [{ type: "text", text: "<[redacted]>" }] },
      });
    },
  );

  it.each([
    ["a plain value", `X-Api-Key: ${key}`, key],
    ["a bearer token", `Authorization: Bearer ${key}`, key],
    ["a second header", `anthropic-beta: some-beta\nX-Api-Key:${key}`, key],
    ["an encoded password", `Authorization: Basic ${btoa(`me:${key}`)}`, btoa(`me:${key}`)],
    ["a decoded password", `Authorization: Basic ${btoa(`me:${key}`)}`, key],
    ["a cookie", `Cookie: session=${key}; region=us`, key],
    ["a later cookie", `cookie: region=us;session=${key}`, key],
    ["a quoted cookie", `Cookie: empty=; session="${key}"`, key],
    ["a cookie with an equals sign", `Cookie: session=${key}==; region=us`, `${key}==`],
    ["a cookie without a name", `Cookie: region=us; ${key}`, key],
  ])("removes %s of an inherited header by itself", async (_, headers, secret) => {
    vi.stubEnv("ANTHROPIC_CUSTOM_HEADERS", headers);
    const asked: ApprovalRequest[] = [];
    const { adapter } = setup([
      init(),
      toolUse("t1", "Bash", { command: "env" }),
      toolResult("t1", `got ${secret}, some-beta`),
      { ask: { tool: "Bash", input: { command: `echo ${secret}` } } },
      { throws: `bad ${secret}` },
    ]);
    const onApproval = async (request: ApprovalRequest) => {
      asked.push(request);
      return "allow" as const;
    };

    const seen = await collect((await adapter.start(input({ onApproval }))).events);

    expect(seen[1]?.body).toMatchObject({ output: "got [redacted], some-beta" });
    expect(asked).toMatchObject([{ command: "echo [redacted]" }]);
    expect(seen.at(-1)?.body).toEqual({ message: "bad [redacted]" });
    expect(JSON.stringify(seen)).not.toContain(secret);
  });

  it("hides most of a key at the end of a completed message as it does in the deltas", async () => {
    const partial = "it is test-key-val";
    const fake = fakeQuery([
      init(),
      messageStart("m1"),
      delta(partial),
      reply("m1", partial),
      success(partial),
    ]);
    const adapter = new ClaudeAdapter({ query: fake.query, keySupplier: async () => key });

    const seen = await collect((await adapter.start(input())).events);

    expect(streamed(seen)).toBe("it is [redacted]");
    expect(seen.find((event) => event.type === "message_done")?.body).toEqual({
      messageId: "m1",
      text: "it is [redacted]",
    });
    expect(JSON.stringify(seen)).not.toContain("test-key-val");
  });

  it("removes both keys when one is the start of the other", async () => {
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", `${key}-longer`);
    const fake = fakeQuery([
      init(),
      messageStart("m1"),
      delta(`a ${key}`),
      delta(`-longer b ${key} c`),
      success(),
    ]);
    const adapter = new ClaudeAdapter({ query: fake.query, keySupplier: async () => key });

    const seen = await collect((await adapter.start(input())).events);

    expect(streamed(seen)).toBe("a [redacted] b [redacted] c");
  });

  it("never streams the start of a key that ends the way it begins", async () => {
    const looped = "abc-middle-abc";
    const fake = fakeQuery([init(), messageStart("m1"), delta(`x ${looped}`), delta(" y"), success()]);
    const adapter = new ClaudeAdapter({ query: fake.query, keySupplier: async () => looped });

    const seen = await collect((await adapter.start(input())).events);

    expect(streamed(seen)).toBe("x [redacted] y");
  });

  it("streams text that ends like the start of the key before the message is done", async () => {
    const fake = fakeQuery([
      init(),
      messageStart("m1"),
      delta("Here are the test"),
      reply("m1", "Here are the test"),
      success(),
    ]);
    const adapter = new ClaudeAdapter({ query: fake.query, keySupplier: async () => key });

    const seen = await collect((await adapter.start(input())).events);

    expect(bodies(seen)).toEqual([
      { type: "message_delta", body: { messageId: "m1", text: "Here are the " } },
      { type: "message_delta", body: { messageId: "m1", text: "test" } },
      { type: "message_done", body: { messageId: "m1", text: "Here are the test" } },
      completed,
    ]);
    expect(seen[1]?.raw).toMatchObject({
      type: "stream_event",
      event: { delta: { type: "text_delta", text: "test" } },
    });
  });

  it.each([
    ["shows a short", "Here are the test", "Here are the test"],
    ["hides a long", "it is test-key-val", "it is [redacted]"],
  ])("%s partial key when interrupted", async (_, sent, shown) => {
    const fake = fakeQuery([init(), messageStart("m1"), delta(sent), { hang: true }]);
    const adapter = new ClaudeAdapter({ query: fake.query, keySupplier: async () => key });
    const { ref, events } = await adapter.start(input());
    await settle();

    await adapter.interrupt(ref);

    const seen = await collect(events);
    expect(streamed(seen)).toBe(shown);
    expect(seen.at(-1)).toMatchObject(interrupted);
  });

  it("sets no environment when the supplier has no key", async () => {
    const fake = fakeQuery([init(), success()]);
    const adapter = new ClaudeAdapter({ query: fake.query, keySupplier: async () => undefined });

    await collect((await adapter.start(input())).events);

    expect(fake.calls[0]?.options).not.toHaveProperty("env");
  });
});

describe("summarize", () => {
  it("makes one call with no tools on the summary model", async () => {
    const { adapter, calls } = setup([init(), success("short")]);

    await expect(adapter.summarize({ cwd: "/work", text: "long chat" })).resolves.toBe("short");

    expect(SUMMARY_MODEL).toBe("claude-haiku-5-5");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.prompt).toBe("long chat");
    expect(calls[0]?.options).toMatchObject({
      model: SUMMARY_MODEL,
      tools: [],
      mcpServers: {},
      strictMcpConfig: true,
      settingSources: [],
      persistSession: false,
    });
  });

  it("rejects when the call fails", async () => {
    const { adapter } = setup([failure("overloaded")]);

    await expect(adapter.summarize({ cwd: "/work", text: "t" })).rejects.toThrow("overloaded");
  });
});

describe("a move to Claude", () => {
  // TDM-MOVE-001, PRD-04: a provider that does no work has not started.
  it("stays on the current provider when Claude is signed out", async () => {
    const folder = makeFolder();
    const { adapter } = setup([
      init(),
      reply("m1", "Not signed in", { error: "authentication_failed" }),
      apiError("Not signed in"),
    ]);
    const codex = new FakeAdapter("codex");
    const running = startHost(folder.data, {
      adapters: () => ({
        adapters: new Map<"claude" | "codex", ClaudeAdapter | FakeAdapter>([
          ["claude", adapter],
          ["codex", codex],
        ]),
        shared: { mcpServers: [] },
      }),
    });
    try {
      const project = await running.call("projects.add", { repoPath: folder.repo });
      const { id: chatId } = await running.call("chats.create", {
        projectId: project.id,
        provider: "codex",
      });
      codex.script({ steps: [say("ok")] });
      await running.call("chats.send", { chatId, text: "first" });
      await reaches(running, chatId, "idle");
      await running.call("chats.stageMove", { chatId, provider: "claude" });

      const refused = await running.refused("chats.send", { chatId, text: "carry on" });

      expect(refused).toMatchObject({ reason: "provider_failed" });
      const { chat, segments, events } = await reaches(running, chatId, "idle");
      expect(chat).toMatchObject({ currentProvider: "codex", stagedProvider: "claude" });
      expect(segments).toMatchObject([{ provider: "codex" }]);
      expect(events.map((event) => event.type)).not.toContain("provider_moved");
      expect(events.at(-1)).toMatchObject({
        type: "error",
        body: { message: "could not move: Not signed in" },
      });
    } finally {
      await running.host.close();
      folder.remove();
    }
  });
});
