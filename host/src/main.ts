// Entry point of the agent host sidecar. The shell starts it and talks to it over stdio.
import { chmodSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createAdapters } from "./adapters/registry.js";
import { createHost } from "./host.js";
import { claimStdout } from "./protocol/server.js";

export const hostName = "tandem-host";

export function dataFolder(env: NodeJS.ProcessEnv, home = homedir()): string {
  if (env.TANDEM_DATA_DIR) return resolve(env.TANDEM_DATA_DIR);
  return join(home, "Library", "Application Support", "Tandem");
}

// Readable only by the user. The mode is set again because an existing folder keeps its own.
export function makeDataFolder(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

function main(): void {
  // A shell that is gone must not stop the host from closing properly.
  process.stderr.on("error", () => {});
  const folder = dataFolder(process.env);
  makeDataFolder(folder);
  let crashed = false;
  const host = createHost({
    dataFolder: folder,
    adapters: createAdapters,
    input: process.stdin,
    output: claimStdout(process.stdout, process.stderr),
    exit: (code) => process.exit(crashed ? 1 : code),
  });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(signal, () => void host.close());
  }
  // Node would print the error as it is, and it could hold a key.
  process.on("uncaughtException", (error) => {
    crashed = true;
    host.logger.error("the host failed", error);
    void host.close();
  });
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) main();
