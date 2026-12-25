// Where provider keys are stored. The shell owns the real macOS Keychain, so the implementation
// that reaches it goes through the shell.
import type { Provider } from "../adapters/contract.js";

export type KeychainFailure = "denied" | "locked" | "unavailable";

// What an implementation throws when it knows why it failed. It takes a fixed reason and no free
// text, so it cannot carry a key.
export class KeychainError extends Error {
  override readonly name = "KeychainError";

  constructor(readonly reason: KeychainFailure) {
    super(`Keychain failure: ${reason}`);
  }
}

export interface Keychain {
  // Resolves to undefined only when there is no key. Rejects when the Keychain cannot be read.
  get(provider: Provider): Promise<string | undefined>;
  // Replaces any key already stored for the provider.
  set(provider: Provider, key: string): Promise<void>;
  // Does nothing if there is no key.
  remove(provider: Provider): Promise<void>;
}
