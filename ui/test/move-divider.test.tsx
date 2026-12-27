import type { Provider } from "@tandem/host/protocol";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { App } from "../src/App";
import { HostClient } from "../src/host/client";
import { FakeHost } from "./fakes/fake-host";

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

async function run(action: () => void) {
  await act(async () => action());
  await settle();
}

const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const radio = (name: "Claude" | "Codex") =>
  screen.getByRole<HTMLInputElement>("radio", { name: `Use ${name}` });
const textbox = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
const chip = () => screen.queryByText(/^Next message goes to/);
const log = () => screen.getByRole("log", { name: "Transcript" });
const header = () => screen.getByRole("heading", { level: 2, name: "Fix the test" }).parentElement!;
const row = () =>
  within(screen.getByRole("list", { name: "Chats" })).getByRole("button", { name: /Fix the test/ });
const dividers = () => [...log().querySelectorAll(".move-divider p")].map((p) => p.textContent);
const panel = (name = "Handoff packet") => screen.queryByRole("region", { name });

// A chat in which Claude has answered once.
async function open() {
  const host = new FakeHost();
  const client = new HostClient(host);
  await client["projects.add"]({ repoPath: "one" });
  client.close();
  const chat = host.addChat("claude");
  chat.title = "Fix the test";
  host.store(chat.id, "user_message", { text: "hello" });
  host.store(chat.id, "message_done", { messageId: "m1", text: "I will keep the old parser." });
  render(<App client={new HostClient(host)} />);
  await settle();
  return { host, chatId: chat.id };
}

async function send(text: string) {
  fireEvent.change(textbox(), { target: { value: text } });
  await run(() => fireEvent.click(button("Send")));
}

async function move(to: "Claude" | "Codex", text: string) {
  await run(() => fireEvent.click(radio(to)));
  await send(text);
}

const finishTurn = (host: FakeHost, chatId: string) =>
  run(() => host.change(chatId, { status: "idle" }));

async function view(index = 0) {
  await run(() =>
    fireEvent.click(screen.getAllByRole("button", { name: "View handoff" })[index]!),
  );
}

const names = () =>
  within(log())
    .getAllByRole("article")
    .map((article) => article.querySelector("h3")!.textContent);

describe("provider move in the chat view", () => {
  it("TDM-MOVE-001 moves a chat and leaves the messages before the divider unchanged", async () => {
    const { host, chatId } = await open();
    const before = within(log())
      .getAllByRole("article")
      .map((article) => article.outerHTML);
    host.holdMove();

    await move("Codex", "carry on");

    expect(screen.getByText("Moving to Codex").getAttribute("role")).toBe("status");
    expect(button("Send").disabled).toBe(true);
    expect(radio("Claude").matches(":disabled")).toBe(true);
    expect(radio("Codex").matches(":disabled")).toBe(true);
    expect(textbox().value).toBe("carry on");
    expect(dividers()).toEqual([]);

    await run(() => host.finishMove());
    await run(() => host.emit(chatId, "message_done", { messageId: "m2", text: "Carrying on." }));
    await finishTurn(host, chatId);

    const moved = host.events.find((event) => event.type === "provider_moved")!;
    const time = new Date(moved.time).toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
    });
    expect(dividers()).toEqual([`Moved to Codex by you, ${time}`]);
    const after = within(log()).getAllByRole("article");
    expect(after.slice(0, before.length).map((article) => article.outerHTML)).toEqual(before);
    expect(names()).toEqual(["You", "Claude", "You", "Codex"]);
    expect(within(header()).getByText("Codex")).toBeTruthy();
    expect(row().textContent).toContain("Codex");
    expect(radio("Codex").checked).toBe(true);
    expect(radio("Codex").matches(":disabled")).toBe(false);
    expect(chip()).toBeNull();
    expect(screen.queryByText("Moving to Codex")).toBeNull();
    expect(textbox().value).toBe("");
  });

  it("shows the local time of the move", async () => {
    const { host, chatId } = await open();
    await run(() => {
      const event = host.store(chatId, "provider_moved", {
        from: "claude",
        to: "codex" satisfies Provider,
        packetId: "p",
        movedBy: "user",
      });
      event.time = new Date(2026, 0, 2, 12, 41).getTime();
      host.push(event);
    });

    expect(dividers()[0]).toMatch(/^Moved to Codex by you, 12:41/);
  });

  it("TDM-MOVE-002 shows the stored packet as plain text and closes on Escape", async () => {
    const { host, chatId } = await open();
    host.packetChanges = { summary: "<img src=x> We chose to keep the old parser." };
    await move("Codex", "carry on");
    await finishTurn(host, chatId);

    await view();

    const shown = panel()!;
    for (const text of [
      "<img src=x> We chose to keep the old parser.",
      "Events 1 to 2",
      "User: hello",
      "tandem/fake",
      "abc1234",
      "M src/parser.ts",
      "1 file changed",
    ]) {
      expect(shown.textContent).toContain(text);
    }
    expect(shown.querySelector("img")).toBeNull();
    expect(shown.textContent).not.toContain("plain extract");
    expect(document.activeElement).toBe(shown);

    await run(() => fireEvent.keyDown(shown, { key: "Escape" }));

    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(button("View handoff"));
  });

  it("TDM-MOVE-002 calls the packet of a move back a catch-up", async () => {
    const { host, chatId } = await open();
    await move("Codex", "carry on");
    await finishTurn(host, chatId);
    await move("Claude", "and back");
    await finishTurn(host, chatId);

    await view(1);

    expect(panel("Catch-up packet")).not.toBeNull();
    expect(panel()).toBeNull();
  });

  it("TDM-MOVE-002 says when the summary is a plain extract", async () => {
    const { host, chatId } = await open();
    host.packetChanges = {
      summary: "User: an older turn",
      summaryMade: { method: "extract", reason: "the summarizer returned nothing", cut: false },
    };
    await move("Codex", "carry on");
    await finishTurn(host, chatId);

    await view();

    expect(panel()!.textContent).toContain(
      "The summarizer failed, so this is a plain extract of the older turns.",
    );
    expect(panel()!.textContent).toContain("the summarizer returned nothing");
    expect(panel()!.textContent).toContain("User: an older turn");
  });

  it("keeps the message and the chip when a move fails, and can retry", async () => {
    const { host, chatId } = await open();
    host.holdMove();
    await move("Codex", "carry on");

    await run(() => host.finishMove({ fail: true }));

    expect(screen.getByRole("alert").textContent).toContain("the provider could not start");
    expect(log().textContent).toContain("could not move: the provider is away");
    expect(textbox().value).toBe("carry on");
    expect(chip()?.textContent).toBe("Next message goes to Codex");
    expect(radio("Codex").matches(":disabled")).toBe(false);
    expect(within(header()).getByText("Claude")).toBeTruthy();
    expect(dividers()).toEqual([]);

    await run(() => fireEvent.click(button("Send")));
    await finishTurn(host, chatId);
    expect(dividers()).toHaveLength(1);
    expect(textbox().value).toBe("");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("lets a failed move be taken back", async () => {
    const { host } = await open();
    host.holdMove();
    await move("Codex", "carry on");
    await run(() => host.finishMove({ fail: true }));

    await run(() => fireEvent.click(radio("Claude")));

    expect(chip()).toBeNull();
    expect(textbox().value).toBe("carry on");
  });

  it("says when a packet cannot be loaded, and can try again", async () => {
    const { host, chatId } = await open();
    await move("Codex", "carry on");
    await finishTurn(host, chatId);
    host.fail("packets.get", {
      code: "failed",
      reason: "keychain_failed",
      message: "the Keychain could not be used",
    });

    await view();

    expect(screen.getByRole("alert").textContent).toContain("the Keychain could not be used");
    expect(button("Try again")).toBeTruthy();
    await run(() => fireEvent.keyDown(panel()!, { key: "Escape" }));
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(button("View handoff"));
  });

  it("says when no packet, or one it cannot read, was stored", async () => {
    const { host, chatId } = await open();
    await move("Codex", "carry on");
    await finishTurn(host, chatId);
    host.packets[0]!.packet = { summary: 1 };

    await view();
    expect(screen.getByRole("alert").textContent).toContain("cannot be read");

    await view();
    expect(panel()).toBeNull();
    host.packets.length = 0;
    await view();
    expect(panel()!.textContent).toContain("No packet was stored for this move.");
  });
});

describe("stopping a move", () => {
  it("offers Stop while the chat is moving", async () => {
    const { host } = await open();
    host.holdMove();
    await move("Codex", "carry on");

    await run(() => fireEvent.click(button("Stop")));

    expect(host.calls.at(-1)?.method).toBe("chats.interrupt");
  });
});
