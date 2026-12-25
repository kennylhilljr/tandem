// Interim version of the PRD-05 approval gate: every request waits for the user's answer. It has
// no rules, overrides, storage, audit log or timeout, and it never allows anything by itself.
// Open requests live in memory only; the chat service records requests and answers as events.
import { randomUUID } from "node:crypto";
import type { ApprovalDecision } from "../adapters/contract.js";
import type { ApprovalDecider, DeciderInput, PendingApproval } from "./decider.js";

export type ApprovalUpdate =
  | { type: "opened"; approval: PendingApproval }
  | { type: "settled"; approval: PendingApproval; decision: ApprovalDecision };

type Open = { approval: PendingApproval; resolve: (decision: ApprovalDecision) => void };

export class AskInChat implements ApprovalDecider {
  readonly #open = new Map<string, Open>();
  readonly #listener: (update: ApprovalUpdate) => void;

  constructor(listener: (update: ApprovalUpdate) => void) {
    this.#listener = listener;
  }

  request(input: DeciderInput): Promise<ApprovalDecision> {
    const approval: PendingApproval = { ...input, id: randomUUID() };
    return new Promise((resolve) => {
      this.#open.set(approval.id, { approval, resolve });
      try {
        this.#listener({ type: "opened", approval });
      } catch (error) {
        // Nobody may know about this request, so nobody could answer it.
        this.#open.delete(approval.id);
        throw error;
      }
    });
  }

  answer(id: string, decision: "allow" | "deny"): void {
    const open = this.#open.get(id);
    if (!open) {
      throw new Error(`No open approval request "${id}": it is unknown or already settled.`);
    }
    this.#settle(open, decision);
    this.#listener({ type: "settled", approval: open.approval, decision });
  }

  cancelAll(chatId: string): void {
    const cancelled = this.#ofChat(chatId);
    // Settle all of them first, so a failing listener cannot leave one open.
    for (const open of cancelled) this.#settle(open, "cancel");
    for (const { approval } of cancelled) {
      this.#listener({ type: "settled", approval, decision: "cancel" });
    }
  }

  pending(chatId: string): PendingApproval[] {
    return this.#ofChat(chatId).map((open) => open.approval);
  }

  #ofChat(chatId: string): Open[] {
    return [...this.#open.values()].filter((open) => open.approval.chatId === chatId);
  }

  #settle(open: Open, decision: ApprovalDecision): void {
    this.#open.delete(open.approval.id);
    open.resolve(decision);
  }
}
