// The provider of a chat, and what that provider is doing (parent PRD section 5.1).
import type { ChatStatus, Provider } from "@tandem/host/protocol";
import { PROVIDER_NAMES } from "../chat/ChatView";

// Told apart by shape and by text, not by color alone.
const MARKS: Partial<Record<ChatStatus, { kind: string; symbol: string; text: string }>> = {
  running: { kind: "running", symbol: "●", text: "running" },
  moving: { kind: "running", symbol: "●", text: "moving" },
  awaiting_approval: { kind: "waiting", symbol: "!", text: "waiting for approval" },
};

export function ProviderBadge({ provider, status }: { provider: Provider; status: ChatStatus }) {
  const mark = MARKS[status];
  return (
    <span className="badge">
      {PROVIDER_NAMES[provider]}
      {mark ? (
        <>
          <span className={`mark ${mark.kind}`} aria-hidden="true" title={mark.text}>
            {mark.symbol}
          </span>
          <span className="visually-hidden">, {mark.text}</span>
        </>
      ) : null}
    </span>
  );
}
