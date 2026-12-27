import { useState, type ReactNode } from "react";

type Props = {
  // While a turn runs, Stop takes the place of Send.
  running: boolean;
  // While the chat moves, Send is disabled and Stop gives the move up.
  moving?: boolean;
  // The slot for the provider toggle.
  toggle?: ReactNode;
  onSend(text: string): Promise<void>;
  onStop(): Promise<void>;
};

export function Composer({ running, moving = false, toggle, onSend, onStop }: Props) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [failure, setFailure] = useState<string>();
  const canSend = !running && !moving && !sending && text.trim() !== "";

  const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

  async function send(): Promise<void> {
    if (!canSend) return;
    setSending(true);
    setFailure(undefined);
    try {
      await onSend(text);
      setText("");
    } catch (error) {
      setFailure(`Not sent: ${describe(error)}`);
    }
    setSending(false);
  }

  async function stop(): Promise<void> {
    setStopping(true);
    setFailure(undefined);
    try {
      await onStop();
    } catch (error) {
      setFailure(`Not stopped: ${describe(error)}`);
    }
    setStopping(false);
  }

  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      {failure === undefined ? null : (
        <p className="problem" role="alert">
          {failure}
        </p>
      )}
      <div className="composer-toggle">{toggle}</div>
      <div className="composer-row">
        <label>
          <span>Message</span>
          <textarea
            rows={3}
            value={text}
            readOnly={sending}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey) return;
              // Enter also confirms text typed with an input method. WebKit ends the composition
              // before that key, so only the key code 229 still marks it.
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              event.preventDefault();
              void send();
            }}
          />
        </label>
        {/* Keys keep one button from turning into the other under a click. */}
        {/* Stop comes first, so that a second click on Send cannot land on it. */}
        {running || moving ? (
          <button key="stop" type="button" disabled={stopping} onClick={() => void stop()}>
            Stop
          </button>
        ) : null}
        {running ? null : (
          <button key="send" type="submit" disabled={!canSend}>
            Send
          </button>
        )}
      </div>
    </form>
  );
}
