// Turns stored events into what the chat view shows. A pure function of its arguments, so a
// loaded chat and a streamed one look the same.
import type {
  ApprovalDecision,
  ApprovalRequest,
  ChatEvent,
  Provider,
  Segment,
} from "@tandem/host/protocol";

// `key` is the sequence number of the item's first event, so it stays the same as the item grows.
type Base = { key: number; segmentId: string; time: number };

type Content =
  | { kind: "user_message"; text: string }
  | { kind: "agent_message"; provider: Provider | null; text: string; done: boolean }
  | {
      kind: "tool";
      provider: Provider | null;
      name: string;
      input: unknown;
      // "stopped" means the turn ended before the tool reported back.
      status: "running" | "ok" | "failed" | "stopped";
      output?: string;
    }
  | { kind: "file_change"; path: string; change: "added" | "modified" | "deleted"; diff?: string }
  // `answer` is null while the request is open.
  | {
      kind: "approval";
      provider: Provider | null;
      request: ApprovalRequest;
      answer: ApprovalDecision | null;
    }
  | { kind: "error"; message: string }
  | { kind: "interruption"; reason?: string }
  | { kind: "divider"; from: Provider; to: Provider }
  // An event type this version does not know, shown as a small neutral line.
  | { kind: "unknown"; type: string };

export type DisplayItem = Base & Content;

type Item<K extends DisplayItem["kind"]> = Extract<DisplayItem, { kind: K }>;

export function buildTranscript(
  events: readonly ChatEvent[],
  segments: readonly Segment[] = [],
): DisplayItem[] {
  const providers = new Map(segments.map((segment) => [segment.id, segment.provider]));
  const items: DisplayItem[] = [];
  // What the running turn can still change. Provider ids are only unique within a turn.
  const messages = new Map<string, Item<"agent_message">>();
  const tools = new Map<string, Item<"tool">>();
  const approvals = new Map<string, Item<"approval">>();
  // Used for a segment that is not in `segments`, as the dividers tell it.
  let moved: Provider | null =
    events.find((event) => event.type === "provider_moved")?.body.from ?? null;

  function add<C extends Content>(event: ChatEvent, content: C): Base & C {
    const item = { key: event.seq, segmentId: event.segmentId, time: event.time, ...content };
    items.push(item as unknown as DisplayItem);
    return item;
  }

  const providerOf = (event: ChatEvent) => providers.get(event.segmentId) ?? moved;

  function message(event: ChatEvent, messageId: string): Item<"agent_message"> {
    let item = messages.get(messageId);
    if (!item) {
      const provider = providerOf(event);
      item = add(event, { kind: "agent_message", provider, text: "", done: false });
      messages.set(messageId, item);
    }
    return item;
  }

  function tool(event: ChatEvent, toolId: string, name: string, input: unknown): Item<"tool"> {
    const provider = providerOf(event);
    const item: Item<"tool"> = add(event, {
      kind: "tool",
      provider,
      name,
      input,
      status: "running",
    });
    tools.set(toolId, item);
    return item;
  }

  function stopTools(): void {
    for (const item of tools.values()) {
      if (item.status === "running") item.status = "stopped";
    }
  }

  // A request left open when its turn is over was cancelled with it, as after a restart.
  function endTurn(): void {
    stopTools();
    for (const item of approvals.values()) item.answer ??= "cancel";
    for (const item of messages.values()) item.done = true;
    messages.clear();
    tools.clear();
    approvals.clear();
  }

  for (const event of events) {
    switch (event.type) {
      case "user_message":
        endTurn();
        add(event, { kind: "user_message", text: event.body.text });
        break;
      case "message_delta": {
        const item = message(event, event.body.messageId);
        if (!item.done) item.text += event.body.text;
        break;
      }
      case "message_done": {
        const item = message(event, event.body.messageId);
        item.text = event.body.text;
        item.done = true;
        break;
      }
      case "tool_started":
        tool(event, event.body.toolId, event.body.name, event.body.input);
        break;
      case "tool_finished": {
        const { toolId, status, output } = event.body;
        const item = tools.get(toolId) ?? tool(event, toolId, "tool", undefined);
        item.status = status;
        if (output !== undefined) item.output = output;
        break;
      }
      case "file_changed":
        add(event, { kind: "file_change", ...event.body });
        break;
      case "approval_requested": {
        const provider = providerOf(event);
        const request = event.body;
        const item: Item<"approval"> = add(event, {
          kind: "approval",
          provider,
          request,
          answer: null,
        });
        approvals.set(request.requestId, item);
        break;
      }
      case "approval_resolved": {
        const item = approvals.get(event.body.requestId);
        if (item) item.answer = event.body.decision;
        break;
      }
      case "turn_done":
        endTurn();
        if (event.body.status === "interrupted") add(event, { kind: "interruption" });
        break;
      case "turn_interrupted":
        endTurn();
        add(event, { kind: "interruption", reason: event.body.reason });
        break;
      case "error":
        // Not always the end of the turn: a refused stop is an error too, and the turn goes on.
        // A later tool_finished replaces "stopped".
        stopTools();
        add(event, { kind: "error", message: event.body.message });
        break;
      case "provider_moved":
        endTurn();
        moved = event.body.to;
        add(event, { kind: "divider", from: event.body.from, to: event.body.to });
        break;
      default: {
        const unknown = event as ChatEvent;
        add(unknown, { kind: "unknown", type: unknown.type });
      }
    }
  }
  return items;
}
