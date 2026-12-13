-- Zeal JobHunt initial schema (Plan 3, Phase B).
--
-- Multi-tenant from day one: everything a person owns is keyed by
-- `persona_id` = the Zeal Account Persona ID (OIDC `sub`). The vacancy
-- feed itself is GLOBAL (fetched once, shared); per-persona visibility
-- (fit scoring, thresholds, sharia/not-suitable reasons) is computed
-- per persona at read/fetch time against that persona's CV — see
-- docs/knowledges/architecture.md (multi-account data model).

-- Personas seen by this product (mirrored from Account claims on login).
CREATE TABLE IF NOT EXISTS personas (
  sub          TEXT PRIMARY KEY,
  display_name TEXT,
  last_login_at BIGINT
);

-- Global vacancy feed: raw postings, deduped by (source, ext_id)/url_hash.
-- No per-persona columns here by design.
CREATE TABLE IF NOT EXISTS vacancies (
  id          BIGSERIAL PRIMARY KEY,
  source      TEXT NOT NULL,
  ext_id      TEXT NOT NULL,
  title       TEXT NOT NULL,
  company     TEXT,
  location    TEXT,
  salary      TEXT,
  salary_min  INTEGER,
  salary_max  INTEGER,
  remote_kind TEXT DEFAULT 'unknown',
  url         TEXT,
  tags        TEXT DEFAULT '[]',
  description TEXT,
  posted_at   BIGINT,
  fetched_at  BIGINT,
  url_hash    TEXT UNIQUE,
  UNIQUE (source, ext_id)
);

-- Per-persona state on a vacancy (status pipeline, notes, flags).
CREATE TABLE IF NOT EXISTS vacancy_state (
  persona_id   TEXT NOT NULL REFERENCES personas (sub) ON DELETE CASCADE,
  vacancy_id   BIGINT NOT NULL REFERENCES vacancies (id) ON DELETE CASCADE,
  status       TEXT DEFAULT 'new',
  starred      INTEGER DEFAULT 0,
  notes        TEXT DEFAULT '',
  unsuitable   INTEGER DEFAULT 0,
  unfit_reason TEXT DEFAULT '',
  updated_at   BIGINT,
  PRIMARY KEY (persona_id, vacancy_id)
);

-- Per-persona rejects: fit/location/sharia/not-suitable rejections. The
-- reason keywords stay alive after the job itself is deleted, so they
-- keep working on the next fetch (same semantics as the SQLite original).
CREATE TABLE IF NOT EXISTS scrapped (
  persona_id  TEXT NOT NULL REFERENCES personas (sub) ON DELETE CASCADE,
  url_hash    TEXT NOT NULL,
  title       TEXT,
  company     TEXT,
  fit         INTEGER,
  scrapped_at BIGINT,
  reason      TEXT DEFAULT '',
  PRIMARY KEY (persona_id, url_hash)
);

-- Generated documents. `file`/`pdf_file` are paths relative to
-- data/generated/<persona_id>/ (per-persona dirs — no shared blob dir).
CREATE TABLE IF NOT EXISTS docs (
  id          BIGSERIAL PRIMARY KEY,
  persona_id  TEXT NOT NULL REFERENCES personas (sub) ON DELETE CASCADE,
  vacancy_id  BIGINT,
  kind        TEXT NOT NULL,
  title       TEXT,
  model       TEXT,
  file        TEXT NOT NULL,
  pdf_file    TEXT,
  created_at  BIGINT
);

-- Per-persona settings (model, location, fetch threshold, …).
CREATE TABLE IF NOT EXISTS settings (
  persona_id TEXT NOT NULL REFERENCES personas (sub) ON DELETE CASCADE,
  key        TEXT NOT NULL,
  value      TEXT,
  PRIMARY KEY (persona_id, key)
);

-- Master CV + structured timeline, encrypted at rest (AES-256-GCM,
-- DATA_ENCRYPTION_KEY) — CV text is the most sensitive data in the
-- Zeal family (decision #7 in the plan).
CREATE TABLE IF NOT EXISTS cv_master (
  persona_id   TEXT PRIMARY KEY REFERENCES personas (sub) ON DELETE CASCADE,
  content_enc  TEXT NOT NULL,
  updated_at   BIGINT
);

CREATE TABLE IF NOT EXISTS cv_structure (
  persona_id   TEXT PRIMARY KEY REFERENCES personas (sub) ON DELETE CASCADE,
  data_enc     TEXT NOT NULL,
  updated_at   BIGINT
);

-- One row per "Update vacancies" run, per persona (replaces the old
-- in-memory lastFetchResult + localStorage restore).
CREATE TABLE IF NOT EXISTS fetch_runs (
  id           BIGSERIAL PRIMARY KEY,
  persona_id   TEXT NOT NULL REFERENCES personas (sub) ON DELETE CASCADE,
  started_at   BIGINT,
  finished_at  BIGINT,
  summary_json TEXT
);

-- Per-persona AI quota accounting (enforced from Phase C onward).
CREATE TABLE IF NOT EXISTS ai_usage (
  persona_id  TEXT NOT NULL REFERENCES personas (sub) ON DELETE CASCADE,
  day         TEXT NOT NULL,
  generations INTEGER DEFAULT 0,
  tokens      INTEGER DEFAULT 0,
  PRIMARY KEY (persona_id, day)
);

-- Zeal Account OIDC: single-use state/nonce/PKCE + server-side sessions.
-- Tokens stay here; the browser only ever holds the opaque session cookie.
CREATE TABLE IF NOT EXISTS auth_flows (
  state      TEXT PRIMARY KEY,
  nonce      TEXT NOT NULL,
  verifier   TEXT NOT NULL,
  next       TEXT,
  created_at BIGINT NOT NULL,
  used       INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sessions (
  id            TEXT PRIMARY KEY,
  persona_id    TEXT NOT NULL,
  claims_json   TEXT NOT NULL,
  access_token  TEXT,
  refresh_token TEXT,
  expires_at    BIGINT NOT NULL,
  created_at    BIGINT NOT NULL
);
