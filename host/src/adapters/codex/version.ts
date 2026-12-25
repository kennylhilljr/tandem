// Asks the installed codex program for its version, to compare with VERSIONS.md.
import { execFile } from "node:child_process";
import { findCodex } from "./process.js";

export type RunCommand = (
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
) => Promise<string>;

const run: RunCommand = (command, args, env) =>
  new Promise((resolve, reject) => {
    execFile(command, [...args], { env, timeout: 10_000 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });

export async function codexVersion(
  env: NodeJS.ProcessEnv,
  options: { run?: RunCommand; isExecutable?: (path: string) => boolean } = {},
): Promise<string> {
  const output = await (options.run ?? run)(
    findCodex(env, options.isExecutable),
    ["--version"],
    env,
  );
  const version = /\d+\.\d+\.\d+\S*/.exec(output)?.[0];
  if (version === undefined) throw new Error("codex --version printed no version number");
  return version;
}
