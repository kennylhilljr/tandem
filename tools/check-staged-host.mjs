// Checks that the staged agent host runs on its own. It starts no provider, and the host reads no
// key to list projects.
// Usage: node tools/check-staged-host.mjs <staged folder>
import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { createInterface } from "node:readline";

const SDK = "@anthropic-ai/claude-agent-sdk";
const TIMEOUT_MS = 30_000;

// Node would look for a missing package in the folders above, which in the repository have every
// dependency. So the check runs on a copy elsewhere.
const work = realpathSync(mkdtempSync(join(tmpdir(), "tandem-stage-")));
try {
  const staged = process.argv[2];
  if (!staged) throw new Error("no staged folder was given");
  const copy = join(work, "app");
  cpSync(staged, copy, {
    recursive: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
  });
  checkSdk(copy);
  await checkHost(copy);
  console.log("check-staged-host: the staged host works");
} catch (error) {
  console.error(`check-staged-host: ${error.message}`);
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}

// The SDK and the program it runs for this Mac must both come from the staged folder.
function checkSdk(copy) {
  const platform = `${SDK}-${process.platform}-${process.arch}`;
  const script = `
    import { createRequire } from "node:module";
    import { fileURLToPath } from "node:url";
    const sdk = fileURLToPath(import.meta.resolve("${SDK}"));
    const program = createRequire(sdk).resolve("${platform}/claude");
    console.log(JSON.stringify([sdk, program]));
  `;
  const found = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
    cwd: join(copy, "host"),
    env: {},
    encoding: "utf8",
    timeout: TIMEOUT_MS,
  });
  if (found.status !== 0) {
    throw new Error(`${SDK} or ${platform} does not resolve:\n${found.stderr}`);
  }
  const [sdk, program] = JSON.parse(found.stdout);
  for (const path of [sdk, program]) {
    if (!path.startsWith(copy + sep)) throw new Error(`${path} is outside the staged folder`);
  }
  // import.meta.resolve() does not look whether the file it names exists.
  requireFile(sdk, constants.R_OK, "a readable file");
  requireFile(program, constants.X_OK, "an executable file");
}

function requireFile(path, access, wanted) {
  try {
    accessSync(path, access);
    if (statSync(path).isFile()) return;
  } catch {
    // Reported below.
  }
  throw new Error(`${path} is not ${wanted}`);
}

// Starts the host with empty folders, asks for the projects, and closes its input.
async function checkHost(copy) {
  const home = join(work, "home");
  mkdirSync(home);
  const host = spawn(process.execPath, [join(copy, "host/dist/main.js")], {
    env: { HOME: home, TANDEM_DATA_DIR: join(work, "data"), PATH: "/usr/bin:/bin" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let errors = "";
  host.stderr.on("data", (chunk) => (errors += chunk));
  // A host that exits early is reported below, with what it wrote.
  host.stdin.on("error", () => {});
  const timer = setTimeout(() => host.kill("SIGKILL"), TIMEOUT_MS);
  const exited = new Promise((resolve, reject) => {
    host.on("error", reject);
    host.on("close", resolve);
  });

  let response;
  let asked;
  createInterface({ input: host.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    if (message.kind === "keychain_request") asked = message;
    else if (message.kind === "response" && message.id === 1) response = message;
    else return;
    host.stdin.end();
  });
  host.stdin.write(
    `${JSON.stringify({ kind: "request", id: 1, method: "projects.list", params: {} })}\n`,
  );
  const code = await exited;
  clearTimeout(timer);

  if (asked) throw new Error("the host asked for the Keychain");
  if (code !== 0 || !response) throw new Error(`the host did not answer and exit:\n${errors}`);
  if (!Array.isArray(response.result) || response.result.length !== 0) {
    throw new Error(`expected no projects, got ${JSON.stringify(response)}`);
  }
}
