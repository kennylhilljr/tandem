// The only place the worktree manager starts git. Argument arrays only, never a shell.
import { spawn } from "node:child_process";
import { devNull } from "node:os";

// None of these needs the network. Anything else is refused.
const allowed = new Set([
  "branch",
  "check-attr",
  "diff",
  "ls-files",
  "read-tree",
  "rev-parse",
  "status",
  "symbolic-ref",
  "update-ref",
  "worktree",
]);

// Inherited values of these would point git at another repository, index or config.
const redirecting = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_DIR",
  "GIT_INDEX_FILE",
  "GIT_NAMESPACE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_WORK_TREE",
];

const settings = [
  // Hooks and fsmonitor are programs from the repository that could do anything.
  `core.hooksPath=${devNull}`,
  "core.fsmonitor=false",
  // Would mark checked out files assume-unchanged, which hides later edits.
  "core.ignoreStat=false",
  "core.askPass=",
  "core.quotePath=false",
  "color.ui=false",
];

function environment(filters: string[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LC_ALL: "C",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    GCM_INTERACTIVE: "never",
    // No transport, no on-demand object download, no large file download.
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1",
    GIT_LFS_SKIP_SMUDGE: "1",
    GIT_OPTIONAL_LOCKS: "0",
  };
  for (const name of redirecting) delete env[name];
  // Content filters are outside programs that could use the network, so none may run. Set through
  // the environment because a filter name may contain "=", which -c cannot express.
  const off = filters.flatMap((name) => [
    [`filter.${name}.clean`, ""],
    [`filter.${name}.smudge`, ""],
    [`filter.${name}.process`, ""],
    [`filter.${name}.required`, "false"],
  ]);
  off.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  if (off.length > 0) env.GIT_CONFIG_COUNT = String(off.length);
  return env;
}

export class GitError extends Error {
  constructor(
    message: string,
    readonly exitCode: number | null,
  ) {
    super(message);
    this.name = "GitError";
  }
}

export interface GitOutput {
  stdout: string;
  // True when stdout went over maxBytes and the rest was dropped.
  cut: boolean;
}

export interface GitOptions {
  maxBytes?: number;
  input?: string;
  // The checkout whose files git will read, when that is not cwd. Its configuration can differ.
  checkout?: string;
}

// Runs an allowed command. Commands that read or write file content run with every configured
// content filter turned off.
export async function runGit(
  cwd: string,
  args: string[],
  options: GitOptions = {},
): Promise<GitOutput> {
  const command = args[0] ?? "";
  if (!allowed.has(command)) throw new GitError(`git ${command} is not allowed`, null);
  const usesContent =
    ["diff", "read-tree", "status"].includes(command) ||
    (command === "worktree" && args[1] === "remove");
  const filters = usesContent ? await configuredFilters(options.checkout ?? cwd) : [];
  return start(cwd, args, options, filters);
}

// Names of the content filters that have a program to run in this checkout.
export async function configuredFilters(cwd: string): Promise<string[]> {
  const pattern = "^filter\\..*\\.(clean|smudge|process)$";
  try {
    const { stdout } = await start(cwd, ["config", "--null", "--name-only", "--get-regexp", pattern]);
    const keys = stdout.split("\0").filter((key) => key !== "");
    return [...new Set(keys.map((key) => key.slice("filter.".length, key.lastIndexOf("."))))];
  } catch (error) {
    // Exit code 1 means nothing matched.
    if (error instanceof GitError && error.exitCode === 1) return [];
    throw error;
  }
}

function start(
  cwd: string,
  args: string[],
  options: GitOptions = {},
  filters: string[] = [],
): Promise<GitOutput> {
  const maxBytes = options.maxBytes ?? Infinity;
  const full = ["-C", cwd, ...settings.flatMap((setting) => ["-c", setting]), ...args];

  return new Promise((resolve, reject) => {
    const child = spawn("git", full, { env: environment(filters), stdio: "pipe" });
    const out: Buffer[] = [];
    let size = 0;
    let cut = false;
    let stderr = "";

    child.stdout.on("data", (chunk: Buffer) => {
      const room = maxBytes - size;
      if (chunk.length > room) cut = true;
      if (room <= 0) return;
      const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
      out.push(kept);
      size += kept.length;
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      stderr = (stderr + text).slice(-4000);
    });
    // Git may exit before it reads all input. Its exit code tells whether that was a failure.
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout: Buffer.concat(out).toString("utf8"), cut });
      else reject(new GitError(`git ${args[0]} failed: ${stderr.trim()}`, code));
    });
  });
}
