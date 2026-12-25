// Hides provider keys in text (TDM-SEC-001).
export type Redactor = {
  // Hides this key from now on. There is no way to forget one, so a key that was replaced or
  // removed stays hidden for the rest of the run.
  add(key: string): void;
  redact(text: string): string;
};

// The key as it is, inside a JSON string, and inside JSON that is itself in a JSON string.
function formsOf(key: string): string[] {
  const escape = (text: string) => JSON.stringify(text).slice(1, -1);
  return [key, escape(key), escape(escape(key))];
}

export function createRedactor(keys: Iterable<string> = []): Redactor {
  const forms = new Set<string>();
  let pattern: RegExp | undefined;

  const add = (key: string): void => {
    if (key === "") return;
    for (const form of formsOf(key)) forms.add(form);
    // Longest first, so a key that starts with another key is hidden whole.
    const sources = [...forms]
      .sort((a, b) => b.length - a.length)
      .map((form) => form.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"));
    pattern = new RegExp(sources.join("|"), "g");
  };
  for (const key of keys) add(key);

  return {
    add,
    redact: (text) => (pattern ? text.replace(pattern, "[redacted]") : text),
  };
}
