# Issue 25: panel for optional provider keys

Choices made while building `ui/src/providers/ProvidersPanel.tsx` and the key handling in `host/src/host.ts`.

- An adapter cannot be used again after `close()`. A key change therefore gives the provider a new adapter, and with it a new child process on the next turn. This is done the same way for every provider.
- The restart waits until the turns using the old adapter are over and its `close()` is done. Until then no new turn starts on that provider, so its old and new process never run side by side. Other providers stay available.
- A message sent meanwhile in another chat waits in `chats.send`. Nothing of it is stored and its chat stays idle until it is sent. If the running turn waits for an approval, the message waits for that answer too.
- A chat with a staged move needs both of its providers, because the outgoing one may write the summary.
- If the old adapter does not close, or no new one can be made, the provider stays unavailable. Messages to it are refused with `provider_failed` and nothing of them is stored. Each new message and each key change tries the restart again. A chat can still move away from that provider, with a plain extract in place of the summary.
- A waiting message keeps the provider it was sent to. If its chat's move is staged or cancelled meanwhile so that the provider differs, the message is refused at once with `provider_failed` and the composer keeps its text. This also gives the user a way to stop waiting.
- The adapter is also replaced after a save or removal that failed, because the Keychain may have changed before the failure was reported.
- The key field is not controlled by React, which would copy a typed key into the markup.
- After a reported failure the panel says that the change could not be confirmed, not that it did not happen. The status is read again and shows what is stored.
- The panel shows fixed sentences for errors and never the text of one. The host reports every Keychain failure with the same reason, so the panel names the likely causes together.
- `keys.status` answers for both providers at once. If either key cannot be read, the panel says that neither status is known.
