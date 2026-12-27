// The Codex adapter against hand-written transcripts. No vendor binary is started.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { CodexAdapter, type CodexAdapterOptions } from "../../src/adapters/codex/adapter.js";
import type { ApprovalDecision, Turn, TurnInput } from "../../src/adapters/contract.js";
import type { AgentEvent, ApprovalRequest } from "../../src/adapters/events.js";
import type { CodexChild } from "../../src/adapters/codex/process.js";
import * as t from "./codex-transcripts.js";
import { FakeAdapter } from "../fakes/fake-adapter.js";
import { makeFolder, reaches, say, startHost } from "../host/harness.js";

class Child extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly received: t.Message[] = [];
  #wake: (() => void) | undefined;
  #read = 0;

  constructor(
    readonly args: readonly string[],
    readonly env: NodeJS.ProcessEnv,
  ) {
    super();
    let buffer = "";
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => {
      const lines = (buffer + chunk).split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) this.received.push(JSON.parse(line) as t.Message);
      this.#wake?.();
    });
  }

  kill(): boolean {
    setImmediate(() => this.exit(0));
    return true;
  }

  exit(code: number): void {
    this.emit("exit", code, null);
    this.stdout.end();
    this.emit("close", code, null);
  }

  async play(lines: readonly t.Line[]): Promise<void> {
    for (const line of lines) {
      if ("server" in line) this.stdout.write(`${JSON.stringify(line.server)}\n`);
      else if ("exit" in line) this.exit(line.exit);
      else {
        while (this.received.length <= this.#read) {
          await new Promise<void>((resolve) => (this.#wake = resolve));
        }
        expect(this.received[this.#read++]).toMatchObject(line.client);
      }
    }
  }
}

// Each child the adapter starts plays the next script.
function setup(scripts: t.Line[][], options: CodexAdapterOptions = {}) {
  const children: Child[] = [];
  const played: Promise<void>[] = [];
  const adapter = new CodexAdapter({
    env: { TANDEM_CODEX: "/fake/codex" },
    isExecutable: () => true,
    warn: () => {},
    spawn: (_command, args, { env }) => {
      const child = new Child(args, env);
      played.push(child.play(scripts[children.length] ?? []));
      children.push(child);
      return child as unknown as CodexChild;
    },
    ...options,
  });
  // Waits until every script has run to its end.
  const finished = () => Promise.all(played);
  return { adapter, children, finished };
}

function turnInput(extra: Partial<TurnInput> = {}): TurnInput {
  return {
    cwd: "/work",
    message: "hello",
    shared: { mcpServers: [] },
    onApproval: async () => "deny",
    ...extra,
  };
}

async function drain(turn: Turn): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of turn.events) events.push(event);
  return events;
}

const bare = (events: AgentEvent[]) => events.map(({ type, body }) => ({ type, body }));
const done = (status = "completed") => ({ type: "turn_done", body: { status } });
const said = (events: AgentEvent[]) =>
  events.flatMap((event) => (event.type === "message_done" ? [event.body.text] : []));
const requests = (child: Child) => child.received.flatMap(({ method }) => (method ? [method] : []));
const opening = (turnId = "u1") => [
  ...t.handshake,
  ...t.threadStart(2, "t1"),
  ...t.turnStart(3, "t1", turnId),
];

describe("Codex adapter", () => {
  it("starts a sandboxed thread with the shared context and streams normalized events", async () => {
    const { adapter, finished } = setup([
      [
        ...t.handshake,
        ...t.call(2, "skills/extraRoots/set", { extraRoots: ["/skills"] }),
        ...t.threadStart(3, "t1", {
          cwd: "/work",
          sandbox: "workspace-write",
          approvalPolicy: "on-request",
          config: {
            approvals_reviewer: "user",
            "sandbox_workspace_write.network_access": false,
            "mcp_servers.ctxd": { command: "ctxd", args: ["mcp"] },
          },
        }),
        ...t.turnStart(4, "t1", "u1"),
        ...t.streaming,
      ],
    ]);

    // TDM-CTX-001
    const turn = await adapter.start(
      turnInput({
        shared: {
          mcpServers: [{ name: "ctxd", command: "ctxd", args: ["mcp"] }],
          skillFolder: "/skills",
        },
      }),
    );
    const events = await drain(turn);
    await finished();

    expect(turn.ref).toBe("t1");
    expect(bare(events)).toEqual([
      { type: "message_delta", body: { messageId: "message-u1", text: "Hel" } },
      { type: "message_delta", body: { messageId: "message-u1", text: "lo" } },
      { type: "message_done", body: { messageId: "message-u1", text: "Hello" } },
      {
        type: "tool_started",
        body: { toolId: "cmd-1", name: "command", input: { command: "npm test", cwd: "/work" } },
      },
      { type: "tool_finished", body: { toolId: "cmd-1", status: "ok", output: "1 passed" } },
      { type: "tool_started", body: { toolId: "mcp-1", name: "ctxd.find" } },
      { type: "tool_finished", body: { toolId: "mcp-1", status: "failed", output: "not found" } },
      { type: "file_changed", body: { path: "/work/a.ts", change: "added", diff: "+a" } },
      { type: "file_changed", body: { path: "/work/b.ts", change: "deleted", diff: "" } },
      { type: "file_changed", body: { path: "/work/c.ts", change: "added", diff: "" } },
      done(),
    ]);
    expect(events[0]?.raw).toMatchObject({
      method: "item/agentMessage/delta",
      params: { delta: "Hel" },
    });
  });

  it("asks about commands and file changes, and refuses other server requests", async () => {
    const { adapter, finished } = setup([[...opening(), ...t.approvals]]);
    const asked: ApprovalRequest[] = [];
    const answers: ApprovalDecision[] = ["allow", "deny"];

    const turn = await adapter.start(
      turnInput({
        onApproval: async (request) => {
          asked.push(request);
          return answers.shift()!;
        },
      }),
    );
    const events = await drain(turn);
    await finished();

    expect(asked).toEqual([
      {
        requestId: "cmd-1",
        reason: "needs network",
        kind: "command",
        command: "npm test",
        cwd: "/work",
      },
      {
        requestId: "patch-1",
        kind: "file_change",
        paths: ["/work/a.ts", "/work/b.ts", "/work/c.ts"],
      },
    ]);
    expect(events.filter(({ type }) => type === "approval_requested")).toHaveLength(2);
    expect(bare(events).at(-1)).toEqual(done());
  });

  const ask: t.Line = {
    server: {
      id: 100,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "t1", turnId: "u1", itemId: "cmd-1", command: "rm x", cwd: "/work" },
    },
  };

  it("answers cancel and ends the turn as interrupted", async () => {
    const { adapter, finished } = setup([
      [
        ...opening(),
        ask,
        { client: { id: 100, result: { decision: "cancel" } } },
        t.turnCompleted("t1", "u1", "interrupted"),
      ],
    ]);
    const events = await drain(
      await adapter.start(turnInput({ onApproval: async () => "cancel" })),
    );
    await finished();
    expect(bare(events).at(-1)).toEqual(done("interrupted"));
  });

  it("interrupts the active turn and stops waiting for an approval", async () => {
    const { adapter, finished } = setup([
      [
        ...opening(),
        ask,
        // The answer and the interrupt, in the order they are written.
        { client: { method: "turn/interrupt", params: { threadId: "t1", turnId: "u1" } } },
        { client: { id: 100, result: { decision: "cancel" } } },
        { server: { id: 4, result: {} } },
        t.turnCompleted("t1", "u1", "interrupted"),
      ],
    ]);
    let asked!: () => void;
    const waiting = new Promise<void>((resolve) => (asked = resolve));
    const turn = await adapter.start(
      turnInput({
        onApproval: () => {
          asked();
          return new Promise(() => {});
        },
      }),
    );
    await waiting;
    await adapter.interrupt(turn.ref);
    expect(bare(await drain(turn)).at(-1)).toEqual(done("interrupted"));
    await finished();
    await adapter.interrupt(turn.ref);
  });

  it("ends an interrupted turn even when Codex never reports it", async () => {
    const { adapter } = setup([[...opening(), ...t.call(4, "turn/interrupt", { turnId: "u1" })]], {
      interruptGraceMs: 10,
    });
    const turn = await adapter.start(turnInput());
    await adapter.interrupt(turn.ref);
    expect(bare(await drain(turn))).toEqual([done("interrupted")]);
  });

  it("keeps the turn going when Codex refuses to interrupt it", async () => {
    const { adapter, children, finished } = setup(
      [
        [
          ...opening(),
          { client: { id: 4, method: "turn/interrupt" } },
          { server: { id: 4, error: { code: -32603, message: "busy" } } },
        ],
      ],
      { interruptGraceMs: 10 },
    );
    // An answer that takes a while, as a person's does.
    const onApproval = () =>
      new Promise<ApprovalDecision>((resolve) => setTimeout(() => resolve("allow"), 20));
    const turn = await adapter.start(turnInput({ onApproval }));
    await expect(adapter.interrupt(turn.ref)).rejects.toThrow("busy");
    await finished();
    await children[0]!.play([
      ask,
      { client: { id: 100, result: { decision: "accept" } } },
      ...t.reply("t1", "u1", "still here"),
    ]);
    expect(said(await drain(turn))).toEqual(["still here"]);
  });

  it("sends on a loaded thread without resuming it, and rejects a second running turn", async () => {
    const { adapter, children, finished } = setup([
      [...opening(), ...t.reply("t1", "u1", "one"), ...t.turnStart(4, "t1", "u2")],
    ]);
    await drain(await adapter.start(turnInput()));
    const second = await adapter.send("t1", turnInput());
    await expect(adapter.send("t1", turnInput())).rejects.toThrow("already running");
    await finished();
    await children[0]!.play([t.turnCompleted("t1", "u1"), ...t.reply("t1", "u2", "two")]);
    expect(said(await drain(second))).toEqual(["two"]);
    expect(requests(children[0]!)).not.toContain("thread/resume");
  });

  it("reports a crash mid-turn, then resumes the thread on a new child", async () => {
    const { adapter, children, finished } = setup([
      [...opening(), t.delta("t1", "u1", "par"), { exit: 1 }],
      [
        ...t.handshake,
        ...t.call(2, "thread/resume", { threadId: "t1", cwd: "/work" }, { thread: { id: "t1" } }),
        ...t.turnStart(3, "t1", "u2"),
        ...t.reply("t1", "u2", "back"),
      ],
    ]);
    const crashed = await drain(await adapter.start(turnInput()));
    expect(crashed.map(({ type }) => type)).toEqual(["message_delta", "error"]);
    expect(crashed.at(-1)?.body).toEqual({ message: "codex app-server exited" });

    await adapter.resume("t1");
    expect(said(await drain(await adapter.send("t1", turnInput())))).toEqual(["back"]);
    await finished();
    expect(children).toHaveLength(2);
  });

  it("forks a thread", async () => {
    const { adapter, finished } = setup([
      [
        ...opening(),
        ...t.reply("t1", "u1", "one"),
        ...t.call(
          4,
          "thread/fork",
          { threadId: "t1", cwd: "/work", sandbox: "workspace-write" },
          { thread: { id: "t2" } },
        ),
        ...t.turnStart(5, "t2", "u2"),
        ...t.reply("t2", "u2", "two"),
      ],
    ]);
    await drain(await adapter.start(turnInput()));
    const ref = await adapter.fork("t1");
    expect(ref).toBe("t2");
    expect(said(await drain(await adapter.send(ref, turnInput())))).toEqual(["two"]);
    await finished();
  });

  const seeded = "<context_from_earlier>\nearlier work\n</context_from_earlier>";

  it("puts a delimited seed before the message by default", async () => {
    const { adapter, children, finished } = setup([
      [
        ...t.handshake,
        ...t.threadStart(2, "t1"),
        ...t.turnStart(3, "t1", "u1", `${seeded}\n\nhello`),
        t.turnCompleted("t1", "u1"),
      ],
    ]);
    await drain(await adapter.start(turnInput({ seed: "earlier work" })));
    await finished();
    expect(requests(children[0]!)).not.toContain("thread/inject_items");
  });

  it("injects the seed as a history item when asked to", async () => {
    const { adapter, finished } = setup(
      [
        [
          ...t.handshake,
          ...t.threadStart(2, "t1"),
          ...t.call(3, "thread/inject_items", {
            threadId: "t1",
            items: [
              { type: "message", role: "user", content: [{ type: "input_text", text: seeded }] },
            ],
          }),
          ...t.turnStart(4, "t1", "u1"),
          t.turnCompleted("t1", "u1"),
        ],
      ],
      { injectSeed: true },
    );
    await drain(await adapter.start(turnInput({ seed: "earlier work" })));
    await finished();
  });

  it("keeps two parallel threads apart", async () => {
    const { adapter, finished } = setup([
      [
        ...opening(),
        ...t.threadStart(4, "t2"),
        ...t.turnStart(5, "t2", "u2"),
        t.delta("t2", "u2", "se"),
        t.delta("t1", "u1", "fi"),
        ...t.reply("t2", "u2", "second"),
        ...t.reply("t1", "u1", "first"),
      ],
    ]);
    const first = await adapter.start(turnInput());
    const second = await adapter.start(turnInput());
    const [a, b] = await Promise.all([drain(first), drain(second)]);
    await finished();
    expect(said(a)).toEqual(["first"]);
    expect(said(b)).toEqual(["second"]);
    expect(a).toHaveLength(4);
    expect(b).toHaveLength(4);
  });

  it("ends a failed turn with an error", async () => {
    const { adapter } = setup([
      [...opening(), t.turnCompleted("t1", "u1", "failed", { message: "no quota" })],
    ]);
    const events = await drain(await adapter.start(turnInput()));
    expect(bare(events)).toEqual([{ type: "error", body: { message: "no quota" } }]);
  });

  it("gives a supplied key only to the child's environment", async () => {
    const key = "test-key-value";
    const { adapter, children, finished } = setup(
      [
        [
          ...t.handshake,
          ...t.threadStart(2, "t1", {
            config: { "shell_environment_policy.exclude": ["CODEX_API_KEY", "OPENAI_API_KEY"] },
          }),
          ...t.turnStart(3, "t1", "u1"),
          ...t.reply("t1", "u1", `the key is ${key}`),
        ],
      ],
      { keySupplier: async () => key },
    );
    const events = await drain(await adapter.start(turnInput()));
    await finished();

    const child = children[0]!;
    expect(child.env).toMatchObject({ CODEX_API_KEY: key, OPENAI_API_KEY: key });
    expect(child.args).toEqual(["app-server", "--disable", "shell_snapshot"]);
    // TDM-SEC-001: not sent to Codex in any call, and not in what the adapter reports.
    expect(JSON.stringify(child.received)).not.toContain(key);
    expect(JSON.stringify(events)).not.toContain(key);
    expect(said(events)).toEqual(["the key is [key removed]"]);
  });

  // TDM-SEC-001
  it("keeps a key from agent commands while the child that got it runs", async () => {
    const keys = ["test-key-value", undefined];
    const { adapter, children, finished } = setup(
      [
        [
          ...opening(),
          t.turnCompleted("t1", "u1"),
          ...t.threadStart(4, "t2"),
          ...t.turnStart(5, "t2", "u2"),
          t.turnCompleted("t2", "u2"),
          { exit: 0 },
        ],
        [...t.handshake, ...t.threadStart(2, "t3"), ...t.turnStart(3, "t3", "u3")],
      ],
      { keySupplier: async () => keys.shift() },
    );
    await drain(await adapter.start(turnInput()));
    await drain(await adapter.start(turnInput()));
    await adapter.start(turnInput());
    await finished();

    const excludes = children.map((child) =>
      child.received
        .filter(({ method }) => method === "thread/start")
        .map(({ params }) => {
          const { config } = params as { config: Record<string, unknown> };
          return config["shell_environment_policy.exclude"];
        }),
    );
    const names = ["CODEX_API_KEY", "OPENAI_API_KEY"];
    // The second child never had the key.
    expect(excludes).toEqual([[names, names], [undefined]]);
    expect(children[1]!.env).not.toHaveProperty("CODEX_API_KEY");
  });

  // TDM-SEC-001
  it("still keeps the key from commands when a replaced child exits late", async () => {
    const keys = ["test-key-value", "test-key-value", undefined];
    const { adapter, children, finished } = setup(
      [
        opening(),
        [
          ...opening("u2"),
          t.turnCompleted("t1", "u2"),
          ...t.threadStart(4, "t2", {
            config: { "shell_environment_policy.exclude": ["CODEX_API_KEY", "OPENAI_API_KEY"] },
          }),
          ...t.turnStart(5, "t2", "u3"),
        ],
      ],
      { keySupplier: async () => keys.shift() },
    );
    const lost = await adapter.start(turnInput());
    // The exit is held back until the next child runs.
    children[0]!.kill = () => true;
    children[0]!.stdout.end();
    expect(bare(await drain(lost)).at(-1)?.type).toBe("error");
    await drain(await adapter.start(turnInput()));
    children[0]!.exit(0);
    await adapter.start(turnInput());
    await finished();
  });

  it("leaves the environment alone without a key", async () => {
    const { adapter, children } = setup([[...opening(), t.turnCompleted("t1", "u1")]]);
    await drain(await adapter.start(turnInput()));
    expect(children[0]!.env).toEqual({ TANDEM_CODEX: "/fake/codex" });
    expect(children[0]!.args).toEqual(["app-server"]);
  });

  it("summarizes on a separate read-only thread that may do nothing", async () => {
    const { adapter, finished } = setup([
      [
        ...t.handshake,
        ...t.threadStart(2, "s1", {
          cwd: "/work",
          sandbox: "read-only",
          approvalPolicy: "never",
          config: { model_reasoning_effort: "low" },
        }),
        { client: { id: 3, method: "turn/start", params: { threadId: "s1" } } },
        { server: { id: 3, result: { turn: { id: "u1", status: "inProgress" } } } },
        {
          server: {
            id: 100,
            method: "item/fileChange/requestApproval",
            params: { threadId: "s1", turnId: "u1", itemId: "patch-1" },
          },
        },
        { client: { id: 100, result: { decision: "decline" } } },
        ...t.reply("s1", "u1", "short"),
      ],
    ]);
    await expect(adapter.summarize({ cwd: "/work", text: "long" })).resolves.toBe("short");
    await finished();
  });

  it("ends running turns when closed and takes no more", async () => {
    const { adapter } = setup([opening()]);
    const turn = await adapter.start(turnInput());
    await adapter.close();
    expect(bare(await drain(turn))).toEqual([done("interrupted")]);
    await expect(adapter.start(turnInput())).rejects.toThrow("closed");
  });
});

describe("a move to Codex", () => {
  // TDM-MOVE-001, PRD-04: a provider that does no work has not started.
  it("stays on the current provider when Codex accepts the turn and is signed out", async () => {
    const folder = makeFolder();
    const failure = { message: "401 not signed in" };
    const { adapter, finished } = setup([
      [
        ...t.handshake,
        ...t.threadStart(2, "t1"),
        { client: { id: 3, method: "turn/start", params: { threadId: "t1" } } },
        { server: { id: 3, result: { turn: { id: "u1", status: "inProgress" } } } },
        t.notice("error", { threadId: "t1", turnId: "u1", willRetry: false, error: failure }),
        t.turnCompleted("t1", "u1", "failed", failure),
      ],
    ]);
    const claude = new FakeAdapter("claude");
    const running = startHost(folder.data, {
      adapters: () => ({
        adapters: new Map<"claude" | "codex", CodexAdapter | FakeAdapter>([
          ["claude", claude],
          ["codex", adapter],
        ]),
        shared: { mcpServers: [] },
      }),
    });
    try {
      const project = await running.call("projects.add", { repoPath: folder.repo });
      const { id: chatId } = await running.call("chats.create", {
        projectId: project.id,
        provider: "claude",
      });
      claude.script({ steps: [say("ok")] });
      await running.call("chats.send", { chatId, text: "first" });
      await reaches(running, chatId, "idle");
      await running.call("chats.stageMove", { chatId, provider: "codex" });

      const refused = await running.refused("chats.send", { chatId, text: "carry on" });

      expect(refused).toMatchObject({ reason: "provider_failed" });
      const { chat, segments, events } = await reaches(running, chatId, "idle");
      expect(chat).toMatchObject({ currentProvider: "claude", stagedProvider: "codex" });
      expect(segments).toMatchObject([{ provider: "claude" }]);
      expect(events.map((event) => event.type)).not.toContain("provider_moved");
      expect(events.at(-1)).toMatchObject({
        type: "error",
        body: { message: "could not move: 401 not signed in" },
      });
      await finished();
    } finally {
      await running.host.close();
      folder.remove();
    }
  });
});
