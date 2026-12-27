// An in-memory agent host behind the client's transport.
import type {
  Chat,
  ChatEvent,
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

export class FakeHost implements Transport {
  readonly projects: Project[] = [];
  readonly chats: Chat[] = [];
  readonly segments: Segment[] = [];
  readonly events: ChatEvent[] = [];
  readonly approvals: PendingApproval[] = [];
  readonly calls: { method: HostMethod; params: unknown }[] = [];
  readonly keys: Record<Provider, boolean> = { claude: false, codex: false };
  readonly #listeners = new Set<TransportListeners>();
  readonly #failures = new Map<HostMethod, ProtocolError>();
  readonly #held: (() => void)[] = [];
  #holding = false;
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
    const answer: HostToShellMessage = error
      ? { kind: "response", id, error }
      : {
          kind: "response",
          id,
          result: structuredClone(
            await (this.#api[method] as (params: unknown) => Promise<unknown>)(params),
          ),
        };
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
    "packets.get": async () => null,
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
