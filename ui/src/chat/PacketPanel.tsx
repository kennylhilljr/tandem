// The stored packet that seeded a segment (TDM-MOVE-002). Everything in it is shown as plain text.
import type { HandoffPacket, PacketKind } from "@tandem/host/protocol";
import { useEffect, useRef, useState } from "react";
import type { HostClient } from "../host/client";

type Props = {
  client: HostClient;
  chatId: string;
  toSegmentId: string;
  onClose(): void;
};

// What the panel shows of a packet. The protocol leaves its content untyped.
type Content = {
  summary: string;
  summaryMade: { method: "none" | "summarizer" | "extract"; reason?: string };
  recentTurns: { firstSeq: number; text: string }[];
  gitState: { branch: string | null; head: string; status: string; diffStat: string };
  firstSeq: number | null;
  lastSeq: number | null;
};

type Loaded =
  | { state: "loading" }
  | { state: "failed"; message: string }
  | { state: "loaded"; packet: HandoffPacket | null };

const TITLES: Record<PacketKind, string> = {
  handoff: "Handoff packet",
  catch_up: "Catch-up packet",
};

export function PacketPanel({ client, chatId, toSegmentId, onClose }: Props) {
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  const panel = useRef<HTMLElement>(null);

  // Focus is taken so that Escape works, and again after Try again removes its own button.
  useEffect(() => panel.current?.focus(), [attempt]);

  useEffect(() => {
    let current = true;
    setLoaded({ state: "loading" });
    client["packets.get"]({ chatId, toSegmentId }).then(
      (packet) => {
        if (current) setLoaded({ state: "loaded", packet });
      },
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        if (current) setLoaded({ state: "failed", message });
      },
    );
    return () => {
      current = false;
    };
  }, [client, chatId, toSegmentId, attempt]);

  const packet = loaded.state === "loaded" ? loaded.packet : null;
  const title = TITLES[packet?.kind ?? "handoff"];

  return (
    <section className="block packet" aria-label={title} tabIndex={-1} ref={panel}>
      <h3>{title}</h3>
      {loaded.state === "loading" ? (
        <p className="quiet">Loading packet...</p>
      ) : loaded.state === "failed" ? (
        <div className="problem" role="alert">
          <p>The packet could not be loaded: {loaded.message}</p>
          <button type="button" onClick={() => setAttempt((count) => count + 1)}>
            Try again
          </button>
        </div>
      ) : packet === null ? (
        <p>No packet was stored for this move.</p>
      ) : isContent(packet.packet) ? (
        <PacketContent content={packet.packet} />
      ) : (
        <p className="problem" role="alert">
          The stored packet cannot be read.
        </p>
      )}
      <button type="button" onClick={onClose}>
        Close
      </button>
    </section>
  );
}

function PacketContent({ content }: { content: Content }) {
  const { summary, summaryMade, recentTurns, gitState, firstSeq, lastSeq } = content;
  return (
    <>
      <p className="quiet">
        {firstSeq === null || lastSeq === null
          ? "Covers no events."
          : `Events ${firstSeq} to ${lastSeq}`}
      </p>
      <h4>Summary</h4>
      {summaryMade.method === "none" ? (
        <p>There were no older turns to summarize.</p>
      ) : (
        <>
          {summaryMade.method === "extract" ? (
            <p className="problem text">
              The summarizer failed, so this is a plain extract of the older turns.
              {summaryMade.reason ? ` Reason: ${summaryMade.reason}` : null}
            </p>
          ) : null}
          <div className="text">{summary}</div>
        </>
      )}
      <h4>Recent turns</h4>
      {recentTurns.length === 0 ? <p>None.</p> : null}
      {recentTurns.map((turn) => (
        <pre key={turn.firstSeq}>{turn.text}</pre>
      ))}
      <h4>Git state</h4>
      <p className="text">Branch: {gitState.branch ?? "none (detached HEAD)"}</p>
      <p className="text">Head: {gitState.head}</p>
      <p>Status:</p>
      <pre>{gitState.status || "clean"}</pre>
      <p>Diff stat:</p>
      <pre>{gitState.diffStat || "no changes"}</pre>
    </>
  );
}

// A packet is stored as JSON, so its shape is checked before it is used.
function isContent(value: unknown): value is Content {
  const isObject = (item: unknown): item is Record<string, unknown> =>
    typeof item === "object" && item !== null;
  const isSeq = (item: unknown) => item === null || typeof item === "number";
  if (!isObject(value)) return false;
  const { summary, summaryMade, recentTurns, gitState, firstSeq, lastSeq } = value;
  return (
    typeof summary === "string" &&
    isObject(summaryMade) &&
    typeof summaryMade.method === "string" &&
    Array.isArray(recentTurns) &&
    recentTurns.every((turn) => isObject(turn) && typeof turn.text === "string") &&
    isObject(gitState) &&
    (gitState.branch === null || typeof gitState.branch === "string") &&
    ["head", "status", "diffStat"].every((name) => typeof gitState[name] === "string") &&
    isSeq(firstSeq) &&
    isSeq(lastSeq)
  );
}
