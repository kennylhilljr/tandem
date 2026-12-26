// Where the provider toggle sits (PRD-03). It is worked out each time and never stored.
import type { Chat, Provider } from "@tandem/host/protocol";

type Source =
  // An open chat.
  | { chat: Pick<Chat, "currentProvider" | "stagedProvider"> }
  // A new chat: what the user picked in it, and what the project remembers.
  | { picked: Provider | undefined; remembered: Provider };

export function togglePosition(source: Source): Provider {
  if ("chat" in source) return source.chat.stagedProvider ?? source.chat.currentProvider;
  return source.picked ?? source.remembered;
}
