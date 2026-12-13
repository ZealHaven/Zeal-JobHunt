# Architecture

## Request flow

```
Browser ──► reverse proxy (optional) ──► server.js ──► Postgres
    │                                       │
    │                                       ├─► Zeal Account (OIDC: authorize, token, JWKS)
    │                                       ├─► public job sources (HTTP fetch)
    │                                       └─► opencode ──► account's AI provider
    └──── SSE progress ◄──────────────────────┘
```

`server.js` is the HTTP entry point: it serves the static SPA from `public/`, the JSON API, the OIDC routes and the SSE update stream. Every `/api/*` mutation requires a session; the session is an opaque cookie whose tokens stay server-side.

## Modules

| Module | Responsibility |
|---|---|
| `lib/auth.js` | OIDC BFF: authorize, token exchange, JWKS-verified ID token, session lifecycle, host-derived redirect URIs. |
| `lib/db.js` | PostgreSQL pool, queries, per-persona document directories, migration helpers. |
| `lib/crypto.js` | AES-256-GCM encryption for CVs and provider credentials. |
| `lib/privacy.js` | Redaction of logs/errors, data export, purge and erase. |
| `lib/sources.js` | Job source adapters, deduplication by apply URL, fetch orchestration. |
| `lib/score.js` | Fetch-time filtering, fit/salary/remote/freshness scoring. |
| `lib/cv.js` | Master CV rendering and prompt construction for generation. |
| `lib/md.js` | Markdown handling for CV and letter output. |
| `lib/pdf.js` | Bounded headless-Chrome worker pool for CV → PDF. |
| `lib/ai-profile.js` | Per-account provider CRUD, encryption, model catalog and base-URL safety checks. |
| `lib/opencode-runner.js` | Isolated `opencode run` invocation, JSON event parsing, usage accounting, output redaction. |
| `lib/quota.js`, `lib/rate-limit.js`, `lib/fetch-cache.js`, `lib/fetch-lock.js` | Daily quota, per-source pacing, shared cache and cross-process fetch lease. |
| `lib/ai-errors.js` | Mapping of provider/harness errors to API responses. |

## Data model

Schema in `migrations/0001_init.sql` … `0007_ai_providers.sql`. Tables:

- Identity: `personas`, `allowlist`, `auth_flows`, `sessions`, `deletion_audit`
- Vacancies: `vacancies`, `vacancy_state`, `scrapped`, `fetch_runs`, `source_cache`, `fetch_locks`
- Documents: `docs`, `cv_master`, `cv_structure`
- AI: `ai_providers`, `ai_usage`
- Other: `settings`

Rows are keyed by OIDC `sub` where the data is personal; the vacancy feed can be shared between personas.

## Data and external boundaries

- **At rest:** master CV, CV structure and provider credentials are encrypted. Generated files live in a git-ignored `data/` directory and are indexed in the `docs` table.
- **Outbound:** public job source endpoints, the configured Account issuer, and the AI provider chosen per account. No telemetry is sent to the maintainers.
- **Process isolation:** generation spawns `opencode` with a throwaway HOME/XDG, deny-all tools, a minimal child environment and a timeout; at most two runs concurrently (configurable).
- **Logging:** errors are redacted of tokens, emails and similar secrets before being written.

## Packaging

There is no build step: `public/` is served directly. `scripts/` holds migrations, one-off imports, gates and the agent-skills manifest installer. The dependency footprint is `pg` at runtime and Playwright for the smoke suite.
