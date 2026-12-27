import type { ChatStatus, HostMethod, Provider } from "@tandem/host/protocol";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { App } from "../src/App";
import { togglePosition } from "../src/chat/toggle-position";
import { HostClient } from "../src/host/client";
import { FakeHost } from "./fakes/fake-host";

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

async function run(action: () => void) {
  await act(async () => action());
  await settle();
}

const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const radio = (name: Provider) =>
  screen.getByRole<HTMLInputElement>("radio", {
    name: name === "claude" ? "Use Claude" : "Use Codex",
  });
const flip = (name: Provider) => run(() => fireEvent.click(radio(name)));
const position = () => (radio("codex").checked ? "codex" : "claude");
const chip = () => screen.queryByText(/^Next message goes to/);
const prompt = () => screen.queryByRole("group", { name: "When to move" });
const row = (title: string) =>
  within(screen.getByRole("list", { name: "Chats" })).getByRole("button", {
    name: new RegExp(title),
  });
const select = (title: string) => run(() => fireEvent.click(row(title)));

const CHANGING: readonly HostMethod[] = [
  "projects.add",
  "chats.create",
  "chats.send",
  "chats.interrupt",
  "chats.stageMove",
  "chats.cancelMove",
  "approvals.answer",
  "keys.set",
  "keys.remove",
];
const changes = (host: FakeHost) => host.calls.filter(({ method }) => CHANGING.includes(method));

async function addProject(host: FakeHost, repoPath: string, defaultProvider: Provider = "claude") {
  const client = new HostClient(host);
  const project = await client["projects.add"]({ repoPath, defaultProvider });
  client.close();
  host.calls.length = 0;
  return project;
}

function addChat(host: FakeHost, provider: Provider, title: string) {
  const chat = host.addChat(provider);
  chat.title = title;
  return chat;
}

async function show(host: FakeHost) {
  render(<App client={new HostClient(host)} />);
  await settle();
}

// A project with one open Claude chat.
async function open(status: ChatStatus = "idle") {
  const host = new FakeHost();
  await addProject(host, "one");
  const chat = addChat(host, "claude", "Fix the test");
  chat.status = status;
  await show(host);
  return { host, chatId: chat.id };
}

async function send(text: string) {
  fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: text } });
  await run(() => fireEvent.click(button("Send")));
}

async function newChat() {
  await run(() => fireEvent.click(button("New chat")));
}

const created = (host: FakeHost) =>
  host.calls
    .filter(({ method }) => method === "chats.create")
    .map(({ params }) => (params as { provider: Provider }).provider);

describe("toggle position", () => {
  it.each([
    [null, "claude"],
    ["codex", "codex"],
  ] as const)("is the staged provider %s, else the current one", (stagedProvider, expected) => {
    expect(togglePosition({ chat: { currentProvider: "claude", stagedProvider } })).toBe(expected);
  });

  it.each([
    [undefined, "codex"],
    ["claude", "claude"],
  ] as const)("for a new chat is the pick %s, else the remembered one", (picked, expected) => {
    expect(togglePosition({ picked, remembered: "codex" })).toBe(expected);
  });
});

describe("provider toggle", () => {
  it("is a labelled radio group, and Enter on it sends nothing", async () => {
    const { host } = await open();
    const group = screen.getByRole("radiogroup", { name: "Provider for the next message" });
    const radios = within(group).getAllByRole<HTMLInputElement>("radio");

    // Native radios with one name, which the arrow keys move between.
    expect(radios).toEqual([radio("claude"), radio("codex")]);
    expect(radios.map(({ type }) => type)).toEqual(["radio", "radio"]);
    expect(new Set(radios.map(({ name }) => name)).size).toBe(1);
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), {
      target: { value: "draft" },
    });
    expect(fireEvent.keyDown(radio("claude"), { key: "Enter" })).toBe(false);
    expect(changes(host)).toEqual([]);
  });

  it("TDM-TOG-001 passes the picked provider to a new chat, remembered per project", async () => {
    const host = new FakeHost();
    await addProject(host, "one");
    await addProject(host, "two");
    await show(host);
    await newChat();
    expect(position()).toBe("claude");

    await flip("codex");
    expect(position()).toBe("codex");
    expect(changes(host)).toEqual([]);
    await send("hello");
    expect(created(host)).toEqual(["codex"]);
    expect(position()).toBe("codex");

    await newChat();
    expect(position()).toBe("codex");

    await run(() => fireEvent.click(button("two")));
    await newChat();
    expect(position()).toBe("claude");

    await run(() => fireEvent.click(button("one")));
    await newChat();
    expect(position()).toBe("codex");
  });

  it("makes another chat when the pick changes after a first message failed", async () => {
    const host = new FakeHost();
    await addProject(host, "one");
    await show(host);
    await newChat();
    host.fail("chats.send", {
      code: "failed",
      reason: "provider_failed",
      message: "the provider could not start",
    });

    await send("hello");
    await send("hello");
    expect(created(host)).toEqual(["claude"]);

    await flip("codex");
    await send("hello");
    expect(created(host)).toEqual(["claude", "codex"]);
  });

  it("TDM-TOG-001 holds the new chat's toggle while the first message is sent", async () => {
    const host = new FakeHost();
    await addProject(host, "one");
    await show(host);
    await newChat();
    host.fail("chats.send", {
      code: "failed",
      reason: "provider_failed",
      message: "the provider could not start",
    });
    // Unlike `fireEvent.click`, `click()` leaves a disabled control alone, as a user's click does.
    const held = () => [radio("claude").disabled, radio("codex").disabled];

    host.hold();
    await send("hello");
    // While the chat is being made.
    expect(held()).toEqual([true, true]);
    await run(() => radio("codex").click());
    expect(position()).toBe("claude");

    // While the message is being sent.
    await run(() => {
      host.release();
      host.hold();
    });
    expect(changes(host).at(-1)?.method).toBe("chats.send");
    expect(held()).toEqual([true, true]);
    await run(() => radio("codex").click());
    expect(position()).toBe("claude");

    await run(() => host.release());
    expect(held()).toEqual([false, false]);
    expect(created(host)).toEqual(["claude"]);
  });

  it("TDM-TOG-002 follows the open chat and changes nothing", async () => {
    const host = new FakeHost();
    await addProject(host, "one");
    addChat(host, "claude", "Fix the test");
    addChat(host, "codex", "Add export");
    await show(host);
    expect(position()).toBe("codex");

    for (const [title, provider] of [
      ["Fix the test", "claude"],
      ["Add export", "codex"],
      ["Fix the test", "claude"],
    ] as const) {
      await select(title);
      expect(position()).toBe(provider);
      expect(chip()).toBeNull();
    }
    expect(changes(host)).toEqual([]);
  });

  it("TDM-TOG-003 stages a move on a flip and cancels it on a flip back", async () => {
    const { host, chatId } = await open();

    await flip("codex");
    expect(position()).toBe("codex");
    expect(chip()?.textContent).toBe("Next message goes to Codex");
    expect(changes(host)).toEqual([
      { method: "chats.stageMove", params: { chatId, provider: "codex" } },
    ]);

    await flip("claude");
    expect(position()).toBe("claude");
    expect(chip()).toBeNull();
    expect(changes(host).at(-1)).toEqual({ method: "chats.cancelMove", params: { chatId } });
    expect(host.segments).toEqual([]);
  });

  it("shows a staged move when its chat is opened again", async () => {
    const host = new FakeHost();
    await addProject(host, "one");
    addChat(host, "claude", "Fix the test").stagedProvider = "codex";
    await show(host);

    expect(position()).toBe("codex");
    expect(chip()?.textContent).toBe("Next message goes to Codex");
    expect(changes(host)).toEqual([]);
  });

  it.each([
    ["running", "After this turn", "after_turn"],
    ["running", "Stop and move", "stop_now"],
    ["awaiting_approval", "After this turn", "after_turn"],
    ["awaiting_approval", "Stop and move", "stop_now"],
  ] as const)(
    "TDM-MOVE-004 while %s offers exactly two choices, and %s moves",
    async (status, name, whenRunning) => {
      const { host, chatId } = await open(status);

      await flip("codex");
      const choices = within(prompt()!).getAllByRole("button");
      expect(choices.map((choice) => choice.textContent)).toEqual([
        "After this turn",
        "Stop and move",
      ]);
      expect(document.activeElement).toBe(choices[0]);
      expect(position()).toBe("claude");
      expect(changes(host)).toEqual([]);

      await run(() => fireEvent.click(button(name)));
      expect(changes(host)).toEqual([
        { method: "chats.stageMove", params: { chatId, provider: "codex", whenRunning } },
      ]);
      expect(prompt()).toBeNull();
      expect(position()).toBe("codex");
      expect(document.activeElement).toBe(radio("codex"));
    },
  );

  it("cancels a move staged for after the turn without asking", async () => {
    const { host, chatId } = await open("running");
    await flip("codex");
    await run(() => fireEvent.click(button("After this turn")));

    await flip("claude");

    expect(prompt()).toBeNull();
    expect(chip()).toBeNull();
    expect(changes(host).at(-1)).toEqual({ method: "chats.cancelMove", params: { chatId } });
  });

  it("closes the prompt on Escape, changing nothing", async () => {
    const { host } = await open("running");
    await flip("codex");

    await run(() => fireEvent.keyDown(button("After this turn"), { key: "Escape" }));

    expect(prompt()).toBeNull();
    expect(position()).toBe("claude");
    expect(document.activeElement).toBe(radio("claude"));
    expect(changes(host)).toEqual([]);
  });

  it("closes the prompt when the turn finishes, changing nothing", async () => {
    const { host, chatId } = await open("running");
    await flip("codex");

    await run(() => host.change(chatId, { status: "idle" }));
    expect(prompt()).toBeNull();
    expect(position()).toBe("claude");

    // It does not come back with the next turn.
    await run(() => host.change(chatId, { status: "running" }));
    expect(prompt()).toBeNull();
    expect(changes(host)).toEqual([]);
  });

  it("closes the prompt when the chat is left, changing nothing", async () => {
    const host = new FakeHost();
    await addProject(host, "one");
    addChat(host, "claude", "Fix the test").status = "running";
    addChat(host, "claude", "Add export");
    await show(host);
    await select("Fix the test");
    await flip("codex");

    await select("Add export");
    expect(prompt()).toBeNull();
    await select("Fix the test");
    expect(prompt()).toBeNull();
    expect(position()).toBe("claude");
    expect(changes(host)).toEqual([]);
  });

  it("shows the same prompt when a turn has just started", async () => {
    const { host, chatId } = await open();
    // The host knows of the turn and the window does not yet.
    host.chats[0]!.status = "running";

    await flip("codex");

    expect(prompt()).not.toBeNull();
    expect(position()).toBe("claude");
    expect(screen.queryByRole("alert")).toBeNull();
    await run(() => fireEvent.click(button("After this turn")));
    expect(changes(host).at(-1)).toEqual({
      method: "chats.stageMove",
      params: { chatId, provider: "codex", whenRunning: "after_turn" },
    });
    expect(position()).toBe("codex");
  });

  it("closes that prompt when the turn ends without the window having seen it run", async () => {
    const { host, chatId } = await open();
    host.chats[0]!.status = "running";
    await flip("codex");
    expect(prompt()).not.toBeNull();

    await run(() => host.change(chatId, { status: "idle" }));

    expect(prompt()).toBeNull();
    expect(position()).toBe("claude");
    expect(changes(host)).toHaveLength(1);
  });

  it("does not ask when the turn ended before the host's answer arrived", async () => {
    const { host, chatId } = await open();
    host.chats[0]!.status = "running";
    host.hold();
    await flip("codex");

    await run(() => host.change(chatId, { status: "running" }));
    await run(() => host.change(chatId, { status: "idle" }));
    await run(() => host.release());

    expect(prompt()).toBeNull();
    expect(position()).toBe("claude");
  });

  it.each(["one at a time", "all at once"])(
    "does not ask about a new turn when the answer is for one that ended, with updates %s",
    async (delivery) => {
      const { host, chatId } = await open();
      host.chats[0]!.status = "running";
      host.hold();
      await flip("codex");

      const updates = (["running", "idle", "running"] as const).map(
        (status) => () => host.change(chatId, { status }),
      );
      if (delivery === "all at once") await run(() => updates.forEach((update) => update()));
      else for (const update of updates) await run(update);
      await run(() => host.release());

      expect(prompt()).toBeNull();
      expect(position()).toBe("claude");
      expect(changes(host)).toHaveLength(1);
    },
  );

  it("TDM-MOVE-004 does not open a stale prompt after an unseen turn ends", async () => {
    const { host, chatId } = await open();
    host.chats[0]!.status = "running";
    host.hold();
    await flip("codex");

    await run(() => {
      host.change(chatId, { status: "idle" });
      host.change(chatId, { status: "running" });
    });
    await run(() => host.release());

    expect(prompt()).toBeNull();
    expect(position()).toBe("claude");
    expect(changes(host)).toHaveLength(1);
  });

  it("TDM-MOVE-004 closes a prompt when an unseen turn ends", async () => {
    const { host, chatId } = await open();
    host.chats[0]!.status = "running";
    await flip("codex");
    expect(prompt()).not.toBeNull();

    await run(() => {
      host.change(chatId, { status: "idle" });
      host.change(chatId, { status: "running" });
    });

    expect(prompt()).toBeNull();
    expect(position()).toBe("claude");
    expect(changes(host)).toHaveLength(1);
  });

  it("closes an open prompt when one turn ends and the next starts at once", async () => {
    const { host, chatId } = await open("running");
    await flip("codex");

    await run(() => {
      host.change(chatId, { status: "idle" });
      host.change(chatId, { status: "running" });
    });

    expect(prompt()).toBeNull();
    expect(changes(host)).toEqual([]);
  });

  it.each([
    ["chats.stageMove", null],
    ["chats.cancelMove", "codex"],
  ] as const)("shows an error from %s and keeps the host's state", async (method, staged) => {
    const host = new FakeHost();
    await addProject(host, "one");
    addChat(host, "claude", "Fix the test").stagedProvider = staged;
    await show(host);
    host.fail(method, {
      code: "failed",
      reason: "provider_failed",
      message: "the provider could not start",
    });
    const before = position();

    await flip(before === "claude" ? "codex" : "claude");

    expect(screen.getByRole("alert").textContent).toContain("the provider could not start");
    expect(position()).toBe(before);
    expect(prompt()).toBeNull();
  });
});
