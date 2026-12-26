import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ChatView } from "../src/chat/ChatView";
import { HostClient } from "../src/host/client";
import { FakeHost } from "./fakes/fake-host";

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

async function open(prepare: (host: FakeHost, chatId: string) => void = () => {}) {
  const host = new FakeHost();
  const chat = host.addChat("claude");
  chat.title = "Fix the test";
  prepare(host, chat.id);
  const view = render(<ChatView client={new HostClient(host)} chat={{ ...chat }} />);
  await settle();
  return { host, chatId: chat.id, view };
}

async function run(action: () => void) {
  await act(async () => action());
  await settle();
}

const field = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const type = (value: string) => fireEvent.change(field(), { target: { value } });
const sends = (host: FakeHost) => host.calls.filter(({ method }) => method === "chats.send");

const command = { requestId: "r1", kind: "command", command: "npm test", cwd: "/work" };

function ask(host: FakeHost, chatId: string) {
  host.change(chatId, { status: "awaiting_approval" });
  const { segmentId } = host.emit(chatId, "approval_requested", command);
  host.approvals.push({
    id: "approval-1",
    chatId,
    segmentId,
    provider: "claude",
    request: { ...command, kind: "command" },
  });
  host.change(chatId, {});
}

describe("chat view", () => {
  it("shows the title and provider in the header", async () => {
    await open();

    expect(screen.getByRole("heading", { name: "Fix the test" })).toBeDefined();
    expect(screen.getByText("Claude")).toBeDefined();
  });

  it("streams a turn and keeps line breaks", async () => {
    const { host, chatId } = await open();

    await run(() => {
      host.change(chatId, { status: "running" });
      host.emit(chatId, "message_delta", { messageId: "m", text: "Looking\n" });
    });
    const message = screen.getByRole("article");
    expect(message.querySelector(".text")?.textContent).toBe("Looking\n");
    expect(message.getAttribute("aria-busy")).toBe("true");

    await run(() => host.emit(chatId, "message_delta", { messageId: "m", text: "now" }));
    expect(message.querySelector(".text")?.textContent).toBe("Looking\nnow");

    await run(() => {
      host.emit(chatId, "message_done", { messageId: "m", text: "Looking\nnow." });
      host.emit(chatId, "turn_done", { status: "completed" });
      host.change(chatId, { status: "idle" });
    });
    expect(message.querySelector(".text")?.textContent).toBe("Looking\nnow.");
    expect(message.getAttribute("aria-busy")).toBe("false");
  });

  it("shows agent text containing HTML literally", async () => {
    const text = '<img src="x" onerror="alert(1)"><b>bold</b>';
    const { view } = await open((host, chatId) => {
      host.store(chatId, "message_done", { messageId: "m", text });
    });

    expect(screen.getByText(text)).toBeDefined();
    expect(view.container.querySelector("img, b")).toBeNull();
  });

  it("shows collapsed tool blocks, file changes, errors and interruptions", async () => {
    const { view } = await open((host, chatId) => {
      host.store(chatId, "tool_started", { toolId: "t", name: "Bash", input: { cmd: "ls" } });
      host.store(chatId, "tool_finished", { toolId: "t", status: "ok", output: "a.txt" });
      host.store(chatId, "file_changed", { path: "a.txt", change: "modified", diff: "+new" });
      host.store(chatId, "file_changed", { path: "b.txt", change: "deleted" });
      host.store(chatId, "error", { message: "the model is busy" });
      host.store(chatId, "turn_interrupted", { reason: "the app closed" });
    });

    const [tool, file] = view.container.querySelectorAll("details");
    expect(tool?.open).toBe(false);
    expect(tool?.querySelector("summary")?.textContent).toBe("Tool Bash: done");
    expect(tool?.textContent).toContain("a.txt");
    expect(file?.querySelector("summary")?.textContent).toBe("Modified a.txt");
    expect(file?.textContent).toContain("+new");
    expect(screen.getByText("Deleted b.txt")).toBeDefined();
    expect(screen.getByText("Error: the model is busy")).toBeDefined();
    expect(screen.getByText("Interrupted: the app closed")).toBeDefined();
  });

  it("does not show work as running once the chat is idle", async () => {
    await open((host, chatId) => {
      host.store(chatId, "tool_started", { toolId: "t", name: "Bash", input: {} });
      host.store(chatId, "approval_requested", command);
    });

    expect(screen.getByText("Tool Bash: stopped")).toBeDefined();
    expect(screen.getByText("Cancelled")).toBeDefined();
    expect(button("Allow").disabled).toBe(true);
  });

  it.each([
    ["Allow", "allow", "Allowed"],
    ["Deny", "deny", "Denied"],
  ] as const)("answers a request with %s", async (name, decision, shown) => {
    const { host, chatId } = await open();
    await run(() => ask(host, chatId));
    expect(screen.getByText("npm test")).toBeDefined();
    expect(screen.getByText("Run this command in /work?")).toBeDefined();

    await run(() => fireEvent.click(button(name)));
    expect(button("Allow").disabled).toBe(true);
    expect(button("Deny").disabled).toBe(true);
    expect(host.calls).toContainEqual({
      method: "approvals.answer",
      params: { approvalId: "approval-1", decision },
    });

    await run(() => host.emit(chatId, "approval_resolved", { requestId: "r1", decision }));
    expect(screen.getByText(shown)).toBeDefined();
    expect(button("Allow").disabled).toBe(true);
  });

  it("lets an answer that failed be given again", async () => {
    const { host, chatId } = await open();
    host.fail("approvals.answer", { code: "internal", message: "approvals.answer failed" });
    await run(() => ask(host, chatId));

    await run(() => fireEvent.click(button("Allow")));

    expect(screen.getByRole("alert").textContent).toContain("approvals.answer failed");
    expect(button("Allow").disabled).toBe(false);
  });

  it("sends on Enter, not on Shift+Enter, and clears the field", async () => {
    const { host, chatId } = await open();
    type("hello");

    expect(fireEvent.keyDown(field(), { key: "Enter", shiftKey: true })).toBe(true);
    expect(sends(host)).toHaveLength(0);

    await run(() => fireEvent.keyDown(field(), { key: "Enter" }));
    expect(sends(host)).toEqual([{ method: "chats.send", params: { chatId, text: "hello" } }]);
    expect(field().value).toBe("");
    expect(screen.getByRole("article").textContent).toContain("hello");
  });

  it.each([
    ["while composing", { isComposing: true }],
    // WebKit ends the composition before this key, and marks it only with the key code.
    ["that confirms a candidate in WebKit", { keyCode: 229 }],
  ])("does not send on an input method's Enter %s", async (_, init) => {
    const { host } = await open();
    type("nihon");

    await run(() => fireEvent.keyDown(field(), { key: "Enter", ...init }));

    expect(sends(host)).toHaveLength(0);
    expect(field().value).toBe("nihon");
  });

  it("does not send a blank message", async () => {
    const { host } = await open();
    type("  ");

    await run(() => fireEvent.keyDown(field(), { key: "Enter" }));

    expect(button("Send").disabled).toBe(true);
    expect(sends(host)).toHaveLength(0);
  });

  it("keeps the text and shows the error when sending fails", async () => {
    const { host } = await open();
    host.fail("chats.send", {
      code: "failed",
      reason: "keychain_failed",
      message: "the Keychain could not be used",
    });
    type("keep me");

    await run(() => fireEvent.click(button("Send")));

    expect(field().value).toBe("keep me");
    expect(screen.getByRole("alert").textContent).toContain("the Keychain could not be used");
  });

  it("offers Stop in place of Send while a turn runs", async () => {
    const { host, chatId } = await open();
    await run(() => host.change(chatId, { status: "running" }));
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();

    await run(() => fireEvent.click(button("Stop")));
    expect(host.calls).toContainEqual({ method: "chats.interrupt", params: { chatId } });

    await run(() => host.change(chatId, { status: "idle" }));
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(button("Send")).toBeDefined();
  });

  it("says a chat was interrupted and lets a message continue it", async () => {
    const { host } = await open((fake, chatId) => fake.change(chatId, { status: "interrupted" }));
    expect(screen.getByRole("status").textContent).toContain("interrupted");

    type("go on");
    await run(() => fireEvent.click(button("Send")));

    expect(sends(host)).toHaveLength(1);
  });

  it("follows new output only when the reader is at the bottom", async () => {
    const { host, chatId } = await open();
    const log = screen.getByRole("log");
    let height = 500;
    Object.defineProperty(log, "scrollHeight", { get: () => height });
    Object.defineProperty(log, "clientHeight", { value: 100 });
    const add = () => {
      height += 100;
      return run(() => host.emit(chatId, "error", { message: `at ${height}` }));
    };

    await add();
    expect(log.scrollTop).toBe(600);

    log.scrollTop = 200;
    fireEvent.scroll(log);
    await add();
    expect(log.scrollTop).toBe(200);

    log.scrollTop = 600;
    fireEvent.scroll(log);
    await add();
    expect(log.scrollTop).toBe(800);
  });
});
