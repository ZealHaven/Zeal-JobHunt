-- Plan 3 Phase C: shared-feed TTL cache + distributed lease lock
-- This replaces the in-process fetchRunning flag with a cross-process lock
-- and implements the shared-feed TTL cache (Plan 3 decision 3).

CREATE TABLE IF NOT EXISTS source_cache (
  source_key TEXT PRIMARY KEY,
  payload JSONB NOT NULL,
  fetched_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS fetch_locks (
  slot TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);

-- Index for expired-lock cleanup is the PRIMARY KEY itself.