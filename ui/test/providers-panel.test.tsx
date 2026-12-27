import type { Provider } from "@tandem/host/protocol";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { HostClient } from "../src/host/client";
import { FakeHost } from "./fakes/fake-host";

const MARKER = "sk-marker-0123456789";
const SIGN_IN = "Using the sign-in already on this Mac";
const API_KEY = "Using an API key from Keychain";
const KEYCHAIN_FAILED = {
  code: "failed",
  reason: "keychain_failed",
  message: "the Keychain could not be used",
} as const;

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

async function click(element: HTMLElement) {
  fireEvent.click(element);
  await settle();
}

const group = (name: string) => within(screen.getByRole("group", { name }));
const field = (name: string) => screen.getByLabelText<HTMLInputElement>(`${name} API key`);
const button = (name: string, label: string) =>
  group(name).getByRole<HTMLButtonElement>("button", { name: label });
const type = (name: string, value: string) =>
  fireEvent.input(field(name), { target: { value } });
const keyCalls = (host: FakeHost) =>
  host.calls.filter(({ method }) => method === "keys.set" || method === "keys.remove");

async function open(host = new FakeHost()) {
  render(<App client={new HostClient(host)} />);
  await settle();
  await click(screen.getByRole("button", { name: "Providers" }));
  return host;
}

// TDM-SEC-001: the key is in no text, attribute, field or browser storage.
function expectNoMarker() {
  expect(document.documentElement.outerHTML).not.toContain(MARKER);
  for (const input of document.querySelectorAll("input, textarea")) {
    expect((input as HTMLInputElement).value).not.toContain(MARKER);
  }
  for (const storage of [localStorage, sessionStorage]) {
    expect(JSON.stringify(Object.entries(storage))).not.toContain(MARKER);
  }
  expect(document.cookie).not.toContain(MARKER);
  expect(location.href).not.toContain(MARKER);
}

const logs = ["log", "info", "warn", "error", "debug"] as const;
beforeEach(() => {
  for (const name of logs) vi.spyOn(console, name);
});
afterEach(() => {
  const written = logs.flatMap((name) => vi.mocked(console[name]).mock.calls);
  vi.restoreAllMocks();
  expect(written.map(String).join("\n")).not.toContain(MARKER);
});

describe("providers panel", () => {
  it("opens from the sidebar, shows what each provider uses, and closes", async () => {
    const host = new FakeHost();
    host.keys.codex = true;
    await open(host);

    expect(group("Claude").getByText(SIGN_IN)).toBeDefined();
    expect(group("Claude").queryByRole("button", { name: "Remove" })).toBeNull();
    expect(group("Codex").getByText(API_KEY)).toBeDefined();
    expect(button("Codex", "Remove")).toBeDefined();
    expect(field("Codex").type).toBe("password");
    expect(field("Codex").value).toBe("");
    expect(screen.getByText(/applies from the next message/)).toBeDefined();

    await click(screen.getByRole("button", { name: "Providers" }));
    expect(screen.queryByRole("group", { name: "Claude" })).toBeNull();
  });

  it.each<[string, Provider]>([
    ["Claude", "claude"],
    ["Codex", "codex"],
  ])("TDM-SEC-001 saves a key for %s and keeps it nowhere in the page", async (name, provider) => {
    const host = await open();
    type(name, `  ${MARKER} `);
    // Even while it is typed, the key is not in the markup.
    expect(document.documentElement.outerHTML).not.toContain(MARKER);

    host.hold();
    fireEvent.click(button(name, "Save"));
    // Cleared at once, before the host has answered.
    expect(field(name).value).toBe("");
    expect(button(name, "Save").disabled).toBe(true);
    await act(async () => host.release());
    await settle();

    expect(keyCalls(host)).toEqual([{ method: "keys.set", params: { provider, key: MARKER } }]);
    expect(group(name).getByText(API_KEY)).toBeDefined();
    expect(group(name).getByRole("status").textContent).toContain("Saved");
    expectNoMarker();
  });

  it("TDM-SEC-001 clears the field and says why when a save fails", async () => {
    const host = await open();
    host.fail("keys.set", KEYCHAIN_FAILED);
    type("Claude", MARKER);
    await click(button("Claude", "Save"));

    expect(field("Claude").value).toBe("");
    const alert = group("Claude").getByRole("alert").textContent;
    expect(alert).toContain("Could not confirm that the key was saved");
    expect(alert).toContain("Keychain");
    expect(group("Claude").getByText(SIGN_IN)).toBeDefined();
    expectNoMarker();
  });

  it("TDM-SEC-001 shows no text of an error it does not expect", async () => {
    const host = await open();
    host.fail("keys.set", { code: "internal", message: `failed with ${MARKER}` });
    type("Claude", MARKER);
    await click(button("Claude", "Save"));

    expect(group("Claude").getByRole("alert").textContent).toContain(
      "Could not confirm that the key was saved",
    );
    expectNoMarker();
  });

  it.each([
    ["blank", "   ", "Enter a key"],
    ["split", `${MARKER} x`, "space"],
  ])("refuses a %s key without asking the host", async (_name, value, said) => {
    const host = await open();
    type("Claude", value);
    await click(button("Claude", "Save"));

    expect(group("Claude").getByRole("alert").textContent).toContain(said);
    expect(field("Claude").value).toBe("");
    expect(keyCalls(host)).toEqual([]);
    expectNoMarker();
  });

  it("removes a key only after confirmation", async () => {
    const host = new FakeHost();
    host.keys.claude = true;
    await open(host);

    await click(button("Claude", "Remove"));
    await click(button("Claude", "Keep key"));
    expect(keyCalls(host)).toEqual([]);
    expect(group("Claude").getByText(API_KEY)).toBeDefined();

    await click(button("Claude", "Remove"));
    expect(keyCalls(host)).toEqual([]);
    await click(button("Claude", "Remove key"));

    expect(keyCalls(host)).toEqual([{ method: "keys.remove", params: { provider: "claude" } }]);
    expect(group("Claude").getByText(SIGN_IN)).toBeDefined();
    expect(group("Claude").queryByRole("button", { name: "Remove" })).toBeNull();
  });

  it("says when a key could not be removed, and still shows it", async () => {
    const host = new FakeHost();
    host.keys.codex = true;
    host.fail("keys.remove", KEYCHAIN_FAILED);
    await open(host);

    await click(button("Codex", "Remove"));
    await click(button("Codex", "Remove key"));

    expect(group("Codex").getByRole("alert").textContent).toContain(
      "Could not confirm that the key was removed",
    );
    expect(group("Codex").getByText(API_KEY)).toBeDefined();
  });

  it.each([
    ["save", false, API_KEY],
    ["removal", true, SIGN_IN],
  ])("does not contradict the status when a failed %s took effect", async (what, before, after) => {
    const host = new FakeHost();
    host.keys.codex = before;
    await open(host);
    host.fail(before ? "keys.remove" : "keys.set", KEYCHAIN_FAILED);
    // The Keychain changes although the host reports a failure.
    host.keys.codex = !before;
    if (what === "save") {
      type("Codex", MARKER);
      await click(button("Codex", "Save"));
    } else {
      await click(button("Codex", "Remove"));
      await click(button("Codex", "Remove key"));
    }

    expect(group("Codex").getByText(after)).toBeDefined();
    const alert = group("Codex").getByRole("alert").textContent;
    expect(alert).toContain("Could not confirm");
    expect(alert).not.toMatch(/was not (saved|removed)/);
    expectNoMarker();
  });

  it("says when the status cannot be read, and does not claim there is no key", async () => {
    const host = new FakeHost();
    host.fail("keys.status", KEYCHAIN_FAILED);
    await open(host);

    expect(screen.getByRole("alert").textContent).toContain("could not be read");
    expect(screen.queryByText(SIGN_IN)).toBeNull();
    expect(screen.queryByText(API_KEY)).toBeNull();

    const asked = () => host.calls.filter(({ method }) => method === "keys.status").length;
    const before = asked();
    await click(screen.getByRole("button", { name: "Check again" }));
    expect(asked()).toBe(before + 1);
  });

  it("drops an old status when a later one cannot be read", async () => {
    const host = await open();
    expect(group("Claude").getByText(SIGN_IN)).toBeDefined();
    host.fail("keys.status", KEYCHAIN_FAILED);
    type("Claude", MARKER);
    await click(button("Claude", "Save"));

    expect(screen.queryByText(SIGN_IN)).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("could not be read");
    expectNoMarker();
  });
});
