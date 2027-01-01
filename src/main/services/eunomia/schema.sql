-- Eunomia schema (CRN-18, blueprint locked 2026-12-30).
-- The house of record: every event tracked in time, lean rows of concise
-- sentences. SQL holds what we QUERY; files hold what we READ — doc_path
-- columns are folder-relative pointers into the project folder, never blobs.
-- WAL from birth: Cronus (in-process) and the MCP server share one file.

PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS projects (
  id          TEXT PRIMARY KEY NOT NULL, -- NOT NULL is explicit: SQLite lets a bare TEXT PK hold NULL
  prefix      TEXT NOT NULL UNIQUE,          -- lane code: CRN, SHOW, ...
  name        TEXT NOT NULL,
  folder      TEXT NOT NULL,                 -- folder name under eunomia\
  status      TEXT NOT NULL DEFAULT 'active',
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tickets (
  id           TEXT PRIMARY KEY NOT NULL,
  project_id   TEXT NOT NULL REFERENCES projects(id),
  number       INTEGER NOT NULL,             -- the lane number: CRN-18
  title        TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'todo', -- todo | in_progress | done
  priority     TEXT NOT NULL DEFAULT 'medium',
  position     REAL NOT NULL DEFAULT 0,
  description  TEXT NOT NULL DEFAULT '',     -- concise pointer text, never the wiki
  doc_path     TEXT NOT NULL DEFAULT '',     -- folder-relative detail doc, e.g. CRN-18-eunomia-build-plan.md
  external_id  TEXT,                         -- legacy board id, historical only
  archived     INTEGER NOT NULL DEFAULT 0,   -- CRN-45: archive flag (leaves daily pulls; rows never die)
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  UNIQUE(project_id, number)
);

CREATE TABLE IF NOT EXISTS subtasks (
  id          TEXT PRIMARY KEY NOT NULL,
  ticket_id   TEXT NOT NULL REFERENCES tickets(id),
  title       TEXT NOT NULL,
  completed   INTEGER NOT NULL DEFAULT 0,
  position    REAL NOT NULL DEFAULT 0,
  external_id TEXT,                          -- legacy board subtask id, historical only
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS receipts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id  TEXT NOT NULL REFERENCES projects(id),
  ticket_id   TEXT REFERENCES tickets(id),
  kind        TEXT NOT NULL DEFAULT 'event', -- event | battery | commit | decision | bug
  summary     TEXT NOT NULL,                 -- ONE concise sentence. That is the law.
  doc_path    TEXT NOT NULL DEFAULT '',      -- optional pointer to the full story
  created_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tickets_project  ON tickets(project_id);
CREATE INDEX IF NOT EXISTS idx_subtasks_ticket  ON subtasks(ticket_id);
CREATE INDEX IF NOT EXISTS idx_receipts_project ON receipts(project_id);
CREATE INDEX IF NOT EXISTS idx_receipts_ticket  ON receipts(ticket_id);