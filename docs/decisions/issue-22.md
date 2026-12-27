# Issue 22: handoff and catch-up packets

Choices made while building `host/src/chat/packet.ts`.

- A turn runs from one user message to the next. Events before the first user message in a range count as a turn if they hold a message, a tool name or a changed file.
- A turn over 8,000 characters keeps its start and its end, with a note between them that says how much was left out. The limit includes the note.
- One summarizer call gets at most 100,000 characters of history. Longer text goes in parts, one at a time, and summaries that are together still too long are summarized again.
- The 60 second limit applies to each call. A call that runs over is not cancelled, because the adapter contract has no way to, and its answer is ignored.
- If any call fails, the whole summary is the plain extract: the older text itself, at most 24,000 characters, keeping its start and its end with a note. The packet records why.
- The git state in a packet has no separate list of untracked files, because the status already lists them.
