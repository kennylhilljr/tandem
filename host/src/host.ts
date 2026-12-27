// Connects the parts of the agent host and serves them to the UI (PRD-01).
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { Provider } from "./adapters/contract.js";
import type { AdapterParts, AdapterSet } from "./adapters/registry.js";
import { AskInChat } from "./approvals/ask-in-chat.js";
import { MoveError } from "./chat/move.js";
import { ChatError, ChatService, titleOf, type ChatErrorCode } from "./chat/service.js";
import { StagingError, type StagingRefusal } from "./chat/staging.js";
import { AdapterSummarizer } from "./chat/summarizer.js";
import { KeychainBridge } from "./keychain/bridge.js";
import type { Keychain } from "./keychain/keychain.js";
import { createLogger, type Logger } from "./keychain/logger.js";
import { createProviderKeys, ProviderKeyError } from "./keychain/provider-keys.js";
import { createRedactor } from "./keychain/redact.js";
import { HostError, serve, type Server } from "./protocol/server.js";
import type { ChatEvent, FailureReason, HostApi, PendingApproval } from "./protocol/types.js";
import { Store } from "./store/store.js";
import { PROVIDERS, type Chat, type Project } from "./store/types.js";
import { WorktreeManager } from "./worktrees/manager.js";

export type HostOptions = {
  // An absolute path to a folder that exists.
  dataFolder: string;
  // Called again after a key change, to replace that provider's adapter.
  adapters: (parts: AdapterParts) => AdapterSet;
  // The shell's Keychain, reached over the protocol, when missing.
  keychain?: Keychain | undefined;
  input: Readable;
  output: Writable;
  // Called once, when the host has stopped or has taken too long to.
  exit?: (code: number) => void;
  forceExitMs?: number;
};

export type Host = {
  // Safe for text that may hold a key.
  logger: Logger;
  // Stops everything, then calls `exit`. Later calls wait for the first one. It never rejects.
  close(): Promise<void>;
};

const FORCE_EXIT_MS = 5000;
// How long the providers may take to stop their turns before the adapters are closed anyway.
const INTERRUPT_MS = 2000;

type RefusalCode = ChatErrorCode | StagingRefusal | MoveError["code"];

const REASONS: Partial<Record<RefusalCode, FailureReason>> = {
  unknown_project: "not_found",
  unknown_chat: "not_found",
  unknown_provider: "provider_failed",
  turn_running: "turn_running",
  approval_pending: "turn_running",
  move_failed: "provider_failed",
  choice_required: "choice_required",
  move_in_progress: "turn_running",
};

export function createHost(options: HostOptions): Host {
  const { dataFolder, input, output, exit = () => {}, forceExitMs = FORCE_EXIT_MS } = options;
  const redactor = createRedactor();
  const redact = (text: string) => redactor.redact(text);
  const logger = createLogger(redactor);
  let server: Server;
  // Not called before the server below exists: nothing here reads a key while it is built.
  const keychain =
    options.keychain ??
    new KeychainBridge((operation, signal) => server.keychain(operation, signal));
  const { keys, supplierFor } = createProviderKeys(keychain, redactor);
  const worktrees = new WorktreeManager({ root: join(dataFolder, "worktrees") });
  const buildAdapters = () => options.adapters({ supplierFor, warn: logger.warn });
  const { adapters: firstAdapters, shared } = buildAdapters();
  // The chat service looks an adapter up here for each turn.
  const adapters = new Map(firstAdapters);
  const store = new Store(join(dataFolder, "tandem.db"), { redact });
  const pushChat = (chat: Chat) => server.push({ type: "chat_changed", chat });

  const decider = new AskInChat((update) => {
    // The chat's status changed before the request could be answered, so the UI is told again.
    if (update.type === "opened") pushChat(findChat(update.approval.chatId));
  });
  const service = new ChatService({
    store,
    worktrees,
    decider,
    adapters,
    shared,
    summarizerFor: (adapter) => new AdapterSummarizer(adapter),
  });

  let closing: Promise<void> | undefined;
  // Requests that will still write to the store.
  const writes = new Set<Promise<unknown>>();
  let keysLearned: Promise<unknown> | undefined;
  // Providers whose adapter is being replaced. Each promise resolves when turns may start again.
  const restarts = new Map<Provider, Promise<void>>();
  // Messages handed to the chat service that no provider has accepted or refused yet.
  const sending = new Set<{ chatId: string; over: Promise<unknown> }>();
  // The last request of each chat to stage or cancel a move, while it is under way.
  const staging = new Map<string, Promise<unknown>>();

  function findProject(id: string): Project {
    const project = store.getProject(id);
    if (!project) throw new HostError("not_found");
    return project;
  }

  function findChat(id: string): Chat {
    const chat = store.getChat(id);
    if (!chat) throw new HostError("not_found");
    return chat;
  }

  async function findRepo(path: string): Promise<string> {
    try {
      return await worktrees.checkRepo(path);
    } catch (error) {
      logger.error("a repository could not be used", error);
      throw new HostError("not_a_repository");
    }
  }

  // The redactor hides only keys it knows, so every stored key is read before text is written or an
  // old error is shown (TDM-SEC-001). Rejects when one cannot be read, and the next call tries again.
  function learnKeys(): Promise<unknown> {
    if (!keysLearned) {
      const learning = Promise.all(PROVIDERS.map((provider) => keys.has(provider)));
      keysLearned = learning;
      learning.catch(() => {
        keysLearned = undefined;
      });
    }
    return keysLearned;
  }

  // Runs a request that writes, or refuses it while a stored key cannot be read. Closing waits for those under way and refuses the rest.
  async function write<T>(work: () => Promise<T>): Promise<T> {
    const result = learnKeys().then(() => {
      if (closing) throw new Error("the host is closing");
      return work();
    });
    writes.add(result);
    try {
      return await result;
    } finally {
      writes.delete(result);
    }
  }

  function allChats(): Chat[] {
    return store.listProjects().flatMap((project) => store.listChats(project.id));
  }

  const isBusy = (chat: Chat) => chat.status !== "idle" && chat.status !== "interrupted";
  // A staged move needs both providers: the outgoing one may write the summary.
  const uses = (chat: Chat, provider: Provider) =>
    chat.currentProvider === provider || chat.stagedProvider === provider;

  // A provider's process may hold the key it started with until it exits, so a key change replaces
  // the adapter. `sendMessage` starts no turn on the provider until this is over.
  function restart(provider: Provider): void {
    const old = adapters.get(provider);
    // A restart still under way has started no turn since the change, so it covers this one too.
    if (closing || !old || restarts.has(provider)) return;
    const using = allChats().filter((chat) => uses(chat, provider));
    const turnsOver = using.map(async ({ id }) => {
      const sent = [...sending].filter(({ chatId }) => chatId === id);
      await Promise.allSettled(sent.map(({ over }) => over));
      // A chat that has just moved away no longer matters.
      if (uses(findChat(id), provider)) await service.settled(id);
    });
    const replace = async () => {
      await Promise.allSettled(turnsOver);
      try {
        await old.close();
      } catch (error) {
        logger.error("a replaced adapter did not close", error);
      }
      try {
        const fresh = closing ? undefined : buildAdapters().adapters.get(provider);
        if (fresh) adapters.set(provider, fresh);
      } catch (error) {
        logger.error("an adapter could not be replaced", error);
      }
      restarts.delete(provider);
    };
    restarts.set(provider, replace());
  }

  // Sends a message once none of the providers it needs is restarting. While it waits nothing is
  // stored, and the chat stays idle. The last check and the send happen with no await between them.
  async function sendMessage(chatId: string, text: string): Promise<void> {
    for (;;) {
      const chat = findChat(chatId);
      const restarting = [...restarts].find(([provider]) => uses(chat, provider))?.[1];
      // Refused as it always is during a turn, and not sent when that turn ends.
      if (restarting && isBusy(chat) && !staging.has(chatId)) throw new HostError("turn_running");
      // A move asked for earlier may still change which providers are needed.
      const wait = staging.get(chatId) ?? restarting;
      if (!wait) break;
      await wait.catch(() => {});
      if (closing) throw new Error("the host is closing");
    }
    const over = service.send(chatId, text);
    const entry = { chatId, over };
    sending.add(entry);
    try {
      await over;
    } finally {
      sending.delete(entry);
    }
  }

  async function changeMove(chatId: string, change: () => Promise<Chat>): Promise<Chat> {
    const result = change();
    staging.set(chatId, result);
    try {
      return await result;
    } finally {
      if (staging.get(chatId) === result) staging.delete(chatId);
    }
  }

  // Also after a failure, because the Keychain may have changed before it was reported.
  async function changeKey(provider: Provider, change: () => Promise<void>): Promise<null> {
    try {
      await change();
    } finally {
      restart(provider);
    }
    return null;
  }

  // The store redacts what it writes. This also covers a key that became known after that.
  function shownEvent(event: ChatEvent): ChatEvent {
    if (event.type !== "error") return event;
    return { ...event, body: { message: redact(event.body.message) } };
  }

  // Open requests come straight from the provider, not from the store.
  function shownApproval(approval: PendingApproval): PendingApproval {
    const { kind } = approval.request;
    const request = { ...(redactAll(approval.request, redact) as object), kind };
    return { ...approval, request } as PendingApproval;
  }

  const api: HostApi = {
    "projects.list": async () => store.listProjects(),
    "projects.add": ({ repoPath, name, defaultProvider = "claude" }) =>
      write(async () => {
        const repo = await findRepo(repoPath);
        const known = store.listProjects().find((project) => project.repoPath === redact(repo));
        return (
          known ??
          store.createProject({ name: name ?? basename(repo), repoPath: repo, defaultProvider })
        );
      }),
    "chats.list": async ({ projectId }) => store.listChats(findProject(projectId).id),
    "chats.get": async ({ chatId }) => {
      const learned = await learnKeys().then(
        () => true,
        (error: unknown) => {
          logger.error("the errors of a chat are hidden", error);
          return false;
        },
      );
      return {
        chat: findChat(chatId),
        segments: store.listSegments(chatId),
        events: store.listEvents(chatId).map(learned ? shownEvent : withoutErrorText),
      };
    },
    // Makes the chat and its worktree. The first message starts the first segment.
    "chats.create": ({ projectId, provider, title = "" }) =>
      write(async () => {
        const { repoPath } = findProject(projectId);
        await findRepo(repoPath);
        const id = randomUUID();
        const worktree = await worktrees.create({ projectId, chatId: id, repoPath });
        return store.transaction(() => {
          store.updateProject(projectId, { defaultProvider: provider });
          return store.createChat({
            id,
            projectId,
            title: title.trim(),
            currentProvider: provider,
            worktreePath: worktree.path,
            branch: worktree.branch,
            baseCommit: worktree.baseCommit,
          });
        });
      }),
    "chats.send": ({ chatId, text }) =>
      write(async () => {
        await sendMessage(chatId, text);
        return null;
      }),
    "chats.interrupt": async ({ chatId }) => {
      await service.interrupt(chatId);
      return null;
    },
    "chats.stageMove": ({ chatId, provider, whenRunning }) =>
      write(() =>
        changeMove(chatId, () => service.stageMove(chatId, provider, whenRunning)),
      ),
    "chats.cancelMove": ({ chatId }) =>
      write(() => changeMove(chatId, () => service.cancelMove(chatId))),
    "approvals.pending": async ({ chatId }) =>
      decider.pending(findChat(chatId).id).map(shownApproval),
    "approvals.answer": async ({ approvalId, decision }) => {
      try {
        decider.answer(approvalId, decision);
      } catch {
        throw new HostError("approval_settled");
      }
      return null;
    },
    "packets.get": async ({ chatId, toSegmentId }) => {
      // A packet may be older than a key, so it is redacted again on its way out.
      await learnKeys();
      const packets = store.listPackets(findChat(chatId).id);
      const found = packets.find((packet) => packet.toSegmentId === toSegmentId);
      return found ? { ...found, packet: redactAll(found.packet, redact) } : null;
    },
    "keys.status": async () => ({
      claude: await keys.has("claude"),
      codex: await keys.has("codex"),
    }),
    "keys.set": ({ provider, key }) => changeKey(provider, () => keys.set(provider, key)),
    "keys.remove": ({ provider }) => changeKey(provider, () => keys.remove(provider)),
  };

  async function stop(): Promise<void> {
    const running = allChats().filter(isBusy);
    const interrupted = Promise.allSettled(running.map(({ id }) => service.interrupt(id)));
    await Promise.race([interrupted, delay(INTERRUPT_MS, undefined, { ref: false })]);
    await Promise.allSettled([...adapters.values()].map(async (adapter) => adapter.close()));
    // Closing an adapter ends what an interrupt could not.
    await Promise.allSettled([...running.map(({ id }) => service.settled(id)), ...writes]);
    store.close();
  }

  function close(): Promise<void> {
    return (closing ??= new Promise((resolve) => {
      let ended = false;
      const end = (code: number) => {
        if (ended) return;
        ended = true;
        clearTimeout(force);
        exit(code);
        resolve();
      };
      const force = setTimeout(() => {
        logger.warn("the host did not stop in time");
        end(1);
      }, forceExitMs);
      // Ends the requests, and with them any wait for the shell's Keychain.
      input.destroy();
      stop().then(
        () => end(0),
        (error: unknown) => {
          logger.error("the host did not stop cleanly", error);
          end(1);
        },
      );
    }));
  }

  try {
    service.recover();
  } catch (error) {
    // The other chats can still be used.
    logger.error("some chats could not be recovered", error);
  }
  // Requests are read from here on.
  server = serve({ api: withReasons(api, logger), input, output, onShutdown: close });
  service.subscribe((update) => {
    if (update.type === "chat_changed") return pushChat(update.chat);
    const { event } = update;
    server.push({ type: "event_added", event: shownEvent(event) });
    if (event.type !== "user_message" || findChat(event.chatId).title !== "") return;
    // A chat with no title takes one from its first message, as stored and so redacted.
    pushChat(store.updateChat(event.chatId, { title: titleOf(event.body.text) }));
  });
  return { logger, close };
}

// Gives each failure the reason the UI can show. Only the log, which is redacted, gets the rest.
function withReasons(api: HostApi, logger: Logger): HostApi {
  const wrapped = Object.entries(api).map(([method, call]) => [
    method,
    async (params: never) => {
      try {
        return await call(params);
      } catch (error) {
        if (error instanceof HostError) throw error;
        const known =
          error instanceof ChatError ||
          error instanceof StagingError ||
          error instanceof MoveError;
        const reason = known ? REASONS[error.code] : undefined;
        if (reason) throw new HostError(reason);
        logger.error(`${method} failed`, error);
        throw error instanceof ProviderKeyError ? new HostError("keychain_failed") : error;
      }
    },
  ]);
  return Object.fromEntries(wrapped) as HostApi;
}

// For when a stored key cannot be read, so an old error could show it.
function withoutErrorText(event: ChatEvent): ChatEvent {
  if (event.type !== "error") return event;
  return { ...event, body: { message: "This error is hidden until the Keychain can be read." } };
}

function redactAll(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactAll(item, redact));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [redact(name), redactAll(item, redact)]),
  );
}
