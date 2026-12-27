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
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name)),
);

// Top-level test code in Rust: a cfg(test) module, or a #[test] function with the comments and
// attributes on it. rustfmt puts the closing brace of either at the start of a line.
const RUST_TESTS = [
  /^#\[cfg\(test\)\]\r?\nmod \w+ \{[\s\S]*?^\}/gm,
  /^(?:(?:\/\/(?!!)|#\[).*\r?\n)*?#\[test\]\r?\n(?:(?:\/\/|#\[).*\r?\n)*(?:async )?fn [^{]*\{(?:.+|\r?\n[\s\S]*?^\})/gm,
];

// The part of a file that is test code. A helper or a fake is none. In TypeScript only the names
// that the Vitest configurations run count, so a .spec file, which never runs, proves nothing.
function testText(path: string, text: string): string {
  if (/\.test\.tsx?$/.test(path)) return text;
  if (!path.endsWith(".rs")) return "";
  return RUST_TESTS.flatMap((pattern) => text.match(pattern) ?? []).join("\n");
}

function uncited(paths: string[]): string[] {
  const texts = paths
    .filter((path) => path !== self)
    .map((path) => testText(path, readFileSync(path, "utf8")));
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

  it("counts test files, not helpers", () => {
    const cited = "// TDM-SEC-001";
    expect(testText("host/test/a.test.ts", cited)).toBe(cited);
    expect(testText("ui/test/a.test.tsx", cited)).toBe(cited);
    expect(testText("host/test/security/scan.ts", cited)).toBe("");
    expect(testText("ui/test/fakes/fake.tsx", cited)).toBe("");
    // Neither Vitest configuration runs these.
    expect(testText("host/test/a.spec.ts", cited)).toBe("");
    expect(testText("ui/test/a.spec.tsx", cited)).toBe("");
  });

  it("counts only the test modules of a Rust file", () => {
    const source = [
      "// TDM-SEC-001",
      "#[cfg(test)]",
      "fn helper() {} // TDM-SEC-002",
      "#[cfg(test)]",
      "mod tests {",
      "    // TDM-CHAT-001",
      "    #[test]",
      "    fn proves() {",
      "    }",
      "}",
      "// TDM-CHAT-002",
    ].join("\n");

    const counted = testText("src-tauri/src/a.rs", source);

    expect(REQUIRED.filter((id) => counted.includes(id))).toEqual(["TDM-CHAT-001"]);
    expect(testText("src-tauri/src/b.rs", "// TDM-SEC-001\nfn main() {}")).toBe("");
  });

  it("counts a Rust test function outside a test module", () => {
    const source = [
      "// TDM-SEC-002",
      "",
      "// TDM-CHAT-001",
      "#[cfg(test)]",
      "#[test]",
      "fn proves() {",
      "    // TDM-CHAT-002",
      "}",
      "#[test]",
      "fn short() {} // TDM-TOG-001",
      "// TDM-TOG-002",
      "fn production() {",
      "}",
      "#[cfg(test)]",
      "fn helper() {} // TDM-TOG-003",
    ].join("\n");

    const counted = testText("src-tauri/src/a.rs", source);

    expect(REQUIRED.filter((id) => counted.includes(id))).toEqual([
      "TDM-CHAT-001",
      "TDM-CHAT-002",
      "TDM-TOG-001",
    ]);
  });
});
