-- Flywheel schema — single DDL source (ARCHITECTURE §5.2 + §9.2.1).
-- Applied by src/db.js migrations; every statement is idempotent so a database
-- that already carries tables can be re-stamped from user_version=0.
-- PRAGMAs live in db.js (journal_mode cannot change inside a transaction).

CREATE TABLE IF NOT EXISTS meta(
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Session-level bookkeeping (derived, rebuildable from the DSH session logs).
CREATE TABLE IF NOT EXISTS session_meta(
  session_id   TEXT PRIMARY KEY,
  title        TEXT,
  cwd          TEXT,
  started_at   INTEGER,
  last_seq     INTEGER,
  last_event_at INTEGER,
  event_count  INTEGER NOT NULL DEFAULT 0,
  purged_at    INTEGER
);

-- Pointer table: the body still lives in the DSH session JSONL (A2).
CREATE TABLE IF NOT EXISTS raw_event_ref(
  session_id TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  type       TEXT NOT NULL,
  time       INTEGER NOT NULL,
  turn       INTEGER,
  PRIMARY KEY(session_id, seq)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS observation(
  id         TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  turn       INTEGER,
  kind       TEXT NOT NULL,   -- tool_ok|tool_fail|cmd_exit|user_edit|reask|repair|interrupt|approval|feedback|grounding
  value      TEXT,
  weight     REAL NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS obs_kind_time ON observation(kind, created_at);
CREATE INDEX IF NOT EXISTS obs_session ON observation(session_id, seq);

CREATE TABLE IF NOT EXISTS utterance(
  id         TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  role       TEXT NOT NULL,
  lang       TEXT,
  text       TEXT NOT NULL,
  seg        TEXT NOT NULL DEFAULT '',
  tokens     INTEGER,
  act        TEXT,
  stance     TEXT,
  turn       INTEGER,
  trust      TEXT NOT NULL DEFAULT 'T1',
  quarantine INTEGER NOT NULL DEFAULT 0,
  hash       TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  embedding  BLOB,
  UNIQUE(session_id, seq)
);
CREATE INDEX IF NOT EXISTS utt_session ON utterance(session_id, seq);
CREATE INDEX IF NOT EXISTS utt_created ON utterance(created_at);

CREATE TABLE IF NOT EXISTS entity(
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  type       TEXT,
  aliases    TEXT,
  first_seen INTEGER,
  last_seen  INTEGER,
  UNIQUE(name, type)
);
CREATE INDEX IF NOT EXISTS entity_name ON entity(name);

CREATE TABLE IF NOT EXISTS fact(
  id           TEXT PRIMARY KEY,
  subject      TEXT NOT NULL,
  predicate    TEXT NOT NULL,
  object       TEXT NOT NULL,
  polarity     INTEGER NOT NULL DEFAULT 1,
  confidence   REAL NOT NULL,
  source_kind  TEXT NOT NULL,          -- user_assert|tool_output|doc|assistant_claim|inferred
  source_ref   TEXT NOT NULL,          -- s:<session_id>:<seq> | f:<path>
  origin       TEXT NOT NULL DEFAULT 'observed', -- authored（人写/审校）| observed（会话自动提取）；§1.5
  -- T10: three uses of one library (Brief / Dataset / Reference, WBS-T10 §0).
  -- Default 'C'/'reference' is the conservative side: a row only enters an
  -- output by an explicit quality classification (write path or migration).
  quality      TEXT NOT NULL DEFAULT 'C',        -- A note | B usable fact/paragraph | C reference | D junk
  quality_score REAL NOT NULL DEFAULT 0.5,       -- 0..1 continuous utility score (v6)
  provenance   TEXT NOT NULL DEFAULT 'observed', -- authored | observed | reference | junk (v6)
  usage        TEXT NOT NULL DEFAULT 'reference',-- brief+dataset | reference | none
  role         TEXT,                             -- user | assistant | tool (Dataset label)
  seg          TEXT NOT NULL DEFAULT '',
  domain       TEXT,
  trust        TEXT NOT NULL DEFAULT 'T0',
  quarantine   INTEGER NOT NULL DEFAULT 0,
  use_count    INTEGER NOT NULL DEFAULT 0,
  last_used    INTEGER,
  valid_from   INTEGER NOT NULL,
  valid_to     INTEGER,
  recorded_at  INTEGER NOT NULL,
  superseded_by TEXT,
  retracted_ref TEXT,            -- 撤销来源（§5.1：status='retracted' + retracted_ref）
  status       TEXT NOT NULL DEFAULT 'active', -- active|contested|retracted|expired
  hash         TEXT NOT NULL,
  embedding    BLOB
);
CREATE INDEX IF NOT EXISTS fact_sp     ON fact(subject, predicate, valid_to);
CREATE INDEX IF NOT EXISTS fact_status ON fact(status, valid_from);
CREATE INDEX IF NOT EXISTS fact_hash   ON fact(hash);
CREATE INDEX IF NOT EXISTS fact_ref    ON fact(source_ref);
CREATE INDEX IF NOT EXISTS fact_pred   ON fact(predicate, valid_from);
-- Two outputs, two projections (§1.5): Brief reads authored, Dataset reads both.
CREATE INDEX IF NOT EXISTS fact_origin ON fact(origin, status, valid_from);
-- T10: quality is the hard gate of both outputs; the Reference projection keeps
-- C/D searchable but never exports them.
CREATE INDEX IF NOT EXISTS fact_quality ON fact(quality, status, valid_from);

-- Derived graph edges: fact ↔ entity, for the 2-hop expansion channel (§9.2 C).
CREATE TABLE IF NOT EXISTS fact_entity(
  fact_id   TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  role      TEXT NOT NULL,   -- subject|object
  PRIMARY KEY(fact_id, entity_id, role)
);
CREATE INDEX IF NOT EXISTS fact_entity_e ON fact_entity(entity_id);

CREATE TABLE IF NOT EXISTS episode(
  id         TEXT PRIMARY KEY,
  title      TEXT NOT NULL,
  session_id TEXT NOT NULL,
  start_seq  INTEGER,
  end_seq    INTEGER,
  summary    TEXT NOT NULL,
  outcome    TEXT,
  salience   REAL NOT NULL DEFAULT 0.5,
  created_at INTEGER NOT NULL,
  embedding  BLOB
);
CREATE INDEX IF NOT EXISTS episode_session ON episode(session_id);

CREATE TABLE IF NOT EXISTS procedure(
  id            TEXT PRIMARY KEY,
  trigger       TEXT NOT NULL,
  steps         TEXT NOT NULL,
  success_count INTEGER NOT NULL DEFAULT 0,
  fail_count    INTEGER NOT NULL DEFAULT 0,
  last_used     INTEGER,
  source_ref    TEXT
);

CREATE TABLE IF NOT EXISTS profile_slot(
  slot            TEXT PRIMARY KEY,
  content         TEXT NOT NULL,
  tokens          INTEGER NOT NULL,
  version         INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  source_fact_ids TEXT
);

CREATE TABLE IF NOT EXISTS recall_log(
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  ts              INTEGER NOT NULL,
  session_id      TEXT,
  query           TEXT,
  channel         TEXT,
  hits            TEXT,
  injected_tokens INTEGER,
  used            INTEGER,
  latency_ms      INTEGER
);
CREATE INDEX IF NOT EXISTS recall_ts ON recall_log(ts);

CREATE TABLE IF NOT EXISTS curation_job(
  id         TEXT PRIMARY KEY,
  stage      TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending',  -- pending|running|done|dead
  key        TEXT UNIQUE,
  payload    TEXT,
  attempts   INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS job_stage_status ON curation_job(stage, status);

CREATE TABLE IF NOT EXISTS dead_job(
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  payload    TEXT,
  attempts   INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL
);

-- Two FTS indexes per corpus (ARCHITECTURE §9.2.1):
--   *_seg : Intl.Segmenter word-segmented text, unicode61 — the Chinese main index
--   *_raw : original text, trigram — English/code/substring fallback
CREATE VIRTUAL TABLE IF NOT EXISTS fts_fact_seg USING fts5(fact_id UNINDEXED, seg, tokenize='unicode61');
CREATE VIRTUAL TABLE IF NOT EXISTS fts_fact_raw USING fts5(fact_id UNINDEXED, text, tokenize='trigram');
CREATE VIRTUAL TABLE IF NOT EXISTS fts_utt_seg  USING fts5(utterance_id UNINDEXED, seg, tokenize='unicode61');
CREATE VIRTUAL TABLE IF NOT EXISTS fts_utt_raw  USING fts5(utterance_id UNINDEXED, text, tokenize='trigram');
