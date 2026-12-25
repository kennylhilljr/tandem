// Hand-written Claude Agent SDK messages, and a fake query() that replays them. Only the fields
// the adapter reads are filled in.
import type { CanUseTool, Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { QueryFunction } from "../../src/adapters/claude/adapter.js";

export const SESSION = "11111111-1111-4111-8111-111111111111";
export const FORKED = "22222222-2222-4222-8222-222222222222";
export const REPLY = "33333333-3333-4333-8333-333333333333";

const message = (body: object) =>
  ({ uuid: REPLY, session_id: SESSION, parent_tool_use_id: null, ...body }) as unknown as SDKMessage;

export const init = (sessionId = SESSION) =>
  message({ type: "system", subtype: "init", session_id: sessionId });

const stream = (event: object) => message({ type: "stream_event", event });

export const messageStart = (id: string) => stream({ type: "message_start", message: { id } });

export const delta = (text: string) =>
  stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });

const assistant = (id: string, content: object[], extra: object = {}) =>
  message({ type: "assistant", message: { id, content }, ...extra });

export const reply = (id: string, text: string, extra?: object) =>
  assistant(id, [{ type: "text", text }], extra);

export const toolUse = (toolId: string, name: string, input: object) =>
  assistant("msg-tool", [{ type: "tool_use", id: toolId, name, input }]);

export const toolResult = (
  toolId: string,
  content: unknown,
  extra: { isError?: boolean; result?: object } = {},
) =>
  message({
    type: "user",
    message: {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: toolId, content, is_error: extra.isError ?? false },
      ],
    },
    tool_use_result: extra.result,
  });

export const success = (result = "done") =>
  message({ type: "result", subtype: "success", is_error: false, result });

export const apiError = (result: string) =>
  message({ type: "result", subtype: "success", is_error: true, result });

export const failure = (...errors: string[]) =>
  message({ type: "result", subtype: "error_during_execution", is_error: true, errors });

export const unknown = message({ type: "something_new", payload: 1 });

// `ask` calls canUseTool. `hang` waits for the abort, then throws as the SDK does.
// `until` waits for the test and ignores the abort, like messages that were already queued.
export type Step =
  | SDKMessage
  | { ask: { tool: string; input: Record<string, unknown>; requestId?: string } }
  | { hang: true }
  | { until: Promise<void> }
  | { throws: string };

export type Recorded = { prompt: string; options: Options };

export function fakeQuery(...scripts: Step[][]) {
  const calls: Recorded[] = [];
  const answers: unknown[] = [];

  const query: QueryFunction = ({ prompt, options = {} }) => {
    calls.push({ prompt, options });
    const steps = scripts.shift() ?? [];
    return (async function* () {
      for (const step of steps) {
        if ("ask" in step) {
          const { tool, input, requestId = "r1" } = step.ask;
          const canUseTool = options.canUseTool as CanUseTool;
          const signal = options.abortController?.signal ?? new AbortController().signal;
          answers.push(await canUseTool(tool, input, { signal, requestId, toolUseID: "t1" }));
        } else if ("hang" in step) {
          await new Promise<void>((resolve) => {
            const signal = options.abortController?.signal;
            if (signal?.aborted) resolve();
            signal?.addEventListener("abort", () => resolve());
          });
          throw new Error("aborted");
        } else if ("until" in step) {
          await step.until;
        } else if ("throws" in step) {
          throw new Error(step.throws);
        } else {
          yield step;
        }
      }
    })();
  };

  return { query, calls, answers };
}
