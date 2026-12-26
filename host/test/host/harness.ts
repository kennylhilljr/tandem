// Runs a host on in-memory streams with fake adapters, a fake Keychain and a temporary folder.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, type Readable, type Writable } from "node:stream";
import { vi } from "vitest";
import type { Provider } from "../../src/adapters/contract.js";
import { createHost, type Host, type HostOptions } from "../../src/host.js";
import type {
  HostMethod,
  HostParams,
  HostResult,
  ProtocolError,
  PushMessage,
} from "../../src/protocol/types.js";
import { FakeAdapter, type Step } from "../fakes/fake-adapter.js";
import { FakeKeychain } from "../fakes/fake-keychain.js";

export const say = (text: string): Step => ({
  emit: { type: "message_done", body: { messageId: "m", text } },
});

// A folder with a repository in `repo` and room for the host's data in `data`.
export function makeFolder() {
  const folder = mkdtempSync(join(tmpdir(), "tandem-host-"));
  // Git reads none of the machine's configuration, here or in the worktree manager.
  vi.stubEnv("HOME", folder);
  vi.stubEnv("XDG_CONFIG_HOME", folder);
  vi.stubEnv("GIT_CONFIG_GLOBAL", devNull);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  for (const name of [
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_PARAMETERS",
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_TEMPLATE_DIR",
  ]) {
    vi.stubEnv(name, undefined);
  }
  const repo = join(folder, "repo");
  const data = join(folder, "data");
  mkdirSync(data);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      stdio: "ignore",
    });
  git("init", "--quiet", repo);
  writeFileSync(join(repo, "a.txt"), "a\n");
  git("-C", repo, "add", "a.txt");
  git("-C", repo, "commit", "--quiet", "-m", "first");
  const remove = () => {
    rmSync(folder, { recursive: true, force: true });
    vi.unstubAllEnvs();
  };
  return { folder, repo, data, remove };
}

export type Client = ReturnType<typeof connect>;
export type Running = ReturnType<typeof startHost>;

// The UI's side of the protocol.
export function connect(input: Writable, output: Readable) {
  let written = "";
  output.on("data", (chunk: Buffer) => (written += chunk.toString("utf8")));

  const messages = () =>
    written
      .split("\n")
      .slice(0, -1)
      .map((line) => JSON.parse(line));
  const send = (message: unknown) => input.write(`${JSON.stringify(message)}\n`);
  let count = 0;

  async function ask(method: HostMethod, params: unknown) {
    const id = ++count;
    send({ kind: "request", id, method, params });
    return vi.waitFor(
      () => {
        const found = messages().find((message) => message.kind === "response" && message.id === id);
        if (!found) throw new Error(`no response to ${method}`);
        return found as { result?: unknown; error?: ProtocolError };
      },
      { timeout: 4000, interval: 5 },
    );
  }

  return {
    messages,
    send,
    written: () => written,
    pushes: () => messages().filter((message) => message.kind === "push") as PushMessage[],
    async call<M extends HostMethod>(method: M, params: HostParams<M>): Promise<HostResult<M>> {
      const { result, error } = await ask(method, params);
      if (error) throw new Error(`${method}: ${JSON.stringify(error)}`);
      return result as HostResult<M>;
    },
    async refused<M extends HostMethod>(method: M, params: HostParams<M>) {
      return (await ask(method, params)).error;
    },
  };
}

export function startHost(dataFolder: string, options: Partial<HostOptions> = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const keychain = new FakeKeychain();
  const fakes = {} as Record<Provider, FakeAdapter>;
  const exit = vi.fn();
  const client = connect(input, output);
  const host: Host = createHost({
    dataFolder,
    keychain,
    input,
    output,
    exit,
    adapters: ({ supplierFor }) => {
      fakes.claude = new FakeAdapter("claude", { keySupplier: supplierFor("claude") });
      fakes.codex = new FakeAdapter("codex", { keySupplier: supplierFor("codex") });
      return {
        adapters: new Map([
          ["claude", fakes.claude],
          ["codex", fakes.codex],
        ]),
        shared: { mcpServers: [] },
      };
    },
    ...options,
  });

  return { ...client, host, input, output, keychain, fakes, exit };
}

// Waits until the chat has the status, and returns what the UI would load.
export function reaches(running: Client, chatId: string, status: string) {
  return vi.waitFor(
    async () => {
      const detail = await running.call("chats.get", { chatId });
      if (detail.chat.status !== status) throw new Error(`the chat is ${detail.chat.status}`);
      return detail;
    },
    { timeout: 4000, interval: 5 },
  );
}
