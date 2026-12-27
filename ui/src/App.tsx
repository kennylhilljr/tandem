import type { Chat, Project, Provider } from "@tandem/host/protocol";
import { useEffect, useRef, useState } from "react";
import { ChatView, PROVIDER_NAMES } from "./chat/ChatView";
import { Composer } from "./chat/Composer";
import { ChatProviderToggle, ProviderToggle } from "./chat/ProviderToggle";
import { togglePosition } from "./chat/toggle-position";
import { HostClient } from "./host/client";
import { useHostFailure } from "./host/shell-status";
import { tauriTransport } from "./host/tauri-transport";
import { ChatList } from "./list/ChatList";
import { ProjectList } from "./list/ProjectList";
import { ProvidersPanel } from "./providers/ProvidersPanel";
import "./styles.css";

type Props = {
  // The shell's agent host when left out.
  client?: HostClient;
};

export function App({ client: given }: Props) {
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
      {client ? (
        <Workspace client={client} reason={reason} />
      ) : (
        <main>
          <h1 className="app-name">Tandem</h1>
        </main>
      )}
    </div>
  );
}

// What the middle of the window shows. A draft is a new chat that has not sent its first message.
type Open = { chatId: string } | { draft: number } | undefined;
type View = { projectId?: string; open?: Open };

type WorkspaceProps = {
  client: HostClient;
  // Why the shell could not run the host, once it has given up.
  reason: string | undefined;
};

// The project and chat list on the left, and the open chat.
function Workspace({ client, reason }: WorkspaceProps) {
  // Undefined until the host has answered.
  const [projects, setProjects] = useState<Project[]>();
  // The chats of every project, by id.
  const [chats, setChats] = useState<ReadonlyMap<string, Chat>>(new Map());
  const [view, setView] = useState<View>({});
  const [failure, setFailure] = useState<string>();
  const [stopped, setStopped] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [showProviders, setShowProviders] = useState(false);
  const drafts = useRef(0);
  // Chats that changed since the newest load began, which its answer may not show.
  const changed = useRef(new Map<string, Chat>());
  // Projects added since then, likewise.
  const added = useRef(new Map<string, Project>());

  function keep(chat: Chat): void {
    changed.current.set(chat.id, chat);
    setChats((known) => new Map(known).set(chat.id, chat));
  }

  // The host remembers a new chat's provider for its project, and pushes nothing to say so.
  function remember(project: Project, provider: Provider): void {
    const updated = { ...project, defaultProvider: provider };
    added.current.set(project.id, updated);
    setProjects((known) => known?.map((other) => (other.id === project.id ? updated : other)));
  }

  useEffect(() => {
    let closed = false;
    // Only the answer to the newest load counts.
    let newest = 0;

    async function load(): Promise<void> {
      const mine = ++newest;
      changed.current = new Map();
      added.current = new Map();
      setFailure(undefined);
      try {
        const listed = await client["projects.list"]({});
        const lists = await Promise.all(
          listed.map(({ id }) => client["chats.list"]({ projectId: id })),
        );
        if (closed || mine !== newest) return;
        const merged = new Map(lists.flat().map((chat) => [chat.id, chat]));
        for (const [id, chat] of changed.current) merged.set(id, chat);
        const known = new Map(listed.map((project) => [project.id, project]));
        for (const [id, project] of added.current) known.set(id, project);
        setProjects([...known.values()]);
        setChats(merged);
        // The first load opens the chat with the newest activity in any project.
        const [latest] = [...merged.values()].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
        setView((now) => {
          if (now.projectId !== undefined) return now;
          if (latest) return { projectId: latest.projectId, open: { chatId: latest.id } };
          return listed[0] ? { projectId: listed[0].id } : now;
        });
      } catch (error) {
        if (closed || mine !== newest) return;
        setFailure(error instanceof Error ? error.message : String(error));
      }
    }

    const unsubscribe = client.subscribe((push) => {
      if (push.type === "chat_changed") keep(push.chat);
    });
    const unwatch = client.onStatus((status) => {
      setStopped(status === "stopped");
      // Changes may have been missed. An open chat reloads itself.
      if (status === "ready") void load();
    });
    void load();
    return () => {
      closed = true;
      unsubscribe();
      unwatch();
    };
  }, [client, attempt]);

  const project = projects?.find(({ id }) => id === view.projectId);
  const inProject = [...chats.values()].filter((chat) => chat.projectId === project?.id);
  const { open } = view;
  const chat = open && "chatId" in open ? chats.get(open.chatId) : undefined;
  const draft = open && "draft" in open ? open.draft : undefined;

  return (
    <>
      <div className="sidebar">
        <ProjectList
          client={client}
          projects={projects}
          selected={project?.id}
          onSelect={(projectId) =>
            setView((now) => (now.projectId === projectId ? now : { projectId }))
          }
          onAdded={(project) => {
            added.current.set(project.id, project);
            // A project added before keeps its place.
            setProjects((known = []) =>
              known.some(({ id }) => id === project.id) ? known : [...known, project],
            );
            setView((now) => (now.projectId === project.id ? now : { projectId: project.id }));
          }}
        />
        {project ? (
          <ChatList
            key={project.id}
            chats={inProject}
            selected={chat?.id}
            onSelect={(chatId) => setView({ projectId: project.id, open: { chatId } })}
            onNew={() => {
              // A draft already open keeps its text.
              if (draft !== undefined) return;
              setView({ projectId: project.id, open: { draft: ++drafts.current } });
            }}
          />
        ) : null}
        <div className="providers">
          <button
            type="button"
            aria-expanded={showProviders}
            onClick={() => setShowProviders((shown) => !shown)}
          >
            Providers
          </button>
          {showProviders ? <ProvidersPanel client={client} /> : null}
        </div>
      </div>
      <main>
        <h1 className="app-name">Tandem</h1>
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
        ) : projects === undefined ? (
          <p className="notice" role="status">
            Starting the agent host...
          </p>
        ) : null}
        {chat ? (
          <ChatView
            key={chat.id}
            client={client}
            chat={chat}
            toggle={<ChatProviderToggle key={chat.id} client={client} chat={chat} />}
          />
        ) : null}
        {project && draft !== undefined ? (
          <NewChat
            key={draft}
            client={client}
            project={project}
            onCreated={(chat) => {
              keep(chat);
              remember(project, chat.currentProvider);
            }}
            onSent={(chatId) =>
              // Not if something else was opened while the message was being sent.
              setView((now) =>
                now.open && "draft" in now.open && now.open.draft === draft
                  ? { projectId: project.id, open: { chatId } }
                  : now,
              )
            }
          />
        ) : null}
        {projects !== undefined && open === undefined ? (
          <p className="notice">{inProject.length > 0 ? "Select a chat." : "No chats yet."}</p>
        ) : null}
      </main>
    </>
  );
}

type NewChatProps = {
  client: HostClient;
  project: Project;
  onCreated(chat: Chat): void;
  onSent(chatId: string): void;
};

// An empty composer. The first message makes the chat, with the provider the toggle shows.
function NewChat({ client, project, onCreated, onSent }: NewChatProps) {
  // Kept so that sending again after a failure does not make a second chat.
  const created = useRef<Chat>(undefined);
  const [picked, setPicked] = useState<Provider>();
  const provider = togglePosition({ picked, remembered: project.defaultProvider });
  // The provider cannot change while the first message is on its way.
  const [sending, setSending] = useState(false);

  return (
    <section className="chat" aria-label="New chat">
      <header className="chat-header">
        <h2>New chat</h2>
        <span className="badge">{PROVIDER_NAMES[provider]}</span>
      </header>
      <div className="transcript" />
      <Composer
        running={false}
        toggle={
          <ProviderToggle position={provider} disabled={sending} onPick={setPicked} />
        }
        onSend={async (text) => {
          setSending(true);
          try {
            // A chat made for the other provider is left behind: it has no messages to move.
            if (created.current?.currentProvider !== provider) {
              created.current = await client["chats.create"]({ projectId: project.id, provider });
              onCreated(created.current);
            }
            setPicked(provider);
            const { id } = created.current;
            await client["chats.send"]({ chatId: id, text });
            onSent(id);
          } finally {
            setSending(false);
          }
        }}
        // Stop is not offered before there is a turn.
        onStop={async () => {}}
      />
    </section>
  );
}
