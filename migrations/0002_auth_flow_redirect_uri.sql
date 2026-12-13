-- Per-flow redirect_uri (Plan 3): derived from the request Host at
-- /auth/login so the session cookie lands on the host the user is actually
-- browsing (localhost:5101, jobhunt.local, the tailscale name, …) instead
-- of a single configured host. fosite matches registered redirect URIs
-- exactly, so a spoofed Host can only produce an unregistered URI and fail
-- the exchange — no open redirect.
ALTER TABLE auth_flows ADD COLUMN IF NOT EXISTS redirect_uri TEXT;
