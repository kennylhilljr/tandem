// The local protocol between the UI, the shell and the agent host: one JSON object per line on the
// host's stdin and stdout. This module holds types only, so the UI can import it as
// `@tandem/host/protocol` without pulling in host code.
import type { ApprovalDecision, Provider } from "../adapters/contract.js";
import type { PendingApproval } from "../approvals/decider.js";
import type { Chat, EventRecord, HandoffPacket, Project, Segment } from "../store/types.js";

export type { ApprovalDecision, Provider } from "../adapters/contract.js";
export type { ApprovalRequest } from "../adapters/events.js";
export type { PendingApproval } from "../approvals/decider.js";
export type {
  Chat,
  ChatStatus,
  HandoffPacket,
  PacketKind,
  Project,
  Segment,
  StoredEventType,
} from "../store/types.js";

// A stored event without the provider's raw payload, which stays in the host.
export type ChatEvent = EventRecord extends infer R
  ? R extends EventRecord
    ? Omit<R, "raw">
    : never
  : never;

export type ChatDetail = { chat: Chat; segments: Segment[]; events: ChatEvent[] };

// What to do with a move that is staged while a turn runs (PRD-04).
export type WhenRunning = "after_turn" | "stop_now";

export type NoParams = Record<string, never>;

// Every method the UI can call. The keys are the method names on the wire.
export interface HostApi {
  "projects.list"(params: NoParams): Promise<Project[]>;
  "projects.add"(params: {
    repoPath: string;
    name?: string;
    defaultProvider?: Provider;
  }): Promise<Project>;
  // Newest activity first.
  "chats.list"(params: { projectId: string }): Promise<Chat[]>;
  "chats.get"(params: { chatId: string }): Promise<ChatDetail>;
  "chats.create"(params: { projectId: string; provider: Provider; title?: string }): Promise<Chat>;
  // Resolves when the turn is accepted. Its events arrive as pushes.
  "chats.send"(params: { chatId: string; text: string }): Promise<null>;
  "chats.interrupt"(params: { chatId: string }): Promise<null>;
  "chats.stageMove"(params: {
    chatId: string;
    provider: Provider;
    whenRunning?: WhenRunning;
  }): Promise<Chat>;
  "chats.cancelMove"(params: { chatId: string }): Promise<Chat>;
  "approvals.pending"(params: { chatId: string }): Promise<PendingApproval[]>;
  // `approvalId` is `PendingApproval.id`, not the provider's request id.
  "approvals.answer"(params: {
    approvalId: string;
    decision: Exclude<ApprovalDecision, "cancel">;
  }): Promise<null>;
  // The packet that seeded a segment, or null if it had none.
  "packets.get"(params: { chatId: string; toSegmentId: string }): Promise<HandoffPacket | null>;
  // Whether a key is stored for each provider. A key is never sent to the UI.
  "keys.status"(params: NoParams): Promise<Record<Provider, boolean>>;
  "keys.set"(params: { provider: Provider; key: string }): Promise<null>;
  "keys.remove"(params: { provider: Provider }): Promise<null>;
}

export type HostMethod = keyof HostApi;
export type HostParams<M extends HostMethod> = Parameters<HostApi[M]>[0];
export type HostResult<M extends HostMethod> = Awaited<ReturnType<HostApi[M]>>;

export type RequestId = string | number;

export type RequestMessage = {
  [M in HostMethod]: { kind: "request"; id: RequestId; method: M; params: HostParams<M> };
}[HostMethod];

export type ErrorCode =
  | "parse_error"
  | "line_too_long"
  | "invalid_request"
  | "unknown_method"
  | "invalid_params"
  // The host refused or could not do what was asked. `reason` says why.
  | "failed"
  | "internal";

// Every reason a request can fail that the user is told about. The server holds the text of each.
export type FailureReason =
  | "not_found"
  | "not_a_repository"
  | "turn_running"
  // A turn is running, so staging a move must say what to do with it.
  | "choice_required"
  | "approval_settled"
  | "provider_failed"
  | "keychain_failed"
  // The method belongs to a feature that is not built yet.
  | "not_available";

// The message is fixed text of the protocol. It never quotes the request.
export type ProtocolError =
  | { code: Exclude<ErrorCode, "failed">; message: string }
  | { code: "failed"; reason: FailureReason; message: string };

// `id` is null when the host could not read one from the line it is answering.
export type ResponseMessage = { kind: "response" } & (
  | { id: RequestId; result: unknown }
  | { id: RequestId | null; error: ProtocolError }
);

export type Push =
  | { type: "event_added"; event: ChatEvent }
  | { type: "chat_changed"; chat: Chat };

export type PushMessage = { kind: "push" } & Push;

// Keychain messages pass between the host and the shell only. The shell must never forward them to
// the webview or log them, because they carry keys.
export type KeychainOperation =
  | { action: "get"; provider: Provider }
  | { action: "set"; provider: Provider; key: string }
  | { action: "delete"; provider: Provider };

export type KeychainRequestMessage = { kind: "keychain_request"; id: string } & KeychainOperation;

// `key` answers "get" and is left out when no key is stored.
export type KeychainResponseMessage = { kind: "keychain_response"; id: string } & (
  | { ok: true; key?: string }
  | { ok: false; error: { code: string; message: string } }
);

export type HostToShellMessage = ResponseMessage | PushMessage | KeychainRequestMessage;
export type ShellToHostMessage = RequestMessage | KeychainResponseMessage;
