-- Plan 3, Decision 4: Productization — authoritative allowlist.
-- Idempotent: safe to re-run. Implements per-persona AI access control.
CREATE TABLE IF NOT EXISTS allowlist (
  persona_id TEXT PRIMARY KEY,
  created_at BIGINT NOT NULL
);
