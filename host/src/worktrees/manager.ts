// One git worktree and branch per chat, kept outside the repository (PRD-05).
import { lstat, mkdir, realpath, rm, rmdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { GitError, runGit } from "./git.js";

export interface Worktree {
  path: string;
  branch: string;
  baseCommit: string;
}

export interface GitState {
  // Null when HEAD is detached.
  branch: string | null;
  head: string;
  status: string;
  // Tracked changes since the base commit, committed or not. Untracked files are listed apart.
  diffStat: string;
  untracked: string[];
  untrackedCut: boolean;
  // True when any of status, diffStat or untracked was cut.
  truncated: boolean;
}

const maxLines = 200;
const maxBytes = 20_000;
const cutNote = "[output cut: too long to show in full]";

export class WorktreeManager {
  readonly #root: string;
  readonly #queues = new Map<string, Promise<unknown>>();

  constructor(options: { root: string }) {
    if (!isAbsolute(options.root)) throw new Error("the worktree root must be an absolute path");
    this.#root = resolve(options.root);
  }

  async checkRepo(path: string): Promise<string> {
    let top: string;
    try {
      top = await line(path, ["rev-parse", "--show-toplevel"]);
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
      throw new Error(`not a git repository: ${path} (${error.message})`);
    }
    if ((await commitAt(top, "HEAD")) === null) {
      throw new Error(`the repository has no commits: ${top}`);
    }
    return realpath(top);
  }

  create(request: { projectId: string; chatId: string; repoPath: string }): Promise<Worktree> {
    const { projectId, chatId, repoPath } = request;
    return this.#oneAtATime(chatId, async () => {
      checkId("project", projectId);
      checkId("chat", chatId);
      const repo = await this.checkRepo(repoPath);
      const root = await realTarget(this.#root);
      const project = await realTarget(join(root, projectId));
      await refuseInsideRepo(repo, [root, project]);
      const path = join(project, chatId);
      if (await isLink(path)) throw new Error(`${path} already exists and is a symlink`);

      const branch = `tandem/${chatId}`;
      const branchRef = `refs/heads/${branch}`;
      const baseRef = `refs/tandem/base/${chatId}`;

      if (await exists(path)) {
        const baseCommit = await commitAt(repo, baseRef);
        if (
          baseCommit === null ||
          (await commitAt(repo, branchRef)) === null ||
          (await worktreeAt(repo, path)) === undefined
        ) {
          throw new Error(`${path} already exists and is not this chat's worktree`);
        }
        return { path, branch, baseCommit };
      }
      if ((await commitAt(repo, branchRef)) !== null) {
        throw new Error(`branch ${branch} already exists without its worktree`);
      }

      const baseCommit = await line(repo, ["rev-parse", "--verify", "HEAD^{commit}"]);
      // Each step records how to take itself back, so a failure removes only what was made here.
      const undo: (() => Promise<unknown>)[] = [];
      try {
        const parent = dirname(path);
        const firstMade = await mkdir(parent, { recursive: true });
        if (firstMade !== undefined) undo.push(() => removeEmpty(parent, firstMade));

        // The empty old value makes git refuse if the branch appeared in the meantime.
        await runGit(repo, ["update-ref", branchRef, baseCommit, ""]);
        undo.push(() => runGit(repo, ["update-ref", "-d", branchRef, baseCommit]));

        const oldBase = await commitAt(repo, baseRef);
        await runGit(repo, ["update-ref", baseRef, baseCommit]);
        undo.push(() =>
          runGit(
            repo,
            oldBase === null
              ? ["update-ref", "-d", baseRef]
              : ["update-ref", baseRef, oldBase],
          ),
        );

        await mkdir(path);
        undo.push(() => rm(path, { recursive: true, force: true }));

        await runGit(repo, ["worktree", "add", "--quiet", path, branch]);
      } catch (error) {
        for (const step of undo.reverse()) {
          // A failed cleanup step must not hide why creation failed.
          await step().catch(() => {});
        }
        throw error;
      }
      return { path, branch, baseCommit };
    });
  }

  async gitState(path: string, baseCommit: string): Promise<GitState> {
    if (!/^[0-9a-f]{40,64}$/.test(baseCommit)) {
      throw new Error(`not a full commit id: ${baseCommit}`);
    }
    const head = await line(path, ["rev-parse", "--verify", "HEAD^{commit}"]);
    const branch = await optionalLine(path, ["symbolic-ref", "--quiet", "--short", "HEAD"]);

    const status = limit(
      await runGit(path, ["status", "--short", "--untracked-files=all"], { maxBytes }),
      "\n",
    );
    const diff = ["diff", "--no-ext-diff", "--no-textconv"];
    const stats = limit(
      await runGit(path, [...diff, "--stat=200", baseCommit, "--"], { maxBytes }),
      "\n",
    );
    if (stats.cut) {
      // The totals are on the last line, which was cut off.
      stats.items.push((await line(path, [...diff, "--shortstat", baseCommit, "--"])).trim());
    }
    const untracked = limit(
      await runGit(path, ["ls-files", "--others", "--exclude-standard", "-z"], { maxBytes }),
      "\0",
    );

    return {
      branch,
      head,
      status: text(status),
      diffStat: text(stats),
      untracked: untracked.items,
      untrackedCut: untracked.cut,
      truncated: status.cut || stats.cut || untracked.cut,
    };
  }

  // Removes ignored files along with the worktree, as `git worktree remove` does.
  archive(request: { repoPath: string; path: string; branch: string }): Promise<void> {
    const { repoPath, path, branch } = request;
    if (!branch.startsWith("tandem/")) {
      return Promise.reject(new Error(`not a tandem/ chat branch: ${branch}`));
    }
    const chatId = branch.slice("tandem/".length);
    return this.#oneAtATime(chatId, async () => {
      checkId("chat", chatId);
      const repo = await this.checkRepo(repoPath);
      const branchRef = `refs/heads/${branch}`;
      const archiveRef = `refs/tandem/archive/${chatId}`;

      if ((await worktreeAt(repo, path))?.branch !== branchRef) {
        throw new Error(`${path} is not the worktree of ${branch}`);
      }
      const changes = await runGit(
        path,
        ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"],
        { maxBytes },
      );
      if (changes.stdout !== "") {
        throw new Error(`${path} has uncommitted or untracked files`);
      }

      const head = await line(repo, ["rev-parse", "--verify", `${branchRef}^{commit}`]);
      const archived = await commitAt(repo, archiveRef);
      if (archived !== null && archived !== head) {
        throw new Error(`${archiveRef} already holds another commit`);
      }
      if (archived === null) await runGit(repo, ["update-ref", archiveRef, head, ""]);
      try {
        // Without --force git checks for changes again before it removes anything.
        await runGit(repo, ["worktree", "remove", path]);
      } catch (error) {
        if (archived === null) await runGit(repo, ["update-ref", "-d", archiveRef, head]);
        throw error;
      }
      // Fails, and keeps the branch, if it moved after it was archived.
      await runGit(repo, ["update-ref", "-d", branchRef, head]);
      await runGit(repo, ["update-ref", "-d", `refs/tandem/base/${chatId}`]);
    });
  }

  // Calls for one chat run in order, so they cannot undo each other's work.
  #oneAtATime<T>(chatId: string, task: () => Promise<T>): Promise<T> {
    const result = (this.#queues.get(chatId) ?? Promise.resolve()).then(task);
    this.#queues.set(
      chatId,
      result.catch(() => {}),
    );
    return result;
  }
}

// Ids become folder and branch names.
function checkId(kind: string, id: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(id)) {
    throw new Error(`invalid ${kind} id: ${JSON.stringify(id)}`);
  }
}

async function line(cwd: string, args: string[]): Promise<string> {
  return (await runGit(cwd, args)).stdout.replace(/\n$/, "");
}

// For queries where exit code 1 means "there is none".
async function optionalLine(cwd: string, args: string[]): Promise<string | null> {
  try {
    return await line(cwd, args);
  } catch (error) {
    if (error instanceof GitError && error.exitCode === 1) return null;
    throw error;
  }
}

function commitAt(cwd: string, ref: string): Promise<string | null> {
  return optionalLine(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
}

// Every checkout of the repository, including the main one.
async function worktrees(repo: string): Promise<{ path: string; branch?: string }[]> {
  const { stdout } = await runGit(repo, ["worktree", "list", "--porcelain", "-z"]);
  const found: { path: string; branch?: string }[] = [];
  for (const field of stdout.split("\0")) {
    if (field.startsWith("worktree ")) found.push({ path: field.slice("worktree ".length) });
    const last = found.at(-1);
    if (last && field.startsWith("branch ")) last.branch = field.slice("branch ".length);
  }
  return found;
}

async function worktreeAt(repo: string, path: string) {
  const wanted = await identity(path);
  if (wanted === null) return undefined;
  for (const worktree of await worktrees(repo)) {
    if ((await identity(worktree.path)) === wanted) return worktree;
  }
  return undefined;
}

// Device and inode, so that letter case and symlinks cannot make one folder look like two.
async function identity(path: string): Promise<string | null> {
  try {
    const info = await stat(path, { bigint: true });
    return `${info.dev}:${info.ino}`;
  } catch {
    return null;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function isLink(path: string): Promise<boolean> {
  return (await exists(path)) && (await lstat(path)).isSymbolicLink();
}

// The real path of something that may not exist yet.
async function realTarget(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (await exists(path)) throw new Error(`${path} is a broken symlink`);
    return join(await realTarget(dirname(path)), basename(path));
  }
}

async function refuseInsideRepo(repo: string, targets: string[]): Promise<void> {
  const commonDir = await line(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const paths = [repo, commonDir, ...(await worktrees(repo)).map((worktree) => worktree.path)];
  const inside = new Set(await Promise.all(paths.map(identity)));
  inside.delete(null);
  for (const target of targets) {
    for (let folder = target; ; folder = dirname(folder)) {
      if (inside.has(await identity(folder))) {
        throw new Error(`the worktree root must not be inside the repo: ${target}`);
      }
      if (folder === dirname(folder)) break;
    }
  }
}

// Removes `from` and its parents up to `to`, stopping at the first folder that is not empty.
async function removeEmpty(from: string, to: string): Promise<void> {
  for (let folder = from; ; folder = dirname(folder)) {
    await rmdir(folder);
    if (folder === to) break;
  }
}

function limit(output: { stdout: string; cut: boolean }, separator: string) {
  const items = output.stdout.split(separator);
  // Drops the empty piece after the last separator, or the partial one left by a byte cut.
  const last = items.pop();
  if (!output.cut && last) items.push(last);
  return { items: items.slice(0, maxLines), cut: output.cut || items.length > maxLines };
}

function text({ items, cut }: { items: string[]; cut: boolean }): string {
  if (!cut) return items.join("\n");
  // A diff stat total added after the cut stays below the note.
  const shown = items.slice(0, maxLines);
  return [...shown, cutNote, ...items.slice(maxLines)].join("\n");
}
