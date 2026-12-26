import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useState } from "react";

// What the shell reports about the agent host.
type HostStatus =
  | { state: "starting" }
  | { state: "ready" }
  | { state: "failed"; message: string };

// Tells the user why the agent host is not running.
export function HostNotice() {
  const [status, setStatus] = useState<HostStatus>();

  useEffect(() => {
    let done = false;
    let heard = false;
    let stop: (() => void) | undefined;

    async function watch() {
      const unlisten = await listen<HostStatus>("host-status", ({ payload }) => {
        heard = true;
        setStatus(payload);
      });
      if (done) return unlisten();
      stop = unlisten;
      // The host may have failed before this window loaded.
      const current = await invoke<HostStatus>("host_status");
      if (!done && !heard) setStatus(current);
    }

    // Outside the shell, as in a browser, there is no host to report on.
    watch().catch(() => {});
    return () => {
      done = true;
      stop?.();
    };
  }, []);

  return status?.state === "failed" ? <p role="alert">{status.message}</p> : null;
}
