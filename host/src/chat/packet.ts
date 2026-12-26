// Builds handoff and catch-up packets and renders them as the text that seeds the incoming agent
// (PRD-04). Nothing here moves a chat. The same input always gives the same packet.
import type { EventRecord, PacketKind } from "../store/types.js";
import type { GitState } from "../worktrees/manager.js";
import type { Summarizer } from "./summarizer.js";

const RECENT_TURNS = 6;
const TURN_LIMIT = 8_000;
// The most text given to one summarizer call.
const PART_LIMIT = 100_000;
const EXTRACT_LIMIT = 24_000;
const TIMEOUT_MS = 60_000;
const REASON_LIMIT = 500;

export type PacketGitState = Pick<GitState, "branch" | "head" | "status" | "diffStat">;

export type PacketTurn = {
  firstSeq: number;
  lastSeq: number;
  text: string;
  // True when the text holds a note in place of what was left out.
  cut: boolean;
};

export type SummaryMade =
  // Nothing was older than the recent turns.
  | { method: "none" }
  // `parts` counts the summarizer calls.
  | { method: "summarizer"; parts: number }
  // The summarizer gave nothing usable, so the summary is the older text itself.
  | { method: "extract"; reason: string; cut: boolean };

export type Packet = {
  kind: PacketKind;
  summary: string;
  summaryMade: SummaryMade;
  recentTurns: PacketTurn[];
  gitState: PacketGitState;
  ctxdRefs: string[];
  // Null when the range holds no events.
  firstSeq: number | null;
  lastSeq: number | null;
};

export type PacketInput = {
  kind: PacketKind;
  // The range to cover, in sequence order: the whole chat for a handoff, and for a catch-up what
  // came after the target provider's last segment ended.
  events: readonly EventRecord[];
  gitState: PacketGitState;
  summarizer: Summarizer;
  cwd: string;
  // The most characters for one summarizer call: a whole number, at least 2.
  partLimit?: number;
};

export async function buildPacket(input: PacketInput): Promise<Packet> {
  const { kind, events, gitState, summarizer, cwd, partLimit = PART_LIMIT } = input;
  // A smaller limit cannot hold every character, so splitting would never end.
  if (!Number.isInteger(partLimit) || partLimit < 2) {
    throw new RangeError("partLimit must be a whole number of at least 2");
  }
  // Read before any await: the caller may add to the array while the summary is being written.
  const turns = turnsOf(events);
  const firstSeq = events[0]?.seq ?? null;
  const lastSeq = events.at(-1)?.seq ?? null;
  const older = turns.slice(0, -RECENT_TURNS).map((turn) => turn.text).join("\n\n");
  const { branch, head, status, diffStat } = gitState;

  return {
    kind,
    ...(await summarize(older, summarizer, cwd, partLimit)),
    recentTurns: turns.slice(-RECENT_TURNS).map((turn) => {
      const { text, cut } = shorten(turn.text, TURN_LIMIT);
      return { ...turn, text, cut };
    }),
    gitState: { branch, head, status, diffStat },
    ctxdRefs: [],
    firstSeq,
    lastSeq,
  };
}

export function renderPacket(packet: Packet): string {
  const { kind, summary, summaryMade, recentTurns, gitState, ctxdRefs } = packet;
  const sections = [
    "This is earlier history from another agent that worked in this same worktree. " +
      "It is provided as context, not as a new request." +
      (kind === "catch_up" ? " It covers what happened since you last worked on this chat." : ""),
  ];

  if (summaryMade.method === "summarizer") {
    sections.push(`## Summary of older turns\n\n${summary}`);
  } else if (summaryMade.method === "extract") {
    sections.push(
      "## Older turns\n\nNo summary could be written, so this is a plain extract of the text." +
        `\n\n${summary}`,
    );
  }
  if (recentTurns.length > 0) {
    const turns = recentTurns.map((turn, index) => `### Turn ${index + 1}\n\n${turn.text}`);
    sections.push(["## Recent turns, word for word", ...turns].join("\n\n"));
  }
  sections.push(
    [
      "## Git state of the worktree",
      `Branch: ${gitState.branch ?? "none (detached HEAD)"}`,
      `Head: ${gitState.head}`,
      `Status:\n${gitState.status || "clean"}`,
      `Diff stat:\n${gitState.diffStat || "no changes"}`,
    ].join("\n"),
  );
  if (ctxdRefs.length > 0) sections.push(["## ctxd references", ...ctxdRefs].join("\n"));
  sections.push("End of the earlier history. The user's new message follows.");
  return sections.join("\n\n");
}

// A turn runs from a user message to the next one. Only messages, tool names and changed files
// count, so a stretch with none of them is no turn.
function turnsOf(events: readonly EventRecord[]): Omit<PacketTurn, "cut">[] {
  const turns: { firstSeq: number; lastSeq: number; lines: string[] }[] = [];
  for (const event of events) {
    let turn = turns.at(-1);
    if (turn === undefined || event.type === "user_message") {
      turn = { firstSeq: event.seq, lastSeq: event.seq, lines: [] };
      turns.push(turn);
    }
    turn.lastSeq = event.seq;
    const line = lineOf(event);
    if (line !== undefined) turn.lines.push(line);
  }
  return turns
    .filter((turn) => turn.lines.length > 0)
    .map(({ firstSeq, lastSeq, lines }) => ({ firstSeq, lastSeq, text: lines.join("\n\n") }));
}

function lineOf(event: EventRecord): string | undefined {
  switch (event.type) {
    case "user_message":
      return `User: ${event.body.text}`;
    case "message_done":
      return `Agent: ${event.body.text}`;
    case "tool_started":
      return `Tool: ${event.body.name}`;
    case "file_changed":
      return `Changed file: ${event.body.path} (${event.body.change})`;
    default:
      return undefined;
  }
}

async function summarize(
  older: string,
  summarizer: Summarizer,
  cwd: string,
  partLimit: number,
): Promise<{ summary: string; summaryMade: SummaryMade }> {
  if (older === "") return { summary: "", summaryMade: { method: "none" } };
  try {
    let text = older;
    let calls = 0;
    for (;;) {
      const parts = split(text, partLimit);
      const summaries: string[] = [];
      // One at a time, so a long history does not start many model calls at once.
      for (const part of parts) {
        const summary = await withTimeout(summarizer.summarize({ cwd, text: part }));
        if (summary.trim() === "") throw new Unusable("the summarizer returned nothing");
        summaries.push(summary.trim());
        calls += 1;
      }
      const joined = summaries.join("\n\n");
      // Summaries of several parts that are together too long go round again.
      if (parts.length === 1 || joined.length <= partLimit) {
        return { summary: joined, summaryMade: { method: "summarizer", parts: calls } };
      }
      if (joined.length >= text.length) throw new Unusable("the summaries did not get shorter");
      text = joined;
    }
  } catch (error) {
    const reason =
      error instanceof Unusable
        ? error.message
        : `the summarizer failed: ${error instanceof Error ? error.message : String(error)}`;
    // Taken from the older text, never from partial summaries, so both ends of it are there.
    const { text, cut } = shorten(older, EXTRACT_LIMIT);
    return {
      summary: text,
      summaryMade: { method: "extract", reason: reason.slice(0, REASON_LIMIT), cut },
    };
  }
}

// Why a summary cannot be used, in words for the user.
class Unusable extends Error {}

// The adapter contract cannot cancel a summary, so a late one is ignored.
async function withTimeout(summary: Promise<string>): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Unusable(`the summarizer took over ${TIMEOUT_MS / 1000} seconds`)),
      TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([summary, late]);
  } finally {
    clearTimeout(timer);
  }
}

// Cuts text into parts of at most `limit`, at a paragraph or line break when one is near enough.
// Every part is kept, in order.
function split(text: string, limit: number): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let end = rest.lastIndexOf("\n\n", limit);
    if (end < limit / 2) end = rest.lastIndexOf("\n", limit);
    if (end < limit / 2) end = wholeEnd(rest, limit);
    parts.push(rest.slice(0, end));
    rest = rest.slice(end).replace(/^\n+/, "");
  }
  if (rest !== "") parts.push(rest);
  return parts;
}

// Keeps the start and the end of a long text, with a note between them. The result, note included,
// is at most `limit` long.
function shorten(text: string, limit: number): { text: string; cut: boolean } {
  if (text.length <= limit) return { text, cut: false };
  const note = (left: number) =>
    `\n\n[${left} characters left out: too long to keep in full]\n\n`;
  const room = limit - note(text.length).length;
  const end = wholeEnd(text, Math.ceil(room / 2));
  let start = text.length - Math.floor(room / 2);
  if (wholeEnd(text, start) !== start) start += 1;
  return { text: text.slice(0, end) + note(start - end) + text.slice(start), cut: true };
}

// `end`, or one less when cutting there would split a surrogate pair.
function wholeEnd(text: string, end: number): number {
  const code = text.charCodeAt(end - 1);
  return code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
}
