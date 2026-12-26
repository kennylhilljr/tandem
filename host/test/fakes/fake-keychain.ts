// An in-memory stand-in for the macOS Keychain. It starts no process and reads nothing real.
import type { Provider } from "../../src/adapters/contract.js";
import type { Keychain } from "../../src/keychain/keychain.js";

type Operation = "get" | "set" | "remove";

export class FakeKeychain implements Keychain {
  readonly entries = new Map<Provider, string>();
  readonly calls: { op: Operation; provider: Provider }[] = [];
  readonly #failures = new Map<Operation, unknown>();

  // Every later call of this operation rejects with the error, until `recover`.
  fail(op: Operation, error: unknown): void {
    this.#failures.set(op, error);
  }

  recover(): void {
    this.#failures.clear();
  }

  async get(provider: Provider): Promise<string | undefined> {
    this.#record("get", provider);
    return this.entries.get(provider);
  }

  async set(provider: Provider, key: string): Promise<void> {
    this.#record("set", provider);
    this.entries.set(provider, key);
  }

  async remove(provider: Provider): Promise<void> {
    this.#record("remove", provider);
    this.entries.delete(provider);
  }

  #record(op: Operation, provider: Provider): void {
    this.calls.push({ op, provider });
    if (this.#failures.has(op)) throw this.#failures.get(op);
  }
}
