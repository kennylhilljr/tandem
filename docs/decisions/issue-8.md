# Issue 8: SQLite store

- `redact` is applied to every free text a caller supplies: project name, repo path, chat title, worktree path, branch, base commit, provider reference, event body, raw payload and packet. An id chosen by the caller is refused if `redact` would change it, because the caller goes on using that id. Fixed values such as the provider and status are limited by the schema.
- Bodies, raw payloads and packets are redacted one string at a time, keys included, before they are serialized. A key that JSON escapes is still found, and the stored text always parses. When redacted keys collide, the later ones get a number, such as `[redacted] (2)`, so no entry is lost. A rule that needs both a field name and its value in one text will not match.
- Besides update and delete triggers, an insert trigger rejects a row that reuses an event id or a chat's sequence number, because `INSERT OR REPLACE` does not fire the delete trigger.
- `transaction` takes synchronous work only and may be nested. Each nested level is a savepoint. An async function is refused before it runs. If other work returns a promise, the transaction rolls back and later writes from that work fail. The store handles that promise, so it cannot end the process, and `AsyncWorkError.failure` gives its redacted error text.
- The first event appended to a segment sets its start event. The caller sets the end event.
- Times are milliseconds since the Unix epoch. A chat's last activity changes when it is created and when an event is appended.
- Bodies of Tandem's own events: `user_message` has `text`, `provider_moved` has `from` and `to`, `approval_resolved` has `requestId` and `decision`, `turn_interrupted` has an optional `reason`.
