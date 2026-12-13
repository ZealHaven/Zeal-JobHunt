-- Plan 3 Phase D: privacy & retention controls
-- Idempotent table that records every right-to-erasure operation.
-- persona_hash is a salted SHA-256 of the persona sub, never the raw value.
-- Data never exposes the raw OIDC subject, making it safe to keep alongside
-- an export of the audit table in a different system.
CREATE TABLE IF NOT EXISTS deletion_audit (
  persona_hash TEXT PRIMARY KEY,
  deleted_at   BIGINT NOT NULL,
  summary_json TEXT NOT NULL
);

-- Comments: This table implements Plan 3 decision on privacy/retention.
-- Every deletionPersonaData() call records one row: the hash of the
-- persona whose data was erased, the epoch-ms timestamp of deletion,
-- and a JSON summary of counts per table + filesRemoved.
