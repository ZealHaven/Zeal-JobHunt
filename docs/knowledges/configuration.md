# Configuration

Copy `.env.example` to `.env` and edit it. `.env` is git-ignored; the app loads it at startup through `node --env-file-if-exists=.env`. Everything not listed here has a safe default.

## HTTP listener

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `5101` | HTTP port. |
| `HOST` | `127.0.0.1` | Bind address. Change to `0.0.0.0` only behind an authenticating reverse proxy. |
| `CHROME_PATH` | auto-detect | Path to Chrome/Chromium for PDF export. |

## Sign-in

| Variable | Default | Purpose |
|---|---|---|
| `JOBHUNT_LOCAL_AUTH` | off (`0`) | Single-user local sign-in: one fixed persona, no Account round-trip. Enabled by `npm run setup` for fresh clones. Loopback-only — the server refuses to start if `HOST` is not `127.0.0.1`, `localhost` or `::1`. Turn it off and configure OIDC for shared deployments. |

Local sign-in wins over OIDC when both are configured.

## Zeal Account (OIDC) — for shared deployments

Required when `JOBHUNT_LOCAL_AUTH` is off.

| Variable | Purpose |
|---|---|
| `OIDC_ISSUER` | Issuer URL of your Account instance (local/dev front door). Must match Account exactly. |
| `OIDC_ISSUER_PUBLIC` | Optional public issuer for instances where the browsed host differs from the dev issuer. Leave empty for a single-origin deployment. |
| `OIDC_CLIENT_ID` | Client ID registered in Account. |
| `OIDC_CLIENT_SECRET` | Client secret. Keep it only in `.env`. |
| `OIDC_REDIRECT_URI` | Fallback redirect URI; the live flow derives `${APP_ORIGIN}/auth/callback` from the request `Host` and forwarded scheme, so every browsed host needs a registered redirect URI in Account. |

Login uses a BFF pattern: state/nonce/PKCE verifier and tokens stay server-side; the browser receives an opaque HttpOnly session cookie.

## Storage

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string (`postgres://user:pass@127.0.0.1:5432/jobhunt`), or a local SQLite file URL (`file:data/jobhunt.db` / `sqlite:data/jobhunt.db`, requires Node ≥ 22.13). |
| `DATA_ENCRYPTION_KEY` | AES-256-GCM key (32 random bytes as hex: `openssl rand -hex 32`) for master CVs and provider credentials at rest. |

Generated documents are written under `data/generated/<persona-id>/`. The master CV and its timeline live in Postgres (`cv_master`, `cv_structure`), encrypted with `DATA_ENCRYPTION_KEY`. `data/` is git-ignored.

## AI execution

Provider credentials are configured **per account** in Settings — no server-wide provider key. An older server-wide env pair is imported once into the primary account with `npm run ai:import-env -- --persona <sub>`.

| Variable | Default | Purpose |
|---|---|---|
| `AI_ALLOW_PRIVATE_BASE_URLS` | `false` | Allow `http://` and private/loopback provider URLs (e.g. a local gateway). Keep false unless you know what you are allowing. |
| `AI_DAILY_QUOTA` | `20` | Generations allowed per account per day. A per-account `settings.ai_daily_quota` value overrides it; `<= 0` disables the cap. Failed generations are refunded. |
| `AI_TIMEOUT_MS` | `240000` | Per-generation timeout. |
| `AI_MAX_CONCURRENT` | `2` | Global concurrency for generation workers. |
| `AI_ACCOUNT_CONCURRENCY` | `2` | Per-account concurrency. |
| `OPENCODE_BIN` | `opencode` on `PATH` | Harness binary used for generation. |

Generation runs `opencode` in a throwaway HOME/XDG tree with deny-all tools and only the account's provider config in the child environment. Server secrets (DB URL, OIDC secret, encryption key) are never passed to it.

## Entry policy and sources

| Variable | Default | Purpose |
|---|---|---|
| `JOBHUNT_ALLOWED_PERSONAS` | empty (`*`) | Comma-separated Persona IDs allowed entry. Empty allows everyone; set an explicit list before sharing the instance. Currently guards AI spend; read-only API access is not separately gated. |
| `JOBHUNT_PERSONAL_INSTANCE` | `false` | Permits the LinkedIn guest-endpoint and Google News post sources. Enable only for a personal, non-shared instance; respect the source sites' terms and rate limits. |

## Fetch, PDF and retention

| Variable | Default | Purpose |
|---|---|---|
| `FETCH_CACHE_TTL_MS` | `3600000` | Source cache TTL. |
| `FETCH_MIN_INTERVAL_MS` | `1500` | Minimum interval between requests to a source. |
| `PDF_CONCURRENCY` | `2` | Bounded Chrome worker pool size. |
| `PDF_TIMEOUT_MS` | `60000` | Per-PDF timeout. |
| `DOC_RETENTION_DAYS` | `90` | Retention window used by the purge helper. |

## Verification-only variables

Used by the smoke test to check issuer routing; see [verification.md](verification.md).

| Variable | Purpose |
|---|---|
| `JOBHUNT_APP` | Base URL the Playwright suite targets (default `http://127.0.0.1:5101`). |
| `JOBHUNT_PUBLIC_HOST` / `JOBHUNT_PUBLIC_ACCOUNT_ORIGIN` | Public browsed host and the Account origin its flow must target. |
| `JOBHUNT_LOCAL_HOST` / `JOBHUNT_LOCAL_ACCOUNT_ORIGIN` | Local browsed host and its expected Account origin. |

The routing test is skipped unless both pairs are set.
