// Asks when to move a chat whose turn is under way (PRD-04).
import type { Provider, WhenRunning } from "@tandem/host/protocol";
import { useEffect, useRef } from "react";
import { PROVIDER_NAMES } from "./ChatView";

type Props = {
  provider: Provider;
  onChoose(whenRunning: WhenRunning): void;
  // Closes the prompt and changes nothing.
  onClose(): void;
};

export function MoveChoice({ provider, onChoose, onClose }: Props) {
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => first.current?.focus(), [provider]);

  return (
    <div
      className="block move-choice"
      role="group"
      aria-label="When to move"
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
      }}
    >
      <p>A turn is under way. When should this chat move to {PROVIDER_NAMES[provider]}?</p>
      <div className="actions">
        <button ref={first} type="button" onClick={() => onChoose("after_turn")}>
          After this turn
        </button>
        <button type="button" onClick={() => onChoose("stop_now")}>
          Stop and move
        </button>
      </div>
    </div>
  );
}
