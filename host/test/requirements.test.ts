// Fails unless every requirement ID is cited by some other test file.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REQUIRED = [
  "TDM-CHAT-001",
  "TDM-CHAT-002",
  "TDM-TOG-001",
  "TDM-TOG-002",
  "TDM-TOG-003",
  "TDM-MOVE-001",
  "TDM-MOVE-002",
  "TDM-MOVE-003",
  "TDM-MOVE-004",
  "TDM-SEC-001",
  "TDM-SEC-002",
];

const root = fileURLToPath(new URL("../../", import.meta.url));
const self = fileURLToPath(import.meta.url);

// The Rust tests live beside the code in src-tauri/src.
const files = ["host/test", "ui/test", "src-tauri/src"].flatMap((folder) =>
  readdirSync(join(root, folder), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(ts|tsx|rs)$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name)),
);

function uncited(paths: string[]): string[] {
  const texts = paths.filter((path) => path !== self).map((path) => readFileSync(path, "utf8"));
  return REQUIRED.filter((id) => !texts.some((text) => text.includes(id)));
}

describe("requirements", () => {
  it("has every requirement ID cited by another test", () => {
    expect(uncited(files)).toEqual([]);
  });

  it("does not count its own list", () => {
    expect(files).toContain(self);
    expect(uncited([self])).toEqual(REQUIRED);
  });
});
