// The open chat: header, transcript and composer (parent PRD section 5).
import type { Chat, ChatStatus, PendingApproval, Provider } from "@tandem/host/protocol";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { HostClient } from "../host/client";
import { buildTranscript } from "../transcript/build-transcript";
import { followChat, type ChatSnapshot } from "../transcript/merge-events";
import { Composer } from "./Composer";
import { TranscriptItem } from "./TranscriptItem";

export const PROVIDER_NAMES: Record<Provider, string> = { claude: "Claude", codex: "Codex" };

// Statuses in which a turn is under way. A move is not one: its turn has yet to start.
const LIVE: readonly ChatStatus[] = ["running", "awaiting_approval"];
// How close to the end still counts as reading the end, in pixels.
const NEAR_BOTTOM = 32;

type Props = { client: HostClient; chat: Chat; toggle?: ReactNode };

export function ChatView({ client, chat: opened, toggle }: Props) {
  const chatId = opened.id;
  const [chat, setChat] = useState(opened);
  const [snapshot, setSnapshot] = useState<ChatSnapshot>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let closed = false;
    const unsubscribe = client.subscribe((push) => {
      if (push.type === "chat_changed" && push.chat.id === chatId) setChat(push.chat);
    });
    const unfollow = followChat(
      {
        // The chat's status is taken from each load, as a restarted host may push none.
        "chats.get": async (params) => {
          const detail = await client["chats.get"](params);
          if (!closed) setChat(detail.chat);
          return detail;
        },
        subscribe: (listener) => client.subscribe(listener),
        onStatus: (listener) => client.onStatus(listener),
      },
      chatId,
      (next) => {
        setSnapshot(next);
        setLoadFailed(false);
      },
      () => setLoadFailed(true),
    );
    return () => {
      closed = true;
      unsubscribe();
      unfollow();
    };
  }, [client, chatId, attempt]);

  const live = LIVE.includes(chat.status);
  const moving = chat.status === "moving";
  const items = buildTranscript(snapshot?.events ?? [], snapshot?.segments);

  // A request is answered with the host's own id for it, which its event does not carry.
  const openKeys = live
    ? items
        .filter((item) => item.kind === "approval" && item.answer === null)
        .map((item) => item.key)
        .join()
    : "";
  const [pending, setPending] = useState<{ keys: string; list: PendingApproval[] }>();
  const [pendingFailed, setPendingFailed] = useState(false);
  const [pendingAttempt, setPendingAttempt] = useState(0);
  // `chat` changes with each push, and the host sends one when a request can be answered.
  useEffect(() => {
    if (openKeys === "") return;
    let current = true;
    client["approvals.pending"]({ chatId }).then(
      (list) => {
        if (!current) return;
        setPending({ keys: openKeys, list });
        setPendingFailed(false);
      },
      () => {
        if (current) setPendingFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [client, chatId, chat, openKeys, pendingAttempt]);

  const transcript = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  useLayoutEffect(() => {
    const element = transcript.current;
    if (element && atBottom.current) element.scrollTop = element.scrollHeight;
  });

  return (
    <section className="chat" aria-label="Chat">
      <header className="chat-header">
        <h2>{chat.title || "New chat"}</h2>
        <span className="badge">{PROVIDER_NAMES[chat.currentProvider]}</span>
      </header>
      <div
        className="transcript"
        role="log"
        aria-label="Transcript"
        tabIndex={0}
        ref={transcript}
        onScroll={({ currentTarget: { scrollHeight, scrollTop, clientHeight } }) => {
          atBottom.current = scrollHeight - scrollTop - clientHeight <= NEAR_BOTTOM;
        }}
      >
        {snapshot === undefined && !loadFailed ? <p className="quiet">Loading chat...</p> : null}
        {items.map((item) => (
          <TranscriptItem
            key={item.key}
            client={client}
            chatId={chatId}
            item={item}
            live={live}
            approvalId={
              item.kind === "approval" && pending?.keys === openKeys
                ? pending.list.find(
                    ({ segmentId, request }) =>
                      segmentId === item.segmentId &&
                      request.requestId === item.request.requestId,
                  )?.id
                : undefined
            }
            onAnswer={(approvalId, decision) =>
              client["approvals.answer"]({ approvalId, decision })
            }
          />
        ))}
      </div>
      {loadFailed ? (
        <div className="notice problem" role="alert">
          <p>This chat could not be loaded.</p>
          <button type="button" onClick={() => setAttempt((count) => count + 1)}>
            Try again
          </button>
        </div>
      ) : null}
      {pendingFailed && openKeys !== "" ? (
        <div className="notice problem" role="alert">
          <p>The approval request could not be loaded.</p>
          <button type="button" onClick={() => setPendingAttempt((count) => count + 1)}>
            Try again
          </button>
        </div>
      ) : null}
      {chat.status === "interrupted" ? (
        <p className="notice" role="status">
          This chat was interrupted. Send a message to continue.
        </p>
      ) : null}
      {moving ? (
        <p className="notice" role="status">
          {chat.stagedProvider ? `Moving to ${PROVIDER_NAMES[chat.stagedProvider]}` : "Moving"}
        </p>
      ) : null}
      <Composer
        running={live}
        moving={moving}
        // Disabling the fieldset disables the toggle without losing what it holds.
        toggle={
          toggle ? (
            <fieldset className="move-lock" disabled={moving}>
              {toggle}
            </fieldset>
          ) : undefined
        }
        onSend={async (text) => {
          await client["chats.send"]({ chatId, text });
        }}
        onStop={async () => {
          await client["chats.interrupt"]({ chatId });
        }}
      />
    </section>
  );
}
