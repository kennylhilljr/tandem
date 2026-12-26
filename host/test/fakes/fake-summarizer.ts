// A deterministic stand-in for the summarizer. It calls no model.
import type { SummarizeInput } from "../../src/adapters/contract.js";
import type { Summarizer } from "../../src/chat/summarizer.js";

// What one call does: answer with the text, fail with the error, or never answer.
export type Reply = string | Error | "hang";

export class FakeSummarizer implements Summarizer {
  readonly calls: SummarizeInput[] = [];
  readonly #replies: Reply[] = [];

  // Queues replies. Without one the answer is the start of each user line, so it is always shorter
  // than a long history and keeps what the user decided.
  script(...replies: Reply[]): void {
    this.#replies.push(...replies);
  }

  async summarize(input: SummarizeInput): Promise<string> {
    this.calls.push(input);
    const reply = this.#replies.shift();
    if (reply === "hang") return new Promise<string>(() => {});
    if (reply instanceof Error) throw reply;
    if (reply !== undefined) return reply;
    const kept = input.text.split("\n").filter((line) => line.startsWith("User: "));
    return ["Summary of earlier turns:", ...kept.map((line) => line.slice(0, 80))].join("\n");
  }
}
