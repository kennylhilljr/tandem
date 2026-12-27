// Runs one turn on one adapter: calls the provider, records what it streams, and carries approval
// requests to the decider and the answers back.
import type {
  ApprovalDecision,
  ProviderAdapter,
  Turn,
  TurnInput,
} from "../adapters/contract.js";
import { endsTurn, type AgentEvent, type ApprovalRequest } from "../adapters/events.js";
import type { ApprovalDecider } from "../approvals/decider.js";
import type { ChatStatus, NewEvent } from "../store/types.js";

// An event of this turn. The recorder adds the chat and segment.
export type TurnEvent = NewEvent extends infer E
  ? E extends NewEvent
    ? Omit<E, "chatId" | "segmentId">
    : never
  : never;

export type TurnRecorder = {
  // Commits the event and any new status together, then publishes them.
  record(event: TurnEvent, status?: ChatStatus): void;
  // Takes the error for a refused stop, which unlike other errors does not end the turn. `record`
  // takes it when this is missing.
  recordRefusedStop?(event: TurnEvent): void;
  saveRef(ref: string): void;
  // The turn is over: the chat can take another one and returns to idle.
  finish(): void;
};

export type TurnOptions = {
  adapter: ProviderAdapter;
  decider: ApprovalDecider;
  recorder: TurnRecorder;
  chatId: string;
  segmentId: string;
  // Null starts a new provider conversation.
  ref: string | null;
  input: Omit<TurnInput, "onApproval">;
};

// `recorded` resolves once the request is in the store, or when there is no more reason to wait.
type Slot = { recorded: Promise<void>; release: () => void };

export class TurnRunner {
  // Resolves when the provider has accepted or refused the turn.
  readonly accepted: Promise<void>;
  // Resolves when the turn is over. Neither promise rejects.
  readonly done: Promise<void>;

  readonly #options: TurnOptions;
  // Request ids recorded and not yet answered.
  readonly #open = new Set<string>();
  readonly #slots = new Map<string, Slot>();
  #ref: string | undefined;
  #stopping = false;
  // No more events are read, so an approval not yet recorded never will be.
  #unread = false;
  // The provider reported the end of the turn itself.
  #completed = false;
  // The turn is closing or closed, so no new stop may be sent to the provider.
  #over = false;
  // The interrupt call now waiting on the provider.
  #stop: Promise<void> | undefined;
  #markAccepted!: () => void;
  #markStopped!: () => void;
  // Resolves when the provider has taken an interrupt.
  readonly #stopped = new Promise<void>((resolve) => {
    this.#markStopped = resolve;
  });

  constructor(options: TurnOptions) {
    this.#options = options;
    this.accepted = new Promise((resolve) => {
      this.#markAccepted = resolve;
    });
    this.done = this.#run();
  }

  async interrupt(): Promise<void> {
    this.#stopping = true;
    this.#cancelPending();
    for (const requestId of [...this.#open]) this.#answer(requestId, "cancel");
    // The provider cannot be stopped until it has accepted the turn.
    if (this.#ref === undefined) await this.accepted;
    if (this.#ref !== undefined && !this.#over) await this.#stopProvider(this.#ref);
    await this.done;
  }

  async #run(): Promise<void> {
    const { adapter, recorder, ref, input } = this.#options;
    // Lets the caller finish publishing that the chat is running before the provider is called.
    await Promise.resolve();
    try {
      let turn: Turn;
      try {
        const request: TurnInput = { ...input, onApproval: (asked) => this.#approve(asked) };
        turn = ref === null ? await adapter.start(request) : await adapter.send(ref, request);
      } catch (error) {
        this.#fail(error);
        return;
      }
      this.#ref = turn.ref;
      try {
        recorder.saveRef(turn.ref);
        this.#markAccepted();
        await this.#consume(turn.events);
      } catch (error) {
        this.#release();
        this.#fail(error);
        this.#markAccepted();
        // Nothing reads the stream any more, so the provider must not go on working.
        await this.#cleanUp(turn.ref);
      }
    } finally {
      this.#release();
      // An interrupt still on its way could reach the next turn on the same ref. Set first, so
      // that none starts while this waits for the last one. Later callers wait for `done`.
      this.#over = true;
      await this.#stop?.catch(() => {});
      this.#close();
      this.#markAccepted();
    }
  }

  async #consume(events: AsyncIterable<AgentEvent>): Promise<void> {
    for await (const event of events) {
      if (endsTurn(event)) {
        this.#completed = true;
        // Answers go before the event that ends the turn.
        this.#cancelOpen();
        this.#options.recorder.record(event);
        return;
      }
      if (event.type === "approval_requested") {
        const { requestId } = event.body;
        this.#open.add(requestId);
        this.#options.recorder.record(event, "awaiting_approval");
        this.#slot(requestId).release();
      } else {
        this.#options.recorder.record(event);
      }
    }
    throw new Error("the provider's stream ended before the turn was done");
  }

  async #approve(request: ApprovalRequest): Promise<ApprovalDecision> {
    const { decider, chatId, segmentId, adapter } = this.#options;
    const { requestId } = request;
    if (this.#unread) return "cancel";
    await this.#slot(requestId).recorded;
    if (!this.#open.has(requestId)) return "cancel";
    let decision: ApprovalDecision = "cancel";
    if (!this.#stopping) {
      try {
        const provider = adapter.provider;
        decision = await decider.request({ chatId, segmentId, provider, request });
      } catch {
        decision = "deny";
      }
    }
    // An interrupt or the end of the turn may have cancelled the request while it was waiting.
    if (!this.#open.has(requestId)) return "cancel";
    try {
      this.#answer(requestId, decision);
    } catch {
      // An action whose approval could not be recorded must not go ahead.
      return "cancel";
    }
    return decision;
  }

  #answer(requestId: string, decision: ApprovalDecision): void {
    // Closed before publishing, so a listener that interrupts now does not answer it again.
    if (!this.#open.delete(requestId)) return;
    const status: ChatStatus = this.#open.size > 0 ? "awaiting_approval" : "running";
    try {
      this.#options.recorder.record(
        { type: "approval_resolved", body: { requestId, decision } },
        status,
      );
    } catch (error) {
      this.#open.add(requestId);
      throw error;
    }
  }

  #slot(requestId: string): Slot {
    let slot = this.#slots.get(requestId);
    if (slot === undefined) {
      let release!: () => void;
      const recorded = new Promise<void>((resolve) => {
        release = resolve;
      });
      slot = { recorded, release };
      this.#slots.set(requestId, slot);
    }
    return slot;
  }

  #cancelPending(): void {
    try {
      this.#options.decider.cancelAll(this.#options.chatId);
    } catch {
      // The turn is stopped or over either way.
    }
  }

  #cancelOpen(): void {
    if (this.#open.size === 0) return;
    this.#cancelPending();
    for (const requestId of [...this.#open]) this.#answer(requestId, "cancel");
  }

  // Every caller shares the call already waiting, so none overtakes another. A later caller tries
  // again. Rejects only while the provider may still be working.
  #stopProvider(ref: string): Promise<void> {
    // Called inside `then`, so an adapter that throws at once is handled like one that rejects.
    const call = () => this.#options.adapter.interrupt(ref);
    this.#stop ??= Promise.resolve().then(call).then(
      () => {
        this.#stop = undefined;
        this.#markStopped();
      },
      (error: unknown) => {
        this.#stop = undefined;
        if (this.#completed) return;
        // The turn goes on, so it may ask for approval again.
        this.#stopping = false;
        try {
          const message = `could not stop: ${text(error)}`;
          const refused: TurnEvent = { type: "error", body: { message } };
          const { recorder } = this.#options;
          if (recorder.recordRefusedStop) recorder.recordRefusedStop(refused);
          else recorder.record(refused);
        } catch {
          // The store cannot take the error either.
        }
        throw error;
      },
    );
    return this.#stop;
  }

  // Returns once the provider has stopped. If it refuses, the turn is held, and the chat stays
  // busy, until a later interrupt succeeds or the app restarts.
  async #cleanUp(ref: string): Promise<void> {
    try {
      await this.#stopProvider(ref);
    } catch {
      await this.#stopped;
    }
  }

  // Lets every approval callback return, so that a provider waiting on one can stop.
  #release(): void {
    this.#unread = true;
    for (const slot of this.#slots.values()) slot.release();
  }

  // A failure to record stays with this chat: it must not reach the caller or another turn.
  #fail(error: unknown): void {
    try {
      this.#cancelOpen();
      this.#options.recorder.record({ type: "error", body: { message: text(error) } });
    } catch {
      // The store cannot take the error either.
    }
  }

  #close(): void {
    try {
      this.#options.recorder.finish();
    } catch {
      // The chat stays running in the store until `recover` at the next start.
    }
  }
}

function text(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
