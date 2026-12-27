// Saves and removes the optional provider keys. A typed key lives only in its field, never in React
// state, markup, browser storage or a log, and the field is cleared on Save (TDM-SEC-001).
import type { Provider } from "@tandem/host/protocol";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { PROVIDER_NAMES } from "../chat/ChatView";
import { HostCallError, HostStoppedError, type HostClient } from "../host/client";

type Status =
  | { state: "loading" }
  | { state: "unreadable"; why: string }
  | { state: "known"; hasKey: Record<Provider, boolean> };

export function ProvidersPanel({ client }: { client: HostClient }) {
  const [status, setStatus] = useState<Status>({ state: "loading" });
  // Only the answer to the newest question counts.
  const newest = useRef(0);

  const load = useCallback(async () => {
    const mine = ++newest.current;
    let next: Status;
    try {
      next = { state: "known", hasKey: await client["keys.status"]({}) };
    } catch (error) {
      next = { state: "unreadable", why: explain(error) };
    }
    if (mine === newest.current) setStatus(next);
  }, [client]);

  useEffect(() => {
    void load();
    const unwatch = client.onStatus((host) => {
      if (host === "ready") void load();
    });
    return () => {
      newest.current += 1;
      unwatch();
    };
  }, [client, load]);

  return (
    <section aria-label="Provider keys">
      <p className="quiet">
        A key is optional. Use one if the sign-in on this Mac does not work. A change applies from the
        next message. A turn that is already running finishes first, and the next message to that
        provider waits for it.
      </p>
      {status.state === "unreadable" ? (
        <div className="problem" role="alert">
          <p>The key status could not be read. {status.why}</p>
          <button type="button" onClick={() => void load()}>
            Check again
          </button>
        </div>
      ) : null}
      {(Object.keys(PROVIDER_NAMES) as Provider[]).map((provider) => (
        <ProviderKey
          key={provider}
          client={client}
          provider={provider}
          hasKey={status.state === "known" ? status.hasKey[provider] : undefined}
          loading={status.state === "loading"}
          onChanged={load}
        />
      ))}
    </section>
  );
}

type KeyProps = {
  client: HostClient;
  provider: Provider;
  // Undefined while it is not known.
  hasKey: boolean | undefined;
  loading: boolean;
  // Resolves when the status has been read again.
  onChanged(): Promise<void>;
};

function ProviderKey({ client, provider, hasKey, loading, onChanged }: KeyProps) {
  const name = PROVIDER_NAMES[provider];
  const heading = useId();
  // Not a controlled field: React would copy its value into the markup.
  const field = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [done, setDone] = useState<string>();
  const [problem, setProblem] = useState<string>();

  // A reported failure does not prove that nothing changed, so `unconfirmed` must not say so. The
  // status, which is read again, shows what is stored.
  async function change(call: () => Promise<null>, success: string, unconfirmed: string) {
    setBusy(true);
    setConfirming(false);
    setDone(undefined);
    setProblem(undefined);
    try {
      await call();
      setDone(success);
    } catch (error) {
      setProblem(`${unconfirmed} ${explain(error)}`);
    }
    await onChanged();
    setBusy(false);
  }

  function save(event: FormEvent): void {
    event.preventDefault();
    if (busy || !field.current) return;
    const key = field.current.value.trim();
    field.current.value = "";
    if (key === "" || /\s/.test(key)) {
      setDone(undefined);
      setProblem(
        key === "" ? "Enter a key first." : "The key was not saved. It has a space or line break in it.",
      );
      return;
    }
    void change(
      () => client["keys.set"]({ provider, key }),
      "Saved. It applies from the next message.",
      "Could not confirm that the key was saved.",
    );
  }

  return (
    <div className="block" role="group" aria-labelledby={heading}>
      <h3 id={heading}>{name}</h3>
      <p>
        {loading
          ? "Checking..."
          : hasKey === undefined
            ? "Not known whether a key is saved"
            : hasKey
              ? "Using an API key from Keychain"
              : "Using the sign-in already on this Mac"}
      </p>
      <form onSubmit={save}>
        <label>
          <span>{name} API key</span>
          <input
            ref={field}
            type="password"
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            readOnly={busy}
          />
        </label>
        <button type="submit" disabled={busy}>
          Save
        </button>
      </form>
      {hasKey && !confirming ? (
        <button type="button" disabled={busy} onClick={() => setConfirming(true)}>
          Remove
        </button>
      ) : null}
      {hasKey && confirming ? (
        <div role="group" aria-label={`Remove the ${name} key`}>
          <p>Remove the {name} key from Keychain?</p>
          <div className="actions">
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void change(
                  () => client["keys.remove"]({ provider }),
                  "Removed. This applies from the next message.",
                  "Could not confirm that the key was removed.",
                )
              }
            >
              Remove key
            </button>
            <button type="button" autoFocus onClick={() => setConfirming(false)}>
              Keep key
            </button>
          </div>
        </div>
      ) : null}
      {done === undefined ? null : <p role="status">{done}</p>}
      {problem === undefined ? null : (
        <p className="problem" role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}

// Fixed sentences only. The text of an error is never shown, in case it repeats a key.
function explain(error: unknown): string {
  if (error instanceof HostCallError && error.reason === "keychain_failed") {
    return "Keychain is locked, refused access or is not available. Unlock it or allow access, then try again.";
  }
  if (error instanceof HostStoppedError) return "The agent host has stopped.";
  return "Something went wrong in the agent host. Try again.";
}
