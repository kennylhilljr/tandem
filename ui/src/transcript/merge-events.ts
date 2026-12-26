// Joins the events a chat loads with the ones the host pushes, by sequence number.
import type { ChatEvent, Segment } from "@tandem/host/protocol";
import type { HostClient } from "../host/client";

export type Merged = {
  // In sequence order, one for each number.
  events: ChatEvent[];
  // How many events run from number 1 without a break.
  unbroken: number;
};

export function mergeEvents(
  known: readonly ChatEvent[],
  incoming: readonly ChatEvent[],
): Merged {
  const bySeq = new Map(known.map((event) => [event.seq, event]));
  for (const event of incoming) {
    if (!bySeq.has(event.seq)) bySeq.set(event.seq, event);
  }
  const events = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  let unbroken = 0;
  while (events[unbroken]?.seq === unbroken + 1) unbroken += 1;
  return { events, unbroken };
}

export type ChatSnapshot = { events: ChatEvent[]; segments: Segment[] };

export type ChatSource = Pick<HostClient, "chats.get" | "subscribe" | "onStatus">;

// Loads a chat and keeps it current. `onChange` gets the events up to the first missing number.
// Returns the function that stops following.
export function followChat(
  source: ChatSource,
  chatId: string,
  onChange: (snapshot: ChatSnapshot) => void,
  onError: (error: unknown) => void,
): () => void {
  let merged: Merged = { events: [], unbroken: 0 };
  let segments: Segment[] = [];
  // Segments a reload has already been asked for, so that one the host does not list cannot loop.
  const asked = new Set<string>();
  let loading = false;
  let again = false;
  let closed = false;

  const gap = () => merged.unbroken < merged.events.length;
  const emit = () => onChange({ events: merged.events.slice(0, merged.unbroken), segments });

  // True once for each segment that is not loaded, because its provider is not known yet.
  function newSegment(): boolean {
    let found = false;
    for (const { segmentId } of merged.events) {
      if (asked.has(segmentId) || segments.some(({ id }) => id === segmentId)) continue;
      asked.add(segmentId);
      found = true;
    }
    return found;
  }

  async function load(): Promise<void> {
    if (loading) {
      again = true;
      return;
    }
    loading = true;
    do {
      again = false;
      const before = merged.unbroken;
      const hadGap = gap();
      // A gap that pushes opened after this request was made may be missing from its answer.
      const newGap = () => !hadGap && gap();
      try {
        const detail = await source["chats.get"]({ chatId });
        if (closed) return;
        const missed = newGap();
        segments = detail.segments;
        merged = mergeEvents(merged.events, detail.events);
        emit();
        if (newSegment()) again = true;
        if (gap()) {
          // Otherwise another load can help only while each one gets further.
          if (missed || merged.unbroken > before) again = true;
          else if (!again) onError(new Error("Part of this chat could not be loaded."));
        }
      } catch (error) {
        if (closed) return;
        if (newGap()) again = true;
        onError(error);
      }
    } while (again && !closed);
    loading = false;
  }

  // Subscribed before loading, so nothing pushed during the load is lost.
  const unsubscribe = source.subscribe((push) => {
    if (push.type !== "event_added" || push.event.chatId !== chatId) return;
    const before = merged.unbroken;
    merged = mergeEvents(merged.events, [push.event]);
    if (merged.unbroken > before) emit();
    // A load in progress checks for both of these when it ends.
    if (!loading && (newSegment() || gap())) void load();
  });
  const unwatch = source.onStatus((status) => {
    if (status === "ready") void load();
  });
  void load();

  return () => {
    closed = true;
    unsubscribe();
    unwatch();
  };
}
