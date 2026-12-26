// The real transport: the shell relays between the webview and the agent host's stdio.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Transport } from "./client";
import type { ShellStatus } from "./shell-status";

export function tauriTransport(): Transport {
  let listening: Promise<unknown> = Promise.resolve();
  // Goes up when the host stops or the client closes. A send still waiting then is dropped,
  // because its caller has already been told that it failed.
  let generation = 0;
  // Whether the host is known to have run. Until then "starting" is the first start, not a restart.
  let ran = false;
  // Set by the first status event, which is newer than any answer from `host_status`, and on close.
  let informed = false;

  // The host may have become ready before this window listened.
  async function catchUp(): Promise<void> {
    if (informed) return;
    try {
      const { state } = await invoke<ShellStatus>("host_status");
      if (!informed && state === "ready") ran = true;
    } catch {
      // The events still tell.
    }
  }

  return {
    listen(listeners) {
      const subscriptions = [
        listen<string>("host-message", ({ payload }) => {
          ran = true;
          listeners.message(parse(payload));
        }),
        listen<ShellStatus>("host-status", ({ payload: { state } }) => {
          informed = true;
          if (state === "ready") {
            ran = true;
            listeners.status("ready");
          } else if (state === "failed" || ran) {
            // The host that had the open requests is gone, also when another one is starting.
            ran = false;
            generation += 1;
            listeners.status("stopped");
          }
        }),
      ];
      listening = Promise.all(subscriptions).then(catchUp);
      // `send` reports a failure to listen.
      listening.catch(() => {});
      return () => {
        informed = true;
        generation += 1;
        for (const subscription of subscriptions) {
          void subscription.then((unlisten) => unlisten()).catch(() => {});
        }
      };
    },
    async send(message) {
      // A response that arrives before the listener is in place would be lost. A restart can
      // only be told from the first start once the status is known, so that is waited for too.
      const queued = generation;
      await listening;
      if (queued !== generation) throw new Error("The request was dropped before it was sent.");
      await invoke("host_send", { line: JSON.stringify(message) });
    },
  };
}

// One line from the host. The client ignores what is not a message.
function parse(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}
