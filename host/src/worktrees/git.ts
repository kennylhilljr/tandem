// The only place the worktree manager starts git. Argument arrays only, never a shell.
import { spawn } from "node:child_process";
import { devNull } from "node:os";

// None of these needs the network. Anything else is refused.
const allowed = new Set([
  "diff",
  "ls-files",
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
  "core.askPass=",
  "core.quotePath=false",
  "color.ui=false",
];

function environment(): NodeJS.ProcessEnv {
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

export function runGit(
  cwd: string,
  args: string[],
  options: { maxBytes?: number } = {},
): Promise<GitOutput> {
  const command = args[0] ?? "";
  if (!allowed.has(command)) {
    return Promise.reject(new GitError(`git ${command} is not allowed`, null));
  }
  const maxBytes = options.maxBytes ?? Infinity;
  const full = ["-C", cwd, ...settings.flatMap((setting) => ["-c", setting]), ...args];

  return new Promise((resolve, reject) => {
    const child = spawn("git", full, { env: environment(), stdio: ["ignore", "pipe", "pipe"] });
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
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout: Buffer.concat(out).toString("utf8"), cut });
      else reject(new GitError(`git ${command} failed: ${stderr.trim()}`, code));
    });
  });
}
