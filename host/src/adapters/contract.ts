// The provider adapter contract (PRD-02, parent PRD section 6.1). Everything that differs between
// providers stays behind it.
import type { AgentEvent, ApprovalRequest } from "./events.js";

export type Provider = "claude" | "codex";

export type McpServer =
  | { name: string; command: string; args?: readonly string[] }
  | { name: string; url: string };

// Every adapter receives the same value (TDM-CTX-001).
export type SharedContext = {
  mcpServers: readonly McpServer[];
  skillFolder?: string;
};

// "deny" refuses the action and the turn goes on. "cancel" refuses it and stops the turn, which
// then ends with turn_done and the status "interrupted".
export type ApprovalDecision = "allow" | "deny" | "cancel";

export type ApprovalHandler = (request: ApprovalRequest) => Promise<ApprovalDecision>;

export type TurnInput = {
  cwd: string;
  message: string;
  // Context for the provider to read before the message, such as a handoff packet.
  seed?: string;
  shared: SharedContext;
  // The adapter emits approval_requested, then calls this. An interrupted turn stops waiting for
  // the answer.
  onApproval: ApprovalHandler;
};

export type Turn = {
  // Opaque to callers. Store it and pass it back to reach the same provider conversation.
  ref: string;
  // Iterate once. It always ends after turn_done or error, including after an interrupt, and
  // reports failures as error events instead of throwing.
  events: AsyncIterable<AgentEvent>;
};

export type SummarizeInput = { cwd: string; text: string };

// Returns a provider key, or nothing to use the provider's own sign-in. Adapters hold the key in
// memory only: never in events, raw payloads, logs or files.
export type KeySupplier = () => Promise<string | undefined>;

export type AdapterOptions = { keySupplier?: KeySupplier };

export interface ProviderAdapter {
  readonly provider: Provider;
  // Both resolve when the provider accepts the turn. A rejection means the turn never started.
  start(input: TurnInput): Promise<Turn>;
  send(ref: string, input: TurnInput): Promise<Turn>;
  // Stops the running turn. Does nothing if no turn is running.
  interrupt(ref: string): Promise<void>;
  // Reattaches to a conversation after an app restart.
  resume(ref: string): Promise<void>;
  // Branches the conversation and returns the new ref.
  fork(ref: string): Promise<string>;
  // One call with no tools. It does not affect any chat.
  summarize(input: SummarizeInput): Promise<string>;
  close(): Promise<void>;
}
