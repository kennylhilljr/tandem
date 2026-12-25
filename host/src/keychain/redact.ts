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

// Matches the key as it is and escaped by JSON or by Node's inspect, however deeply nested. Each
// level of escaping only adds backslashes, so any extra ones are accepted.
function patternFor(key: string): RegExp {
  let source = "";
  let previous = "";
  // Runs of backslashes, and every other UTF-16 unit by itself.
  for (const part of key.match(/\\+|[^\\]/g) ?? []) {
    if (part.startsWith("\\")) {
      source += `\\\\{${part.length},}`;
    } else {
      const { literal, escaped } = characterPattern(part);
      // The run before this character already took its backslashes. At the start of the key there
      // is nothing to hide in them.
      const optional = previous === "" || previous.startsWith("\\") ? "" : "\\\\*";
      const required = previous.startsWith("\\") ? "" : "\\\\+";
      source += `(?:${optional}${literal}|${required}${escaped})`;
    }
    previous = part;
  }
  return new RegExp(source, "g");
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
    for (const pattern of patterns.values()) {
      pattern.lastIndex = 0;
      for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
        spans.push({ start: match.index, end: pattern.lastIndex });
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
