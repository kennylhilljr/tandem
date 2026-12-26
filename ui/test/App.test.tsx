import { act, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { App } from "../src/App";
import { HostClient } from "../src/host/client";
import { FakeHost } from "./fakes/fake-host";

function open(host: FakeHost) {
  render(<App client={new HostClient(host)} />);
}

async function addProject(host: FakeHost, name: string) {
  const client = new HostClient(host);
  const project = await client["projects.add"]({ repoPath: name });
  client.close();
  return project;
}

describe("App", () => {
  it("shows the app name", () => {
    render(<App />);

    expect(screen.getByRole("heading", { name: "Tandem" })).toBeDefined();
  });

  it("says the host is starting until it answers, then shows an empty state", async () => {
    const host = new FakeHost();
    host.hold();
    open(host);

    expect(screen.getByRole("status").textContent).toContain("Starting the agent host");

    await act(async () => host.release());
    expect(await screen.findByText("No chats yet.")).toBeDefined();
  });

  it("says when the host has stopped, and loads again when it is ready", async () => {
    const host = new FakeHost();
    host.hold();
    open(host);

    await act(async () => host.stop());
    expect(screen.getByRole("alert").textContent).toContain("stopped");

    await act(async () => host.ready());
    expect(await screen.findByText("No chats yet.")).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says when the host fails, and can try again", async () => {
    const host = new FakeHost();
    host.fail("projects.list", { code: "internal", message: "projects.list failed" });
    open(host);

    expect((await screen.findByRole("alert")).textContent).toContain("projects.list failed");
    expect(screen.getByRole("button", { name: "Try again" })).toBeDefined();
  });

  it("opens the chat with the newest activity in any project", async () => {
    const host = new FakeHost();
    const first = await addProject(host, "one");
    const second = await addProject(host, "two");
    host.addChat("claude", first.id).title = "Older";
    host.addChat("codex", second.id).title = "Newest";
    host.addChat("claude", first.id).lastActivityAt = 0;
    open(host);

    expect(await screen.findByRole("heading", { name: "Newest" })).toBeDefined();
  });
});
