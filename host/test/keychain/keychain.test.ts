// TDM-SEC-001: provider keys are stored only in the Keychain, never in logs or error messages.
// The search of the whole data folder belongs to the host entry point tests.
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KeychainError } from "../../src/keychain/keychain.js";
import { createLogger } from "../../src/keychain/logger.js";
import { createProviderKeys } from "../../src/keychain/provider-keys.js";
import { createRedactor } from "../../src/keychain/redact.js";
import { FakeAdapter } from "../fakes/fake-adapter.js";
import { FakeKeychain } from "../fakes/fake-keychain.js";

const MARKER = "sk-marker-key-0001";
const SECOND = "sk-marker-key-0002";

function setup() {
  const keychain = new FakeKeychain();
  const redactor = createRedactor();
  const { keys, supplierFor } = createProviderKeys(keychain, redactor);
  return { keychain, redactor, keys, supplierFor, supply: supplierFor("claude") };
}

async function failure(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof Error)) throw new Error("expected a rejection with an Error");
  return error;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createProviderKeys (TDM-SEC-001)", () => {
  it("sets, replaces and removes a key", async () => {
    const { keychain, keys, supply } = setup();
    await expect(keys.has("claude")).resolves.toBe(false);
    await expect(supply()).resolves.toBeUndefined();

    await keys.set("claude", MARKER);
    await expect(keys.has("claude")).resolves.toBe(true);
    await expect(supply()).resolves.toBe(MARKER);

    await keys.set("claude", SECOND);
    await expect(supply()).resolves.toBe(SECOND);
    expect(keychain.entries).toEqual(new Map([["claude", SECOND]]));

    await keys.remove("claude");
    await expect(keys.has("claude")).resolves.toBe(false);
    await expect(supply()).resolves.toBeUndefined();
    expect(keychain.entries.size).toBe(0);
  });

  it("keeps the providers apart", async () => {
    const { keys, supplierFor, supply } = setup();
    await keys.set("claude", MARKER);
    await keys.set("codex", SECOND);
    await keys.remove("claude");
    await expect(supply()).resolves.toBeUndefined();
    await expect(supplierFor("codex")()).resolves.toBe(SECOND);
  });

  it("reads a stored key once, then supplies it from memory", async () => {
    const { keychain, keys, supply } = setup();
    keychain.entries.set("claude", MARKER);
    await expect(keys.has("claude")).resolves.toBe(true);
    await expect(supply()).resolves.toBe(MARKER);
    expect(keychain.calls).toEqual([{ op: "get", provider: "claude" }]);
  });

  it("trims a stored key, so it is still hidden without the line break", async () => {
    const { keychain, redactor, supply } = setup();
    keychain.entries.set("claude", `${MARKER}\n`);
    await expect(supply()).resolves.toBe(MARKER);
    expect(redactor.redact(MARKER)).toBe("[redacted]");
  });

  it("supplies an adapter", async () => {
    const { keys, supplierFor } = setup();
    await keys.set("codex", MARKER);
    const adapter = new FakeAdapter("codex", { keySupplier: supplierFor("codex") });
    const input = { cwd: "/work", message: "hi", shared: { mcpServers: [] } };
    await adapter.start({ ...input, onApproval: async () => "deny" });
    expect(adapter.calls).toMatchObject([{ op: "start", keySupplied: true }]);
  });

  it("gives a holder of the key management object no way to get a key", async () => {
    const { keys } = setup();
    await keys.set("claude", MARKER);
    expect(Reflect.ownKeys(keys).sort()).toEqual(["has", "remove", "set"]);
    expect(Object.getPrototypeOf(keys)).toBe(Object.prototype);
    const results = [
      await keys.has("claude"),
      await keys.set("claude", MARKER),
      await keys.remove("claude"),
    ];
    expect(results).toEqual([true, undefined, undefined]);
  });

  it("does not show a loaded key when inspected or serialized", async () => {
    const { keys, redactor } = setup();
    await keys.set("claude", MARKER);
    for (const value of [keys, redactor]) {
      expect(inspect(value, { showHidden: true, depth: null })).not.toContain(MARKER);
      expect(JSON.stringify(value)).not.toContain(MARKER);
    }
  });

  it("trims a pasted key, and refuses one that is blank or has a space inside", async () => {
    const { keychain, keys, supply } = setup();
    await keys.set("claude", `  ${MARKER}\n`);
    await expect(supply()).resolves.toBe(MARKER);

    await expect(keys.set("claude", " \n")).rejects.toThrow(/blank/);
    const error = await failure(keys.set("claude", `${SECOND} ${SECOND}`));
    expect(error.message).toMatch(/space/);
    expect(inspect(error)).not.toContain(SECOND);
    expect(keychain.entries.get("claude")).toBe(MARKER);
  });

  it("reports an unreadable Keychain instead of 'no key'", async () => {
    const { keychain, keys, supply } = setup();
    keychain.fail("get", new KeychainError("locked"));
    for (const attempt of [keys.has("claude"), supply()]) {
      await expect(attempt).rejects.toMatchObject({
        name: "ProviderKeyError",
        provider: "claude",
        operation: "read",
        reason: "locked",
        message: "Could not read the claude key: the Keychain is locked.",
      });
    }

    keychain.recover();
    await expect(keys.has("claude")).resolves.toBe(false);
  });

  it("leaves the key out of every failure, even one never seen before", async () => {
    const { keychain, keys, supply } = setup();
    const leaky = new Error(`bad entry ${MARKER}`, { cause: MARKER });
    for (const op of ["get", "set", "remove"] as const) keychain.fail(op, leaky);

    for (const attempt of [
      () => keys.has("claude"),
      () => supply(),
      () => keys.set("claude", MARKER),
      () => keys.remove("claude"),
    ]) {
      const error = await failure(attempt());
      expect(error.message).toMatch(/^Could not \w+ the claude key: the Keychain failed\.$/);
      expect(inspect(error, { showHidden: true, depth: null })).not.toContain(MARKER);
    }
  });

  it("goes back to what the Keychain holds after a failed change", async () => {
    const { keychain, keys, supply } = setup();
    await keys.set("claude", MARKER);
    keychain.fail("set", new KeychainError("denied"));
    keychain.fail("remove", new KeychainError("denied"));

    await expect(keys.set("claude", SECOND)).rejects.toThrow(/save the claude key.*refused/);
    await expect(supply()).resolves.toBe(MARKER);
    await expect(keys.remove("claude")).rejects.toThrow(/remove the claude key.*refused/);
    await expect(supply()).resolves.toBe(MARKER);
  });

  it("does not bring back an old key when a slow read overlaps a removal", async () => {
    const { keychain, keys, supply } = setup();
    keychain.entries.set("claude", MARKER);
    let finishRead!: () => void;
    const readFinished = new Promise<void>((done) => {
      finishRead = done;
    });
    vi.spyOn(keychain, "get").mockImplementationOnce(async () => {
      await readFinished;
      return MARKER;
    });

    const reading = supply();
    const removing = keys.remove("claude");
    await new Promise((done) => setImmediate(done));
    finishRead();
    await Promise.all([reading, removing]);

    await expect(supply()).resolves.toBeUndefined();
  });
});

describe("createRedactor (TDM-SEC-001)", () => {
  it("replaces every known key, wherever it appears", () => {
    const { redact } = createRedactor([MARKER, SECOND]);
    expect(redact(`a ${MARKER} b ${SECOND}${MARKER} c`)).toBe(
      "a [redacted] b [redacted][redacted] c",
    );
    expect(redact("nothing here")).toBe("nothing here");
  });

  it("changes nothing without a key, or with an empty one", () => {
    expect(createRedactor().redact("plain")).toBe("plain");
    expect(createRedactor([""]).redact("plain")).toBe("plain");
  });

  it("catches the JSON-escaped form, also when nested", () => {
    const key = String.raw`k"e\y$&.*(`;
    const { redact } = createRedactor([key]);
    const once = JSON.stringify({ key });
    expect(redact(key)).toBe("[redacted]");
    expect(redact(once)).toBe('{"key":"[redacted]"}');
    expect(redact(JSON.stringify({ once }))).toBe(String.raw`{"once":"{\"key\":\"[redacted]\"}"}`);
  });

  it("leaves no tail when one key starts with another", () => {
    const { redact } = createRedactor([MARKER, `${MARKER}-longer`]);
    expect(redact(`${MARKER}-longer`)).toBe("[redacted]");
  });

  it("leaves no part of a key when known keys overlap", () => {
    const { redact } = createRedactor(["token=sk-", MARKER, "abab"]);
    expect(redact(`<token=${MARKER}>`)).toBe("<[redacted]>");
    expect(redact("<ababab>")).toBe("<[redacted]>");
  });

  it("catches unicode and hex escapes", () => {
    const { redact } = createRedactor(["k\u00e9\u0001/z"]);
    expect(redact(String.raw`<k\u00E9\u0001\/z>`)).toBe("<[redacted]>");
    expect(redact(String.raw`<k\xe9\x01/z>`)).toBe("<[redacted]>");
  });

  it.each([
    ["starts with a double quote", '"sk-marker'],
    ["starts with a backslash", String.raw`\sk-marker`],
    ["starts with a backslash and a quote", String.raw`\"sk-marker`],
    ["ends with a double quote", 'sk-marker"'],
    ["ends with a backslash", "sk-marker\\"],
    ["ends with two backslashes", "sk-marker\\\\"],
    ["ends with a code for a backslash", String.raw`sk-marker\u005c`],
    ["ends with three backslashes", "sk-marker\\\\\\"],
  ])("replaces exactly the key in nested JSON when it %s", (_name, key) => {
    const { redact } = createRedactor([key]);
    const nest = (value: string, depth: number): string =>
      depth === 0 ? value : JSON.stringify({ value: nest(value, depth - 1) });
    for (const depth of [0, 1, 2, 3, 4, 5, 8]) {
      expect(redact(nest(key, depth))).toBe(nest("[redacted]", depth));
    }
    expect(redact(JSON.stringify(key))).toBe('"[redacted]"');
  });

  it.each([
    ["sk-marker-u", String.raw`sk-marker-\u0075`],
    ["sk-marker-x", String.raw`sk-marker-\x78`],
    ["sk-marker-x", String.raw`sk-marker-\\u0078`],
    ["u-sk-marker", String.raw`\u0075-sk-marker`],
    ['"sk-marker', String.raw`\u0022sk-marker`],
    [String.raw`sk\marker`, String.raw`sk\u005cmarker`],
    ["sk-marker\\", String.raw`sk-marker\u005C`],
  ])("hides all of %s when a character is written as a code", (key, text) => {
    const { redact } = createRedactor([key]);
    expect(redact(`<${text}>`)).toBe("<[redacted]>");
    expect(redact(`<${key}>`)).toBe("<[redacted]>");
  });

  it.each([
    ["a code in the key, plain backslashes in the text", String.raw`sk-marker\u005c`, "sk-marker\\"],
    ["a hex code in the key", String.raw`sk-marker\x5c`, "sk-marker\\"],
    ["a code inside the key", String.raw`sk\u005cmarker`, String.raw`sk\\marker`],
    ["more backslashes in the key", "sk-marker\\\\", String.raw`sk-marker\u005c`],
  ])("leaves a different string alone: %s", (_name, key, other) => {
    const { redact } = createRedactor([key]);
    const text = JSON.stringify(other);
    expect(redact(other)).toBe(other);
    // Escaping doubles the backslash of a code, which then reads as either string.
    if (!/[ux]/.test(other)) expect(redact(text)).toBe(text);
    expect(redact(JSON.stringify({ key }))).toBe('{"key":"[redacted]"}');
  });

  it("hides a key that holds a code when its characters are written as codes", () => {
    const { redact } = createRedactor([String.raw`sk\u005cmarker`]);
    expect(redact(String.raw`<sk\u005c\u0075\u0030\u0030\u0035\u0063marker>`)).toBe("<[redacted]>");
    expect(redact(String.raw`<sk\\u\u003005cmarker>`)).toBe("<[redacted]>");
  });

  it.each([
    ["a code for the backslash", String.raw`sk\x5c`, String.raw`sk\u005cu00785c`],
    ["a hex code for the backslash", String.raw`sk\y5c`, String.raw`sk\x5cu00795c`],
    ["a nested code for the backslash", String.raw`sk\x5c`, String.raw`sk\\u005cu00785c`],
    ["the only backslash", String.raw`sk\x5c`, String.raw`sk\u00785c`],
    ["an escaped backslash", String.raw`sk\x5c`, String.raw`sk\\u00785c`],
    ["two codes", String.raw`sk\x5c`, String.raw`sk\u005c\u005cu00785c`],
    ["a code and an escaped backslash", String.raw`sk\x5c`, String.raw`sk\u005c\\u00785c`],
    ["an escaped backslash and a code", String.raw`sk\x5c`, String.raw`sk\\\u005cu00785c`],
    [
      "four codes, in a key with a c before the backslash",
      String.raw`skc\x5c`,
      `skc${String.raw`\u005c`.repeat(4)}u00785c`,
    ],
    [
      "three codes, of which the first ends like the key begins",
      String.raw`c\x5c`,
      `${String.raw`\u005c`.repeat(3)}u00785c`,
    ],
    ["a code, before a short escape", "sk\\\nz", String.raw`sk\u005cnz`],
  ])("does not read plain text as an escape after %s", (_name, key, text) => {
    const { redact } = createRedactor([key]);
    expect(redact(text)).toBe(text);
    expect(redact(JSON.stringify({ key }))).toBe('{"key":"[redacted]"}');
  });

  it.each([
    ["both as codes", String.raw`sk\u005c\u00785c`],
    ["the backslash escaped", String.raw`sk\\\u00785c`],
    ["both, nested", String.raw`sk\\\\\\u00785c`],
    ["nested, with every backslash as a code", String.raw`sk\u005c\u005c\u005cu00785c`],
    ["nested, with the last backslash as a code", String.raw`sk\\\\\u005cu00785c`],
    ["nested, with the first backslash as a code", String.raw`sk\u005c\\\\u00785c`],
  ])("hides a key with an escaped character after a backslash: %s", (_name, text) => {
    const { redact } = createRedactor([String.raw`sk\x5c`]);
    expect(redact(`<${text}>`)).toBe("<[redacted]>");
  });

  it.each([
    ["starts with a backslash", "\\\u0001z", "\\"],
    ["starts with two backslashes", "\\\\\u0001z", "\\"],
    ["starts with the last letter of a code", "c\\\u0001z", String.raw`\u005`],
  ])("hides an escaped key right after other backslashes when it %s", (_name, key, before) => {
    const { redact } = createRedactor([key]);
    let escaped = key;
    for (let depth = 1; depth <= 4; depth += 1) {
      escaped = JSON.stringify(escaped).slice(1, -1);
      for (let count = 1; count <= 4; count += 1) {
        const result = redact(`<${before.repeat(count)}${escaped}>`);
        expect(result).toContain("[redacted]");
        expect(result).not.toContain("z");
      }
    }
  });

  it.each([
    ["inside the key", "sk", "sk"],
    ["at the start of the key", "", ""],
    ["after the last letter of a code", "c", "c"],
    ["after a longer part that ends in the same letter", "skc", "skc"],
    ["after the last two letters of a code", "5c", "5c"],
    ["when only a code can hold the start of the key", "c", ""],
  ])("agrees with decoding for every short mix of backslashes %s", (_name, prefix, before) => {
    const { redact } = createRedactor([String.raw`${prefix}\x5c`]);
    const decode = (text: string) =>
      text.replace(/\\(?:u00([0-9a-f]{2})|x([0-9a-f]{2})|\\)/g, (_all, code, hex) =>
        code || hex ? String.fromCharCode(parseInt(code ?? hex, 16)) : "\\",
      );
    // The key, whose backslash escaping may have lengthened or written as codes.
    const hidden = new RegExp(String.raw`${prefix}(?:\\|\\u005c)+x5c`);
    const holdsKey = (text: string): boolean =>
      hidden.test(text) || (decode(text) !== text && holdsKey(decode(text)));
    let runs = [""];
    for (let length = 1; length <= 7; length += 1) {
      runs = runs.flatMap((run) => [`${run}\\`, String.raw`${run}\u005c`]);
      for (const run of runs) {
        const text = `${before}${run}u00785c`;
        // The key can begin at any of these.
        const starts = [...text].map((_char, at) => at).filter((at) => text.startsWith(prefix, at));
        const holds = starts.some((at) => holdsKey(text.slice(at)));
        expect(redact(text)).toBe(holds ? `${text.slice(0, starts[0])}[redacted]` : text);
      }
    }
  });

  it("stays fast on long runs of backslashes", () => {
    const { redact } = createRedactor(['"sk', String.raw`\sk`, "sk\\", String.raw`a\b`]);
    const text = `a${"\\".repeat(50_000)}`;
    const started = performance.now();
    expect(redact(text)).toBe(text);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it.each([
    ["one repeated character", `${"a".repeat(200)}b`, `${"a".repeat(200)}c`],
    ["an ordinary key", `sk-${"Ab3_x-u9".repeat(20)}Q`, `sk-${"Ab3_x-u9".repeat(20)}R`],
    ["escaped quotes", `${'"'.repeat(200)}b`, `${String.raw`\"`.repeat(200)}c`],
    ["codes", `${"u".repeat(200)}b`, `${String.raw`\u0075`.repeat(200)}c`],
    [
      "a key that itself holds codes for backslashes",
      `${String.raw`\u005c`.repeat(30)}b`,
      `${String.raw`\u005c`.repeat(60)}c`,
    ],
  ])("stays fast when only the last character differs: %s", (_name, key, text) => {
    const { redact } = createRedactor([key]);
    const started = performance.now();
    expect(redact(text)).toBe(text);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(redact(`<${key}>`)).toBe("<[redacted]>");
    expect(redact(JSON.stringify({ key }))).toBe('{"key":"[redacted]"}');
  });

  it("handles a very long text that keeps starting like the key", () => {
    const { redact } = createRedactor([`${"s".repeat(100)}Q`]);
    const text = "s".repeat(200_000);
    expect(redact(text)).toBe(text);
  }, 30_000);

  it("stays fast on long runs of codes for a backslash", () => {
    const { redact } = createRedactor([String.raw`\b`, String.raw`a\b`]);
    const text = `a${String.raw`\u005c`.repeat(10_000)}`;
    const started = performance.now();
    expect(redact(text)).toBe(text);
    expect(redact(`${text}b`)).toBe("[redacted]");
    // Only the decoding of the whole run can tell whether this is an escaped "b".
    redact(String.raw`${text}\u0062`);
    redact(`${text}u0062`);
    createRedactor([String.raw`c\b`, String.raw`5c\b`]).redact(`${text}u0062`);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("keeps hiding replaced and removed keys", async () => {
    const { keys, redactor } = setup();
    await keys.set("claude", MARKER);
    await keys.set("claude", SECOND);
    await keys.remove("claude");
    expect(redactor.redact(`${MARKER} ${SECOND}`)).toBe("[redacted] [redacted]");
  });

  it("knows a key as soon as it is read, and one whose save failed", async () => {
    const { keychain, keys, redactor } = setup();
    keychain.entries.set("claude", MARKER);
    await keys.has("claude");
    keychain.fail("set", new KeychainError("unavailable"));
    await failure(keys.set("claude", SECOND));
    expect(redactor.redact(`${MARKER} ${SECOND}`)).toBe("[redacted] [redacted]");
  });
});

describe("createLogger (TDM-SEC-001)", () => {
  function capture() {
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    return { lines, stdout };
  }

  it("writes each level to stderr only, without the key", () => {
    const { lines, stdout } = capture();
    const logger = createLogger(createRedactor([MARKER]));
    logger.info(`one ${MARKER}`);
    logger.warn(`two ${MARKER}`);
    logger.error(`three ${MARKER}`);
    expect(lines).toEqual([
      "info: one [redacted]\n",
      "warn: two [redacted]\n",
      "error: three [redacted]\n",
    ]);
    expect(stdout).not.toHaveBeenCalled();
  });

  it("hides the key in error stacks, causes and properties", () => {
    const { lines } = capture();
    const logger = createLogger(createRedactor([MARKER]));
    const cause = new Error(`cause ${MARKER}`);
    const error = Object.assign(new Error(`outer ${MARKER}`, { cause }), { detail: MARKER });
    logger.error("it failed", error);

    const text = lines.join("");
    expect(text).toContain("outer [redacted]");
    expect(text).toContain("cause [redacted]");
    expect(text).toContain("keychain.test.ts");
    expect(text).not.toContain(MARKER);
  });

  it.each([
    ["a double quote and a backslash", String.raw`sk-abc"def\ghi`],
    ["every kind of quote", "sk-abc\"d'e`f\\ghi"],
    ["a control character", "sk-abc\"\u0001def\\ghi"],
  ])("hides a key with %s in error details", (_name, key) => {
    const { lines } = capture();
    const logger = createLogger(createRedactor([key]));
    const cause = Object.assign(new Error("inner"), { nested: { key } });
    const error = Object.assign(new Error("failed", { cause }), {
      detail: key,
      body: JSON.stringify({ key }),
    });
    logger.error("it failed", error);
    logger.error("it failed", key);

    const text = lines.join("");
    expect(text.match(/\[redacted\]/g)).toHaveLength(4);
    expect(text).not.toMatch(/abc|def|ghi/);
  });

  it("does not cut a key in half inside a long property", () => {
    const { lines } = capture();
    const logger = createLogger(createRedactor([MARKER]));
    // By default inspect stops a string at 10,000 characters.
    const detail = "x".repeat(9_990) + MARKER;
    logger.error("it failed", Object.assign(new Error("long"), { detail }));
    expect(lines.join("")).not.toContain(MARKER.slice(0, 10));
  });

  it("hides a key that was added after the logger was made", async () => {
    const { lines } = capture();
    const { keys, redactor } = setup();
    const logger = createLogger(redactor);
    await keys.set("claude", MARKER);
    logger.info(MARKER);
    expect(lines).toEqual(["info: [redacted]\n"]);
  });
});
