// The Claude and Codex toggle in the composer (PRD-03, toggle behavior).
import type { Chat, ChatStatus, Provider, WhenRunning } from "@tandem/host/protocol";
import { useEffect, useId, useRef, useState } from "react";
import { HostCallError, type HostClient } from "../host/client";
import { PROVIDER_NAMES } from "./ChatView";
import { MoveChoice } from "./MoveChoice";
import { togglePosition } from "./toggle-position";

const PROVIDERS: readonly Provider[] = ["claude", "codex"];

const isLive = (status: ChatStatus) => status === "running" || status === "awaiting_approval";

type ToggleProps = {
  position: Provider;
  disabled?: boolean;
  onPick(provider: Provider): void;
};

export function ProviderToggle({ position, disabled = false, onPick }: ToggleProps) {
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
            disabled={disabled}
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
  // The provider asked about while the user chooses when to move, and the chat as it then was.
  const [asking, setAsking] = useState<{ provider: Provider; seen: Chat }>();
  const [failure, setFailure] = useState<string>();
  const live = isLive(chat.status);
  // Any later word from the host that no turn is under way leaves nothing to choose. This holds
  // even if the window never saw that turn run.
  if (asking && asking.seen !== chat && !live) setAsking(undefined);
  // Count every later update that says no turn is under way. The window might not have received
  // the matching live update, and one render can cover this update plus the start of another turn.
  const nonLiveUpdates = useRef(0);
  useEffect(
    () =>
      client.subscribe((push) => {
        if (push.type !== "chat_changed" || push.chat.id !== chat.id) return;
        const now = isLive(push.chat.status);
        if (!now) {
          nonLiveUpdates.current += 1;
          setAsking(undefined);
        }
      }),
    [client, chat.id],
  );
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
    const before = nonLiveUpdates.current;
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
      } else if (nonLiveUpdates.current === before) {
        // The chat as it was when asked, so an end of turn that beat this answer closes it too.
        setAsking({ provider, seen: chat });
      }
    }
    busy.current = false;
  }

  function pick(provider: Provider): void {
    if (provider === position) return;
    // Taking a move back needs no choice.
    if (live && provider !== chat.currentProvider) {
      setFailure(undefined);
      setAsking({ provider, seen: chat });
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
          provider={asking.provider}
          onChoose={(whenRunning) => {
            setAsking(undefined);
            focus(asking.provider);
            void move(asking.provider, whenRunning);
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
