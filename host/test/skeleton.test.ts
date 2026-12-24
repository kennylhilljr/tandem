import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hostName } from "../src/main.js";

const checkNames = fileURLToPath(new URL("../../tools/check-names.sh", import.meta.url));

describe("host skeleton", () => {
  it("loads the entry point", () => {
    expect(hostName).toBe("tandem-host");
  });

  it("runs with a temporary home folder", () => {
    expect(homedir()).toContain("tandem-home-");
  });
});

describe("name check", () => {
  let repo: string;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "tandem-names-"));
    execFileSync("git", ["init", "--quiet", repo]);
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  function addFile(path: string): void {
    mkdirSync(join(repo, dirname(path)), { recursive: true });
    writeFileSync(join(repo, path), "");
    execFileSync("git", ["-C", repo, "add", path]);
  }

  function check() {
    return spawnSync("bash", [checkNames, repo], { encoding: "utf8" });
  }

  it("passes clean paths", () => {
    addFile("src/signin.ts");
    addFile("src/segment/keychain-setup.ts");

    expect(check().status).toBe(0);
  });

  it.each([
    "auth",
    "oauth",
    "login",
    "session",
    "secret",
    "credential",
    "install",
    "deploy",
  ])("fails a tracked path that contains %s", (word) => {
    addFile(`src/${word.toUpperCase()}-notes/file.ts`);

    const result = check();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`src/${word.toUpperCase()}-notes/file.ts`);
  });
});
