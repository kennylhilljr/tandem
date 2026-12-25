// Hand-written types for the part of the `codex app-server` protocol that Tandem uses. Nothing here
// is checked against a running binary yet. VERSIONS.md lists what the smoke check must confirm.
// Each message is one JSON object per line, without the "jsonrpc" field.

export type ApprovalPolicy = "untrusted" | "on-request" | "never";
export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export type ThreadOptions = {
  cwd?: string;
  model?: string;
  approvalPolicy?: ApprovalPolicy;
  sandbox?: SandboxMode;
  // Overrides of the Codex configuration, such as MCP servers.
  config?: Record<string, unknown>;
};

export type Thread = { id: string };

export type TurnStatus = "inProgress" | "completed" | "interrupted" | "failed";

export type TurnInfo = { id: string; status: TurnStatus; error?: { message: string } | null };

export type UserInput = { type: "text"; text: string };

// A Responses API history item, as `thread/inject_items` takes it.
export type HistoryItem = {
  type: "message";
  role: "user" | "assistant";
  content: { type: "input_text" | "output_text"; text: string }[];
};

export type ClientRequests = {
  initialize: {
    params: { clientInfo: { name: string; title: string; version: string } };
    result: { userAgent?: string };
  };
  "thread/start": { params: ThreadOptions; result: { thread: Thread } };
  "thread/resume": { params: ThreadOptions & { threadId: string }; result: { thread: Thread } };
  "thread/fork": { params: ThreadOptions & { threadId: string }; result: { thread: Thread } };
  "thread/inject_items": {
    params: { threadId: string; items: HistoryItem[] };
    result: Record<string, never>;
  };
  // Folders to read skills from besides the usual ones, for as long as the server runs.
  "skills/extraRoots/set": { params: { extraRoots: string[] }; result: Record<string, never> };
  "turn/start": {
    params: {
      threadId: string;
      input: UserInput[];
      cwd?: string;
      approvalPolicy?: ApprovalPolicy;
    };
    result: { turn: TurnInfo };
  };
  "turn/interrupt": {
    params: { threadId: string; turnId: string };
    result: Record<string, never>;
  };
};

export type ClientNotifications = { initialized: Record<string, never> };

export type ThreadItem =
  | { type: "agentMessage"; id: string; text: string }
  | {
      type: "commandExecution";
      id: string;
      command: string;
      cwd: string;
      status: "inProgress" | "completed" | "failed" | "declined";
      aggregatedOutput?: string | null;
      exitCode?: number | null;
    }
  | {
      type: "fileChange";
      id: string;
      changes: { path: string; kind: { type: "add" | "delete" | "update" }; diff?: string }[];
      status: "inProgress" | "completed" | "failed" | "declined";
    };

// The server sends more item types than these, so check `type` before using an item.
type ItemParams = { threadId: string; turnId: string; item: ThreadItem };
type DeltaParams = { threadId: string; turnId: string; itemId: string; delta: string };

export type ServerNotifications = {
  "turn/started": { threadId: string; turn: TurnInfo };
  "turn/completed": { threadId: string; turn: TurnInfo };
  "item/started": ItemParams;
  "item/completed": ItemParams;
  "item/agentMessage/delta": DeltaParams;
  "item/commandExecution/outputDelta": DeltaParams;
};

type ApprovalParams = { threadId: string; turnId: string; itemId: string; reason?: string | null };
type ApprovalResult = { decision: "accept" | "decline" | "cancel" };

export type ServerRequests = {
  "item/commandExecution/requestApproval": {
    params: ApprovalParams & { command?: string | null; cwd?: string | null };
    result: ApprovalResult;
  };
  "item/fileChange/requestApproval": { params: ApprovalParams; result: ApprovalResult };
};
