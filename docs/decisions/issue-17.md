# Issue 17: UI host client and transcript builder

Choices made while building `ui/src/host` and `ui/src/transcript`.

## What the shell must provide

- The command `host_send` takes one argument, `message`: the request as an object.
- The event `host-message` carries one host message as an object, not a line of text. Keychain messages are never forwarded.
- The event `host-status` carries the string `ready` or `stopped`.

## Choices

- The host is taken to be running until `stopped` arrives. Each `ready` tells views to reload, also one with no `stopped` before it.
- A call made while the host is stopped is rejected at once. A call that was waiting is rejected with a note that the action may or may not have happened. Nothing is sent again by itself.
- Events do not name their provider, so `buildTranscript` takes the chat's segments as an optional second argument. Without them the dividers are used. A followed chat is loaded again when an event belongs to a segment it has not loaded.
- Only the events before a missing number are shown. The chat is loaded again while each load gets further, then an error is reported.
- A completed turn adds no line. A request or tool left open when its turn is over shows as cancelled or stopped. An error event does not say whether the turn ended, so it closes nothing: after a failed turn, a tool shows as running until the next message. The chat view should not show it as live once the chat is idle.
- A request still waiting to be sent when the host stops or the client closes is never sent.
