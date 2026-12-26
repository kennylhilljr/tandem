// TDM-SEC-001: a provider key is stored only in the Keychain, never in the data folder or the log.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeychainError } from "../../src/keychain/keychain.js";
import type { Step } from "../fakes/fake-adapter.js";
import { makeFolder, reaches, say, startHost, type Running } from "../host/harness.js";

const MARKER = "sk-marker-0123456789";
const LEAK: Step[] = [
  say(`the key is ${MARKER}`),
  {
    emit: { type: "tool_started", body: { toolId: "t", name: "env", input: { [MARKER]: MARKER } } },
  },
  { emit: { type: "error", body: { message: `401 for ${MARKER}` } } },
];

let folder: ReturnType<typeof makeFolder>;
let running: Running | undefined;
let log: string;

beforeEach(() => {
  log = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    log += String(chunk);
    return true;
  });
  folder = makeFolder();
});

afterEach(async () => {
  await running?.host.close();
  running = undefined;
  folder.remove();
  vi.restoreAllMocks();
});

const files = () =>
  readdirSync(folder.data, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));

function expectNoMarker(): void {
  expect(files().filter((file) => readFileSync(file).includes(MARKER))).toEqual([]);
  expect(log).not.toContain(MARKER);
}

async function newChat(host: Running): Promise<string> {
  const { id } = await host.call("projects.add", { repoPath: folder.repo });
  return (await host.call("chats.create", { projectId: id, provider: "claude" })).id;
}

describe("TDM-SEC-001 keys at rest", () => {
  it("finds a key saved through the host in no file and no log line", async () => {
    running = startHost(folder.data);
    await running.call("keys.set", { provider: "claude", key: MARKER });
    expect(running.keychain.entries.get("claude")).toBe(MARKER);
    const chatId = await newChat(running);
    running.fakes.claude.script({ steps: LEAK }, { reject: `refused ${MARKER}` });

    // The fake's raw payload holds the message as it was sent.
    await running.call("chats.send", { chatId, text: `use ${MARKER}` });
    await reaches(running, chatId, "idle");
    await running.call("chats.send", { chatId, text: "again" });
    const { events } = await reaches(running, chatId, "idle");
    expect(running.fakes.claude.calls[0]).toMatchObject({
      message: `use ${MARKER}`,
      keySupplied: true,
    });
    // A failure the host does not expect goes to the log.
    vi.spyOn(running.keychain, "set").mockRejectedValue(new Error(MARKER));
    await running.refused("keys.set", { provider: "claude", key: MARKER });
    running.host.logger.error(`failed with ${MARKER}`, new Error(MARKER));

    // The events were stored, with the key replaced.
    expect(events.map((event) => event.type)).toEqual([
      "user_message",
      "message_done",
      "tool_started",
      "error",
      "user_message",
      "error",
    ]);
    expect(events.filter((event) => JSON.stringify(event).includes("[redacted]"))).toHaveLength(5);
    expect(log).toContain("[redacted]");
    expect(running.written()).not.toContain(MARKER);
    // The WAL file exists while the store is open, and closing moves it into the database.
    expect(existsSync(join(folder.data, "tandem.db-wal"))).toBe(true);
    expectNoMarker();
    await running.host.close();
    expectNoMarker();
  });

  it("knows a key from an earlier run before it stores a message", async () => {
    running = startHost(folder.data);
    running.keychain.entries.set("codex", MARKER);
    const chatId = await newChat(running);

    await running.call("chats.send", { chatId, text: `is ${MARKER} mine?` });
    const { events } = await reaches(running, chatId, "idle");

    expect(events[0]).toMatchObject({ body: { text: "is [redacted] mine?" } });
    expectNoMarker();
  });

  it("writes no text while a stored key cannot be read, and tries again", async () => {
    running = startHost(folder.data);
    running.keychain.entries.set("codex", MARKER);
    running.keychain.fail("get", new KeychainError("locked"));

    const add = { repoPath: folder.repo, name: `project ${MARKER}` };
    expect(await running.refused("projects.add", add)).toMatchObject({ reason: "keychain_failed" });
    expect(await running.call("projects.list", {})).toEqual([]);

    running.keychain.recover();
    const chatId = await newChat(running);
    await running.call("chats.send", { chatId, text: `is ${MARKER} mine?` });
    const { chat, events } = await reaches(running, chatId, "idle");

    expect(chat.title).toBe("is [redacted] mine?");
    expect(events[0]).toMatchObject({ body: { text: "is [redacted] mine?" } });
    expect(existsSync(join(folder.data, "tandem.db-wal"))).toBe(true);
    expectNoMarker();
    await running.host.close();
    expectNoMarker();
  });

  it("hides a key in an approval request sent to the UI", async () => {
    running = startHost(folder.data);
    await running.call("keys.set", { provider: "claude", key: MARKER });
    const chatId = await newChat(running);
    const command = `curl -H ${MARKER}`;
    running.fakes.claude.script({
      steps: [{ approval: { requestId: `r-${MARKER}`, kind: "command", command, cwd: "/work" } }],
    });
    await running.call("chats.send", { chatId, text: "go" });
    const host = running;

    await vi.waitFor(async () => {
      expect(await host.call("approvals.pending", { chatId })).toMatchObject([
        { request: { requestId: "r-[redacted]", kind: "command", command: "curl -H [redacted]" } },
      ]);
    });
    expect(running.written()).not.toContain(MARKER);
    expectNoMarker();
  });

  it("hides an error stored before its key was known", async () => {
    running = startHost(folder.data);
    const chatId = await newChat(running);
    running.fakes.claude.script({ reject: `refused ${MARKER}` });
    await running.call("chats.send", { chatId, text: "go" });
    await reaches(running, chatId, "idle");

    await running.call("keys.set", { provider: "claude", key: MARKER });
    const { events } = await running.call("chats.get", { chatId });

    const hidden = { type: "error", body: { message: "refused [redacted]" } };
    expect(events.at(-1)).toMatchObject(hidden);
    await running.host.close();

    // A new host knows no key yet, and reading the chat is the first thing it is asked.
    running = startHost(folder.data);
    running.keychain.entries.set("claude", MARKER);
    running.keychain.fail("get", new KeychainError("locked"));
    const locked = await running.call("chats.get", { chatId });
    expect(locked.events.at(-1)).toMatchObject({
      type: "error",
      body: { message: "This error is hidden until the Keychain can be read." },
    });
    running.keychain.recover();
    const unlocked = await running.call("chats.get", { chatId });
    expect(unlocked.events.at(-1)).toMatchObject(hidden);
    expect(running.written()).not.toContain(MARKER);
  });
});
