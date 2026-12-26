// The Claude and Codex toggle in the composer (PRD-03, toggle behavior).
import type { Chat, Provider, WhenRunning } from "@tandem/host/protocol";
import { useEffect, useId, useRef, useState } from "react";
import { HostCallError, type HostClient } from "../host/client";
import { PROVIDER_NAMES } from "./ChatView";
import { MoveChoice } from "./MoveChoice";
import { togglePosition } from "./toggle-position";

const PROVIDERS: readonly Provider[] = ["claude", "codex"];

type ToggleProps = { position: Provider; onPick(provider: Provider): void };

export function ProviderToggle({ position, onPick }: ToggleProps) {
  const name = useId();
  return (
    <div className="provider-toggle" role="radiogroup" aria-label="Provider for the next message">
      {PROVIDERS.map((provider) => (
        <label key={provider}>
          <input
            type="radio"
            name={name}
            value={provider}
            checked={position === provider}
            onChange={() => onPick(provider)}
            // Enter on a radio button would otherwise send the message.
            onKeyDown={(event) => {
              if (event.key === "Enter") event.preventDefault();
            }}
          />
          {/* Not the bare name, which the chat list's filter already uses. */}
          Use {PROVIDER_NAMES[provider]}
        </label>
      ))}
    </div>
  );
}

type ChatToggleProps = { client: HostClient; chat: Chat };

// The toggle of an open chat. A flip stages or cancels a move, and the position follows only what
// the host says. Give it the chat's id as its key, so that leaving the chat drops the prompt.
export function ChatProviderToggle({ client, chat }: ChatToggleProps) {
  // The provider asked about while the user chooses when to move.
  const [asking, setAsking] = useState<Provider>();
  const [failure, setFailure] = useState<string>();
  const live = chat.status === "running" || chat.status === "awaiting_approval";
  const [wasLive, setWasLive] = useState(live);
  if (live !== wasLive) {
    setWasLive(live);
    // The turn is over, so there is nothing left to choose.
    if (!live) setAsking(undefined);
  }
  // How many turns have been seen to end, for an answer that arrives after its turn.
  const ended = useRef(0);
  useEffect(() => {
    if (!live) return;
    return () => {
      ended.current += 1;
    };
  }, [live]);
  // One request at a time, as the position does not move until the host answers.
  const busy = useRef(false);
  const container = useRef<HTMLDivElement>(null);
  const position = togglePosition({ chat });
  const staged = chat.stagedProvider;

  const focus = (provider: Provider) =>
    container.current?.querySelector<HTMLInputElement>(`input[value="${provider}"]`)?.focus();

  async function move(provider: Provider, whenRunning?: WhenRunning): Promise<void> {
    if (busy.current) return;
    busy.current = true;
    setFailure(undefined);
    const before = ended.current;
    try {
      const chatId = chat.id;
      if (provider === chat.currentProvider) await client["chats.cancelMove"]({ chatId });
      else {
        await client["chats.stageMove"]({
          chatId,
          provider,
          ...(whenRunning ? { whenRunning } : {}),
        });
      }
    } catch (error) {
      const choose =
        !whenRunning && error instanceof HostCallError && error.reason === "choice_required";
      if (!choose) {
        setFailure(`Not moved: ${error instanceof Error ? error.message : String(error)}`);
      } else if (ended.current === before) {
        setAsking(provider);
      }
    }
    busy.current = false;
  }

  function pick(provider: Provider): void {
    if (provider === position) return;
    // Taking a move back needs no choice.
    if (live && provider !== chat.currentProvider) {
      setFailure(undefined);
      setAsking(provider);
    } else {
      setAsking(undefined);
      void move(provider);
    }
  }

  return (
    <div ref={container}>
      <ProviderToggle position={position} onPick={pick} />
      {staged !== null && staged !== chat.currentProvider ? (
        <p className="chip" role="status">
          Next message goes to {PROVIDER_NAMES[staged]}
        </p>
      ) : null}
      {asking === undefined ? null : (
        <MoveChoice
          provider={asking}
          onChoose={(whenRunning) => {
            setAsking(undefined);
            focus(asking);
            void move(asking, whenRunning);
          }}
          onClose={() => {
            setAsking(undefined);
            focus(position);
          }}
        />
      )}
      {failure === undefined ? null : (
        <p className="problem" role="alert">
          {failure}
        </p>
      )}
    </div>
  );
}
