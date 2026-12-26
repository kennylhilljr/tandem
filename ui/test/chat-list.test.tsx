import type { HostMethod, Provider } from "@tandem/host/protocol";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { App } from "../src/App";
import { HostClient } from "../src/host/client";
import { FakeHost } from "./fakes/fake-host";

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

async function run(action: () => void) {
  await act(async () => action());
  await settle();
}

async function addProject(host: FakeHost, path: string, defaultProvider?: Provider) {
  const client = new HostClient(host);
  const project = await client["projects.add"]({
    repoPath: path,
    ...(defaultProvider ? { defaultProvider } : {}),
  });
  client.close();
  host.calls.length = 0;
  return project;
}

function addChat(host: FakeHost, provider: Provider, title: string, projectId = "project-1") {
  const chat = host.addChat(provider, projectId);
  chat.title = title;
  return chat;
}

async function open(host: FakeHost) {
  render(<App client={new HostClient(host)} />);
  await settle();
}

// One project holding an older Claude chat and a newer Codex chat.
async function openTwo() {
  const host = new FakeHost();
  await addProject(host, "one");
  const claude = addChat(host, "claude", "Fix the flaky test");
  const codex = addChat(host, "codex", "Add export command");
  await open(host);
  return { host, claude, codex };
}

const list = () => screen.getByRole("list", { name: "Chats" });
const rows = () => within(list()).queryAllByRole("button");
const texts = () => rows().map((row) => row.textContent);
const row = (title: string) => within(list()).getByRole("button", { name: new RegExp(title) });
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const radio = (name: string) => screen.getByRole<HTMLInputElement>("radio", { name });
const search = (value: string) =>
  fireEvent.change(screen.getByRole("searchbox", { name: "Search by title" }), {
    target: { value },
  });
const message = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });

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

describe("chat list", () => {
  it("TDM-CHAT-001 shows a Claude and a Codex chat in one list, newest activity first", async () => {
    const { host, claude } = await openTwo();

    expect(texts()).toEqual(["Add export command Codex", "Fix the flaky test Claude"]);
    expect(radio("All").checked).toBe(true);

    await run(() => host.change(claude.id, { lastActivityAt: 100 }));
    expect(texts()).toEqual(["Fix the flaky test Claude", "Add export command Codex"]);
  });

  it("TDM-CHAT-002 marks the right badge while a turn runs and clears it", async () => {
    const { host, claude } = await openTwo();

    host.change(claude.id, { status: "running" });
    await waitFor(() => expect(row("flaky").textContent).toContain("running"), { timeout: 1000 });
    expect(row("flaky").querySelector(".mark.running")).not.toBeNull();
    expect(row("export").querySelector(".mark")).toBeNull();

    await run(() => host.change(claude.id, { status: "awaiting_approval" }));
    expect(row("flaky").textContent).toContain("waiting for approval");
    expect(row("flaky").querySelector(".mark.waiting")).not.toBeNull();
    expect(row("flaky").querySelector(".mark.running")).toBeNull();

    await run(() => host.change(claude.id, { status: "idle" }));
    expect(row("flaky").textContent).toBe("Fix the flaky test Claude");
    expect(row("flaky").querySelector(".mark")).toBeNull();
  });

  it("only reads when a chat is selected", async () => {
    const { host, claude } = await openTwo();

    await run(() => fireEvent.click(row("flaky")));

    expect(screen.getByRole("heading", { name: "Fix the flaky test" })).toBeDefined();
    expect(row("flaky").getAttribute("aria-current")).toBe("true");
    expect(host.calls).toContainEqual({ method: "chats.get", params: { chatId: claude.id } });
    expect(changes(host)).toEqual([]);
  });

  it("searches by title and filters by provider", async () => {
    await openTwo();

    search("FLAKY");
    expect(texts()).toEqual(["Fix the flaky test Claude"]);

    search("");
    fireEvent.click(radio("Codex"));
    expect(texts()).toEqual(["Add export command Codex"]);

    fireEvent.click(radio("Claude"));
    expect(texts()).toEqual(["Fix the flaky test Claude"]);

    fireEvent.click(radio("All"));
    expect(rows()).toHaveLength(2);
  });

  it("says when everything is hidden and clears the search and filter", async () => {
    await openTwo();

    fireEvent.click(radio("Codex"));
    search("flaky");
    expect(rows()).toHaveLength(0);
    expect(screen.getByText("No chats match.")).toBeDefined();

    fireEvent.click(button("Clear search and filter"));
    expect(rows()).toHaveLength(2);
    expect(radio("All").checked).toBe(true);
    expect(screen.queryByText("No chats match.")).toBeNull();
  });

  it("starts the filter on All when the project changes", async () => {
    const host = new FakeHost();
    await addProject(host, "one");
    await addProject(host, "two");
    addChat(host, "claude", "In two", "project-2");
    addChat(host, "codex", "In one");
    await open(host);
    expect(texts()).toEqual(["In one Codex"]);

    fireEvent.click(radio("Claude"));
    await run(() => fireEvent.click(button("two")));

    expect(radio("All").checked).toBe(true);
    expect(texts()).toEqual(["In two Claude"]);
    expect(button("two").getAttribute("aria-current")).toBe("true");
    expect(screen.queryByRole("heading", { name: "In one" })).toBeNull();
    expect(changes(host)).toEqual([]);
  });

  it("adds a project and selects it", async () => {
    const host = new FakeHost();
    await open(host);

    fireEvent.change(screen.getByRole("textbox", { name: "Repository path" }), {
      target: { value: " /work/repo " },
    });
    await run(() => fireEvent.click(button("Add project")));

    expect(button("/work/repo").getAttribute("aria-current")).toBe("true");
    expect(button("New chat")).toBeDefined();
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Repository path" }).value).toBe(
      "",
    );
  });

  it("shows the host's error for a path that is not a usable repository", async () => {
    const host = new FakeHost();
    host.fail("projects.add", {
      code: "failed",
      reason: "not_a_repository",
      message: "that folder is not a git repository",
    });
    await open(host);

    const path = screen.getByRole<HTMLInputElement>("textbox", { name: "Repository path" });
    fireEvent.change(path, { target: { value: "/nowhere" } });
    await run(() => fireEvent.click(button("Add project")));

    expect(screen.getByRole("alert").textContent).toContain("that folder is not a git repository");
    expect(path.value).toBe("/nowhere");
  });

  it("creates a chat from its first message, with the project's provider", async () => {
    const host = new FakeHost();
    await addProject(host, "one", "codex");
    await open(host);

    await run(() => fireEvent.click(button("New chat")));
    expect(message().value).toBe("");
    expect(changes(host)).toEqual([]);

    fireEvent.change(message(), { target: { value: "hello" } });
    await run(() => fireEvent.click(button("Send")));

    const chatId = host.chats[0]!.id;
    expect(changes(host)).toEqual([
      { method: "chats.create", params: { projectId: "project-1", provider: "codex" } },
      { method: "chats.send", params: { chatId, text: "hello" } },
    ]);
    expect(texts()).toEqual(["New chat Codex"]);
    expect(screen.getByRole("article").textContent).toContain("hello");

    await run(() => host.change(chatId, { title: "hello", status: "running" }));
    expect(row("hello").textContent).toContain("running");
  });

  it("does not create a second chat when the first message is sent again", async () => {
    const host = new FakeHost();
    await addProject(host, "one");
    host.fail("chats.send", { code: "internal", message: "chats.send failed" });
    await open(host);
    await run(() => fireEvent.click(button("New chat")));
    fireEvent.change(message(), { target: { value: "hello" } });

    await run(() => fireEvent.click(button("Send")));
    expect(screen.getByRole("alert").textContent).toContain("chats.send failed");
    expect(message().value).toBe("hello");

    await run(() => fireEvent.click(button("Send")));
    expect(host.calls.filter(({ method }) => method === "chats.create")).toHaveLength(1);
    expect(host.calls.filter(({ method }) => method === "chats.send")).toHaveLength(2);
    expect(rows()).toHaveLength(1);
  });

  it("keeps a change pushed while the list was loading", async () => {
    const host = new FakeHost();
    await addProject(host, "one");
    const chat = addChat(host, "claude", "Slow");
    await open(host);
    await run(() => host.stop());

    host.hold();
    await run(() => host.ready());
    await run(() => host.release());
    host.hold();
    await run(() => host.ready());
    await run(() => host.change(chat.id, { status: "running" }));
    // The held answers were taken before the change.
    await run(() => host.release());
    await run(() => host.release());

    expect(row("Slow").textContent).toContain("running");
  });

  it("keeps a project added while the list was being refreshed", async () => {
    const host = new FakeHost();
    await addProject(host, "one");
    await open(host);
    // Holds back the refresh's chat list, and nothing else.
    const send = host.send.bind(host);
    let finish = () => {};
    const gate = new Promise<void>((resolve) => (finish = resolve));
    host.send = async (request) => {
      if (request.method === "chats.list") await gate;
      return send(request);
    };
    await run(() => host.ready());

    fireEvent.change(screen.getByRole("textbox", { name: "Repository path" }), {
      target: { value: "two" },
    });
    await run(() => fireEvent.click(button("Add project")));
    await run(finish);

    expect(button("two").getAttribute("aria-current")).toBe("true");
    expect(button("New chat")).toBeDefined();
  });

  it("opens the newest chat by what was pushed during the first load", async () => {
    const host = new FakeHost();
    await addProject(host, "one");
    await addProject(host, "two");
    addChat(host, "claude", "Newest at first").lastActivityAt = 20;
    const other = addChat(host, "codex", "Newest by push", "project-2");
    other.lastActivityAt = 10;

    host.hold();
    await open(host);
    // Delivers the projects and holds back the chat lists, which are taken before the change.
    await run(() => {
      host.release();
      host.hold();
    });
    await run(() => host.change(other.id, { lastActivityAt: 30 }));
    await run(() => host.release());

    expect(screen.getByRole("heading", { name: "Newest by push" })).toBeDefined();
    expect(button("two").getAttribute("aria-current")).toBe("true");
  });
});
