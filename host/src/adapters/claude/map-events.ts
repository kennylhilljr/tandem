// Turns Claude Agent SDK messages and permission requests into the normalized events of
// parent PRD section 6.2. Message types it does not know are ignored.
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentEvent, ApprovalRequest, EventBodies } from "../events.js";

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  return typeof value === "object" && value !== null ? (value as Fields) : {};
}

function blocks(content: unknown): Fields[] {
  return Array.isArray(content) ? content.map(fields) : [];
}

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

const FILE_TOOLS = new Set(["Write", "Edit", "NotebookEdit"]);

function filePath(input: Fields): string | undefined {
  return text(input.file_path) ?? text(input.notebook_path);
}

export function approvalFor(
  toolName: string,
  input: Fields,
  ask: { requestId: string; reason?: string; cwd: string },
): ApprovalRequest {
  const { requestId, reason, cwd } = ask;
  const base = { requestId, ...(reason === undefined ? {} : { reason }) };
  const command = toolName === "Bash" ? text(input.command) : undefined;
  if (command !== undefined) return { ...base, kind: "command", command, cwd };
  const path = FILE_TOOLS.has(toolName) ? filePath(input) : undefined;
  if (path !== undefined) return { ...base, kind: "file_change", paths: [path] };
  return { ...base, kind: "tool", tool: toolName, input };
}

// The text of a failed result, or undefined when the turn succeeded.
export function resultFailure(message: SDKMessage & { type: "result" }): string | undefined {
  if (message.subtype === "success") {
    return message.is_error ? message.result || "Claude reported an error" : undefined;
  }
  return message.errors?.join("; ") || `Claude stopped with ${message.subtype}`;
}

function outputText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  const parts = blocks(content).flatMap((block) => text(block.text) ?? []);
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function unifiedDiff(result: Fields): string | undefined {
  const patch = text(fields(result.gitDiff).patch);
  if (patch) return patch;
  const hunks = blocks(result.structuredPatch).map((hunk) => {
    const lines = Array.isArray(hunk.lines) ? hunk.lines : [];
    const range = `-${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines}`;
    return [`@@ ${range} @@`, ...lines].join("\n");
  });
  return hunks.length > 0 ? hunks.join("\n") : undefined;
}

// What a successful file tool changed. `result` is the SDK's structured tool output, which may be
// missing, so the tool input is the fallback for the path.
function fileChange(input: Fields, result: Fields): EventBodies["file_changed"] | undefined {
  // A staged edit was held back, and a notebook error means nothing was written.
  if (result.staged === true || text(result.error)) return undefined;
  const path = text(result.filePath) ?? text(result.notebook_path) ?? filePath(input);
  if (path === undefined) return undefined;
  const diff = unifiedDiff(result);
  return {
    path,
    change: result.type === "create" ? "added" : "modified",
    ...(diff === undefined ? {} : { diff }),
  };
}

// One mapper per turn: it remembers which message is streaming and which tools are running.
export function createMapper(): (message: SDKMessage) => AgentEvent[] {
  const tools = new Map<string, { name: string; input: unknown }>();
  // Each finished text block is one message, so a later block of the same reply gets a new id.
  const finished = new Map<string, number>();
  let streaming: string | undefined;

  const messageId = (id: string) => {
    const count = finished.get(id) ?? 0;
    return count === 0 ? id : `${id}:${count}`;
  };

  return (message) => {
    const events: AgentEvent[] = [];
    const raw: unknown = message;

    if (message.type === "stream_event") {
      // Text from a subagent is not part of the reply.
      if (message.parent_tool_use_id !== null) return events;
      const event = fields(message.event);
      const delta = fields(event.delta);
      if (event.type === "message_start") {
        streaming = text(fields(event.message).id);
      } else if (event.type === "content_block_delta" && delta.type === "text_delta") {
        const chunk = text(delta.text);
        if (streaming !== undefined && chunk) {
          const body = { messageId: messageId(streaming), text: chunk };
          events.push({ type: "message_delta", body, raw });
        }
      }
    } else if (message.type === "assistant") {
      const reply = fields(message.message);
      const id = text(reply.id) ?? message.uuid;
      for (const block of blocks(reply.content)) {
        const whole = text(block.text);
        const toolId = text(block.id);
        const name = text(block.name);
        // A message that carries `error` holds the error text, which the result reports.
        if (block.type === "text" && whole && !message.error && !message.parent_tool_use_id) {
          events.push({ type: "message_done", body: { messageId: messageId(id), text: whole }, raw });
          finished.set(id, (finished.get(id) ?? 0) + 1);
        } else if (block.type === "tool_use" && toolId && name) {
          tools.set(toolId, { name, input: block.input });
          events.push({ type: "tool_started", body: { toolId, name, input: block.input }, raw });
        }
      }
    } else if (message.type === "user") {
      const results = blocks(fields(message.message).content).filter(
        (block) => block.type === "tool_result",
      );
      for (const block of results) {
        const toolId = text(block.tool_use_id);
        if (toolId === undefined) continue;
        const status = block.is_error === true ? "failed" : "ok";
        const output = outputText(block.content);
        const body = { toolId, status, ...(output === undefined ? {} : { output }) } as const;
        events.push({ type: "tool_finished", body, raw });

        const tool = tools.get(toolId);
        if (status !== "ok" || !tool || !FILE_TOOLS.has(tool.name)) continue;
        // The structured output belongs to one result, so it is unusable if there are several.
        const structured = results.length === 1 ? fields(message.tool_use_result) : {};
        const change = fileChange(fields(tool.input), structured);
        if (change) events.push({ type: "file_changed", body: change, raw });
      }
    } else if (message.type === "result") {
      const failure = resultFailure(message);
      events.push(
        failure === undefined
          ? { type: "turn_done", body: { status: "completed" }, raw }
          : { type: "error", body: { message: failure }, raw },
      );
    }
    return events;
  };
}
