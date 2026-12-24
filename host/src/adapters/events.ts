// Normalized events (parent PRD section 6.2). The transcript stores these, so a chat renders the
// same way whichever provider produced it.

// What a provider asks permission for. `requestId` is unique within its turn.
export type ApprovalRequest = { requestId: string; reason?: string } & (
  | { kind: "command"; command: string; cwd: string }
  | { kind: "file_change"; paths: string[] }
  | { kind: "tool"; tool: string; input: unknown }
);

export type EventBodies = {
  message_delta: { messageId: string; text: string };
  // `text` is the whole message, not the last delta.
  message_done: { messageId: string; text: string };
  tool_started: { toolId: string; name: string; input: unknown };
  tool_finished: { toolId: string; status: "ok" | "failed"; output?: string };
  file_changed: { path: string; change: "added" | "modified" | "deleted"; diff?: string };
  approval_requested: ApprovalRequest;
  // A turn that failed ends with `error` instead.
  turn_done: { status: "completed" | "interrupted" };
  error: { message: string };
};

export type EventType = keyof EventBodies;

// An event without its raw payload, discriminated on `type`.
export type NormalizedEvent = {
  [T in EventType]: { type: T; body: EventBodies[T] };
}[EventType];

// `raw` is the provider's own payload, kept alongside the normalized body. It must never hold a key.
export type AgentEvent = NormalizedEvent & { raw: unknown };

// True for the events that end a turn's stream.
export function endsTurn(event: NormalizedEvent): boolean {
  return event.type === "turn_done" || event.type === "error";
}
