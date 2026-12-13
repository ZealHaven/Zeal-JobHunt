-- Plan 4: per-account AI providers executed through the OpenCode harness.
-- Additive: no existing table changes, no data backfill (the one-shot
-- scripts/import-ai-env.mjs copies the old server env into the primary persona).
CREATE TABLE IF NOT EXISTS ai_providers (
  id           BIGSERIAL PRIMARY KEY,
  persona_id   TEXT NOT NULL REFERENCES personas (sub) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('api-key', 'opencode-auth')),
  provider     TEXT NOT NULL,              -- openai | anthropic | opencode
  label        TEXT NOT NULL,
  base_url     TEXT,                       -- api-key only
  api_key_enc  TEXT,                       -- api-key only (AES-256-GCM)
  auth_enc     TEXT,                       -- opencode-auth bundle (AES-256-GCM)
  key_hint     TEXT NOT NULL DEFAULT '',
  model        TEXT NOT NULL,
  is_default   BOOLEAN NOT NULL DEFAULT false,
  created_at   BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL,
  CONSTRAINT ai_provider_shape CHECK (
    (kind = 'api-key'
      AND base_url IS NOT NULL AND api_key_enc IS NOT NULL AND auth_enc IS NULL) OR
    (kind = 'opencode-auth'
      AND auth_enc IS NOT NULL AND api_key_enc IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS ai_providers_label
  ON ai_providers (persona_id, label);

-- Exactly one default per persona, enforced by the database.
CREATE UNIQUE INDEX IF NOT EXISTS ai_providers_one_default
  ON ai_providers (persona_id) WHERE is_default;
