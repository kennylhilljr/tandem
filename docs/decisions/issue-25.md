# Issue 25: panel for optional provider keys

Choices made while building `ui/src/providers/ProvidersPanel.tsx` and the key handling in `host/src/host.ts`.

- An adapter cannot be used again after `close()`. A key change therefore gives the provider a new adapter, and with it a new child process on the next turn. This is done the same way for every provider.
- The old adapter gets no new turns and is closed when the turns that were using it are over. A message in another chat does not wait for them, so two processes of one provider can run side by side for a while. The old one keeps the old key until it exits.
- The adapter is also replaced after a save or removal that failed, because the Keychain may have changed before the failure was reported.
- The key field is not controlled by React, which would copy a typed key into the markup.
- The panel shows fixed sentences for errors and never the text of one. The host reports every Keychain failure with the same reason, so the panel names the likely causes together.
- `keys.status` answers for both providers at once. If either key cannot be read, the panel says that neither status is known.
