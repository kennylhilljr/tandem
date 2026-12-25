// A scriptable stand-in for a provider adapter. It starts no process and opens no connection.
import type {
  AdapterOptions,
  ApprovalDecision,
  Provider,
  ProviderAdapter,
  SharedContext,
  SummarizeInput,
  Turn,
  TurnInput,
} from "../../src/adapters/contract.js";
import {
  endsTurn,
  type AgentEvent,
  type ApprovalRequest,
  type NormalizedEvent,
} from "../../src/adapters/events.js";

// Holds a slow turn until the test opens it. `reached` resolves when a turn arrives at the gate.
export type Gate = {
  open(): void;
  arrive(): void;
  opened: Promise<void>;
  reached: Promise<void>;
};

// Promise.withResolvers is newer than the ES2023 library this project targets.
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export function createGate(): Gate {
  const opened = deferred();
  const reached = deferred();
  return {
    open: () => opened.resolve(),
    arrive: () => reached.resolve(),
    opened: opened.promise,
    reached: reached.promise,
  };
}

// An approval has its own step, which emits approval_requested and asks the handler.
type EmittedEvent = Exclude<NormalizedEvent, { type: "approval_requested" }>;

export type Step = { emit: EmittedEvent } | { approval: ApprovalRequest } | { wait: Gate };

// What the next start or send does. A script with `reject` fails before acceptance. A script
// whose steps have no turn_done or error completes the turn after the last step.
export type TurnScript = { reject: string } | { steps: Step[] };

type TurnRecord = {
  cwd: string;
  message: string;
  seed?: string;
  shared: SharedContext;
  // Stays false when the key lookup fails.
  keySupplied: boolean;
};

export type Call =
  // `ref` is missing on a start that was rejected.
  | ({ op: "start"; ref?: string } & TurnRecord)
  | ({ op: "send"; ref: string } & TurnRecord)
  | { op: "interrupt" | "resume" | "fork"; ref: string }
  | { op: "summarize"; cwd: string; text: string }
  | { op: "approval"; ref: string; request: ApprovalRequest; decision: ApprovalDecision }
  | { op: "close" };

class EventStream implements AsyncIterable<AgentEvent> {
  readonly #events: AgentEvent[] = [];
  #changed = deferred();
  readonly #done = deferred();
  ended = false;
  // Resolves when the turn ends, so a waiting turn can stop waiting.
  readonly done = this.#done.promise;

  // Events after the one that ends the turn are dropped.
  push(event: AgentEvent): void {
    if (this.ended) return;
    this.#events.push(event);
    if (endsTurn(event)) {
      this.ended = true;
      this.#done.resolve();
    }
    this.#changed.resolve();
    this.#changed = deferred();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<AgentEvent> {
    for (let next = 0; ; ) {
      const event = this.#events[next];
      if (event) {
        next += 1;
        yield event;
      } else if (this.ended) {
        return;
      } else {
        await this.#changed.promise;
      }
    }
  }
}

type RunningTurn = { stream: EventStream; raw: Record<string, unknown> };

export class FakeAdapter implements ProviderAdapter {
  readonly calls: Call[] = [];
  readonly #scripts: TurnScript[] = [];
  readonly #summaries: string[] = [];
  readonly #running = new Map<string, RunningTurn>();
  // Every ref issued or passed in, so a new ref never names an existing conversation.
  readonly #knownRefs = new Set<string>();
  #refs = 0;
  #closed = false;

  constructor(
    readonly provider: Provider,
    private readonly options: AdapterOptions = {},
  ) {}

  // Queues scripts. Each start or send takes the next one.
  script(...scripts: TurnScript[]): void {
    this.#scripts.push(...scripts);
  }

  // Queues answers for summarize. Without one it returns "summary: " and the text.
  scriptSummary(...summaries: string[]): void {
    this.#summaries.push(...summaries);
  }

  isRunning(ref: string): boolean {
    const turn = this.#running.get(ref);
    return turn !== undefined && !turn.stream.ended;
  }

  async start(input: TurnInput): Promise<Turn> {
    const call: Call = { op: "start", ...this.#record(input) };
    this.calls.push(call);
    call.keySupplied = await this.#lookUpKey();
    const script = this.#accept();
    call.ref = this.#newRef();
    return this.#run(call.ref, input, script);
  }

  async send(ref: string, input: TurnInput): Promise<Turn> {
    const call: Call = { op: "send", ref, ...this.#record(input) };
    this.calls.push(call);
    this.#knownRefs.add(ref);
    call.keySupplied = await this.#lookUpKey();
    if (this.isRunning(ref)) throw new Error(`a turn is already running on ${ref}`);
    return this.#run(ref, input, this.#accept());
  }

  async interrupt(ref: string): Promise<void> {
    this.calls.push({ op: "interrupt", ref });
    this.#stop(ref);
  }

  async resume(ref: string): Promise<void> {
    this.calls.push({ op: "resume", ref });
    this.#knownRefs.add(ref);
    this.#checkOpen();
  }

  async fork(ref: string): Promise<string> {
    this.calls.push({ op: "fork", ref });
    this.#knownRefs.add(ref);
    this.#checkOpen();
    return this.#newRef();
  }

  async summarize({ cwd, text }: SummarizeInput): Promise<string> {
    this.calls.push({ op: "summarize", cwd, text });
    this.#checkOpen();
    return this.#summaries.shift() ?? `summary: ${text}`;
  }

  async close(): Promise<void> {
    this.calls.push({ op: "close" });
    this.#closed = true;
    for (const ref of this.#running.keys()) this.#stop(ref);
  }

  #record({ cwd, message, seed, shared }: TurnInput): TurnRecord {
    return { cwd, message, ...(seed === undefined ? {} : { seed }), shared, keySupplied: false };
  }

  async #lookUpKey(): Promise<boolean> {
    return (await this.options.keySupplier?.()) !== undefined;
  }

  #checkOpen(): void {
    if (this.#closed) throw new Error("the adapter is closed");
  }

  #newRef(): string {
    let ref: string;
    do {
      this.#refs += 1;
      ref = `${this.provider}-ref-${this.#refs}`;
    } while (this.#knownRefs.has(ref));
    this.#knownRefs.add(ref);
    return ref;
  }

  #accept(): Step[] {
    this.#checkOpen();
    const script = this.#scripts.shift() ?? { steps: [] };
    if ("reject" in script) throw new Error(script.reject);
    return script.steps;
  }

  #run(ref: string, input: TurnInput, steps: Step[]): Turn {
    const { message, seed } = input;
    const turn: RunningTurn = {
      stream: new EventStream(),
      // The echo of the supplied text.
      raw: { provider: this.provider, message, ...(seed === undefined ? {} : { seed }) },
    };
    this.#running.set(ref, turn);
    // Deferred so the caller holds the ref before the first event or approval.
    setImmediate(() => {
      this.#play(ref, turn, input, steps).catch((error: unknown) => {
        const text = error instanceof Error ? error.message : String(error);
        turn.stream.push({ type: "error", body: { message: text }, raw: turn.raw });
      });
    });
    return { ref, events: turn.stream };
  }

  async #play(ref: string, turn: RunningTurn, input: TurnInput, steps: Step[]): Promise<void> {
    const { stream, raw } = turn;
    for (const step of steps) {
      if (stream.ended) return;
      if ("emit" in step) {
        stream.push({ ...step.emit, raw });
      } else if ("wait" in step) {
        step.wait.arrive();
        await Promise.race([step.wait.opened, stream.done]);
      } else {
        const request = step.approval;
        stream.push({ type: "approval_requested", body: request, raw });
        const decision = await Promise.race([input.onApproval(request), stream.done]);
        // No decision means the turn was interrupted while waiting.
        if (!decision) return;
        this.calls.push({ op: "approval", ref, request, decision });
        if (decision === "cancel") this.#end(turn, "interrupted");
      }
    }
    this.#end(turn, "completed");
  }

  #stop(ref: string): void {
    const turn = this.#running.get(ref);
    if (turn) this.#end(turn, "interrupted");
  }

  #end({ stream, raw }: RunningTurn, status: "completed" | "interrupted"): void {
    stream.push({ type: "turn_done", body: { status }, raw });
  }
}
