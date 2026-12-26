import type { Chat } from "@tandem/host/protocol";
import { useEffect, useState, type ReactNode } from "react";
import { ChatView } from "./chat/ChatView";
import { HostClient } from "./host/client";
import { useHostFailure } from "./host/shell-status";
import { tauriTransport } from "./host/tauri-transport";
import "./styles.css";

type Props = {
  // The shell's agent host when left out.
  client?: HostClient;
  // The slot for the project and chat list.
  sidebar?: ReactNode;
  // The slot in the composer for the provider toggle.
  toggle?: ReactNode;
};

export function App({ client: given, sidebar, toggle }: Props) {
  const [own, setOwn] = useState<HostClient>();
  useEffect(() => {
    if (given) return;
    const created = new HostClient(tauriTransport());
    setOwn(created);
    return () => created.close();
  }, [given]);
  const client = given ?? own;
  const reason = useHostFailure();

  return (
    <div className="window">
      <div className="sidebar-slot">{sidebar}</div>
      <main>
        <h1 className="app-name">Tandem</h1>
        {client ? <OpenChat client={client} toggle={toggle} reason={reason} /> : null}
      </main>
    </div>
  );
}

type OpenChatProps = {
  client: HostClient;
  toggle: ReactNode;
  // Why the shell could not run the host, once it has given up.
  reason: string | undefined;
};

// Opens the chat with the newest activity in any project.
function OpenChat({ client, toggle, reason }: OpenChatProps) {
  // Undefined until the chats are known, and null when there are none.
  const [chat, setChat] = useState<Chat | null>();
  const [failure, setFailure] = useState<string>();
  const [stopped, setStopped] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let closed = false;
    // Only the answer to the newest load counts.
    let newest = 0;
    let found = false;

    async function load(): Promise<void> {
      const mine = ++newest;
      setFailure(undefined);
      try {
        const projects = await client["projects.list"]({});
        const lists = await Promise.all(
          projects.map(({ id }) => client["chats.list"]({ projectId: id })),
        );
        if (closed || mine !== newest) return;
        const [latest] = lists.flat().sort((a, b) => b.lastActivityAt - a.lastActivityAt);
        found = latest !== undefined;
        setChat(latest ?? null);
      } catch (error) {
        if (closed || mine !== newest) return;
        setFailure(error instanceof Error ? error.message : String(error));
      }
    }

    const unwatch = client.onStatus((status) => {
      setStopped(status === "stopped");
      // An open chat reloads itself.
      if (status === "ready" && !found) void load();
    });
    void load();
    return () => {
      closed = true;
      unwatch();
    };
  }, [client, attempt]);

  return (
    <>
      {stopped || reason !== undefined ? (
        <p className="notice problem" role="alert">
          {reason ?? "The agent host has stopped."}
        </p>
      ) : failure !== undefined ? (
        <div className="notice problem" role="alert">
          <p>The agent host failed to answer. {failure}</p>
          <button type="button" onClick={() => setAttempt((count) => count + 1)}>
            Try again
          </button>
        </div>
      ) : chat === undefined ? (
        <p className="notice" role="status">
          Starting the agent host...
        </p>
      ) : null}
      {chat ? <ChatView key={chat.id} client={client} chat={chat} toggle={toggle} /> : null}
      {chat === null ? <p className="notice">No chats yet.</p> : null}
    </>
  );
}
