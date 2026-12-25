// The runner behind tools/smoke.sh, which the owner runs by hand against the real providers. It
// reaches them only through the two adapters. Tests run it with fake adapters.
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { createClaudeAdapter, INHERITED_KEYS } from "./claude/adapter.js";
import { CodexAdapter } from "./codex/adapter.js";
import { codexVersion } from "./codex/version.js";
import type { KeySupplier, Provider, ProviderAdapter, Turn, TurnInput } from "./contract.js";

export type AdapterSetup = { keySupplier?: KeySupplier; injectSeed?: boolean };

export type SmokeOptions = {
  args: readonly string[];
  // Also the environment the providers inherit, so key variables are removed from it.
  env: NodeJS.ProcessEnv;
  // A temporary git repository for the providers to work in.
  cwd: string;
  // An empty folder that stands in for the Codex folder with `--api-key`.
  codexHome: string;
  createAdapter: (provider: Provider, setup: AdapterSetup) => ProviderAdapter;
  codexVersion: (env: NodeJS.ProcessEnv) => Promise<string>;
  confirm: (question: string) => Promise<boolean>;
  print: (line: string) => void;
  word?: () => string;
  turnTimeoutMs?: number;
};

const KEY_NAMES = { claude: "ANTHROPIC_API_KEY", codex: "OPENAI_API_KEY" } as const;
// Variables that would be used in place of the existing sign-in.
const OVERRIDES = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
];

type Row = { provider: Provider; check: string; signin: string; ok: boolean; detail: string };

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

// The pinned versions, read from the files that record them. Both paths also work from dist.
function pinnedVersions(): Record<Provider, string> {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const manifest = JSON.parse(read("../../package.json")) as {
    dependencies: Record<string, string>;
  };
  const codex = read("../../src/adapters/VERSIONS.md").split(/^## Codex$/m)[1]?.split(/^## /m)[0];
  return {
    claude: `Claude Agent SDK ${manifest.dependencies["@anthropic-ai/claude-agent-sdk"]}`,
    codex: /\b\d+\.\d+\.\d+\b/.exec(codex ?? "")?.[0] ?? "none pinned yet",
  };
}

// Waits for a provider only so long, so that one that hangs does not stop the checks after it.
async function within<T>(what: string, timeoutMs: number, work: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    const error = new Error(`${what}: no result after ${timeoutMs / 1000}s`);
    timer = setTimeout(() => reject(error), timeoutMs);
  });
  try {
    return await Promise.race([work(), late]);
  } finally {
    clearTimeout(timer);
  }
}

// Runs one turn and returns its ref and everything the provider said.
async function converse(
  begin: () => Promise<Turn>,
  timeoutMs: number,
): Promise<{ ref: string; answer: string }> {
  return within("turn", timeoutMs, async () => {
    const turn = await begin();
    const messages: string[] = [];
    for await (const event of turn.events) {
      if (event.type === "message_done") messages.push(event.body.text);
      if (event.type === "error") throw new Error(event.body.message);
      if (event.type === "turn_done") {
        if (event.body.status !== "completed") throw new Error("the turn was interrupted");
        return { ref: turn.ref, answer: messages.join("\n") };
      }
    }
    throw new Error("the turn ended without a result");
  });
}

export async function runSmoke(options: SmokeOptions): Promise<number> {
  const { args, env, cwd, createAdapter, turnTimeoutMs = 180_000 } = options;
  const close = (adapter: ProviderAdapter) =>
    within("close", Math.min(turnTimeoutMs, 10_000), () => adapter.close());
  const word = options.word ?? (() => `zorb-${randomUUID().slice(0, 8)}`);

  // Collected before any are removed. Longest first, so no key is left partly visible.
  const secrets = [...new Set([...INHERITED_KEYS, ...OVERRIDES].map((name) => env[name] ?? ""))]
    .filter((value) => value.trim() !== "")
    .sort((a, b) => b.length - a.length);
  const clean = (text: string) =>
    secrets.reduce((result, secret) => result.replaceAll(secret, "[key removed]"), text);
  const print = (line: string) => options.print(clean(line));

  if (args.some((arg) => arg !== "--yes" && arg !== "--api-key")) {
    // The option is not shown, because it could be a key pasted by mistake.
    print("smoke: unknown option, see --help");
    return 2;
  }
  const useKey = args.includes("--api-key");
  if (
    !args.includes("--yes") &&
    !(await options.confirm(
      "This contacts Claude and Codex for real and may cost money. Continue? [y/N] ",
    ))
  ) {
    print("Stopped. No provider was contacted.");
    return 1;
  }

  const keys: Partial<Record<Provider, string>> = {};
  if (useKey) {
    for (const provider of ["claude", "codex"] as const) {
      const key = env[KEY_NAMES[provider]]?.trim();
      if (key) {
        keys[provider] = key;
        secrets.unshift(key);
      }
    }
  }
  for (const name of OVERRIDES) {
    if (env[name] !== undefined && !useKey) {
      print(`${name} is set and is not used. Pass --api-key to use API keys.`);
    }
    delete env[name];
  }
  // A saved Codex sign-in could answer in place of the key, so it is kept out of reach.
  if (useKey) env.CODEX_HOME = options.codexHome;

  const signin = useKey ? "API key" : "existing sign-in";
  const rows: Row[] = [];
  const pinned = pinnedVersions();

  // Runs one check with its own adapters, and records how it went.
  async function check(
    provider: Provider,
    name: string,
    body: (open: (injectSeed?: boolean) => ProviderAdapter) => Promise<string>,
  ): Promise<void> {
    const opened: ProviderAdapter[] = [];
    const open = (injectSeed = false) => {
      const key = keys[provider];
      if (useKey && key === undefined) throw new Error(`${KEY_NAMES[provider]} is not set`);
      const adapter = createAdapter(provider, {
        injectSeed,
        ...(key === undefined ? {} : { keySupplier: async () => key }),
      });
      opened.push(adapter);
      return adapter;
    };
    let ok = true;
    let detail: string;
    try {
      detail = await body(open);
    } catch (error) {
      ok = false;
      detail = messageOf(error);
    }
    for (const adapter of opened) {
      try {
        await close(adapter);
      } catch (error) {
        // An earlier failure says more, so it stays first.
        detail = ok ? messageOf(error) : `${detail}; ${messageOf(error)}`;
        ok = false;
      }
    }
    // Redacted before it is cut, so that no part of a key survives.
    detail = clean(detail).replace(/\s+/g, " ").slice(0, 200);
    print(`${provider} ${name}: ${ok ? "ok" : "FAILED"}, ${detail}`);
    rows.push({ provider, check: name, signin, ok, detail });
  }

  const input = (message: string, seed?: string): TurnInput => ({
    cwd,
    message,
    ...(seed === undefined ? {} : { seed }),
    shared: { mcpServers: [] },
    onApproval: async () => "deny",
  });

  function recalled(answer: string, fact: string): string {
    if (answer.toLowerCase().includes(fact.toLowerCase())) return "recalled";
    throw new Error(`not recalled, the answer was: ${answer}`);
  }

  for (const provider of ["claude", "codex"] as const) {
    print("");
    print(`${provider}: pinned version ${pinned[provider]}`);
    if (provider === "codex") {
      try {
        const installed = await within("version", turnTimeoutMs, () => options.codexVersion(env));
        print(`codex: installed version ${installed}`);
        print("Compare it with host/src/adapters/VERSIONS.md.");
      } catch (error) {
        const detail = clean(messageOf(error));
        print(`codex: installed version unknown, ${detail}`);
        rows.push({ provider, check: "version", signin: "-", ok: false, detail });
      }
    }

    await check(provider, "prompt and resume", async (open) => {
      const fact = word();
      const first = open();
      const { ref } = await converse(
        () => first.start(input(`Remember the word ${fact}. Reply with OK only. Use no tools.`)),
        turnTimeoutMs,
      );
      print(`${provider}: the ${signin} worked`);
      // A new adapter, as after an app restart.
      await close(first);
      const second = open();
      await within("resume", turnTimeoutMs, () => second.resume(ref));
      const { answer } = await converse(
        () =>
          second.send(
            ref,
            input("Which word did I ask you to remember? Reply with the word only. Use no tools."),
          ),
        turnTimeoutMs,
      );
      return `first turn ${recalled(answer, fact)}`;
    });

    if (provider !== "codex") continue;
    for (const [name, injectSeed] of [
      ["seed in first prompt", false],
      ["seed with inject_items", true],
    ] as const) {
      await check(provider, name, async (open) => {
        const fact = word();
        const adapter = open(injectSeed);
        const { answer } = await converse(
          () =>
            adapter.start(
              input(
                "What is the code name of the paper kite project? Reply with the code name only. Use no tools.",
                `The code name of the paper kite project is ${fact}.`,
              ),
            ),
          turnTimeoutMs,
        );
        return `made-up fact ${recalled(answer, fact)}`;
      });
    }
  }

  const table = [
    ["provider", "check", "sign-in", "result", "detail"],
    ...rows.map((row) => [
      row.provider,
      row.check,
      row.signin,
      row.ok ? "ok" : "FAILED",
      row.detail,
    ]),
  ];
  const widths = [0, 1, 2, 3].map((at) => Math.max(...table.map((cells) => cells[at]!.length)));
  print("");
  for (const cells of table) {
    print(cells.map((cell, at) => cell.padEnd(widths[at] ?? 0)).join("  ").trimEnd());
  }
  return rows.every((row) => row.ok) ? 0 : 1;
}

function ask(question: string): Promise<boolean> {
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    // Input that ends without an answer is a no.
    reader.once("close", () => resolve(false));
    reader.question(question, (answer) => {
      resolve(/^y(es)?$/i.test(answer.trim()));
      reader.close();
    });
  });
}

// tools/smoke.sh makes the folders and passes them in.
async function main(): Promise<number> {
  const { TANDEM_SMOKE_REPO: cwd, TANDEM_SMOKE_CODEX_HOME: codexHome } = process.env;
  if (!cwd || !codexHome) {
    console.error("smoke: run this with tools/smoke.sh");
    return 2;
  }
  return runSmoke({
    args: process.argv.slice(2),
    env: process.env,
    cwd,
    codexHome,
    createAdapter: (provider, { injectSeed = false, ...options }) =>
      provider === "claude"
        ? createClaudeAdapter(options)
        : new CodexAdapter({ ...options, injectSeed }),
    codexVersion: (env) => codexVersion(env),
    confirm: ask,
    print: (line) => console.log(line),
  });
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  process.exitCode = await main();
  // A provider that would not close may still hold the process open.
  setTimeout(() => process.exit(), 2000).unref();
}
