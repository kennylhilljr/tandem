// One entry of the transcript. All text from agents and tools is rendered as text, never as HTML.
import type { HostClient } from "../host/client";
import type { DisplayItem } from "../transcript/build-transcript";
import { ApprovalPrompt, type Decision } from "./ApprovalPrompt";
import { PROVIDER_NAMES } from "./ChatView";
import { MoveDivider } from "./MoveDivider";

type Props = {
  client: HostClient;
  chatId: string;
  item: DisplayItem;
  // Whether a turn is under way. Without one, nothing is shown as still going.
  live: boolean;
  approvalId?: string | undefined;
  onAnswer(approvalId: string, decision: Decision): Promise<unknown>;
};

const TOOL_STATUS = { running: "running", ok: "done", failed: "failed", stopped: "stopped" };
const CHANGES = { added: "Added", modified: "Modified", deleted: "Deleted" };

export function TranscriptItem({ client, chatId, item, live, approvalId, onAnswer }: Props) {
  switch (item.kind) {
    case "user_message":
      return (
        <article className="message from-user">
          <h3>You</h3>
          <div className="text">{item.text}</div>
        </article>
      );
    case "agent_message":
      return (
        <article className="message" aria-busy={live && !item.done}>
          <h3>{item.provider ? PROVIDER_NAMES[item.provider] : "Agent"}</h3>
          <div className="text">{item.text}</div>
        </article>
      );
    case "tool": {
      const status = !live && item.status === "running" ? "stopped" : item.status;
      return (
        <details className={`block tool ${status}`}>
          <summary>
            Tool {item.name}: {TOOL_STATUS[status]}
          </summary>
          {item.input === undefined ? null : <pre>{JSON.stringify(item.input, null, 2)}</pre>}
          {item.output === undefined ? null : <pre>{item.output}</pre>}
        </details>
      );
    }
    case "file_change": {
      const title = `${CHANGES[item.change]} ${item.path}`;
      return item.diff === undefined ? (
        <p className="block">{title}</p>
      ) : (
        <details className="block">
          <summary>{title}</summary>
          <pre>{item.diff}</pre>
        </details>
      );
    }
    case "approval":
      return (
        <ApprovalPrompt
          request={item.request}
          // A request left open when no turn is running was cancelled with it.
          answer={item.answer ?? (live ? null : "cancel")}
          approvalId={approvalId}
          onAnswer={onAnswer}
        />
      );
    case "error":
      return <p className="block problem text">Error: {item.message}</p>;
    case "interruption":
      return (
        <p className="quiet">
          {item.reason ? `Interrupted: ${item.reason}` : "Interrupted"}
        </p>
      );
    case "divider":
      return (
        <MoveDivider
          client={client}
          chatId={chatId}
          toSegmentId={item.segmentId}
          to={item.to}
          time={item.time}
        />
      );
    case "unknown":
      return <p className="quiet">Unsupported entry: {item.type}</p>;
  }
}
