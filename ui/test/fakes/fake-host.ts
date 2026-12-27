// An in-memory agent host behind the client's transport.
import type {
  Chat,
  ChatEvent,
  HandoffPacket,
  HostApi,
  HostMethod,
  HostToShellMessage,
  PendingApproval,
  Project,
  ProtocolError,
  Provider,
  RequestMessage,
  Segment,
  StoredEventType,
} from "@tandem/host/protocol";
import type { Transport, TransportListeners } from "../../src/host/client";

// A request the fake refuses after doing some of its work.
class Refusal extends Error {
  constructor(readonly error: ProtocolError) {
    super(error.message);
  }
}

export class FakeHost implements Transport {
  readonly projects: Project[] = [];
  readonly chats: Chat[] = [];
  readonly segments: Segment[] = [];
  readonly events: ChatEvent[] = [];
  readonly approvals: PendingApproval[] = [];
  readonly packets: HandoffPacket[] = [];
  // Changes what the next packets hold, as a failed summarizer would.
  packetChanges: Record<string, unknown> = {};
  readonly calls: { method: HostMethod; params: unknown }[] = [];
  readonly keys: Record<Provider, boolean> = { claude: false, codex: false };
  readonly #listeners = new Set<TransportListeners>();
  readonly #failures = new Map<HostMethod, ProtocolError>();
  readonly #held: (() => void)[] = [];
  #holding = false;
  #moveGate: Promise<void> | undefined;
  #openGate: (() => void) | undefined;
  #moveFails = false;
  #count = 0;

  listen(listeners: TransportListeners): () => void {
    this.#listeners.add(listeners);
    return () => {
      this.#listeners.delete(listeners);
    };
  }

  async send(request: RequestMessage): Promise<void> {
    const { id, method, params } = request;
    this.calls.push({ method, params });
    // The answer is worked out now and may be delivered later, as with a real snapshot.
    const error = this.#failures.get(method) ?? this.#refusal(request);
    let answer: HostToShellMessage;
    if (error) answer = { kind: "response", id, error };
    else {
      try {
        const call = this.#api[method] as (params: unknown) => Promise<unknown>;
        answer = { kind: "response", id, result: structuredClone(await call(params)) };
      } catch (thrown) {
        if (!(thrown instanceof Refusal)) throw thrown;
        answer = { kind: "response", id, error: thrown.error };
      }
    }
    const deliver = () => this.deliver(answer);
    if (this.#holding) this.#held.push(deliver);
    else queueMicrotask(deliver);
  }

  // As the host does, refuses to stage a move during a turn without saying when.
  #refusal(request: RequestMessage): ProtocolError | undefined {
    if (request.method !== "chats.stageMove" || request.params.whenRunning) return undefined;
    const chat = this.#chat(request.params.chatId);
    const busy = chat.status === "running" || chat.status === "awaiting_approval";
    if (!busy || request.params.provider === chat.currentProvider) return undefined;
    return { code: "failed", reason: "choice_required", message: "choose when to move" };
  }

  // Leaves the next move under way until `finishMove`.
  holdMove(): void {
    this.#moveGate = new Promise((resolve) => {
      this.#openGate = resolve;
    });
  }

  finishMove({ fail = false } = {}): void {
    this.#moveFails = fail;
    this.#openGate?.();
    this.#moveGate = undefined;
  }

  // Carries out a staged move as the host does: nothing of it is written unless it succeeds.
  async #move(chat: Chat, to: Provider, text: string): Promise<void> {
    this.change(chat.id, { status: "moving" });
    await this.#moveGate;
    if (this.#moveFails) {
      this.#moveFails = false;
      this.emit(chat.id, "error", { message: "could not move: the provider is away" });
      this.change(chat.id, { status: "idle" });
      throw new Refusal({
        code: "failed",
        reason: "provider_failed",
        message: "the provider could not start",
      });
    }
    const segments = this.segments.filter((segment) => segment.chatId === chat.id);
    const from = segments.at(-1);
    const kind = segments.some(({ provider }) => provider === to) ? "catch_up" : "handoff";
    const lastSeq = this.events.filter((event) => event.chatId === chat.id).length;
    const segment = this.addSegment(chat.id, to);
    this.change(chat.id, { currentProvider: to, stagedProvider: null, status: "running" });
    if (from) {
      const packetId = `packet-${this.packets.length + 1}`;
      this.packets.push({
        id: packetId,
        chatId: chat.id,
        fromSegmentId: from.id,
        toSegmentId: segment.id,
        kind,
        time: this.events.length + 1,
        packet: {
          kind,
          summary: "We chose to keep the old parser.",
          summaryMade: { method: "summarizer", parts: 1 },
          recentTurns: [{ firstSeq: 1, lastSeq, text: "User: hello\n\nAgent: hi", cut: false }],
          gitState: {
            branch: "tandem/fake",
            head: "abc1234",
            status: " M src/parser.ts",
            diffStat: "1 file changed",
          },
          ctxdRefs: [],
          firstSeq: 1,
          lastSeq,
          ...this.packetChanges,
        },
      });
      this.emit(chat.id, "provider_moved", { from: from.provider, to, packetId, movedBy: "user" });
    }
    this.emit(chat.id, "user_message", { text });
  }

  // Keeps responses back until `release`.
  hold(): void {
    this.#holding = true;
  }

  release(): void {
    this.#holding = false;
    for (const deliver of this.#held.splice(0)) deliver();
  }

  fail(method: HostMethod, error: ProtocolError): void {
    this.#failures.set(method, error);
  }

  // Sends any message to the client.
  deliver(message: unknown): void {
    for (const listeners of this.#listeners) listeners.message(message);
  }

  push(event: ChatEvent): void {
    this.deliver({ kind: "push", type: "event_added", event });
  }

  // Held responses are lost with the host.
  stop(): void {
    this.#held.length = 0;
    this.#holding = false;
    for (const listeners of this.#listeners) listeners.status("stopped");
  }

  ready(): void {
    for (const listeners of this.#listeners) listeners.status("ready");
  }

  addChat(provider: Provider = "claude", projectId = "project-1"): Chat {
    const chat: Chat = {
      id: `chat-${++this.#count}`,
      projectId,
      title: "",
      currentProvider: provider,
      stagedProvider: null,
      status: "idle",
      worktreePath: "/fake/worktree",
      branch: "fake",
      baseCommit: "0000000",
      lastActivityAt: this.#count,
    };
    this.chats.push(chat);
    return chat;
  }

  addSegment(chatId: string, provider: Provider): Segment {
    const position = this.segments.filter((segment) => segment.chatId === chatId).length + 1;
    const segment: Segment = {
      id: `${chatId}-segment-${position}`,
      chatId,
      position,
      provider,
      providerRef: null,
      startEventId: null,
      endEventId: null,
    };
    this.segments.push(segment);
    return segment;
  }

  // Changes a chat and pushes it, as the host does.
  change(chatId: string, changes: Partial<Chat>): void {
    const chat = Object.assign(this.#chat(chatId), changes);
    this.deliver({ kind: "push", type: "chat_changed", chat: structuredClone(chat) });
  }

  // Stores an event in the chat's last segment without pushing it.
  store(chatId: string, type: StoredEventType | (string & {}), body: unknown): ChatEvent {
    const last = this.segments.filter((segment) => segment.chatId === chatId).at(-1);
    const chat = this.#chat(chatId);
    const segment = last ?? this.addSegment(chatId, chat.currentProvider);
    const seq = this.events.filter((event) => event.chatId === chatId).length + 1;
    const id = this.events.length + 1;
    const event = { id, chatId, segmentId: segment.id, seq, type, body, time: id } as ChatEvent;
    this.events.push(event);
    return event;
  }

  // Stores an event and pushes it, as the host does.
  emit(chatId: string, type: StoredEventType | (string & {}), body: unknown): ChatEvent {
    const event = this.store(chatId, type, body);
    this.push(event);
    return event;
  }

  #chat(chatId: string): Chat {
    const chat = this.chats.find(({ id }) => id === chatId);
    if (!chat) throw new Error(`no chat ${chatId}`);
    return chat;
  }

  readonly #api: HostApi = {
    "projects.list": async () => this.projects,
    "projects.add": async ({ repoPath, name, defaultProvider }) => {
      const project: Project = {
        id: `project-${this.projects.length + 1}`,
        name: name ?? repoPath,
        repoPath,
        defaultProvider: defaultProvider ?? "claude",
      };
      this.projects.push(project);
      return project;
    },
    "chats.list": async ({ projectId }) =>
      this.chats
        .filter((chat) => chat.projectId === projectId)
        .sort((a, b) => b.lastActivityAt - a.lastActivityAt),
    "chats.get": async ({ chatId }) => ({
      chat: this.#chat(chatId),
      segments: this.segments.filter((segment) => segment.chatId === chatId),
      events: this.events.filter((event) => event.chatId === chatId),
    }),
    "chats.create": async ({ projectId, provider }) => {
      // The host remembers the provider for the project.
      const project = this.projects.find(({ id }) => id === projectId);
      if (project) project.defaultProvider = provider;
      return this.addChat(provider, projectId);
    },
    "chats.send": async ({ chatId, text }) => {
      const chat = this.#chat(chatId);
      if (chat.stagedProvider !== null) {
        await this.#move(chat, chat.stagedProvider, text);
        return null;
      }
      this.emit(chatId, "user_message", { text });
      return null;
    },
    "chats.interrupt": async () => null,
    "chats.stageMove": async ({ chatId, provider, whenRunning }) => {
      if (whenRunning === "stop_now") this.change(chatId, { status: "idle" });
      const chat = this.#chat(chatId);
      this.change(chatId, {
        stagedProvider: provider === chat.currentProvider ? null : provider,
      });
      return chat;
    },
    "chats.cancelMove": async ({ chatId }) => {
      this.change(chatId, { stagedProvider: null });
      return this.#chat(chatId);
    },
    "approvals.pending": async ({ chatId }) =>
      this.approvals.filter((approval) => approval.chatId === chatId),
    "approvals.answer": async () => null,
    "packets.get": async ({ chatId, toSegmentId }) =>
      this.packets.find(
        (packet) => packet.chatId === chatId && packet.toSegmentId === toSegmentId,
      ) ?? null,
    "keys.status": async () => this.keys,
    "keys.set": async ({ provider }) => {
      this.keys[provider] = true;
      return null;
    },
    "keys.remove": async ({ provider }) => {
      this.keys[provider] = false;
      return null;
    },
  };
}
