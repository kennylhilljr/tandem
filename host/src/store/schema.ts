// The SQLite schema. A change after release adds a step and raises SCHEMA_VERSION.
import { CHAT_STATUSES, EVENT_TYPES, PACKET_KINDS, PROVIDERS } from "./types.js";

export const SCHEMA_VERSION = 1;

const oneOf = (column: string, values: readonly string[]) =>
  `CHECK (${column} IN (${values.map((value) => `'${value}'`).join(", ")}))`;

export const SCHEMA = `
CREATE TABLE project (
  id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL,
  repo_path TEXT NOT NULL UNIQUE,
  default_provider TEXT NOT NULL ${oneOf("default_provider", PROVIDERS)}
) STRICT;

CREATE TABLE chat (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id),
  title TEXT NOT NULL,
  current_provider TEXT NOT NULL ${oneOf("current_provider", PROVIDERS)},
  staged_provider TEXT ${oneOf("staged_provider", PROVIDERS)},
  status TEXT NOT NULL ${oneOf("status", CHAT_STATUSES)},
  worktree_path TEXT NOT NULL,
  branch TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  last_activity_at INTEGER NOT NULL
) STRICT;
CREATE INDEX chat_by_activity ON chat (project_id, last_activity_at);

CREATE TABLE segment (
  id TEXT NOT NULL PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES chat (id),
  position INTEGER NOT NULL,
  provider TEXT NOT NULL ${oneOf("provider", PROVIDERS)},
  provider_ref TEXT,
  start_event_id INTEGER,
  end_event_id INTEGER,
  UNIQUE (chat_id, position),
  UNIQUE (id, chat_id),
  FOREIGN KEY (start_event_id, id) REFERENCES event (id, segment_id),
  FOREIGN KEY (end_event_id, id) REFERENCES event (id, segment_id)
) STRICT;

CREATE TABLE event (
  id INTEGER PRIMARY KEY,
  chat_id TEXT NOT NULL,
  segment_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL ${oneOf("type", EVENT_TYPES)},
  body TEXT NOT NULL,
  raw TEXT NOT NULL,
  time INTEGER NOT NULL,
  UNIQUE (chat_id, seq),
  UNIQUE (id, segment_id),
  FOREIGN KEY (segment_id, chat_id) REFERENCES segment (id, chat_id)
) STRICT;

CREATE TRIGGER event_no_update BEFORE UPDATE ON event
BEGIN
  SELECT RAISE(ABORT, 'events are append-only');
END;

CREATE TRIGGER event_no_delete BEFORE DELETE ON event
BEGIN
  SELECT RAISE(ABORT, 'events are append-only');
END;

-- INSERT OR REPLACE removes the old row without firing the delete trigger.
CREATE TRIGGER event_no_replace BEFORE INSERT ON event
WHEN EXISTS (
  SELECT 1 FROM event WHERE id = NEW.id OR (chat_id = NEW.chat_id AND seq = NEW.seq)
)
BEGIN
  SELECT RAISE(ABORT, 'events are append-only');
END;

CREATE TABLE handoff_packet (
  id TEXT NOT NULL PRIMARY KEY,
  chat_id TEXT NOT NULL,
  from_segment_id TEXT NOT NULL,
  to_segment_id TEXT NOT NULL,
  kind TEXT NOT NULL ${oneOf("kind", PACKET_KINDS)},
  packet TEXT NOT NULL,
  time INTEGER NOT NULL,
  FOREIGN KEY (from_segment_id, chat_id) REFERENCES segment (id, chat_id),
  FOREIGN KEY (to_segment_id, chat_id) REFERENCES segment (id, chat_id)
) STRICT;
`;
