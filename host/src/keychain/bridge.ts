// Reaches the macOS Keychain through the shell, which owns it (PRD-01).
import type { Provider } from "../adapters/contract.js";
import type { KeychainOperation } from "../protocol/types.js";
import { KeychainError, type Keychain } from "./keychain.js";

// Sends one keychain_request and resolves with the shell's reply. The signal aborts when the bridge
// gives up, so that nothing goes on waiting for it.
export type AskShell = (
  operation: KeychainOperation,
  signal: AbortSignal,
) => Promise<string | undefined>;

// Long enough for the user to answer a macOS prompt.
const TIMEOUT_MS = 60_000;

export class KeychainBridge implements Keychain {
  readonly #ask: AskShell;
  readonly #timeoutMs: number;

  constructor(ask: AskShell, timeoutMs = TIMEOUT_MS) {
    this.#ask = ask;
    this.#timeoutMs = timeoutMs;
  }

  get(provider: Provider): Promise<string | undefined> {
    return this.#request({ action: "get", provider });
  }

  async set(provider: Provider, key: string): Promise<void> {
    await this.#request({ action: "set", provider, key });
  }

  async remove(provider: Provider): Promise<void> {
    await this.#request({ action: "delete", provider });
  }

  async #request(operation: KeychainOperation): Promise<string | undefined> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("no reply"));
      }, this.#timeoutMs);
    });
    try {
      return await Promise.race([this.#ask(operation, controller.signal), timeout]);
    } catch {
      // The protocol does not say why the shell failed, and no text is passed on.
      throw new KeychainError("unavailable");
    } finally {
      clearTimeout(timer);
    }
  }
}
