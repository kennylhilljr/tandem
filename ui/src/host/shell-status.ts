// What the shell reports about the agent host's process, in `host-status` and from `host_status`.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useState } from "react";

export type ShellStatus =
  | { state: "starting" }
  | { state: "ready" }
  | { state: "failed"; message: string };

// Why the agent host cannot run, in words for the user. Undefined while it can.
export function useHostFailure(): string | undefined {
  const [status, setStatus] = useState<ShellStatus>();

  useEffect(() => {
    let done = false;
    let heard = false;
    let stop: (() => void) | undefined;

    async function watch() {
      const unlisten = await listen<ShellStatus>("host-status", ({ payload }) => {
        heard = true;
        setStatus(payload);
      });
      if (done) return unlisten();
      stop = unlisten;
      // The host may have failed before this window loaded.
      const current = await invoke<ShellStatus>("host_status");
      if (!done && !heard) setStatus(current);
    }

    // Outside the shell, as in a browser, there is no host to report on.
    watch().catch(() => {});
    return () => {
      done = true;
      stop?.();
    };
  }, []);

  return status?.state === "failed" ? status.message : undefined;
}
