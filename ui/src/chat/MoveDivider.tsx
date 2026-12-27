// The line that marks a provider move, and the way to the packet behind it (PRD-04).
import type { Provider } from "@tandem/host/protocol";
import { useRef, useState } from "react";
import type { HostClient } from "../host/client";
import { PROVIDER_NAMES } from "./ChatView";
import { PacketPanel } from "./PacketPanel";

type Props = {
  client: HostClient;
  chatId: string;
  // The segment the move started, which its packet seeded.
  toSegmentId: string;
  to: Provider;
  // Milliseconds since the Unix epoch.
  time: number;
};

export function MoveDivider({ client, chatId, toSegmentId, to, time }: Props) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const at = new Date(time).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

  function close(): void {
    setOpen(false);
    button.current?.focus();
  }

  return (
    <div
      className="move-divider"
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) close();
      }}
    >
      {/* Every move is the user's own for now. */}
      <p className="quiet divider">
        Moved to {PROVIDER_NAMES[to]} by you, {at}
      </p>
      <div className="divider">
        <button
          ref={button}
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((now) => !now)}
        >
          View handoff
        </button>
      </div>
      {open ? (
        <PacketPanel client={client} chatId={chatId} toSegmentId={toSegmentId} onClose={close} />
      ) : null}
    </div>
  );
}
