// Hand-written `codex app-server` transcripts (PRD-02). "client" lines are what the adapter must
// write, matched as a subset. "server" lines are what the child writes back.

export type Message = Record<string, unknown>;
export type Line = { client: Message } | { server: Message } | { exit: number };

export const handshake: Line[] = [
  { client: { id: 1, method: "initialize" } },
  { server: { id: 1, result: {} } },
  { client: { method: "initialized" } },
];

// One request and its successful response.
export function call(id: number, method: string, params: Message, result: Message = {}): Line[] {
  return [{ client: { id, method, params } }, { server: { id, result } }];
}

export const threadStart = (id: number, threadId: string, params: Message = {}) =>
  call(id, "thread/start", params, { thread: { id: threadId } });

export const turnStart = (id: number, threadId: string, turnId: string, text = "hello") =>
  call(
    id,
    "turn/start",
    { threadId, input: [{ type: "text", text }] },
    { turn: { id: turnId, status: "inProgress" } },
  );

export const notice = (method: string, params: Message): Line => ({ server: { method, params } });

export const item = (
  stage: "started" | "completed",
  threadId: string,
  turnId: string,
  body: Message,
) => notice(`item/${stage}`, { threadId, turnId, item: body });

export const delta = (threadId: string, turnId: string, text: string) =>
  notice("item/agentMessage/delta", { threadId, turnId, itemId: `message-${turnId}`, delta: text });

export const message = (threadId: string, turnId: string, text: string) =>
  item("completed", threadId, turnId, { type: "agentMessage", id: `message-${turnId}`, text });

export const turnCompleted = (
  threadId: string,
  turnId: string,
  status = "completed",
  error?: Message,
) => notice("turn/completed", { threadId, turn: { id: turnId, status, ...(error ? { error } : {}) } });

// A whole short turn that says one thing.
export const reply = (threadId: string, turnId: string, text: string): Line[] => [
  delta(threadId, turnId, text),
  message(threadId, turnId, text),
  turnCompleted(threadId, turnId),
];

const command = { type: "commandExecution", id: "cmd-1", command: "npm test", cwd: "/work" };
const patch = {
  type: "fileChange",
  id: "patch-1",
  changes: [
    { path: "/work/a.ts", kind: { type: "add" }, diff: "+a" },
    { path: "/work/b.ts", kind: { type: "update", move_path: "/work/c.ts" }, diff: "" },
  ],
};

export const streaming: Line[] = [
  notice("turn/started", { threadId: "t1", turn: { id: "u1", status: "inProgress" } }),
  delta("t1", "u1", "Hel"),
  delta("t1", "u1", "lo"),
  message("t1", "u1", "Hello"),
  item("started", "t1", "u1", { ...command, status: "inProgress" }),
  item("completed", "t1", "u1", {
    ...command,
    status: "completed",
    aggregatedOutput: "1 passed",
    exitCode: 0,
  }),
  item("started", "t1", "u1", { type: "mcpToolCall", id: "mcp-1", server: "ctxd", tool: "find" }),
  item("completed", "t1", "u1", {
    type: "mcpToolCall",
    id: "mcp-1",
    server: "ctxd",
    tool: "find",
    status: "failed",
    error: { message: "not found" },
  }),
  item("completed", "t1", "u1", { ...patch, status: "completed" }),
  notice("error", {
    threadId: "t1",
    turnId: "u1",
    willRetry: true,
    error: { message: "retrying" },
  }),
  turnCompleted("t1", "u1"),
];

// Both approval requests, and two server requests Tandem does not take.
export const approvals: Line[] = [
  item("started", "t1", "u1", { ...command, status: "inProgress" }),
  {
    server: {
      id: 100,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "t1", turnId: "u1", itemId: "cmd-1", reason: "needs network" },
    },
  },
  { client: { id: 100, result: { decision: "accept" } } },
  item("started", "t1", "u1", { ...patch, status: "inProgress" }),
  {
    server: {
      id: 101,
      method: "item/fileChange/requestApproval",
      params: { threadId: "t1", turnId: "u1", itemId: "patch-1" },
    },
  },
  { client: { id: 101, result: { decision: "decline" } } },
  { server: { id: 102, method: "item/permissions/requestApproval", params: { threadId: "t1" } } },
  { client: { id: 102, error: { code: -32601 } } },
  { server: { id: 103, method: "item/tool/requestUserInput", params: { threadId: "t1" } } },
  { client: { id: 103, error: { code: -32601 } } },
  turnCompleted("t1", "u1"),
];
