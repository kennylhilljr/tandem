// Holds provider keys for the adapters (TDM-SEC-001). A loaded key stays in this object's memory
// and leaves it only through a key supplier. Everyone else can only ask whether a key exists.
import type { KeySupplier, Provider } from "../adapters/contract.js";
import { KeychainError, type Keychain, type KeychainFailure } from "./keychain.js";
import type { Redactor } from "./redact.js";

export type KeyOperation = "read" | "save" | "remove";

const REASONS: Record<KeychainFailure | "unknown", string> = {
  denied: "access to the Keychain was refused",
  locked: "the Keychain is locked",
  unavailable: "the Keychain is not available",
  unknown: "the Keychain failed",
};

export class ProviderKeyError extends Error {
  override readonly name = "ProviderKeyError";

  constructor(
    readonly provider: Provider,
    readonly operation: KeyOperation,
    readonly reason: KeychainFailure | "unknown",
  ) {
    super(`Could not ${operation} the ${provider} key: ${REASONS[reason]}.`);
  }
}

export class ProviderKeys {
  readonly #keychain: Keychain;
  readonly #redactor: Redactor;
  readonly #loaded = new Map<Provider, string>();
  // The last operation of each provider. It never rejects.
  readonly #last = new Map<Provider, Promise<unknown>>();

  constructor(keychain: Keychain, redactor: Redactor) {
    this.#keychain = keychain;
    this.#redactor = redactor;
  }

  // Rejects when the Keychain cannot be read, which is not the same as having no key.
  async has(provider: Provider): Promise<boolean> {
    return (await this.#load(provider)) !== undefined;
  }

  async set(provider: Provider, key: string): Promise<void> {
    const trimmed = key.trim();
    if (trimmed === "") throw new Error(`The ${provider} key is blank.`);
    // Before anything can fail, so that no later message can show it.
    this.#redactor.add(trimmed);
    if (/\s/.test(trimmed)) throw new Error(`The ${provider} key has a space or line break in it.`);
    await this.#run(provider, "save", async () => {
      // If this fails, the next read finds out what the Keychain holds.
      this.#loaded.delete(provider);
      await this.#keychain.set(provider, trimmed);
      this.#loaded.set(provider, trimmed);
    });
  }

  async remove(provider: Provider): Promise<void> {
    await this.#run(provider, "remove", async () => {
      this.#loaded.delete(provider);
      await this.#keychain.remove(provider);
    });
  }

  // The only way to get a key out. Pass the result to that provider's adapter and nothing else.
  supplierFor(provider: Provider): KeySupplier {
    return () => this.#load(provider);
  }

  #load(provider: Provider): Promise<string | undefined> {
    return this.#run(provider, "read", async () => {
      const loaded = this.#loaded.get(provider);
      if (loaded !== undefined) return loaded;
      const key = (await this.#keychain.get(provider))?.trim();
      if (!key) return undefined;
      this.#redactor.add(key);
      this.#loaded.set(provider, key);
      return key;
    });
  }

  // Runs a provider's operations one at a time, so a slow read cannot bring back a key that was
  // replaced or removed meanwhile.
  #run<T>(provider: Provider, operation: KeyOperation, work: () => Promise<T>): Promise<T> {
    const result = (this.#last.get(provider) ?? Promise.resolve()).then(work).catch((error) => {
      // The original error may contain the key, so neither its text nor the error is passed on.
      const reason = error instanceof KeychainError ? error.reason : "unknown";
      throw new ProviderKeyError(provider, operation, reason);
    });
    this.#last.set(
      provider,
      result.catch(() => undefined),
    );
    return result;
  }
}
