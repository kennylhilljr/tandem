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

// Makes "a file.txt" use a filter whose programs leave a marker file when they run.
function useFilter(name: string): string {
  const marker = join(base, "filter-ran");
  commitFile(repo, ".gitattributes", `*.txt filter=${name}\n`);
  for (const kind of ["clean", "smudge", "process"]) {
    git(repo, "config", `filter.${name}.${kind}`, `touch '${marker}' && cat`);
  }
  git(repo, "config", `filter.${name}.required`, "true");
  return marker;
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
    // Without its content a tracked file cannot be checked out.
    const blob = git(repo, "rev-parse", "HEAD:a file.txt");
    rmSync(join(repo, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true });
    const before = refs();

    await expect(create()).rejects.toThrow("failed");

    expect(refs()).toBe(before);
    expect(existsSync(root)).toBe(false);
    expect(git(repo, "worktree", "list")).not.toContain("chat-1");
  });

  it("refuses a repo that needs an outside filter, without running it", async () => {
    const marker = useFilter("download");
    const before = refs();

    await expect(create()).rejects.toThrow("filter");

    expect(existsSync(marker)).toBe(false);
    expect(refs()).toBe(before);
    expect(existsSync(root)).toBe(false);
    expect(git(repo, "worktree", "list")).not.toContain("chat-1");
  });

  it("sees a filter that is only configured for chat branches", async () => {
    const marker = useFilter("download");
    git(repo, "config", "--remove-section", "filter.download");
    const extra = join(base, "extra.config");
    writeFileSync(extra, `[filter "download"]\n\tsmudge = touch '${marker}' && cat\n`);
    git(repo, "config", "includeIf.onbranch:tandem/**.path", extra);

    await expect(create()).rejects.toThrow("filter");

    expect(existsSync(marker)).toBe(false);
  });

  it("allows a configured filter that no file uses", async () => {
    git(repo, "config", "filter.unused.smudge", "false");

    await expect(create()).resolves.toMatchObject({ branch: "tandem/chat-1" });
  });

  it("leaves large file pointers in place without running their filter", async () => {
    const marker = useFilter("lfs");

    const worktree = await create();
    const state = await manager.gitState(worktree.path, worktree.baseCommit);

    expect(readFileSync(join(worktree.path, "a file.txt"), "utf8")).toBe("one\n");
    expect(state.status).toBe("");
    expect(existsSync(marker)).toBe(false);
  });

  it.each(["another branch", "a detached HEAD"])("refuses to reuse %s", async (kind) => {
    const worktree = await create();
    writeFileSync(join(worktree.path, "draft.txt"), "keep\n");
    const target = kind === "another branch" ? ["-c", "unrelated"] : ["--detach"];
    git(worktree.path, "switch", "--quiet", ...target);
    const head = readFileSync(join(git(worktree.path, "rev-parse", "--absolute-git-dir"), "HEAD"));

    await expect(create()).rejects.toThrow("not on branch tandem/chat-1");

    expect(
      readFileSync(join(git(worktree.path, "rev-parse", "--absolute-git-dir"), "HEAD")),
    ).toEqual(head);
    expect(readFileSync(join(worktree.path, "draft.txt"), "utf8")).toBe("keep\n");
  });

  it.each(["refs/tandem/base/chat-1", "refs/heads/tandem/chat-1"])(
    "refuses a symbolic %s and leaves main alone",
    async (ref) => {
      // The request comes from a linked checkout that is one commit ahead of main.
      const main = git(repo, "rev-parse", "main");
      const linked = join(base, "linked");
      git(repo, "worktree", "add", "--quiet", "-b", "ahead", linked);
      commitFile(linked, "ahead.txt", "x\n");
      git(repo, "symbolic-ref", ref, "refs/heads/main");

      await expect(manager.create({ ...ids, repoPath: linked })).rejects.toThrow("symbolic");

      expect(git(repo, "rev-parse", "main")).toBe(main);
      expect(git(repo, "symbolic-ref", ref)).toBe("refs/heads/main");
      expect(existsSync(root)).toBe(false);
    },
  );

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
  it("does not run filters set up after the worktree was made", async () => {
    const worktree = await create();
    const marker = useFilter("download");
    writeFileSync(join(worktree.path, ".gitattributes"), "*.txt filter=download\n");
    writeFileSync(join(worktree.path, "a file.txt"), "two\n");

    const state = await manager.gitState(worktree.path, worktree.baseCommit);

    expect(state.status).toContain('M "a file.txt"');
    expect(existsSync(marker)).toBe(false);
  });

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

  it("refuses while the branch is also checked out elsewhere", async () => {
    const worktree = await create();
    git(repo, "switch", "--quiet", "--ignore-other-worktrees", "tandem/chat-1");
    const before = refs();

    await expect(manager.archive({ ...worktree, repoPath: repo })).rejects.toThrow(
      "also checked out",
    );

    expect(refs()).toBe(before);
    expect(existsSync(worktree.path)).toBe(true);
    expect(git(repo, "rev-parse", "HEAD")).toBe(worktree.baseCommit);
  });

  it.each(["refs/tandem/base/chat-1", "refs/tandem/archive/chat-1"])(
    "refuses a symbolic %s and leaves main alone",
    async (ref) => {
      const worktree = await create();
      git(repo, "symbolic-ref", ref, "refs/heads/main");
      const before = refs();

      await expect(manager.archive({ ...worktree, repoPath: repo })).rejects.toThrow("symbolic");

      expect(refs()).toBe(before);
      expect(existsSync(worktree.path)).toBe(true);
    },
  );

  it.each(["--assume-unchanged", "--skip-worktree"])("refuses edits hidden by %s", async (flag) => {
    const worktree = await create();
    git(worktree.path, "update-index", flag, "a file.txt");
    writeFileSync(join(worktree.path, "a file.txt"), "hidden work\n");
    const before = refs();

    await expect(manager.archive({ ...worktree, repoPath: repo })).rejects.toThrow("hides its edits");

    expect(readFileSync(join(worktree.path, "a file.txt"), "utf8")).toBe("hidden work\n");
    expect(refs()).toBe(before);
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
