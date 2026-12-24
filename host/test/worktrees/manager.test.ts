import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runGit } from "../../src/worktrees/git.js";
import { WorktreeManager } from "../../src/worktrees/manager.js";

let base: string;
let repo: string;
let root: string;
let manager: WorktreeManager;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function commitFile(cwd: string, name: string, text: string): string {
  writeFileSync(join(cwd, name), text);
  git(cwd, "add", name);
  git(cwd, "commit", "--quiet", "-m", name);
  return git(cwd, "rev-parse", "HEAD");
}

function initRepo(path: string): void {
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", path]);
  git(path, "config", "user.name", "Test");
  git(path, "config", "user.email", "test@example.invalid");
}

function refs(): string {
  return git(repo, "for-each-ref", "--format=%(refname) %(objectname)");
}

beforeEach(() => {
  vi.stubEnv("GIT_CONFIG_GLOBAL", devNull);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  // The default global ignore and attributes files are found through this.
  vi.stubEnv("XDG_CONFIG_HOME", devNull);
  base = realpathSync(mkdtempSync(join(tmpdir(), "tandem worktrees ")));
  repo = join(base, "my repo");
  root = join(base, "work trees");
  initRepo(repo);
  commitFile(repo, "a file.txt", "one\n");
  manager = new WorktreeManager({ root });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

const ids = { projectId: "project-1", chatId: "chat-1" };
const create = () => manager.create({ ...ids, repoPath: repo });

describe("checkRepo", () => {
  it("returns the top-level path", async () => {
    mkdirSync(join(repo, "sub dir"));

    expect(await manager.checkRepo(join(repo, "sub dir"))).toBe(repo);
  });

  it("refuses a folder that is not a repository", async () => {
    await expect(manager.checkRepo(base)).rejects.toThrow("not a git repository");
  });

  it("refuses a repository without commits", async () => {
    const empty = join(base, "empty repo");
    initRepo(empty);

    await expect(manager.checkRepo(empty)).rejects.toThrow("no commits");
    await expect(manager.create({ ...ids, repoPath: empty })).rejects.toThrow("no commits");
    expect(existsSync(root)).toBe(false);
  });
});

describe("create", () => {
  it("adds a worktree on a new branch from HEAD", async () => {
    const head = git(repo, "rev-parse", "HEAD");

    const worktree = await create();

    expect(worktree).toEqual({
      path: join(root, "project-1", "chat-1"),
      branch: "tandem/chat-1",
      baseCommit: head,
    });
    expect(git(worktree.path, "symbolic-ref", "--short", "HEAD")).toBe("tandem/chat-1");
    expect(git(worktree.path, "rev-parse", "HEAD")).toBe(head);
  });

  it("leaves a dirty main checkout alone", async () => {
    writeFileSync(join(repo, "a file.txt"), "staged\n");
    git(repo, "add", "a file.txt");
    writeFileSync(join(repo, "a file.txt"), "unstaged\n");
    writeFileSync(join(repo, "new file.txt"), "untracked\n");
    const before = [git(repo, "status", "--porcelain"), git(repo, "diff", "--cached")];

    const worktree = await create();

    expect([git(repo, "status", "--porcelain"), git(repo, "diff", "--cached")]).toEqual(before);
    expect(git(repo, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(readFileSync(join(repo, "a file.txt"), "utf8")).toBe("unstaged\n");
    expect(readFileSync(join(worktree.path, "a file.txt"), "utf8")).toBe("one\n");
    expect(existsSync(join(worktree.path, "new file.txt"))).toBe(false);
  });

  it("reuses the chat's worktree and keeps its base commit", async () => {
    const first = await create();
    writeFileSync(join(first.path, "draft.txt"), "keep\n");
    commitFile(repo, "later.txt", "later\n");

    const second = await create();

    expect(second).toEqual(first);
    expect(readFileSync(join(second.path, "draft.txt"), "utf8")).toBe("keep\n");
  });

  it("handles two calls for the same chat at once", async () => {
    const [first, second] = await Promise.all([create(), create()]);

    expect(second).toEqual(first);
  });

  it("refuses a root inside the repo, also through a symlink", async () => {
    symlinkSync(repo, join(base, "link"));
    for (const inside of [repo, join(repo, "trees"), join(base, "link", "trees")]) {
      const bad = new WorktreeManager({ root: inside });
      await expect(bad.create({ ...ids, repoPath: repo })).rejects.toThrow("inside the repo");
    }
    expect(existsSync(join(repo, "trees"))).toBe(false);
    expect(refs()).not.toContain("tandem");
  });

  it("refuses a project folder that links into the repo", async () => {
    mkdirSync(root);
    symlinkSync(repo, join(root, "project-1"));

    await expect(create()).rejects.toThrow("inside the repo");
    expect(existsSync(join(repo, "chat-1"))).toBe(false);
  });

  it("refuses a chat folder that is a symlink, even to the repo", async () => {
    await create();
    const path = join(root, "project-2", "chat-1");
    mkdirSync(join(root, "project-2"));
    symlinkSync(repo, path);

    await expect(
      manager.create({ ...ids, projectId: "project-2", repoPath: repo }),
    ).rejects.toThrow("symlink");
  });

  it("refuses ids that are not plain names", async () => {
    for (const bad of ["..", "a/b", "-x", ""]) {
      await expect(manager.create({ ...ids, chatId: bad, repoPath: repo })).rejects.toThrow("id");
      await expect(manager.create({ ...ids, projectId: bad, repoPath: repo })).rejects.toThrow("id");
    }
  });

  it("does not touch a folder or branch it did not make", async () => {
    const path = join(root, "project-1", "chat-1");
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "mine.txt"), "mine\n");
    await expect(create()).rejects.toThrow("already exists");
    expect(readFileSync(join(path, "mine.txt"), "utf8")).toBe("mine\n");

    rmSync(path, { recursive: true });
    git(repo, "branch", "tandem/chat-1");
    const before = refs();
    await expect(create()).rejects.toThrow("already exists");
    expect(refs()).toBe(before);
    expect(existsSync(path)).toBe(false);
  });

  it("cleans up what it made when the checkout fails", async () => {
    commitFile(repo, ".gitattributes", "*.txt filter=broken\n");
    git(repo, "config", "filter.broken.smudge", "false");
    git(repo, "config", "filter.broken.required", "true");
    const before = refs();

    await expect(create()).rejects.toThrow("git worktree failed");

    expect(refs()).toBe(before);
    expect(existsSync(root)).toBe(false);
    expect(git(repo, "worktree", "list")).not.toContain("chat-1");
  });

  it("does not run repository hooks", async () => {
    const marker = join(base, "hook-ran");
    writeFileSync(join(repo, ".git", "hooks", "post-checkout"), `#!/bin/sh\ntouch "${marker}"\n`, {
      mode: 0o755,
    });

    await create();

    expect(existsSync(marker)).toBe(false);
  });

  it("ignores git variables that point at another repository", async () => {
    vi.stubEnv("GIT_DIR", join(base, "elsewhere"));

    await expect(create()).resolves.toMatchObject({ branch: "tandem/chat-1" });
  });
});

describe("gitState", () => {
  it("reports committed, uncommitted and untracked changes against the base", async () => {
    const worktree = await create();
    const head = commitFile(worktree.path, "committed.txt", "c\n");
    writeFileSync(join(worktree.path, "a file.txt"), "changed\n");
    writeFileSync(join(worktree.path, "new file.txt"), "n\n");

    const state = await manager.gitState(worktree.path, worktree.baseCommit);

    expect(state.branch).toBe("tandem/chat-1");
    expect(state.head).toBe(head);
    expect(state.status).toContain('M "a file.txt"');
    expect(state.diffStat).toContain("committed.txt");
    expect(state.diffStat).toContain("a file.txt");
    expect(state.untracked).toEqual(["new file.txt"]);
    expect(state.truncated).toBe(false);
  });

  it("says when long output was cut", async () => {
    const worktree = await create();
    for (let i = 0; i < 250; i++) {
      writeFileSync(join(worktree.path, `file-${i}`), "x\n");
    }

    const state = await manager.gitState(worktree.path, worktree.baseCommit);

    expect(state.truncated).toBe(true);
    expect(state.untracked).toHaveLength(200);
    expect(state.untrackedCut).toBe(true);
    expect(state.status).toContain("[output cut");
  });

  it("keeps the totals when the diff stat is cut", async () => {
    const worktree = await create();
    for (let i = 0; i < 250; i++) {
      writeFileSync(join(worktree.path, `file-${i}`), "x\n");
    }
    git(worktree.path, "add", "-A");

    const state = await manager.gitState(worktree.path, worktree.baseCommit);

    expect(state.diffStat).toContain("[output cut");
    expect(state.diffStat).toContain("250 files changed");
  });

  it("refuses a base that is not a commit id", async () => {
    const worktree = await create();

    await expect(manager.gitState(worktree.path, "--output=x")).rejects.toThrow("commit id");
  });
});

describe("archive", () => {
  it.each(["uncommitted", "staged", "untracked"])("refuses %s files", async (kind) => {
    const worktree = await create();
    const name = kind === "untracked" ? "new file.txt" : "a file.txt";
    writeFileSync(join(worktree.path, name), "work\n");
    if (kind === "staged") git(worktree.path, "add", name);
    git(repo, "config", "status.showUntrackedFiles", "no");
    const before = refs();

    await expect(manager.archive({ ...worktree, repoPath: repo })).rejects.toThrow(
      "uncommitted or untracked",
    );

    expect(readFileSync(join(worktree.path, name), "utf8")).toBe("work\n");
    expect(refs()).toBe(before);
  });

  it("keeps the commit and removes the worktree and branch", async () => {
    const worktree = await create();
    const head = commitFile(worktree.path, "work.txt", "w\n");

    await manager.archive({ ...worktree, repoPath: repo });

    expect(git(repo, "rev-parse", "refs/tandem/archive/chat-1")).toBe(head);
    expect(refs()).not.toContain("refs/heads/tandem/");
    expect(refs()).not.toContain("refs/tandem/base/");
    expect(existsSync(worktree.path)).toBe(false);
    expect(git(repo, "worktree", "list")).not.toContain("chat-1");
  });

  it("never overwrites an earlier archive", async () => {
    const first = await create();
    const head = commitFile(first.path, "work.txt", "w\n");
    await manager.archive({ ...first, repoPath: repo });
    const second = await create();

    await expect(manager.archive({ ...second, repoPath: repo })).rejects.toThrow("archive");

    expect(git(repo, "rev-parse", "refs/tandem/archive/chat-1")).toBe(head);
    expect(existsSync(second.path)).toBe(true);
  });

  it("refuses a path that is not the branch's worktree", async () => {
    const worktree = await create();
    const request = { ...worktree, repoPath: repo };

    await expect(manager.archive({ ...request, path: repo })).rejects.toThrow("not the worktree");
    await expect(manager.archive({ ...request, branch: "main" })).rejects.toThrow("tandem/");
    expect(existsSync(worktree.path)).toBe(true);
  });
});

describe("runGit", () => {
  it("refuses commands that could use the network", async () => {
    for (const command of ["fetch", "pull", "push", "clone", "ls-remote"]) {
      await expect(runGit(repo, [command])).rejects.toThrow("not allowed");
    }
  });
});
