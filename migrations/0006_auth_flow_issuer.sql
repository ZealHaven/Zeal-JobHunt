-- Per-flow issuer: JobHunt can be reached on a local and a public origin.
-- Account resolves its issuer per request host, so the flow must remember
-- which issuer it was started with and verify the returned ID token against
-- that same issuer.
ALTER TABLE auth_flows ADD COLUMN IF NOT EXISTS issuer TEXT;
