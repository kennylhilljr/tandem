// Stages and cancels provider moves (PRD-04), and keeps the operations on one chat apart. Carrying
// a staged move out happens on the next send and is not built here.
import type { Provider } from "../adapters/contract.js";
import type { WhenRunning } from "../protocol/types.js";
import type { Chat } from "../store/types.js";

// Runs the operations on one chat one at a time, in the order they were asked for. A turn itself
// is never queued, only the operations that start, stop or change it.
export class ChatQueue {
  // Settles when the last operation asked for on the chat is over.
  readonly #tails = new Map<string, Promise<void>>();

  // With nothing ahead of it, `work` starts before this returns.
  run<T>(chatId: string, work: () => T | Promise<T>): Promise<T> {
    const before = this.#tails.get(chatId);
    let release!: () => void;
    const tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Set before `work` starts, so that what it publishes cannot cut in.
    this.#tails.set(chatId, tail);
    const result = before ? before.then(work) : new Promise<T>((resolve) => resolve(work()));
    const done = () => {
      if (this.#tails.get(chatId) === tail) this.#tails.delete(chatId);
      release();
    };
    result.then(done, done);
    return result;
  }
}

// What staging needs from the chat service. Each call is made while the chat's place in the queue
// is held.
export type StagingChat = {
  // Throws for a chat that does not exist.
  read(): Chat;
  // A turn is running or an approval is pending.
  busy(): boolean;
  // Cancels pending approvals, stops the turn and waits until its stream has ended.
  interrupt(): Promise<void>;
  // Stores the staged provider and publishes the change.
  save(stagedProvider: Provider | null): Chat;
};

export type StagingRefusal = "choice_required" | "move_in_progress";

export class StagingError extends Error {
  constructor(
    readonly code: StagingRefusal,
    message: string,
  ) {
    super(message);
    this.name = "StagingError";
  }
}

export async function stageMove(
  chat: StagingChat,
  provider: Provider,
  whenRunning?: WhenRunning,
): Promise<Chat> {
  // Staging the current provider takes the move back, whatever the turn is doing.
  if (provider === chat.read().currentProvider) return cancelMove(chat);
  refuseWhileMoving(chat.read());
  if (chat.busy()) {
    if (whenRunning === undefined) {
      throw new StagingError("choice_required", "choose when to move: a turn is running");
    }
    if (whenRunning === "stop_now") {
      try {
        await chat.interrupt();
      } catch (error) {
        // A turn that ended by itself leaves nothing to stop.
        if (chat.busy()) throw error;
      }
    }
  }
  return chat.save(provider);
}

export function cancelMove(chat: StagingChat): Chat {
  const current = chat.read();
  refuseWhileMoving(current);
  // Nothing is written, so the chat keeps its place in the list.
  return current.stagedProvider === null ? current : chat.save(null);
}

function refuseWhileMoving(chat: Chat): void {
  if (chat.status === "moving") {
    throw new StagingError("move_in_progress", "this chat is already moving");
  }
}
