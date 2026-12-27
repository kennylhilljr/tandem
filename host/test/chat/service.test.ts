import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ApprovalDecision,
  Provider,
  ProviderAdapter,
  Turn,
} from "../../src/adapters/contract.js";
import type { AgentEvent, ApprovalRequest } from "../../src/adapters/events.js";
import { AskInChat } from "../../src/approvals/ask-in-chat.js";
import { ChatService, type ChatUpdate } from "../../src/chat/service.js";
import { Store } from "../../src/store/store.js";
import type { EventRecord } from "../../src/store/types.js";
import { WorktreeManager } from "../../src/worktrees/manager.js";
import { createGate, FakeAdapter, type Step } from "../fakes/fake-adapter.js";

const command = (requestId: string): ApprovalRequest => ({
  requestId,
  kind: "command",
  command: "npm test",
  cwd: "/work",
});
const say = (text: string): Step => ({ emit: { type: "message_done", body: { messageId: "m", text } } });

let folder: string;
let store: Store;
let claude: FakeAdapter;
let codex: FakeAdapter;
let decider: AskInChat;
let service: ChatService;
let projectId: string;
let updates: ChatUpdate[];
// Resolves with the decider's id of each request as it opens.
let opened: (id: string) => void;

const nextApproval = () =>
  new Promise<string>((resolve) => {
    opened = resolve;
  });

function newService(adapters: [Provider, ProviderAdapter][] = [["claude", claude], ["codex", codex]]) {
  const next = new ChatService({
    store,
    worktrees: new WorktreeManager({ root: join(folder, "worktrees") }),
    decider,
    adapters: new Map(adapters),
  });
  next.subscribe((update) => updates.push(update));
  return next;
}

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "tandem-chat-"));
  const repo = join(folder, "repo");
  // Git reads none of the machine's configuration, here or in the worktree manager. It could
  // otherwise sign the commit or run hooks outside the temporary folder.
  vi.stubEnv("HOME", folder);
  vi.stubEnv("XDG_CONFIG_HOME", folder);
  vi.stubEnv("GIT_CONFIG_GLOBAL", devNull);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  for (const name of ["GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS", "GIT_DIR", "GIT_WORK_TREE"]) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv("GIT_INDEX_FILE", undefined);
  vi.stubEnv("GIT_TEMPLATE_DIR", undefined);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      stdio: "ignore",
    });
  git("init", "--quiet", repo);
  writeFileSync(join(repo, "a.txt"), "a\n");
  git("-C", repo, "add", "a.txt");
  git("-C", repo, "commit", "--quiet", "-m", "first");

  let time = 0;
  store = new Store(join(folder, "tandem.db"), {
    now: () => (time += 1),
    redact: (text) => text.replaceAll("sk-test-0123456789", "[redacted]"),
  });
  projectId = store.createProject({ name: "p", repoPath: repo, defaultProvider: "claude" }).id;
  claude = new FakeAdapter("claude");
  codex = new FakeAdapter("codex");
  decider = new AskInChat((update) => {
    if (update.type === "opened") opened?.(update.approval.id);
  });
  updates = [];
  opened = () => {};
  service = newService();
});

afterEach(() => {
  store.close();
  rmSync(folder, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const create = (message = "hello", provider: Provider = "claude") =>
  service.createChat({ projectId, provider, message });
const status = (chatId: string) => store.getChat(chatId)?.status;
const types = (chatId: string) => store.listEvents(chatId).map((event) => event.type);
const errors = (chatId: string) =>
  store.listEvents(chatId).flatMap((event) => (event.type === "error" ? [event.body.message] : []));
const decisions = (chatId: string) =>
  store
    .listEvents(chatId)
    .flatMap((event) => (event.type === "approval_resolved" ? [event.body.decision] : []));

describe("createChat and send", () => {
  it("runs the tests' git with the repository's own configuration only", () => {
    const scopes = execFileSync(
      "git",
      ["-C", join(folder, "repo"), "config", "--list", "--show-scope"],
      { encoding: "utf8" },
    );
    expect(new Set(scopes.trim().split("\n").map((line) => line.split("\t")[0]))).toEqual(
      new Set(["local"]),
    );
  });

  it("TDM-CHAT-001: lists chats from both providers in one ordered list", async () => {
    const first = await create("one", "claude");
    await service.settled(first.id);
    const second = await create("two", "codex");
    await service.settled(second.id);

    expect(store.listChats(projectId).map((chat) => [chat.id, chat.currentProvider])).toEqual([
      [second.id, "codex"],
      [first.id, "claude"],
    ]);
  });

  it("TDM-TOG-001: creating on Codex creates a Codex segment", async () => {
    const chat = await create("hello", "codex");
    await service.settled(chat.id);

    expect(store.listSegments(chat.id)).toMatchObject([
      { provider: "codex", providerRef: "codex-ref-1" },
    ]);
    expect(store.getProject(projectId)?.defaultProvider).toBe("codex");
    expect(claude.calls).toEqual([]);
    expect(codex.calls).toMatchObject([{ op: "start", cwd: chat.worktreePath, message: "hello" }]);
    expect(chat.branch).toBe(`tandem/${chat.id}`);
  });

  it("titles the chat with the first line, cut to 80 characters after redaction", async () => {
    const long = await create(`${"x".repeat(100)}\nsecond line`);
    expect(long.title).toBe("x".repeat(80));
    const keyed = await create(`${"y".repeat(70)} sk-test-0123456789`);
    expect(keyed.title).toBe(`${"y".repeat(70)} [redacted`);
  });

  it("continues the segment's provider reference", async () => {
    const chat = await create();
    await service.settled(chat.id);
    await service.send(chat.id, "again");
    await service.settled(chat.id);

    expect(claude.calls[1]).toMatchObject({ op: "send", ref: "claude-ref-1", message: "again" });
    expect(store.listSegments(chat.id)).toHaveLength(1);
    expect(types(chat.id)).toEqual(["user_message", "turn_done", "user_message", "turn_done"]);
    expect(status(chat.id)).toBe("idle");
  });

  it("publishes running before calling the adapter, and events only once stored", async () => {
    let seenAtStart: string[] = [];
    const start = claude.start.bind(claude);
    claude.start = (input) => {
      seenAtStart = updates.map((u) => (u.type === "chat_changed" ? u.chat.status : u.event.type));
      return start(input);
    };
    claude.script({ steps: [say("hi")] });
    // Checked after the turn, because the service swallows what a listener throws.
    const seen: { published: EventRecord; stored: EventRecord[] }[] = [];
    service.subscribe((update) => {
      if (update.type !== "event_added") return;
      seen.push({ published: update.event, stored: store.listEvents(update.event.chatId) });
    });
    const chat = await create();
    await service.settled(chat.id);

    expect(seenAtStart).toEqual(["running", "user_message"]);
    expect(seen).toHaveLength(3);
    for (const { published, stored } of seen) expect(stored).toContainEqual(published);
    expect(updates.flatMap((u) => (u.type === "event_added" ? [u.event.type] : []))).toEqual(
      types(chat.id),
    );
    expect(updates.at(-1)).toMatchObject({ type: "chat_changed", chat: { status: "idle" } });
  });

  it("saves the provider reference while the turn is still running", async () => {
    const gate = createGate();
    claude.script({ steps: [{ wait: gate }] });
    const chat = await create();

    expect(store.listSegments(chat.id)[0]?.providerRef).toBe("claude-ref-1");
    await expect(service.send(chat.id, "more")).rejects.toMatchObject({ code: "turn_running" });
    gate.open();
    await service.settled(chat.id);
    expect(status(chat.id)).toBe("idle");
  });

  it("keeps the chat and message when the provider fails to start, so a retry works", async () => {
    claude.script({ reject: "not signed in" });
    const chat = await create();
    await service.settled(chat.id);

    expect(types(chat.id)).toEqual(["user_message", "error"]);
    expect(errors(chat.id)).toEqual(["not signed in"]);
    expect(status(chat.id)).toBe("idle");

    await service.send(chat.id, "hello");
    await service.settled(chat.id);
    expect(claude.calls[1]).toMatchObject({ op: "start" });
    expect(store.listSegments(chat.id)).toMatchObject([{ providerRef: "claude-ref-1" }]);
  });

  it("moves to the staged provider on the next send", async () => {
    const chat = await create();
    await service.settled(chat.id);
    store.updateChat(chat.id, { stagedProvider: "codex" });

    await service.send(chat.id, "go");
    await service.settled(chat.id);

    expect(types(chat.id)).toEqual([
      "user_message",
      "turn_done",
      "provider_moved",
      "user_message",
      "turn_done",
    ]);
    expect(store.getChat(chat.id)).toMatchObject({
      currentProvider: "codex",
      stagedProvider: null,
    });
  });

  it("keeps one chat's failure away from another, and counts a cut stream as an error", async () => {
    const gate = createGate();
    claude.script({ steps: [{ wait: gate }, say("fine")] });
    const good = await create("good", "claude");
    codex.start = async (): Promise<Turn> => ({
      ref: "cut",
      events: (async function* () {})(),
    });
    const cut = await create("cut", "codex");
    await service.settled(cut.id);
    codex.start = async () => ({
      ref: "broken",
      events: (async function* () {
        throw new Error("stream broke");
      })(),
    });
    const broken = await create("broken", "codex");
    await service.settled(broken.id);

    expect(errors(cut.id)).toEqual(["the provider's stream ended before the turn was done"]);
    expect(errors(broken.id)).toEqual(["stream broke"]);
    expect([status(cut.id), status(broken.id), status(good.id)]).toEqual(["idle", "idle", "running"]);
    gate.open();
    await service.settled(good.id);
    expect(types(good.id)).toEqual(["user_message", "message_done", "turn_done"]);
  });
});

describe("approvals and interrupt", () => {
  it("records each request and answer, and waits while any request is open", async () => {
    claude.script({ steps: [{ approval: command("r1") }] });
    const approval = nextApproval();
    const chat = await create();
    const id = await approval;

    expect(status(chat.id)).toBe("awaiting_approval");
    await expect(service.send(chat.id, "more")).rejects.toMatchObject({ code: "approval_pending" });
    decider.answer(id, "allow");
    await service.settled(chat.id);

    expect(types(chat.id)).toEqual([
      "user_message",
      "approval_requested",
      "approval_resolved",
      "turn_done",
    ]);
    expect(decisions(chat.id)).toEqual(["allow"]);
    expect(claude.calls.at(-1)).toMatchObject({ op: "approval", decision: "allow" });
    expect(updates.flatMap((u) => (u.type === "chat_changed" ? [u.chat.status] : []))).toEqual([
      "running",
      "awaiting_approval",
      "running",
      "idle",
    ]);
  });

  it("cancels pending approvals, stops the turn and returns to idle", async () => {
    claude.script({ steps: [{ approval: command("r1") }, say("never")] });
    const approval = nextApproval();
    const chat = await create();
    await approval;
    await service.interrupt(chat.id);

    expect(decider.pending(chat.id)).toEqual([]);
    expect(decisions(chat.id)).toEqual(["cancel"]);
    expect(types(chat.id)).toEqual([
      "user_message",
      "approval_requested",
      "approval_resolved",
      "turn_done",
    ]);
    expect(store.listEvents(chat.id).at(-1)?.body).toEqual({ status: "interrupted" });
    expect(status(chat.id)).toBe("idle");
  });

  it("records one answer when a listener interrupts on seeing it", async () => {
    claude.script({ steps: [{ approval: command("r1") }, { wait: createGate() }] });
    let stopped: Promise<void> | undefined;
    service.subscribe((update) => {
      if (update.type === "event_added" && update.event.type === "approval_resolved") {
        stopped ??= service.interrupt(update.event.chatId);
      }
    });
    const approval = nextApproval();
    const chat = await create();
    decider.answer(await approval, "allow");
    await service.settled(chat.id);
    await stopped;

    expect(decisions(chat.id)).toEqual(["allow"]);
  });

  it("stops a turn that the provider has not accepted yet", async () => {
    const gate = createGate();
    claude.script({ steps: [{ wait: gate }] });
    const start = claude.start.bind(claude);
    let accept!: () => void;
    claude.start = async (input) => {
      await new Promise<void>((resolve) => {
        accept = resolve;
      });
      return start(input);
    };
    let stopped: Promise<void> | undefined;
    service.subscribe((update) => {
      if (update.type === "chat_changed" && update.chat.status === "running") {
        stopped ??= service.interrupt(update.chat.id);
      }
    });
    const creating = create();
    await expect.poll(() => accept).toBeDefined();
    accept();
    const chat = await creating;
    await stopped;

    expect(claude.calls.map((call) => call.op)).toEqual(["start", "interrupt"]);
    expect(status(chat.id)).toBe("idle");
  });

  it("stays awaiting approval until the last open request is cancelled", async () => {
    const stop = createGate();
    claude.start = async (input) => ({
      ref: "two",
      events: (async function* (): AsyncGenerator<AgentEvent> {
        for (const request of [command("r1"), command("r2")]) {
          yield { type: "approval_requested", body: request, raw: {} };
          void input.onApproval(request);
        }
        await stop.opened;
        yield { type: "turn_done", body: { status: "interrupted" }, raw: {} };
      })(),
    });
    claude.interrupt = async () => stop.open();
    const seen: (string | undefined)[] = [];
    service.subscribe((update) => {
      if (update.type === "event_added" && update.event.type === "approval_resolved") {
        seen.push(status(update.event.chatId));
      }
    });
    const chat = await create();
    await expect.poll(() => decider.pending(chat.id).length).toBe(2);
    await service.interrupt(chat.id);

    expect(seen).toEqual(["awaiting_approval", "running"]);
    expect(status(chat.id)).toBe("idle");
  });

  it("tells the caller when a turn not yet accepted could not be stopped", async () => {
    const gate = createGate();
    claude.script({ steps: [{ wait: gate }] });
    const start = claude.start.bind(claude);
    const accept = createGate();
    claude.start = async (input) => {
      await accept.opened;
      return start(input);
    };
    claude.interrupt = async () => {
      throw new Error("refused");
    };
    const creating = create();
    await expect.poll(() => updates.length).toBeGreaterThan(0);
    const [first] = store.listChats(projectId);
    const refused = expect(service.interrupt(first!.id)).rejects.toThrow("refused");
    accept.open();
    const chat = await creating;
    await refused;

    expect(errors(chat.id)).toEqual(["could not stop: refused"]);
    expect(status(chat.id)).toBe("running");
    gate.open();
    await service.settled(chat.id);
    expect(status(chat.id)).toBe("idle");
  });

  const brokenStream = async (): Promise<Turn> => ({
    ref: "broken",
    events: (async function* (): AsyncGenerator<AgentEvent> {
      throw new Error("stream broke");
    })(),
  });

  it("takes no other turn until the provider of a failed stream has stopped", async () => {
    const stopping = createGate();
    claude.start = brokenStream;
    claude.interrupt = async () => {
      stopping.arrive();
      await stopping.opened;
    };
    const chat = await create();
    await stopping.reached;

    expect(errors(chat.id)).toEqual(["stream broke"]);
    expect(status(chat.id)).toBe("running");
    await expect(service.send(chat.id, "more")).rejects.toMatchObject({ code: "turn_running" });
    stopping.open();
    await service.settled(chat.id);
    expect(status(chat.id)).toBe("idle");
  });

  it("keeps the chat busy when that provider cannot be stopped, until a stop succeeds", async () => {
    let refuse = true;
    claude.start = brokenStream;
    claude.interrupt = async () => {
      if (refuse) throw new Error("refused");
    };
    const chat = await create();
    await expect.poll(() => errors(chat.id).length).toBe(2);

    expect(errors(chat.id)[1]).toBe("could not stop: refused");
    expect(status(chat.id)).toBe("running");
    await expect(service.send(chat.id, "more")).rejects.toMatchObject({ code: "turn_running" });
    refuse = false;
    await service.interrupt(chat.id);
    expect(status(chat.id)).toBe("idle");
  });

  it("cancels a request that a failed stream never delivered, before stopping", async () => {
    let answer: Promise<ApprovalDecision> | undefined;
    claude.start = async (input) => ({
      ref: "lost",
      events: (async function* (): AsyncGenerator<AgentEvent> {
        answer = input.onApproval(command("r1"));
        throw new Error("stream broke");
      })(),
    });
    // The provider cannot shut down until its approval callback has returned.
    claude.interrupt = async () => {
      await answer;
    };
    const chat = await create();
    await expect.poll(() => status(chat.id)).toBe("idle");

    await expect(answer).resolves.toBe("cancel");
    expect(decider.pending(chat.id)).toEqual([]);
    expect(types(chat.id)).toEqual(["user_message", "error"]);
  });

  it.each(["before", "after"])(
    "shares one stop when the stream fails during an interrupt made %s acceptance",
    async (when) => {
      const accept = createGate();
      const fail = createGate();
      const stop = createGate();
      let stops = 0;
      claude.start = async () => {
        await accept.opened;
        return {
          ref: "slow",
          events: (async function* (): AsyncGenerator<AgentEvent> {
            await fail.opened;
            throw new Error("stream broke");
          })(),
        };
      };
      // Only the first call is slow, so a second one would overtake it.
      claude.interrupt = async () => {
        stops += 1;
        if (stops === 1) await stop.opened;
      };
      const creating = create();
      await expect.poll(() => updates.length).toBeGreaterThan(0);
      const chatId = store.listChats(projectId)[0]!.id;
      let interrupted: Promise<void>;
      if (when === "before") {
        interrupted = service.interrupt(chatId);
        accept.open();
        await creating;
      } else {
        accept.open();
        await creating;
        interrupted = service.interrupt(chatId);
      }
      fail.open();
      await expect.poll(() => errors(chatId)).toEqual(["stream broke"]);
      await new Promise((resolve) => setImmediate(resolve));

      expect(stops).toBe(1);
      expect(status(chatId)).toBe("running");
      const sent = service.send(chatId, "more");
      await new Promise((resolve) => setImmediate(resolve));
      expect(claude.calls.filter((call) => call.op === "send")).toEqual([]);
      expect(types(chatId)).toEqual(["user_message", "error"]);
      stop.open();
      await interrupted;
      await sent;
      await service.settled(chatId);
      expect(claude.calls.at(-1)).toMatchObject({ op: "send", ref: "slow", message: "more" });
      expect(status(chatId)).toBe("idle");
    },
  );

  it.each(["succeeds", "is refused"])(
    "stays busy after the turn ends until an outstanding stop %s",
    async (outcome) => {
      const stop = createGate();
      const gate = createGate();
      claude.script({ steps: [{ wait: gate }] });
      claude.interrupt = async () => {
        await stop.opened;
        if (outcome === "is refused") throw new Error("too late");
      };
      const chat = await create();
      const interrupted = service.interrupt(chat.id);
      gate.open();
      await expect.poll(() => types(chat.id)).toContain("turn_done");

      expect(status(chat.id)).toBe("running");
      const sent = service.send(chat.id, "more");
      await new Promise((resolve) => setImmediate(resolve));
      expect(claude.calls.map((call) => call.op)).toEqual(["start"]);
      expect(types(chat.id)).toEqual(["user_message", "turn_done"]);
      stop.open();
      await interrupted;
      await sent;
      await service.settled(chat.id);
      expect(claude.calls.at(-1)).toMatchObject({ op: "send", message: "more" });
      expect(status(chat.id)).toBe("idle");
      expect(errors(chat.id)).toEqual([]);
    },
  );

  it("starts no further stop once the turn is closing, however late the interrupt", async () => {
    const first = createGate();
    const second = createGate();
    const gate = createGate();
    claude.script({ steps: [{ wait: gate }] });
    let stops = 0;
    claude.interrupt = async () => {
      stops += 1;
      await (stops === 1 ? first : second).opened;
    };
    const chat = await create();
    const interrupts = [service.interrupt(chat.id)];
    gate.open();
    await expect.poll(() => types(chat.id)).toContain("turn_done");
    await new Promise((resolve) => setImmediate(resolve));
    expect(status(chat.id)).toBe("running");

    // One interrupt per microtask covers every gap between the first stop settling and the close.
    first.open();
    let late = 0;
    for (let tick = 0; tick < 50 && status(chat.id) === "running"; tick += 1) {
      interrupts.push(service.interrupt(chat.id));
      late += 1;
      await Promise.resolve();
    }

    expect(late).toBeGreaterThan(1);
    expect(stops).toBe(1);
    expect(status(chat.id)).toBe("idle");
    await Promise.all(interrupts);
  });

  it("lets a turn go on asking for approval after an interrupt that throws at once", async () => {
    const gate = createGate();
    claude.script({ steps: [{ wait: gate }, { approval: command("r1") }] });
    claude.interrupt = () => {
      throw new Error("refused");
    };
    const approval = nextApproval();
    const chat = await create();
    await expect(service.interrupt(chat.id)).rejects.toThrow("refused");

    expect(errors(chat.id)).toEqual(["could not stop: refused"]);
    gate.open();
    // Fails here, instead of waiting for ever, if the request was cancelled for the user.
    await expect.poll(() => types(chat.id)).toContain("approval_requested");
    await expect.poll(() => status(chat.id)).toBe("awaiting_approval");
    decider.answer(await approval, "allow");
    await service.settled(chat.id);
    expect(decisions(chat.id)).toEqual(["allow"]);
  });

  it("records why a failed stream could not be stopped when the stop throws at once", async () => {
    let refuse = true;
    claude.start = brokenStream;
    claude.interrupt = () => {
      if (refuse) throw new Error("refused");
      return Promise.resolve();
    };
    const chat = await create();
    await expect.poll(() => errors(chat.id)).toEqual(["stream broke", "could not stop: refused"]);

    expect(status(chat.id)).toBe("running");
    refuse = false;
    await service.interrupt(chat.id);
    expect(status(chat.id)).toBe("idle");
  });

  it("cancels a request still open when the turn ends", async () => {
    codex.start = async () => ({
      ref: "r",
      events: (async function* () {
        yield { type: "approval_requested" as const, body: command("r1"), raw: {} };
        yield { type: "turn_done" as const, body: { status: "completed" as const }, raw: {} };
      })(),
    });
    const chat = await create("hello", "codex");
    await service.settled(chat.id);

    expect(decisions(chat.id)).toEqual(["cancel"]);
    expect(types(chat.id).at(-1)).toBe("turn_done");
    expect(status(chat.id)).toBe("idle");
  });
});

describe("recover", () => {
  it("marks chats cut off by a restart as interrupted, and a later send works", async () => {
    const chats = [];
    for (const left of ["running", "awaiting_approval", "moving", "idle"] as const) {
      const chat = await create(left);
      await service.settled(chat.id);
      store.updateChat(chat.id, { status: left });
      chats.push(chat);
    }
    service = newService();
    service.recover();

    expect(chats.map((chat) => status(chat.id))).toEqual([
      "interrupted",
      "interrupted",
      "interrupted",
      "idle",
    ]);
    expect(chats.map((chat) => types(chat.id).at(-1))).toEqual([
      "turn_interrupted",
      "turn_interrupted",
      "turn_interrupted",
      "turn_done",
    ]);
    const [first] = chats;
    await service.send(first!.id, "carry on");
    await service.settled(first!.id);
    expect(claude.calls.at(-1)).toMatchObject({ op: "send", message: "carry on" });
    expect(status(first!.id)).toBe("idle");
  });
});
