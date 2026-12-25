// The smoke runner against fake adapters. No provider is contacted and no vendor binary is started.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { codexVersion } from "../../src/adapters/codex/version.js";
import type { Provider } from "../../src/adapters/contract.js";
import { runSmoke, type AdapterSetup, type SmokeOptions } from "../../src/adapters/smoke.js";
import { FakeAdapter, type TurnScript } from "../fakes/fake-adapter.js";

const FACT = "zorb-test";

const says = (text: string): TurnScript => ({
  steps: [{ emit: { type: "message_done", body: { messageId: "m", text } } }],
});

type Script = (provider: Provider, setup: AdapterSetup) => TurnScript;

function setup(extra: Partial<SmokeOptions> = {}, script: Script = () => says(FACT)) {
  const lines: string[] = [];
  const made: { adapter: FakeAdapter; setup: AdapterSetup }[] = [];
  const questions: string[] = [];
  const options: SmokeOptions = {
    args: ["--yes"],
    env: {},
    cwd: "/tmp/repo",
    codexHome: "/tmp/codex-home",
    createAdapter: (provider, adapterSetup) => {
      const adapter = new FakeAdapter(provider, adapterSetup);
      // Each adapter runs one turn.
      adapter.script(script(provider, adapterSetup));
      made.push({ adapter, setup: adapterSetup });
      return adapter;
    },
    codexVersion: async () => "9.8.7",
    confirm: async (question) => {
      questions.push(question);
      return true;
    },
    print: (line) => lines.push(line),
    word: () => FACT,
    ...extra,
  };
  const run = async () => ({ code: await runSmoke(options), output: lines.join("\n") });
  const calls = (provider: Provider) =>
    made.filter((item) => item.adapter.provider === provider).flatMap((item) => item.adapter.calls);
  return { run, made, calls, questions };
}

const row = (output: string, provider: string, check: string) =>
  output.split("\n").find((line) => new RegExp(`^${provider} +${check} `).test(line));

describe("smoke runner", () => {
  it("passes when both providers answer, and prints versions and a table", async () => {
    const { run, made, calls } = setup();

    const { code, output } = await run();

    expect(code).toBe(0);
    expect(output).toContain("claude: pinned version Claude Agent SDK 0.3.358");
    expect(output).toContain("codex: installed version 9.8.7");
    expect(output).toContain("claude: the existing sign-in worked");
    expect(output).toContain("codex: the existing sign-in worked");
    expect(row(output, "claude", "prompt and resume")).toContain(" ok ");
    expect(row(output, "codex", "seed in first prompt")).toContain(" ok ");
    expect(row(output, "codex", "seed with inject_items")).toContain(" ok ");
    expect(made.every((item) => item.setup.keySupplier === undefined)).toBe(true);
    expect(made.every((item) => item.adapter.calls.at(-1)?.op === "close")).toBe(true);

    const claude = calls("claude").filter((call) => call.op !== "close");
    expect(claude.map((call) => call.op)).toEqual(["start", "resume", "send"]);
    expect(claude.map((call) => "ref" in call && call.ref)).toEqual(
      Array(3).fill("claude-ref-1"),
    );
    const seeded = made.filter((item) => item.setup.injectSeed);
    expect(seeded).toHaveLength(1);
    expect(seeded[0]?.adapter.calls[0]).toMatchObject({ op: "start", cwd: "/tmp/repo" });
  });

  it.each(["claude", "codex"] as const)("goes on when %s fails", async (failing) => {
    const other = failing === "claude" ? "codex" : "claude";
    const { run } = setup({}, (provider) =>
      provider === failing ? { reject: "not signed in" } : says(FACT),
    );

    const { code, output } = await run();

    expect(code).toBe(1);
    expect(row(output, failing, "prompt and resume")).toContain("FAILED");
    expect(row(output, failing, "prompt and resume")).toContain("not signed in");
    expect(row(output, other, "prompt and resume")).toContain(" ok ");
  });

  it("reports which seeding method was recalled", async () => {
    const { run } = setup({}, (_provider, { injectSeed }) => says(injectSeed ? "no idea" : FACT));

    const { code, output } = await run();

    expect(code).toBe(1);
    expect(row(output, "codex", "seed in first prompt")).toContain("made-up fact recalled");
    expect(row(output, "codex", "seed with inject_items")).toContain("not recalled");
  });

  it("gives up on a turn that hangs", async () => {
    const never = { open: () => {}, arrive: () => {}, opened: new Promise<void>(() => {}) };
    const { run } = setup({ turnTimeoutMs: 20 }, (provider) =>
      provider === "claude"
        ? { steps: [{ wait: { ...never, reached: never.opened } }] }
        : says(FACT),
    );

    const { code, output } = await run();

    expect(code).toBe(1);
    expect(row(output, "claude", "prompt and resume")).toContain("no result after");
    expect(row(output, "codex", "prompt and resume")).toContain(" ok ");
  });

  it.each(["resume", "close"] as const)("gives up on a %s that hangs", async (stalled) => {
    const { run, made } = setup({
      turnTimeoutMs: 20,
      createAdapter: (provider, adapterSetup) => {
        const adapter = new FakeAdapter(provider, adapterSetup);
        adapter.script(says(FACT));
        if (provider === "claude") adapter[stalled] = () => new Promise<void>(() => {});
        made.push({ adapter, setup: adapterSetup });
        return adapter;
      },
    });

    const { code, output } = await run();

    expect(code).toBe(1);
    expect(row(output, "claude", "prompt and resume")).toMatch(`${stalled}: no result after`);
    expect(row(output, "codex", "prompt and resume")).toContain(" ok ");
  });

  it("keeps the first failure when closing hangs too", async () => {
    const { run } = setup({
      turnTimeoutMs: 20,
      createAdapter: (provider, adapterSetup) => {
        const adapter = new FakeAdapter(provider, adapterSetup);
        adapter.script({ reject: "not signed in" });
        adapter.close = () => new Promise<void>(() => {});
        return adapter;
      },
    });

    const { output } = await run();

    expect(row(output, "claude", "prompt and resume")).toContain("not signed in; close: no result");
  });

  it("goes on when the Codex version cannot be read", async () => {
    const { run } = setup({
      codexVersion: async () => {
        throw new Error("Codex was not found");
      },
    });

    const { code, output } = await run();

    expect(code).toBe(1);
    expect(row(output, "codex", "version")).toContain("Codex was not found");
    expect(row(output, "codex", "prompt and resume")).toContain(" ok ");
  });

  it("leaves inherited keys out of the providers' environment by default", async () => {
    const env = {
      ANTHROPIC_API_KEY: "sk-ant-inherited",
      ANTHROPIC_AUTH_TOKEN: "token-inherited",
      OPENAI_API_KEY: "sk-openai-inherited",
      CODEX_API_KEY: "sk-codex-inherited",
      CODEX_HOME: "/owner/codex",
    };
    const { run, made } = setup({ env });

    const { output } = await run();

    expect(env).toEqual({ CODEX_HOME: "/owner/codex" });
    expect(made.every((item) => item.setup.keySupplier === undefined)).toBe(true);
    expect(output).toContain("ANTHROPIC_API_KEY is set and is not used");
    expect(output).not.toContain("inherited");
  });

  it("supplies each provider its own key with --api-key, and never prints one", async () => {
    const keys = { claude: "sk-ant-test-key", codex: "sk-openai-test-key" };
    const env: NodeJS.ProcessEnv = {
      ANTHROPIC_API_KEY: keys.claude,
      OPENAI_API_KEY: keys.codex,
    };
    // Both an answer and an error repeat the keys, one across the point where a detail is cut.
    const leak = `${"x".repeat(150)} ${keys.claude} ${keys.codex}`;
    const { run, made } = setup(
      { args: ["--yes", "--api-key"], env, codexVersion: async () => keys.codex },
      (provider, { injectSeed }) =>
        provider === "claude" ? { reject: `bad key ${keys.claude}` } : says(injectSeed ? leak : FACT),
    );

    const { output } = await run();

    expect(output).toContain("codex: the API key worked");
    expect(output).toContain("[key removed]");
    expect(output).not.toContain("sk-");
    expect(env).toEqual({ CODEX_HOME: "/tmp/codex-home" });
    for (const { adapter, setup: given } of made) {
      await expect(given.keySupplier?.()).resolves.toBe(keys[adapter.provider]);
    }
  });

  it("fails only the provider whose key is missing", async () => {
    const { run, made } = setup({
      args: ["--yes", "--api-key"],
      env: { OPENAI_API_KEY: "sk-openai-test-key" },
    });

    const { code, output } = await run();

    expect(code).toBe(1);
    expect(row(output, "claude", "prompt and resume")).toContain("ANTHROPIC_API_KEY is not set");
    expect(row(output, "codex", "prompt and resume")).toContain(" ok ");
    expect(made.every((item) => item.adapter.provider === "codex")).toBe(true);
  });

  it("asks first without --yes, and contacts nothing when refused", async () => {
    const accepted = setup({ args: [] });
    expect((await accepted.run()).code).toBe(0);
    expect(accepted.questions).toEqual([expect.stringContaining("may cost money")]);

    const refused = setup({
      args: [],
      confirm: async () => false,
      codexVersion: async () => {
        throw new Error("must not be asked");
      },
    });
    const { code, output } = await refused.run();

    expect(code).toBe(1);
    expect(output).toContain("No provider was contacted");
    expect(refused.made).toEqual([]);
  });

  it("refuses an unknown option without contacting a provider", async () => {
    // A key pasted as an argument is not in the environment, so it cannot be recognized as one.
    const { run, made } = setup({ args: ["--yes", "sk-pasted-key"] });

    const { code, output } = await run();

    expect(code).toBe(2);
    expect(output).toContain("unknown option");
    expect(output).not.toContain("sk-pasted-key");
    expect(made).toEqual([]);
  });

  // Tests never run tools/smoke.sh, so this reads it.
  it("never prints an argument from the shell script", () => {
    const script = readFileSync(new URL("../../../tools/smoke.sh", import.meta.url), "utf8");
    const printing = script.split("\n").filter((line) => /\b(echo|printf|cat)\b/.test(line));

    expect(printing.join("\n")).toContain("unknown option");
    expect(printing.filter((line) => /\$(\{?arg\b|[@*\d]|\{[@*\d])/.test(line))).toEqual([]);
  });
});

describe("Codex version lookup", () => {
  const env = { TANDEM_CODEX: "/fake/codex" };
  const isExecutable = () => true;

  it("runs codex --version and returns the number", async () => {
    const version = await codexVersion(env, {
      isExecutable,
      run: async (command, args) => {
        expect([command, ...args]).toEqual(["/fake/codex", "--version"]);
        return "codex-cli 9.8.7\n";
      },
    });

    expect(version).toBe("9.8.7");
  });

  it("fails when no number is printed", async () => {
    await expect(codexVersion(env, { isExecutable, run: async () => "" })).rejects.toThrow(
      "no version number",
    );
  });
});
