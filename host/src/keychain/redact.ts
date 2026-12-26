// Hides provider keys in text (TDM-SEC-001).
export type Redactor = {
  // Hides this key from now on. There is no way to forget one, so a key that was replaced or
  // removed stays hidden for the rest of the run.
  add(key: string): void;
  redact(text: string): string;
};

// Where a code for the character ends, such as u0041 or x41, if one starts here.
function codeEnd(text: string, at: number, char: string): number | undefined {
  const hex = char.charCodeAt(0).toString(16);
  for (const [letter, width] of [["u", 4], ["x", 2]] as const) {
    const end = at + 1 + width;
    if (text[at] === letter && text.slice(at + 1, end).toLowerCase() === hex.padStart(width, "0")) {
      return end;
    }
  }
  return undefined;
}

const CODE_BEFORE = /\\(?:u005c|x5c)$/i;

const decodeBackslashes = (run: string) => run.replace(/\\(?:\\|u005c|x5c)/gi, "\\");

// Whether this run of backslashes, plain or as codes, can stand for this many of the key and still
// leave one to escape the next character. Decodes it one level at a time, because a pair of
// backslashes is one character and not an escape.
function leavesEscape(run: string, keyCount: number): boolean {
  let rest = run;
  while (rest !== "" && trailingBackslashes(rest) % 2 === 0) rest = decodeBackslashes(rest);
  // The last backslash is the one that escapes.
  return decodeBackslashes(rest.slice(0, -1)).split("\\").length - 1 >= keyCount;
}

// One key looked for in one text, with what is already known about it.
type Search = {
  key: string;
  text: string;
  // Where each place led, or undefined for nowhere, so that none is tried twice.
  ends: Map<number, number | undefined>;
  // Where the first characters of the key can end in the text, by how many they are.
  prefixEnds: Map<number, Set<number>>;
};

// Whether a match can begin here. One that begins with backslashes begins at the first of them. This
// also keeps a long run from being tried again at every position.
function canStart(key: string, text: string, start: number): boolean {
  return text[start] === "\\" ? text[start - 1] !== "\\" : text[start] === key[0];
}

function findPrefixEnds(search: Search, length: number): Set<number> {
  const known = search.prefixEnds.get(length);
  if (known) return known;
  const { key, text } = search;
  const reached = Array.from({ length: length + 1 }, () => new Set<number>());
  for (let start = 0; start < text.length; start += 1) {
    if (canStart(key, text, start)) reached[0]?.add(start);
  }
  for (const [index, places] of reached.slice(0, length).entries()) {
    // This also visits the ones added on the way.
    for (const at of places) {
      for (const next of nextPlaces(search, { index, at })) reached[next.index]?.add(next.at);
    }
    places.clear();
  }
  const ends = reached[length] ?? new Set();
  search.prefixEnds.set(length, ends);
  return ends;
}

// Whether the character at this index of the key can be escaped here, when the key has backslashes
// just before it. The run in the text can begin before the key's own backslashes do, so this tries
// each place where those can begin.
function canEscapeAfterRun(search: Search, index: number, end: number): boolean {
  const { key, text } = search;
  const keyCount = trailingBackslashes(key, 0, index);
  if (keyCount === 0) return false;
  const length = index - keyCount;
  // Inside the run, the part of the key before its backslashes can only end with the "c" of a code.
  const canEndInside = /c/i.test(key.charAt(length - 1));
  for (let start = end; ; ) {
    let previous = start;
    if (text[start - 1] === "\\") previous -= 1;
    else previous -= CODE_BEFORE.exec(text.slice(Math.max(0, start - 6), start))?.[0].length ?? 0;
    const canBegin =
      length === 0 ||
      (canEndInside ? findPrefixEnds(search, length).has(start) : previous === start);
    if (canBegin && leavesEscape(text.slice(start, end), keyCount)) return true;
    if (previous === start) return false;
    start = previous;
  }
}

// Where one character can end, as it is or escaped, preferred end first.
function charEnds(search: Search, { index, at: start }: Place): number[] {
  const { key, text } = search;
  const char = key.charAt(index);
  let at = start;
  while (text[at] === "\\") at += 1;
  const ends: number[] = [];
  // The code comes first: "\u0075" is one character, not an escaped "u" and four digits.
  const code = codeEnd(text, at, char);
  if (code !== undefined) ends.push(code);
  // The short escapes, such as \n.
  const json = JSON.stringify(char).slice(1, -1);
  if (/^\\[a-z]$/.test(json) && text[at] === json[1]) ends.push(at + 1);
  // Both need a backslash. A run before this character already took its own, so ask if one is left.
  if (ends.length > 0 && at === start && !canEscapeAfterRun(search, index, at)) ends.length = 0;
  // Backslashes before the key belong to it only if its first character is one that gets escaped.
  const mayFollow = at === start || index > 0 || /["'`/]/.test(char);
  if (text[at] === char && mayFollow) ends.push(at + 1);
  return ends;
}

// How many characters of the key are matched, and how far into the text that reached.
type Place = { index: number; at: number };

// The places that can follow this one, preferred place first. Escaping can lengthen a run of
// backslashes or write some as codes. Each one in the key still needs at least one in the text, also
// when it is a code.
function nextPlaces(search: Search, place: Place): Place[] {
  const { key, text } = search;
  const { index, at } = place;
  if (text[at] === "\\" && (key[index - 1] === "\\" || key[index] === "\\")) {
    let next = index;
    let end = at;
    for (; text[end] === "\\"; end += 1) if (key[next] === "\\") next += 1;
    const places = [{ index: next, at: end }];
    // The last backslash can start a code for a backslash.
    const code = codeEnd(text, end, "\\");
    if (code !== undefined) places.unshift({ index: next, at: code });
    return places;
  }
  if (index === key.length || key[index] === "\\") return [];
  return charEnds(search, place).map((end) => ({ index: index + 1, at: end }));
}

// Keeps the memory for a huge text small.
const MAX_REMEMBERED = 1_000_000;

// Finds where the key ends if it starts here, as it is or escaped by JSON or by Node's inspect,
// however deeply nested. Each level of escaping only adds backslashes, so extra ones are accepted.
function matchEnd(search: Search, start: number): number | undefined {
  const { key, ends } = search;
  type Step = { place: Place; id: number; from?: Step };
  const stepTo = (place: Place, from?: Step): Step => ({
    place,
    id: place.at * (key.length + 1) + place.index,
    ...(from && { from }),
  });
  const open = [stepTo({ index: 0, at: start })];
  for (let step = open.pop(); step; step = open.pop()) {
    let end = ends.get(step.id);
    if (end === undefined) {
      if (ends.has(step.id)) continue;
      const next = nextPlaces(search, step.place);
      if (next.length > 0 || step.place.index < key.length) {
        // Only a choice, or a run that many starts share, can be reached again in many ways.
        if (next.length > 1 || key[step.place.index - 1] === "\\") {
          // Forgetting costs time, never a match.
          if (ends.size >= MAX_REMEMBERED) ends.clear();
          ends.set(step.id, undefined);
        }
        // The last one added is tried first.
        for (const place of next.reverse()) open.push(stepTo(place, step));
        continue;
      }
      end = step.place.at;
    }
    for (let done: Step | undefined = step; done; done = done.from) {
      if (ends.has(done.id)) ends.set(done.id, end);
    }
    return end;
  }
  return undefined;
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

function trailingBackslashes(text: string, start = 0, end = text.length): number {
  let first = end;
  while (first > start && text[first - 1] === "\\") first -= 1;
  return end - first;
}

type Span = { start: number; end: number };

// Every match of the key, including matches that overlap.
function findKey(key: string, text: string): Span[] {
  const spans: Span[] = [];
  const keyCount = trailingBackslashes(key);
  const search: Search = { key, text, ends: new Map(), prefixEnds: new Map() };
  for (let start = 0; start < text.length; start += 1) {
    if (!canStart(key, text, start)) continue;
    let end = matchEnd(search, start);
    if (end === undefined) continue;
    if (keyCount > 0 && text[end] === '"') {
      end -= quoteEscapeLength(keyCount, trailingBackslashes(text, start, end));
    }
    spans.push({ start, end });
  }
  return spans;
}

export function createRedactor(keys: Iterable<string> = []): Redactor {
  const known = new Set<string>();

  const add = (key: string): void => {
    if (key !== "") known.add(key);
  };
  for (const key of keys) add(key);

  // Every match of every key, in order of their start.
  const findSpans = (text: string): Span[] =>
    [...known]
      .flatMap((key) => findKey(key, text))
      .sort((a, b) => a.start - b.start);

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
