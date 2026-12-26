// Hides provider keys in text (TDM-SEC-001).
export type Redactor = {
  // Hides this key from now on. There is no way to forget one, so a key that was replaced or
  // removed stays hidden for the rest of the run.
  add(key: string): void;
  redact(text: string): string;
};

// Matches one character other than a backslash as it is, or as the part of an escape that follows
// the backslashes.
function characterPattern(char: string): { literal: string; escaped: string } {
  const code = char.charCodeAt(0);
  const hex = (width: number) =>
    code
      .toString(16)
      .padStart(width, "0")
      .replace(/[a-f]/g, (digit) => `[${digit}${digit.toUpperCase()}]`);
  const escapes = [`u${hex(4)}`];
  if (code < 0x100) escapes.push(`x${hex(2)}`);
  // The short escapes, such as \n.
  const json = JSON.stringify(char).slice(1, -1);
  if (/^\\[a-z]$/.test(json)) escapes.push(json.slice(1));
  return {
    literal: char.replace(/[\^$.*+?()[\]{}|]/, "\\$&"),
    escaped: `(?:${escapes.join("|")})`,
  };
}

// A run of backslashes in the key. Codes for a backslash that the key itself holds count as part of
// the run, so that there is only one way to match them.
const KEY_RUN = /^\\(?:\\|u005[cC]|x5[cC])*/;

// Matches a run of backslashes in the key, which escaping can lengthen or write as codes.
function backslashPattern(run: string): string {
  const { escaped } = characterPattern("\\");
  const count = run.match(/\\|u005c|x5c/gi)?.length ?? 0;
  // Each step takes one backslash or the code after one, so a long run is read only once.
  return `(?:\\\\|(?<=\\\\|${escaped})${escaped}){${count},}`;
}

// In nested JSON the backslashes that escape a quote after the key join the run that ends the key.
// Returns how many of the run belong to the quote, given how many the key itself ends with. Each
// level of nesting doubles the key's own, and leaves one less than a power of two for the quote. At
// most one level fits any length.
function quoteEscapeLength(keyCount: number, runLength: number): number {
  for (let scale = 1; keyCount * scale <= runLength; scale *= 2) {
    const rest = runLength - keyCount * scale;
    if (rest < scale && Number.isInteger(Math.log2(rest + 1))) return rest;
  }
  return 0;
}

function trailingBackslashes(text: string): number {
  return /(?<!\\)\\*$/.exec(text)?.[0].length ?? 0;
}

// Matches the key as it is and escaped by JSON or by Node's inspect, however deeply nested. Each
// level of escaping only adds backslashes, so any extra ones are accepted.
function patternFor(key: string): RegExp {
  // Runs of backslashes, and every other UTF-16 unit by itself.
  const parts: string[] = [];
  for (let rest = key; rest !== ""; rest = rest.slice(parts.at(-1)?.length)) {
    parts.push(KEY_RUN.exec(rest)?.[0] ?? rest.charAt(0));
  }
  // A match that begins with backslashes begins at the first of them. This also keeps a long run
  // from being tried again at every position.
  const runStart = "(?<!\\\\)";
  const sources = parts.map((part, index) => {
    const start = index === 0 ? runStart : "";
    if (part.startsWith("\\")) {
      return start + backslashPattern(part);
    }
    const { literal, escaped } = characterPattern(part);
    // The run before this character already took its backslashes.
    if (parts[index - 1]?.startsWith("\\")) return `(?:${escaped}|${literal})`;
    // Backslashes before the key belong to it only if its first character is one that gets escaped.
    // At least one, because a second way to match a plain character doubles the work at each one.
    const prefixed = index > 0 || /["'`/]/.test(part) ? `${start}\\\\+${literal}|` : "";
    // The code comes first: "\u0075" is one character, not an escaped "u" and four digits.
    return `(?:${start}\\\\+${escaped}|${prefixed}${literal})`;
  });
  return new RegExp(sources.join(""), "g");
}

export function createRedactor(keys: Iterable<string> = []): Redactor {
  const patterns = new Map<string, RegExp>();

  const add = (key: string): void => {
    if (key !== "" && !patterns.has(key)) patterns.set(key, patternFor(key));
  };
  for (const key of keys) add(key);

  // Every match of every key, including matches that overlap, in order of their start.
  const findSpans = (text: string): { start: number; end: number }[] => {
    const spans = [];
    for (const [key, pattern] of patterns) {
      const keyCount = trailingBackslashes(key);
      pattern.lastIndex = 0;
      for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
        let end = pattern.lastIndex;
        const runLength = trailingBackslashes(match[0]);
        // A key that does not end with a backslash owns none of those that follow it.
        if (keyCount === 0) end -= runLength;
        else if (text[end] === '"') end -= quoteEscapeLength(keyCount, runLength);
        spans.push({ start: match.index, end });
        pattern.lastIndex = match.index + 1;
      }
    }
    return spans.sort((a, b) => a.start - b.start);
  };

  const redact = (text: string): string => {
    let result = "";
    // The end of the text that is already copied or hidden.
    let done = 0;
    for (const { start, end } of findSpans(text)) {
      // A span that overlaps the one before it extends the same replacement.
      if (start >= done) result += `${text.slice(done, start)}[redacted]`;
      done = Math.max(done, end);
    }
    return result + text.slice(done);
  };

  return { add, redact };
}
