// Runs chats on any adapter (PRD-03). It never branches on a provider name: what differs between
// providers stays behind the adapter contract.
import { randomUUID } from "node:crypto";
import type { Provider, ProviderAdapter, SharedContext } from "../adapters/contract.js";
import type { ApprovalDecider } from "../approvals/decider.js";
import type { Store } from "../store/store.js";
import type { Chat, ChatStatus, EventRecord, Segment } from "../store/types.js";
import type { WhenRunning } from "../protocol/types.js";
import type { WorktreeManager } from "../worktrees/manager.js";
import { ProviderMove } from "./move.js";
import { cancelMove, ChatQueue, stageMove, type StagingChat } from "./staging.js";
import { AdapterSummarizer, type Summarizer } from "./summarizer.js";
import { TurnRunner, type TurnEvent, type TurnRecorder } from "./turn-runner.js";

export type ChatUpdate =
  | { type: "event_added"; event: EventRecord }
  | { type: "chat_changed"; chat: Chat };

export type ChatErrorCode =
  | "unknown_project"
  | "unknown_chat"
  | "unknown_provider"
  | "empty_message"
  | "turn_running"
  | "approval_pending";

export class ChatError extends Error {
  constructor(
    readonly code: ChatErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ChatError";
  }
}

export type ChatServiceOptions = {
  store: Store;
  worktrees: WorktreeManager;
  decider: ApprovalDecider;
  adapters: ReadonlyMap<Provider, ProviderAdapter>;
  shared?: SharedContext;
  // Writes packet summaries with the outgoing provider's adapter.
  summarizerFor?: (adapter: ProviderAdapter) => Summarizer;
};

const TITLE_LENGTH = 80;
// Statuses that mean work was under way, so a restart cut it off.
const BUSY: readonly ChatStatus[] = ["running", "awaiting_approval", "moving"];

export class ChatService {
  readonly #store: Store;
  readonly #worktrees: WorktreeManager;
  readonly #decider: ApprovalDecider;
  readonly #adapters: ReadonlyMap<Provider, ProviderAdapter>;
  readonly #shared: SharedContext;
  readonly #summarizerFor: (adapter: ProviderAdapter) => Summarizer;
  readonly #turns = new Map<string, TurnRunner>();
  // Moves the provider has not yet accepted.
  readonly #moves = new Map<string, ProviderMove>();
  readonly #queue = new ChatQueue();
  readonly #listeners = new Set<(update: ChatUpdate) => void>();
  readonly #outbox: ChatUpdate[] = [];
  #publishing = false;

  constructor(options: ChatServiceOptions) {
    this.#store = options.store;
    this.#worktrees = options.worktrees;
    this.#decider = options.decider;
    this.#adapters = options.adapters;
    this.#shared = options.shared ?? { mcpServers: [] };
    this.#summarizerFor =
      options.summarizerFor ?? ((adapter) => new AdapterSummarizer(adapter));
  }

  // Returns the function that ends the subscription.
  subscribe(listener: (update: ChatUpdate) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  // Resolves once the provider has accepted or refused the first turn, which then runs on.
  async createChat(request: {
    projectId: string;
    provider: Provider;
    message: string;
  }): Promise<Chat> {
    const { projectId, provider, message } = request;
    const project = this.#store.getProject(projectId);
    if (project === undefined) {
      throw new ChatError("unknown_project", `no project with id ${projectId}`);
    }
    const adapter = this.#adapter(provider);
    checkMessage(message);

    const chatId = randomUUID();
    const worktree = await this.#worktrees.create({
      projectId,
      chatId,
      repoPath: project.repoPath,
    });
    const { segment, event } = this.#store.transaction(() => {
      this.#store.createChat({
        id: chatId,
        projectId,
        title: "",
        currentProvider: provider,
        worktreePath: worktree.path,
        branch: worktree.branch,
        baseCommit: worktree.baseCommit,
      });
      const segment = this.#store.createSegment({ chatId, provider });
      this.#store.updateProject(projectId, { defaultProvider: provider });
      const event = this.#store.appendEvent({
        chatId,
        segmentId: segment.id,
        type: "user_message",
        body: { text: message },
      });
      // Taken from the stored text, which is redacted. Cutting first could leave part of a key.
      const title = event.type === "user_message" ? titleOf(event.body.text) : "";
      this.#store.updateChat(chatId, { title, status: "running" });
      return { segment, event };
    });
    const turn = this.#startTurn(this.#chat(chatId), segment, adapter, message);
    this.#publish(this.#changed(chatId), { type: "event_added", event });
    await turn.accepted;
    return this.#chat(chatId);
  }

  // Resolves once the provider has accepted or refused the turn, which then runs on. With a staged
  // move, rejects when the chat did not move, so that the caller keeps the message.
  async send(chatId: string, message: string): Promise<Chat> {
    // The queue is left as soon as the turn or move has started, so that it can be stopped.
    const turn = await this.#queue.run(chatId, () => this.#send(chatId, message));
    await turn.accepted;
    return this.#chat(chatId);
  }

  #send(chatId: string, message: string): { accepted: Promise<void> } {
    const chat = this.#chat(chatId);
    if (chat.status === "awaiting_approval" || this.#decider.pending(chatId).length > 0) {
      throw new ChatError("approval_pending", "answer the pending approval first");
    }
    if (this.#active(chatId) || BUSY.includes(chat.status)) {
      throw new ChatError("turn_running", "a turn is already running in this chat");
    }
    checkMessage(message);
    if (chat.stagedProvider !== null) return this.#move(chat, chat.stagedProvider, message);
    const current = this.#store.listSegments(chatId).at(-1);
    const adapter = this.#adapter(current?.provider ?? chat.currentProvider);

    const { segment, event } = this.#store.transaction(() => {
      const segment =
        current ?? this.#store.createSegment({ chatId, provider: chat.currentProvider });
      const event = this.#store.appendEvent({
        chatId,
        segmentId: segment.id,
        type: "user_message",
        body: { text: message },
      });
      this.#store.updateChat(chatId, { status: "running" });
      return { segment, event };
    });
    const turn = this.#startTurn(chat, segment, adapter, message);
    this.#publish(this.#changed(chatId), { type: "event_added", event });
    return turn;
  }

  // Resolves when the turn has stopped. Does nothing to a chat with no turn, apart from cancelling
  // any approval still pending.
  interrupt(chatId: string): Promise<void> {
    return this.#queue.run(chatId, () => this.#interrupt(chatId));
  }

  // While a turn runs, `whenRunning` must say what to do with it.
  stageMove(chatId: string, provider: Provider, whenRunning?: WhenRunning): Promise<Chat> {
    return this.#queue.run(chatId, () => {
      // Refused now, so that no move is staged that could never be made. Staging the current
      // provider only takes a move back, so it needs no adapter.
      if (provider !== this.#chat(chatId).currentProvider) this.#adapter(provider);
      return stageMove(this.#staging(chatId), provider, whenRunning);
    });
  }

  cancelMove(chatId: string): Promise<Chat> {
    return this.#queue.run(chatId, () => cancelMove(this.#staging(chatId)));
  }

  async #interrupt(chatId: string): Promise<void> {
    this.#chat(chatId);
    const turn = this.#turns.get(chatId);
    const move = this.#moves.get(chatId);
    if (turn !== undefined) return turn.interrupt();
    if (move === undefined) return this.#decider.cancelAll(chatId);
    move.stop();
    await move.accepted.catch(() => {});
  }

  // Resolves when the chat has no turn running.
  async settled(chatId: string): Promise<void> {
    await this.#moves.get(chatId)?.accepted.catch(() => {});
    await this.#turns.get(chatId)?.done;
  }

  // Called at startup. Every chat is tried, even when another one fails.
  recover(): void {
    const errors: unknown[] = [];
    for (const project of this.#store.listProjects()) {
      for (const chat of this.#store.listChats(project.id)) {
        if (!BUSY.includes(chat.status) || this.#active(chat.id)) continue;
        try {
          const event = this.#store.transaction(() => {
            const segment = this.#store.listSegments(chat.id).at(-1);
            this.#store.updateChat(chat.id, { status: "interrupted" });
            // An event needs a segment.
            if (segment === undefined) return undefined;
            return this.#store.appendEvent({
              chatId: chat.id,
              segmentId: segment.id,
              type: "turn_interrupted",
              body: {
                reason: `the app closed during the ${chat.status === "moving" ? "move" : "turn"}`,
              },
            });
          });
          if (event) this.#publish({ type: "event_added", event });
          this.#publish(this.#changed(chat.id));
        } catch (error) {
          errors.push(error);
        }
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, "some chats could not be recovered");
  }

  #staging(chatId: string): StagingChat {
    return {
      read: () => this.#chat(chatId),
      busy: () =>
        this.#active(chatId) ||
        BUSY.includes(this.#chat(chatId).status) ||
        this.#decider.pending(chatId).length > 0,
      interrupt: () => this.#interrupt(chatId),
      save: (stagedProvider) => {
        const chat = this.#store.updateChat(chatId, { stagedProvider });
        this.#publish({ type: "chat_changed", chat });
        return chat;
      },
    };
  }

  #startTurn(chat: Chat, segment: Segment, adapter: ProviderAdapter, message: string): TurnRunner {
    const chatId = chat.id;
    const turn = new TurnRunner({
      adapter,
      decider: this.#decider,
      chatId,
      segmentId: segment.id,
      ref: segment.providerRef,
      input: { cwd: chat.worktreePath, message, shared: this.#shared },
      recorder: this.#recorder(chatId, segment.id),
    });
    // Set before anything is published, so a listener can already interrupt the turn.
    this.#turns.set(chatId, turn);
    return turn;
  }

  #move(chat: Chat, provider: Provider, message: string): ProviderMove {
    const chatId = chat.id;
    const outgoing = this.#adapters.get(chat.currentProvider);
    this.#store.updateChat(chatId, { status: "moving" });
    const move = new ProviderMove({
      store: this.#store,
      worktrees: this.#worktrees,
      decider: this.#decider,
      shared: this.#shared,
      chat,
      message,
      to: provider,
      // A missing adapter fails inside the move, like a start that is refused.
      target: this.#adapters.get(provider),
      summarizer: outgoing
        ? this.#summarizerFor(outgoing)
        : // The packet then holds a plain extract.
          { summarize: () => Promise.reject(new Error(`no adapter for ${chat.currentProvider}`)) },
      recorderFor: (segmentId) => this.#recorder(chatId, segmentId),
      onTurn: (turn) => {
        this.#turns.set(chatId, turn);
      },
      publish: (events) => {
        const added = events.map((event): ChatUpdate => ({ type: "event_added", event }));
        // The chat goes first, as on a plain send: a listener to the message may retitle it.
        this.#publish(this.#changed(chatId), ...added);
      },
    });
    this.#moves.set(chatId, move);
    const over = () => {
      if (this.#moves.get(chatId) === move) this.#moves.delete(chatId);
    };
    move.accepted.then(over, over);
    this.#publish(this.#changed(chatId));
    return move;
  }

  #active(chatId: string): boolean {
    return this.#turns.has(chatId) || this.#moves.has(chatId);
  }

  #recorder(chatId: string, segmentId: string): TurnRecorder {
    return {
      record: (event, status) => this.#record(chatId, segmentId, event, status),
      saveRef: (ref) => {
        this.#store.updateSegment(segmentId, { providerRef: ref });
      },
      finish: () => {
        // Removed first, so a listener that sees the chat idle can send at once.
        this.#turns.delete(chatId);
        this.#store.updateChat(chatId, { status: "idle" });
        this.#publish(this.#changed(chatId));
      },
    };
  }

  #record(chatId: string, segmentId: string, turnEvent: TurnEvent, status?: ChatStatus): void {
    const { event, changed } = this.#store.transaction(() => {
      const event = this.#store.appendEvent({ ...turnEvent, chatId, segmentId });
      const changed = status !== undefined && status !== this.#chat(chatId).status;
      if (changed) this.#store.updateChat(chatId, { status });
      return { event, changed };
    });
    const updates: ChatUpdate[] = [{ type: "event_added", event }];
    if (changed) updates.push(this.#changed(chatId));
    this.#publish(...updates);
  }

  // Updates reach every listener in the order they were published, even when a listener causes
  // another one while it is being called.
  #publish(...updates: ChatUpdate[]): void {
    this.#outbox.push(...updates);
    if (this.#publishing) return;
    this.#publishing = true;
    for (let update = this.#outbox.shift(); update; update = this.#outbox.shift()) {
      for (const listener of this.#listeners) {
        try {
          listener(update);
        } catch {
          // A failing listener must not stop a turn or keep the update from the others.
        }
      }
    }
    this.#publishing = false;
  }

  #changed(chatId: string): ChatUpdate {
    return { type: "chat_changed", chat: this.#chat(chatId) };
  }

  #chat(chatId: string): Chat {
    const chat = this.#store.getChat(chatId);
    if (chat === undefined) throw new ChatError("unknown_chat", `no chat with id ${chatId}`);
    return chat;
  }

  #adapter(provider: Provider): ProviderAdapter {
    const adapter = this.#adapters.get(provider);
    if (adapter === undefined) {
      throw new ChatError("unknown_provider", `no adapter for ${provider}`);
    }
    return adapter;
  }
}

function checkMessage(message: string): void {
  if (message.trim() === "") throw new ChatError("empty_message", "the message is empty");
}

// The first line, cut by whole characters so that no surrogate pair is split.
export function titleOf(message: string): string {
  const [line = ""] = message.trim().split(/\r\n|\r|\n/);
  return Array.from(line).slice(0, TITLE_LENGTH).join("").trimEnd();
}
