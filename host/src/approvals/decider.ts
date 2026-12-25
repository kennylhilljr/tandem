// What the chat service asks before a provider's action goes ahead. The full approval gate
// (PRD-05) replaces the implementation behind this interface.
import type { ApprovalDecision, Provider } from "../adapters/contract.js";
import type { ApprovalRequest } from "../adapters/events.js";

export type DeciderInput = {
  chatId: string;
  segmentId: string;
  provider: Provider;
  request: ApprovalRequest;
};

// `id` stays the same for as long as the request is open and is never reused. It is not
// `request.requestId`, which is only unique within its turn.
export type PendingApproval = DeciderInput & { id: string };

export interface ApprovalDecider {
  request(input: DeciderInput): Promise<ApprovalDecision>;
  // Settles every open request of the chat as "cancel".
  cancelAll(chatId: string): void;
  // The chat's open requests, oldest first.
  pending(chatId: string): PendingApproval[];
}
