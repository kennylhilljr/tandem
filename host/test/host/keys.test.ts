// A key change reaches the provider on the next turn, and cuts no running turn off.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Provider } from "../../src/adapters/contract.js";
import type { AdapterParts, AdapterSet } from "../../src/adapters/registry.js";
import { KeychainError } from "../../src/keychain/keychain.js";
import { createGate, FakeAdapter } from "../fakes/fake-adapter.js";
import { makeFolder, reaches, say, startHost, type Running } from "./harness.js";

let folder: ReturnType<typeof makeFolder>;
let running: Running;
// Every adapter the host has built for each provider, oldest first.
let built: Record<Provider, FakeAdapter[]>;
// The key each turn was given, by adapter.
let supplied: Map<FakeAdapter, (string | undefined)[]>;

// Stands in for the next builds when set.
let brokenBuild: (() => AdapterSet) | undefined;

function buildAdapters({ supplierFor }: AdapterParts): AdapterSet {
  if (brokenBuild) return brokenBuild();
  const build = (provider: Provider) => {
    const keys: (string | undefined)[] = [];
    const keySupplier = async () => {
      const key = await supplierFor(provider)();
      keys.push(key);
      return key;
    };
    const adapter = new FakeAdapter(provider, { keySupplier });
    supplied.set(adapter, keys);
    built[provider].push(adapter);
    return adapter;
  };
  return {
    adapters: new Map([
      ["claude", build("claude")],
      ["codex", build("codex")],
    ]),
    shared: { mcpServers: [] },
  };
}

beforeEach(() => {
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  folder = makeFolder();
  built = { claude: [], codex: [] };
  supplied = new Map();
  brokenBuild = undefined;
  running = startHost(folder.data, { adapters: buildAdapters });
});

afterEach(async () => {
  await running.host.close();
  folder.remove();
  vi.restoreAllMocks();
});

async function newChat(provider: Provider): Promise<string> {
  const { id } = await running.call("projects.add", { repoPath: folder.repo });
  return (await running.call("chats.create", { projectId: id, provider })).id;
}

async function turn(chatId: string, text: string) {
  await running.call("chats.send", { chatId, text });
  return reaches(running, chatId, "idle");
}

const ops = (adapter: FakeAdapter | undefined) => adapter?.calls.map((call) => call.op);
const closes = (adapter: FakeAdapter | undefined) =>
  vi.waitFor(() => expect(ops(adapter)).toContain("close"));

// Long enough for a turn that is not held back to start.
const pause = () => new Promise((resolve) => setTimeout(resolve, 50));
// The messages a provider was given, over all of its adapters.
const turns = (provider: Provider) =>
  built[provider].flatMap(({ calls }) =>
    calls.flatMap((call) => (call.op === "start" || call.op === "send" ? [call.message] : [])),
  );

// Starts a turn that runs until the gate is opened.
async function slowTurn(provider: Provider, chatId: string) {
  const first = built[provider].at(-1)!;
  const gate = createGate();
  first.script({ steps: [{ wait: gate }, say("finished")] });
  await running.call("chats.send", { chatId, text: "slow" });
  await gate.reached;
  return { first, gate };
}

describe.each<Provider>(["claude", "codex"])("a key change for %s", (provider) => {
  it("gives a new key to the adapter on the next turn, in the same conversation", async () => {
    const chatId = await newChat(provider);
    await turn(chatId, "one");
    const [first] = built[provider];

    await running.call("keys.set", { provider, key: "sk-new" });
    await closes(first);
    await turn(chatId, "two");

    const next = built[provider].at(-1)!;
    expect(next).not.toBe(first);
    expect(supplied.get(first!)).toEqual([undefined]);
    expect(supplied.get(next)).toEqual(["sk-new"]);
    const started = first!.calls.find((call) => call.op === "start");
    expect(next.calls).toMatchObject([{ op: "send", ref: started?.ref, message: "two" }]);
  });

  it("goes back to the sign-in on the next turn after a key is removed", async () => {
    await running.call("keys.set", { provider, key: "sk-new" });
    const chatId = await newChat(provider);
    await turn(chatId, "one");
    const before = built[provider].at(-1)!;

    await running.call("keys.remove", { provider });
    await closes(before);
    await turn(chatId, "two");

    expect(supplied.get(before)).toEqual(["sk-new"]);
    expect(supplied.get(built[provider].at(-1)!)).toEqual([undefined]);
  });

  it("starts no turn until the running one has ended and close() is done", async () => {
    const busy = await newChat(provider);
    const other = await newChat(provider);
    const { first, gate } = await slowTurn(provider, busy);
    const closing = createGate();
    const close = first.close.bind(first);
    vi.spyOn(first, "close").mockImplementation(async () => {
      closing.arrive();
      await closing.opened;
      await close();
    });

    await running.call("keys.set", { provider, key: "sk-new" });
    const sent = running.call("chats.send", { chatId: other, text: "quick" });
    await pause();
    // The running turn goes on, and nothing of the waiting message has happened yet.
    expect(first.close).not.toHaveBeenCalled();
    expect(turns(provider)).toEqual(["slow"]);
    expect(await running.call("chats.get", { chatId: other })).toMatchObject({
      chat: { status: "idle" },
      events: [],
    });

    gate.open();
    const { events } = await reaches(running, busy, "idle");
    expect(events.map((event) => event.type)).toEqual([
      "user_message",
      "message_done",
      "turn_done",
    ]);
    expect(events.at(-1)).toMatchObject({ body: { status: "completed" } });
    await closing.reached;
    await pause();
    expect(turns(provider)).toEqual(["slow"]);

    closing.open();
    await sent;
    await reaches(running, other, "idle");
    expect(ops(first)).toEqual(["start", "close"]);
    expect(turns(provider)).toEqual(["slow", "quick"]);
    expect(supplied.get(built[provider].at(-1)!)).toEqual(["sk-new"]);
  });
});

describe("key changes", () => {
  it("leaves the other provider's adapter in place", async () => {
    const chatId = await newChat("claude");
    await running.call("keys.set", { provider: "codex", key: "sk-new" });
    await turn(chatId, "one");

    expect(ops(built.claude[0])).toEqual(["start"]);
  });

  it("reports a failed save, and the next turn uses what the Keychain holds", async () => {
    const chatId = await newChat("codex");
    running.keychain.fail("set", new KeychainError("locked"));

    const refused = await running.refused("keys.set", { provider: "codex", key: "sk-new" });
    expect(refused).toMatchObject({ reason: "keychain_failed" });
    // A save that was reported as failed may still have been carried out.
    running.keychain.entries.set("codex", "sk-new");
    await turn(chatId, "one");

    expect(supplied.get(built.codex.at(-1)!)).toEqual(["sk-new"]);
  });

  it("keeps the other provider available during a restart", async () => {
    const codex = await newChat("codex");
    const claude = await newChat("claude");
    const { gate } = await slowTurn("codex", codex);
    await running.call("keys.set", { provider: "codex", key: "sk-new" });

    await turn(claude, "one");

    expect(turns("claude")).toEqual(["one"]);
    gate.open();
  });

  it("holds back a move to a provider that is restarting", async () => {
    const codex = await newChat("codex");
    const moving = await newChat("claude");
    await turn(moving, "one");
    const { first, gate } = await slowTurn("codex", codex);
    await running.call("keys.set", { provider: "codex", key: "sk-new" });

    // Sent without waiting for the answer, so the move may not be staged yet.
    const staged = running.call("chats.stageMove", { chatId: moving, provider: "codex" });
    const sent = running.call("chats.send", { chatId: moving, text: "two" });
    await staged;
    await pause();
    expect(turns("codex")).toEqual(["slow"]);

    gate.open();
    await sent;
    expect((await reaches(running, moving, "idle")).chat.currentProvider).toBe("codex");
    expect(ops(first)).toEqual(["start", "close"]);
    expect(turns("codex")).toEqual(["slow", "two"]);
  });

  it("still refuses a second message in the chat whose turn is running", async () => {
    const chatId = await newChat("codex");
    const { gate } = await slowTurn("codex", chatId);
    await running.call("keys.set", { provider: "codex", key: "sk-new" });

    expect(await running.refused("chats.send", { chatId, text: "more" })).toMatchObject({
      reason: "turn_running",
    });
    gate.open();
  });

  it("restarts once for two changes made during one turn, and uses the last key", async () => {
    const chatId = await newChat("codex");
    const { first, gate } = await slowTurn("codex", chatId);
    await running.call("keys.set", { provider: "codex", key: "sk-one" });
    await running.call("keys.set", { provider: "codex", key: "sk-two" });
    gate.open();
    await reaches(running, chatId, "idle");
    await turn(chatId, "next");

    expect(ops(first)).toEqual(["start", "close"]);
    expect(supplied.get(built.codex.at(-1)!)).toEqual(["sk-two"]);
  });

  it("closes with the host while a turn runs and a message waits for the restart", async () => {
    const chatId = await newChat("codex");
    const other = await newChat("codex");
    const { first } = await slowTurn("codex", chatId);
    // The provider refuses to stop, so that only closing ends the turn.
    vi.spyOn(first, "interrupt").mockRejectedValue(new Error("no"));
    await running.call("keys.set", { provider: "codex", key: "sk-new" });
    running.send({
      kind: "request",
      id: "waiting",
      method: "chats.send",
      params: { chatId: other, text: "never" },
    });
    await pause();

    await running.host.close();

    expect(ops(first)).toContain("close");
    expect(turns("codex")).toEqual(["slow"]);
    expect(running.exit).toHaveBeenCalledWith(0);
  });

  describe("a restart that fails", () => {
    async function expectRefused(chatId: string) {
      expect(await running.refused("chats.send", { chatId, text: "refused" })).toMatchObject({
        reason: "provider_failed",
      });
      const { chat, events } = await running.call("chats.get", { chatId });
      expect(chat.status).toBe("idle");
      expect(JSON.stringify(events)).not.toContain("refused");
    }

    it("starts no turn while the old adapter cannot be closed, and tries again", async () => {
      const waiting = await newChat("codex");
      const busy = await newChat("codex");
      const claude = await newChat("claude");
      const { first, gate } = await slowTurn("codex", busy);
      const close = vi.spyOn(first, "close").mockRejectedValue(new Error("still running"));
      await running.call("keys.set", { provider: "codex", key: "sk-new" });
      const refused = expectRefused(waiting);
      await pause();
      gate.open();

      await refused;
      await expectRefused(waiting);
      expect(turns("codex")).toEqual(["slow"]);
      expect(built.codex).toHaveLength(1);
      await turn(claude, "one");

      close.mockRestore();
      await turn(waiting, "later");
      expect(ops(first)).toEqual(["start", "close"]);
      expect(turns("codex")).toEqual(["slow", "later"]);
      expect(supplied.get(built.codex.at(-1)!)).toEqual(["sk-new"]);
    });

    it.each<[string, () => AdapterSet]>([
      [
        "cannot be built",
        () => {
          throw new Error("no adapter");
        },
      ],
      ["is missing", () => ({ adapters: new Map(), shared: { mcpServers: [] } })],
    ])("refuses messages while the new adapter %s, and tries again", async (_name, build) => {
      const chatId = await newChat("codex");
      await turn(chatId, "one");
      const [first] = built.codex;
      brokenBuild = build;
      await running.call("keys.set", { provider: "codex", key: "sk-new" });

      await expectRefused(chatId);
      await expectRefused(chatId);

      brokenBuild = undefined;
      await turn(chatId, "two");
      expect(ops(first)).toEqual(["start", "close"]);
      expect(turns("codex")).toEqual(["one", "two"]);
    });

    it("still lets a chat move away from the provider", async () => {
      const chatId = await newChat("codex");
      await turn(chatId, "one");
      const [first] = built.codex;
      vi.spyOn(first!, "close").mockRejectedValue(new Error("still running"));
      await running.call("keys.set", { provider: "codex", key: "sk-new" });
      await expectRefused(chatId);

      await running.call("chats.stageMove", { chatId, provider: "claude" });
      const { chat } = await turn(chatId, "two");

      expect(chat.currentProvider).toBe("claude");
      expect(turns("claude")).toEqual(["two"]);
      expect(turns("codex")).toEqual(["one"]);
    });
  });

  describe("a message that waits for a restart", () => {
    // A Claude chat with a message on its way to Codex, which is restarting.
    async function waitingMove() {
      const busy = await newChat("codex");
      const chatId = await newChat("claude");
      const { gate } = await slowTurn("codex", busy);
      await running.call("chats.stageMove", { chatId, provider: "codex" });
      await running.call("keys.set", { provider: "codex", key: "sk-new" });
      const refused = running.refused("chats.send", { chatId, text: "for codex" });
      await pause();
      return { chatId, gate, refused };
    }

    it("is refused, not sent to the other provider, when its move is cancelled", async () => {
      const { chatId, gate, refused } = await waitingMove();

      await running.call("chats.cancelMove", { chatId });

      // At once, although the restart is not over.
      expect(await refused).toMatchObject({ reason: "provider_failed" });
      gate.open();
      await pause();
      expect(turns("claude")).toEqual([]);
      expect(turns("codex")).toEqual(["slow"]);
      expect((await running.call("chats.get", { chatId })).events).toEqual([]);
      await turn(chatId, "for claude");
      expect(turns("claude")).toEqual(["for claude"]);
    });

    it("is refused when a move is staged after it", async () => {
      const busy = await newChat("codex");
      const chatId = await newChat("codex");
      const { gate } = await slowTurn("codex", busy);
      await running.call("keys.set", { provider: "codex", key: "sk-new" });
      const refused = running.refused("chats.send", { chatId, text: "for codex" });
      await pause();

      await running.call("chats.stageMove", { chatId, provider: "claude" });

      expect(await refused).toMatchObject({ reason: "provider_failed" });
      gate.open();
      await pause();
      expect(turns("claude")).toEqual([]);
      expect(turns("codex")).toEqual(["slow"]);
    });

    it("is sent when a later change leaves its provider the same", async () => {
      const { chatId, gate, refused } = await waitingMove();

      await running.call("chats.stageMove", { chatId, provider: "codex" });
      gate.open();

      expect(await refused).toBeUndefined();
      await reaches(running, chatId, "idle");
      expect(turns("codex")).toEqual(["slow", "for codex"]);
    });
  });
});
