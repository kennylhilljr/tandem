// One git worktree and branch per chat, kept outside the repository (PRD-05).
import { lstat, mkdir, realpath, rm, rmdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { configuredFilters, GitError, runGit } from "./git.js";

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
// Looking for edits inside submodules would run git there, with filters this code has not turned
// off. A submodule on another commit is still reported.
const ignoreDirty = "--ignore-submodules=dirty";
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

      await refuseSymbolic(repo, [branchRef, baseRef]);

      if (await exists(path)) {
        const worktree = await worktreeAt(repo, path);
        const baseCommit = await commitAt(repo, baseRef);
        if (
          baseCommit === null ||
          (await commitAt(repo, branchRef)) === null ||
          worktree === undefined
        ) {
          throw new Error(`${path} already exists and is not this chat's worktree`);
        }
        if (worktree.branch !== branchRef) {
          throw new Error(`${path} is not on branch ${branch}, switch it back to continue`);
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
        await setRef(repo, branchRef, baseCommit, null);
        undo.push(() => deleteRef(repo, branchRef, baseCommit));

        const oldBase = await commitAt(repo, baseRef);
        await setRef(repo, baseRef, baseCommit, oldBase);
        undo.push(() =>
          oldBase === null
            ? deleteRef(repo, baseRef, baseCommit)
            : setRef(repo, baseRef, oldBase, baseCommit),
        );

        await mkdir(path);
        undo.push(() => rm(path, { recursive: true, force: true }));

        // Files are written in a later step, once the filters they ask for are known.
        await runGit(repo, ["worktree", "add", "--quiet", "--no-checkout", path, branch]);
        undo.push(() => runGit(repo, ["worktree", "remove", "--force", path], { checkout: path }));
        await runGit(path, ["read-tree", "HEAD"]);
        await refuseFilters(path);
        await runGit(path, ["read-tree", "--reset", "-u", "--no-recurse-submodules", "HEAD"]);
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
      await runGit(path, ["status", "--short", "--untracked-files=all", ignoreDirty], {
        maxBytes,
      }),
      "\n",
    );
    const diff = ["diff", "--no-ext-diff", "--no-textconv", ignoreDirty];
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

      const baseRef = `refs/tandem/base/${chatId}`;
      await refuseSymbolic(repo, [branchRef, archiveRef, baseRef]);

      if ((await worktreeAt(repo, path))?.branch !== branchRef) {
        throw new Error(`${path} is not the worktree of ${branch}`);
      }
      const users = (await worktrees(repo)).filter((worktree) => worktree.branch === branchRef);
      if (users.length > 1) {
        throw new Error(`${branch} is also checked out in another worktree`);
      }
      // Git itself refuses below to remove a worktree that has submodules.
      const changes = await runGit(
        path,
        ["status", "--porcelain", "--untracked-files=all", ignoreDirty],
        { maxBytes },
      );
      if (changes.stdout !== "") {
        throw new Error(`${path} has uncommitted or untracked files`);
      }
      await refuseHiddenEdits(path);

      const head = await line(repo, ["rev-parse", "--verify", `${branchRef}^{commit}`]);
      const base = await commitAt(repo, baseRef);
      const archived = await commitAt(repo, archiveRef);
      if (archived !== null && archived !== head) {
        throw new Error(`${archiveRef} already holds another commit`);
      }
      if (archived === null) await setRef(repo, archiveRef, head, null);
      try {
        // Without --force git checks for changes again before it removes anything.
        await runGit(repo, ["worktree", "remove", path], { checkout: path });
      } catch (error) {
        if (archived === null) await deleteRef(repo, archiveRef, head);
        throw error;
      }
      if ((await commitAt(repo, branchRef)) !== head) {
        throw new Error(`${branch} moved while it was being archived, so it was kept`);
      }
      // Unlike update-ref, this refuses if a checkout started using the branch in the meantime.
      await runGit(repo, ["branch", "--quiet", "-D", branch]);
      if (base !== null) await deleteRef(repo, baseRef, base);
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

// Ref changes never follow a symbolic ref, and fail if the ref is not at the expected commit.
// An expected value of null means the ref must not exist yet.
async function setRef(repo: string, ref: string, commit: string, expected: string | null) {
  await runGit(repo, ["update-ref", "--no-deref", ref, commit, expected ?? ""]);
}

async function deleteRef(repo: string, ref: string, expected: string) {
  await runGit(repo, ["update-ref", "--no-deref", "-d", ref, expected]);
}

// Tandem never makes its own refs symbolic. One that is could point at the user's branch.
async function refuseSymbolic(repo: string, refs: string[]): Promise<void> {
  for (const ref of refs) {
    if ((await optionalLine(repo, ["symbolic-ref", "--quiet", ref])) !== null) {
      throw new Error(`${ref} is a symbolic ref`);
    }
  }
}

// Filters never run here, so files that need one would be checked out with the wrong content.
// Git LFS is the exception: its unfiltered files are valid pointers.
async function refuseFilters(path: string): Promise<void> {
  const filters = new Set(await configuredFilters(path));
  filters.delete("lfs");
  if (filters.size === 0) return;
  const { stdout: files } = await runGit(path, ["ls-files", "-z"]);
  const { stdout } = await runGit(path, ["check-attr", "--cached", "--stdin", "-z", "filter"], {
    input: files,
  });
  // Triples of path, attribute name and value.
  const fields = stdout.split("\0");
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const name = fields[i + 2] ?? "";
    if (filters.has(name)) {
      throw new Error(`${fields[i]} needs the content filter "${name}", which Tandem does not run`);
    }
  }
}

// Files marked assume-unchanged or skip-worktree can hold edits that git status does not show.
async function refuseHiddenEdits(path: string): Promise<void> {
  const { stdout } = await runGit(path, ["ls-files", "-v", "-z"]);
  for (const entry of stdout.split("\0")) {
    const tag = entry.slice(0, 1);
    const file = entry.slice(2);
    // Lower case means assume-unchanged. S means skip-worktree, normal in a sparse checkout as
    // long as the file is absent.
    if (/[a-z]/.test(tag) || (tag === "S" && (await exists(join(path, file))))) {
      throw new Error(`${file} is marked so that git status hides its edits`);
    }
  }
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
