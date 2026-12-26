// Builds the two real adapters. Neither starts its provider before the first turn.
import { createClaudeAdapter } from "./claude/adapter.js";
import { CodexAdapter } from "./codex/adapter.js";
import type { KeySupplier, Provider, ProviderAdapter, SharedContext } from "./contract.js";

export type AdapterParts = {
  supplierFor: (provider: Provider) => KeySupplier;
  warn: (message: string) => void;
};

export type AdapterSet = {
  adapters: ReadonlyMap<Provider, ProviderAdapter>;
  // Passed to whichever adapter runs a turn, so both get the same value (TDM-CTX-001).
  shared: SharedContext;
};

export function createAdapters({
  supplierFor,
  warn,
  shared = { mcpServers: [] },
}: AdapterParts & { shared?: SharedContext }): AdapterSet {
  return {
    adapters: new Map<Provider, ProviderAdapter>([
      ["claude", createClaudeAdapter({ keySupplier: supplierFor("claude") })],
      ["codex", new CodexAdapter({ keySupplier: supplierFor("codex"), warn })],
    ]),
    shared,
  };
}
