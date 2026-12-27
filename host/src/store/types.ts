// The stored entities (parent PRD section 7).
import type { ApprovalDecision, Provider } from "../adapters/contract.js";
import type { EventBodies } from "../adapters/events.js";

export const PROVIDERS = ["claude", "codex"] as const satisfies readonly Provider[];

export const CHAT_STATUSES = [
  "idle",
  "running",
  "awaiting_approval",
  "moving",
  "interrupted",
] as const;
export type ChatStatus = (typeof CHAT_STATUSES)[number];

export const PACKET_KINDS = ["handoff", "catch_up"] as const;
export type PacketKind = (typeof PACKET_KINDS)[number];

export type StoredEventBodies = EventBodies & {
  user_message: { text: string };
  // The time of the move is the event's own.
  provider_moved: { from: Provider; to: Provider; packetId: string; movedBy: "user" };
  approval_resolved: { requestId: string; decision: ApprovalDecision };
  turn_interrupted: { reason?: string };
};
export type StoredEventType = keyof StoredEventBodies;

// A record, so that the compiler reports a type that is missing here.
const eventTypes: Record<StoredEventType, true> = {
  message_delta: true,
  message_done: true,
  tool_started: true,
  tool_finished: true,
  file_changed: true,
  approval_requested: true,
  turn_done: true,
  error: true,
  user_message: true,
  provider_moved: true,
  approval_resolved: true,
  turn_interrupted: true,
};
export const EVENT_TYPES = Object.keys(eventTypes) as readonly StoredEventType[];

export type Project = {
  id: string;
  name: string;
  repoPath: string;
  defaultProvider: Provider;
};

export type Chat = {
  id: string;
  projectId: string;
  title: string;
  currentProvider: Provider;
  stagedProvider: Provider | null;
  status: ChatStatus;
  worktreePath: string;
  branch: string;
  baseCommit: string;
  // Milliseconds since the Unix epoch, as is every time in the store.
  lastActivityAt: number;
};

export type Segment = {
  id: string;
  chatId: string;
  // Starts at 1 in each chat.
  position: number;
  provider: Provider;
  providerRef: string | null;
  // The first event appended to the segment sets the start.
  startEventId: number | null;
  endEventId: number | null;
};

export type EventRecord = {
  [T in StoredEventType]: {
    id: number;
    chatId: string;
    segmentId: string;
    seq: number;
    type: T;
    body: StoredEventBodies[T];
    raw: unknown;
    time: number;
  };
}[StoredEventType];

export type HandoffPacket = {
  id: string;
  chatId: string;
  fromSegmentId: string;
  toSegmentId: string;
  kind: PacketKind;
  packet: unknown;
  time: number;
};

// A caller may choose an id, for example to create a worktree before the chat row.
export type NewProject = Omit<Project, "id"> & { id?: string };

export type NewChat = Omit<Chat, "id" | "stagedProvider" | "status" | "lastActivityAt"> & {
  id?: string;
};

export type NewSegment = Pick<Segment, "chatId" | "provider"> & {
  id?: string;
  providerRef?: string | null;
};

export type NewEvent = {
  [T in StoredEventType]: {
    chatId: string;
    segmentId: string;
    type: T;
    body: StoredEventBodies[T];
    raw?: unknown;
  };
}[StoredEventType];

export type NewHandoffPacket = Omit<HandoffPacket, "id" | "time">;

export type ProjectChanges = Partial<Pick<Project, "name" | "defaultProvider">>;

export type ChatChanges = Partial<
  Pick<Chat, "title" | "currentProvider" | "stagedProvider" | "status">
>;

export type SegmentChanges = Partial<
  Pick<Segment, "providerRef" | "startEventId" | "endEventId">
>;
