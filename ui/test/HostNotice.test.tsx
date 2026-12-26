import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";

type Listener = (event: { payload: unknown }) => void;

const shell = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: shell.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: shell.listen }));

const failed = { state: "failed", message: "Node was not found." };

describe("host status", () => {
  let listeners: Listener[];
  const report: Listener = (event) => listeners.forEach((listener) => listener(event));

  beforeEach(() => {
    listeners = [];
    shell.listen.mockReset().mockImplementation(async (name: string, listener: Listener) => {
      if (name === "host-status") listeners.push(listener);
      return () => {};
    });
    shell.invoke.mockReset().mockResolvedValue({ state: "starting" });
  });

  it("shows a failure that happened before the window loaded", async () => {
    shell.invoke.mockResolvedValue(failed);
    render(<App />);

    expect((await screen.findByRole("alert")).textContent).toBe("Node was not found.");
    expect(shell.invoke).toHaveBeenCalledWith("host_status");
  });

  it("shows a failure reported later", async () => {
    render(<App />);
    await act(async () => {});
    expect(screen.queryByRole("alert")).toBeNull();

    act(() => report({ payload: failed }));

    expect(screen.getByRole("alert").textContent).toBe("Node was not found.");
    expect(shell.listen).toHaveBeenCalledWith("host-status", expect.any(Function));
  });

  it("keeps a newer event over an older answer", async () => {
    let answer: (status: unknown) => void = () => {};
    shell.invoke.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    render(<App />);
    await act(async () => {});

    act(() => report({ payload: failed }));
    await act(async () => answer({ state: "starting" }));

    expect(screen.getByRole("alert")).toBeDefined();
  });
});
