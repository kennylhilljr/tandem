import type { ApprovalDecision, ApprovalRequest } from "@tandem/host/protocol";
import { useState } from "react";

export type Decision = Exclude<ApprovalDecision, "cancel">;

type Props = {
  request: ApprovalRequest;
  // Null while the request is open.
  answer: ApprovalDecision | null;
  // The host's id for the open request. It cannot be answered until this is known.
  approvalId?: string | undefined;
  onAnswer(approvalId: string, decision: Decision): Promise<unknown>;
};

const ANSWERS = { allow: "Allowed", deny: "Denied", cancel: "Cancelled" };

export function ApprovalPrompt({ request, answer, approvalId, onAnswer }: Props) {
  const [clicked, setClicked] = useState(false);
  const [failure, setFailure] = useState<string>();
  const disabled = clicked || answer !== null || approvalId === undefined;

  async function choose(decision: Decision): Promise<void> {
    if (approvalId === undefined) return;
    setClicked(true);
    setFailure(undefined);
    try {
      await onAnswer(approvalId, decision);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
      // The click may not have arrived, so it can be tried again.
      setClicked(false);
    }
  }

  return (
    <div className="block approval" role="group" aria-label="Approval request">
      {request.kind === "command" ? (
        <>
          <p>Run this command in {request.cwd}?</p>
          <pre>{request.command}</pre>
        </>
      ) : request.kind === "file_change" ? (
        <>
          <p>Change these files?</p>
          <pre>{request.paths.join("\n")}</pre>
        </>
      ) : (
        <>
          <p>Use the tool {request.tool}?</p>
          <pre>{JSON.stringify(request.input, null, 2)}</pre>
        </>
      )}
      {request.reason ? <p className="text">{request.reason}</p> : null}
      <div className="actions">
        <button type="button" disabled={disabled} onClick={() => void choose("allow")}>
          Allow
        </button>
        <button type="button" disabled={disabled} onClick={() => void choose("deny")}>
          Deny
        </button>
        {answer === null ? null : <span role="status">{ANSWERS[answer]}</span>}
      </div>
      {failure !== undefined && answer === null ? (
        <p className="problem" role="alert">
          The answer was not recorded: {failure}
        </p>
      ) : null}
    </div>
  );
}
