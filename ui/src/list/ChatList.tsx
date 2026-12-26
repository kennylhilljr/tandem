// The one chat list of a project (parent PRD section 5.1). Its search and filter last only as long
// as it is shown, so give it the project's id as its key.
import type { Chat, Provider } from "@tandem/host/protocol";
import { useState } from "react";
import { PROVIDER_NAMES } from "../chat/ChatView";
import { ProviderBadge } from "./ProviderBadge";

type Filter = Provider | "all";

const FILTERS: readonly Filter[] = ["all", "claude", "codex"];

type Props = {
  // Every chat of the project, in any order.
  chats: Chat[];
  selected: string | undefined;
  onSelect(chatId: string): void;
  onNew(): void;
};

export function ChatList({ chats, selected, onSelect, onNew }: Props) {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<Filter>("all");

  const wanted = search.trim().toLowerCase();
  const shown = chats
    .filter(
      (chat) =>
        (filter === "all" || chat.currentProvider === filter) &&
        titleShown(chat).toLowerCase().includes(wanted),
    )
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt);

  return (
    <section className="chats">
      <div className="list-header">
        <h2 id="chats-heading">Chats</h2>
        <button type="button" onClick={onNew}>
          New chat
        </button>
      </div>
      <label>
        <span>Search by title</span>
        <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} />
      </label>
      <fieldset className="filter">
        <legend className="visually-hidden">Provider</legend>
        {FILTERS.map((value) => (
          <label key={value}>
            <input
              type="radio"
              name="provider-filter"
              checked={filter === value}
              onChange={() => setFilter(value)}
            />
            {value === "all" ? "All" : PROVIDER_NAMES[value]}
          </label>
        ))}
      </fieldset>
      <ul aria-labelledby="chats-heading">
        {shown.map((chat) => (
          <li key={chat.id}>
            <button
              type="button"
              className="row"
              aria-current={chat.id === selected ? "true" : undefined}
              onClick={() => onSelect(chat.id)}
            >
              <span className="row-title">{titleShown(chat)}</span>{" "}
              <ProviderBadge provider={chat.currentProvider} status={chat.status} />
            </button>
          </li>
        ))}
      </ul>
      {chats.length > 0 && shown.length === 0 ? (
        <div className="notice">
          <p>No chats match.</p>
          <button
            type="button"
            onClick={() => {
              setSearch("");
              setFilter("all");
            }}
          >
            Clear search and filter
          </button>
        </div>
      ) : null}
    </section>
  );
}

function titleShown(chat: Chat): string {
  return chat.title || "New chat";
}
