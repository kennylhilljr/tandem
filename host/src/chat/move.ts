// Carries out a staged provider move on the next send (PRD-04). The incoming provider is asked
// first, and nothing of the move is written until it does some work: a provider can accept a turn
// and only then find that it is signed out. It never branches on a provider name.
import { randomUUID } from "node:crypto";
import type { Provider, ProviderAdapter, SharedContext } from "../adapters/contract.js";
import type { ApprovalDecider } from "../approvals/decider.js";
import type { Store } from "../store/store.js";
import type { Chat, EventRecord, PacketKind, Segment } from "../store/types.js";
import type { WorktreeManager } from "../worktrees/manager.js";
import { buildPacket, renderPacket, type Packet } from "./packet.js";
import type { Summarizer } from "./summarizer.js";
import { TurnRunner, type TurnEvent, type TurnRecorder } from "./turn-runner.js";

// The move did not happen: the chat keeps its provider, and the move stays staged.
export class MoveError extends Error {
  readonly code = "move_failed";

  constructor(message: string) {
    super(message);
    this.name = "MoveError";
  }
}

export type MoveOptions = {
  store: Store;
  worktrees: WorktreeManager;
  decider: ApprovalDecider;
  shared: SharedContext;
  // The chat as it was before the move, with its staged provider.
  chat: Chat;
  message: string;
  // The staged provider, and its adapter if it has one.
  to: Provider;
  target: ProviderAdapter | undefined;
  // Writes the summary for the outgoing provider.
  summarizer: Summarizer;
  // Records what the new segment's turn does once the move is written.
  recorderFor(segmentId: string): TurnRecorder;
  onTurn(turn: TurnRunner): void;
  // Publishes the chat, followed by the events written here.
  publish(events: EventRecord[]): void;
};

export class ProviderMove {
  // Resolves once the move is written. Rejects with a MoveError when the chat did not move.
  readonly accepted: Promise<void>;

  readonly #options: MoveOptions;
  // Set by `stop`. It only matters while the provider has not been called yet.
  #stopRequested = false;
  #abandon: (() => void) | undefined;

  // The caller has already set the chat to moving.
  constructor(options: MoveOptions) {
    this.#options = options;
    this.accepted = this.#run();
  }

  // Gives the move up if the provider has not been called. A turn that has started is stopped
  // through its runner instead, which also gives the move up if the provider has done no work.
  stop(): void {
    this.#stopRequested = true;
    this.#abandon?.();
  }

  async #run(): Promise<void> {
    const { store, chat, to, message, shared, decider } = this.#options;
    // Lets the caller finish publishing that the chat is moving.
    await Promise.resolve();

    let target: ProviderAdapter;
    let current: Segment | undefined;
    let earlier: Segment | undefined;
    let packet: Packet | undefined;
    try {
      const segments = store.listSegments(chat.id);
      current = segments.at(-1);
      if (!this.#options.target) throw new Error(`no adapter for ${to}`);
      target = this.#options.target;
      earlier = segments.findLast(
        (segment) => segment.provider === to && segment.providerRef !== null,
      );
      // A chat that no provider has worked in has nothing to hand off.
      if (current) packet = await this.#unlessStopped(() => this.#packet(earlier));
      if (this.#stopRequested) throw stopped();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.#recordFailure(current, reason);
      try {
        store.updateChat(chat.id, { status: "idle" });
        this.#options.publish([]);
      } catch {
        // The chat stays moving in the store until `recover` at the next start.
      }
      throw new MoveError(reason);
    }

    const segmentId = randomUUID();
    const after = this.#options.recorderFor(segmentId);
    let ref = "";
    let moved = false;
    // Why the move did not happen, once that is known.
    let failure: string | undefined;
    let accept!: () => void;
    let refuse!: (error: MoveError) => void;
    const outcome = new Promise<void>((resolve, reject) => {
      accept = resolve;
      refuse = reject;
    });
    const fail = (reason: string) => {
      failure = reason;
      this.#recordFailure(current, reason);
    };
    const turn = new TurnRunner({
      adapter: target,
      decider,
      chatId: chat.id,
      segmentId,
      ref: earlier?.providerRef ?? null,
      input: {
        cwd: chat.worktreePath,
        message,
        ...(packet ? { seed: renderPacket(packet) } : {}),
        shared,
      },
      recorder: {
        saveRef: (accepted) => {
          ref = accepted;
        },
        // The first event that shows work writes the move, ahead of the event itself. If that
        // throws, the runner records the error and interrupts the new turn.
        record: (event, status) => {
          if (!moved) {
            if (!showsWork(event)) {
              if (event.type === "error") fail(event.body.message);
              else if (event.type === "turn_done") fail(stopped().message);
              return;
            }
            const events = this.#commit(current, segmentId, ref, packet);
            moved = true;
            this.#options.publish(events);
            accept();
          }
          after.record(event, status);
        },
        // The turn goes on, and the move may still happen.
        recordRefusedStop: (event) => {
          if (moved) return after.record(event);
          if (event.type !== "error") return;
          this.#append(current, event.body.message);
          // The move had already failed, and the caller need not wait for the provider to stop.
          if (failure !== undefined) refuse(new MoveError(failure));
        },
        finish: () => {
          if (!moved) refuse(new MoveError(failure ?? "the provider did no work"));
          after.finish();
        },
      },
    });
    this.#options.onTurn(turn);
    await outcome;
  }

  async #packet(earlier: Segment | undefined): Promise<Packet> {
    const { store, worktrees, chat } = this.#options;
    const gitState = await worktrees.gitState(chat.worktreePath, chat.baseCommit);
    // The move may have been given up meanwhile, and the chat may be doing something else.
    if (this.#stopRequested) throw stopped();
    const all = store.listEvents(chat.id);
    const kind: PacketKind = earlier ? "catch_up" : "handoff";
    const events = earlier
      ? all.slice(all.findIndex((event) => event.id === earlier.endEventId) + 1)
      : all;
    // A call already made cannot be cancelled, but a stopped move makes no more of them.
    const summarizer: Summarizer = {
      summarize: async (input) => {
        if (this.#stopRequested) throw stopped();
        return this.#options.summarizer.summarize(input);
      },
    };
    return buildPacket({ kind, events, gitState, summarizer, cwd: chat.worktreePath });
  }

  // Summaries can take minutes, so a stop does not wait for them.
  #unlessStopped<T>(work: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.#stopRequested) return reject(stopped());
      this.#abandon = () => reject(stopped());
      work().then(resolve, reject);
    });
  }

  // Writes the whole move, with the message that caused it, as one unit.
  #commit(
    current: Segment | undefined,
    segmentId: string,
    ref: string,
    packet: Packet | undefined,
  ): EventRecord[] {
    const { store, chat, to, message } = this.#options;
    const chatId = chat.id;
    return store.transaction(() => {
      const events: EventRecord[] = [];
      if (current) {
        const last = store.listEvents(chatId).findLast((event) => event.segmentId === current.id);
        store.updateSegment(current.id, { endEventId: last?.id ?? null });
      }
      store.createSegment({ id: segmentId, chatId, provider: to, providerRef: ref });
      if (current && packet) {
        const { id: packetId } = store.createPacket({
          chatId,
          fromSegmentId: current.id,
          toSegmentId: segmentId,
          kind: packet.kind,
          packet,
        });
        events.push(
          store.appendEvent({
            chatId,
            segmentId,
            type: "provider_moved",
            body: { from: current.provider, to, packetId, movedBy: "user" },
          }),
        );
      }
      events.push(
        store.appendEvent({ chatId, segmentId, type: "user_message", body: { text: message } }),
      );
      store.updateChat(chatId, { currentProvider: to, stagedProvider: null, status: "running" });
      return events;
    });
  }

  #recordFailure(current: Segment | undefined, reason: string): void {
    this.#append(current, `could not move: ${reason}`);
  }

  // Shown in the segment the chat stays on. A chat with no segment has nowhere to hold it.
  #append(current: Segment | undefined, message: string): void {
    if (!current) return;
    const { store, chat } = this.#options;
    try {
      const event = store.appendEvent({
        chatId: chat.id,
        segmentId: current.id,
        type: "error",
        body: { message },
      });
      this.#options.publish([event]);
    } catch {
      // The store cannot take the error either. The caller is still told.
    }
  }
}

// Whether an event shows that the provider is working. A failed or stopped turn does not by itself,
// and an answer to an approval only follows a request.
function showsWork(event: TurnEvent): boolean {
  if (event.type === "error" || event.type === "approval_resolved") return false;
  return event.type !== "turn_done" || event.body.status === "completed";
}

function stopped(): Error {
  return new Error("the move was stopped");
}
