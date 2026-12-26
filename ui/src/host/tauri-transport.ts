// The real transport: the shell relays between the webview and the agent host's stdio.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Transport } from "./client";

export function tauriTransport(): Transport {
  let listening: Promise<unknown> = Promise.resolve();
  // Goes up when the host stops or the client closes. A send still waiting then is dropped,
  // because its caller has already been told that it failed.
  let generation = 0;

  return {
    listen(listeners) {
      const subscriptions = [
        listen<unknown>("host-message", ({ payload }) => listeners.message(payload)),
        listen<unknown>("host-status", ({ payload }) => {
          if (payload === "stopped") generation += 1;
          if (payload === "ready" || payload === "stopped") listeners.status(payload);
        }),
      ];
      listening = Promise.all(subscriptions);
      // `send` reports a failure to listen.
      listening.catch(() => {});
      return () => {
        generation += 1;
        for (const subscription of subscriptions) {
          void subscription.then((unlisten) => unlisten()).catch(() => {});
        }
      };
    },
    async send(message) {
      // A response that arrives before the listener is in place would be lost.
      const queued = generation;
      await listening;
      if (queued !== generation) throw new Error("The request was dropped before it was sent.");
      await invoke("host_send", { message });
    },
  };
}
