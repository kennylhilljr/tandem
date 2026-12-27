// Runs tools/build-app.sh --stage-only in a small stand-in for the repository, with the real npm.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const tools = fileURLToPath(new URL("../../../tools", import.meta.url));
const SDK = "node_modules/@anthropic-ai/claude-agent-sdk";
const PLATFORM = `${SDK}-${process.platform}-${process.arch}`;

// Answers projects.list and stops when its input ends. It does not load the SDK.
const HOST = `
process.stdin.once("data", () => {
  console.log(JSON.stringify({ kind: "response", id: 1, result: [] }));
});
`;

describe("staging the agent host for the app", () => {
  let repo: string;

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "tandem-build-")));
    for (const name of ["build-app.sh", "check-staged-host.mjs"]) {
      mkdirSync(join(repo, "tools"), { recursive: true });
      cpSync(join(tools, name), join(repo, "tools", name));
    }
    addJson("package.json", { name: "tandem", private: true, workspaces: ["host", "ui"] });
    addJson("ui/package.json", { name: "ui", version: "1.0.0", scripts: { build: "true" } });
    addJson("host/package.json", {
      name: "@tandem/host",
      version: "1.0.0",
      type: "module",
      scripts: { build: "cp -R src dist" },
      dependencies: { [nameOf(SDK)]: "1.0.0", parent: "1.0.0" },
    });
    add("host/src/main.js", HOST);
    for (const bin of ["tsc", "vite"]) addProgram(`node_modules/.bin/${bin}`);
    mkdirSync(join(repo, "node_modules/@tandem"));
    symlinkSync("../../host", join(repo, "node_modules/@tandem/host"));
    symlinkSync("../ui", join(repo, "node_modules/ui"));

    addPackage(SDK, {
      exports: { ".": "./sdk.mjs" },
      optionalDependencies: { [nameOf(PLATFORM)]: "1.0.0" },
    });
    add(`${SDK}/sdk.mjs`, "export {};\n");
    addPackage(PLATFORM);
    addProgram(`${PLATFORM}/claude`);
    addPackage("node_modules/parent", { dependencies: { child: "1.0.0" } });
    add("node_modules/parent/.hidden", "");
    addPackage("node_modules/parent/node_modules/child");
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  function add(path: string, text: string): void {
    mkdirSync(join(repo, dirname(path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }

  function addJson(path: string, value: object): void {
    add(path, JSON.stringify(value));
  }

  function addProgram(path: string): void {
    add(path, "#!/bin/sh\n");
    chmodSync(join(repo, path), 0o755);
  }

  function nameOf(path: string): string {
    return path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
  }

  function addPackage(path: string, more: object = {}): void {
    addJson(`${path}/package.json`, { name: nameOf(path), version: "1.0.0", ...more });
  }

  const staged = (path: string) => join(repo, "build/stage", path);

  function stage() {
    return spawnSync("bash", [join(repo, "tools/build-app.sh"), "--stage-only"], {
      encoding: "utf8",
      env: { ...process.env, npm_config_offline: "true", npm_config_update_notifier: "false" },
    });
  }

  it("copies production packages with their nested ones, hidden files and permissions", () => {
    const result = stage();

    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(staged("host/dist/main.js"))).toBe(true);
    expect(existsSync(staged("node_modules/parent/.hidden"))).toBe(true);
    expect(existsSync(staged("node_modules/parent/node_modules/child/package.json"))).toBe(true);
    expect(statSync(staged(`${PLATFORM}/claude`)).mode & 0o777).toBe(0o755);
  });

  it("leaves out a stale package nested in a production package", () => {
    addPackage("node_modules/parent/node_modules/unused-package");

    const result = stage();

    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(staged("node_modules/parent/node_modules/child"))).toBe(true);
    expect(existsSync(staged("node_modules/parent/node_modules/unused-package"))).toBe(false);
  });

  it.each(["missing", "a folder"])("fails when the entry file of the SDK is %s", (state) => {
    rmSync(join(repo, SDK, "sdk.mjs"));
    if (state === "a folder") mkdirSync(join(repo, SDK, "sdk.mjs"));

    const result = stage();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("sdk.mjs is not a readable file");
  });
});
