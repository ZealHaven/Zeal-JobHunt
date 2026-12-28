# Verification

`npm run verify` is the definition-of-done command. It runs, in order:

| Step | Command | Needs |
|---|---|---|
| Secret / PII scan | `npm run secret-scan` — every tracked file, via `scripts/secret-scan.mjs --all` | nothing |
| Syntax check | `npm run check:syntax` — `node --check` on all JS files | nothing |
| Harness gate | `npm run opencode-gate` — stub `opencode` binary proves isolation, env hygiene, prompting, JSON parsing and cleanup | nothing |
| SQLite gate | `npm run gate:sqlite` — runs `migrate.mjs`, `setup.mjs`, DDL translation guards, overlapping transactions, CRUD, locks, quota, providers and erasure against temp SQLite DBs | nothing (Node ≥ 22.13) |
| Model catalog gate | `npm run gate:ai` — OpenAI/Anthropic-compatible catalog clients, cache isolation, base-URL safety; no inference | nothing |
| Env import gate | `npm run gate:ai-import` — fake server env into a throwaway persona; encryption and idempotency | PostgreSQL or SQLite, `DATA_ENCRYPTION_KEY` |
| Quota gate | `npm run gate:quota` — per-account override, 429 cap, and refund on failed generation | PostgreSQL or SQLite |
| Fetch gate | `npm run gate:fetch` — cache, limiter and distributed lock | PostgreSQL or SQLite, migrations applied |
| PDF gate | `npm run gate:pdf` — bounded Chrome worker pool | Chrome/Chromium on `PATH` or `CHROME_PATH` |
| Privacy gate | `npm run gate:privacy` — export → purge → erase → idempotent erase on a throwaway persona | PostgreSQL or SQLite, `DATA_ENCRYPTION_KEY` |
| Smoke | `npm run smoke` — Playwright against the running app | a running JobHunt + `npx playwright install chromium` once |

Two further gates are intentionally **not** in the chain because they need two live identities:

- `npm run gate:auth` — OIDC login loop against a running Account.
- `npm run gate:tenant` — two personas × two identities, cross-checking isolation on a shared feed.

## Smoke test configuration

`playwright.config.mjs` derives the target from `.env` (`PORT`, or `JOBHUNT_APP` to override) and starts the server if needed. Two modes are covered: local single-user sign-in (the default from `npm run setup`) and OIDC. The issuer-routing test is skipped unless you provide your own hosts:

```bash
JOBHUNT_PUBLIC_HOST=job.example \
JOBHUNT_PUBLIC_ACCOUNT_ORIGIN=https://account.example \
JOBHUNT_LOCAL_HOST=localhost \
JOBHUNT_LOCAL_ACCOUNT_ORIGIN=http://account.example \
npm run smoke
```

No host names are baked into the test suite. The OIDC issuer values in `.env` must match what Account advertises for those hosts.

Playwright browsers are not downloaded by `npm install`; install them once:

```bash
npx playwright install chromium
```

Each browser smoke test captures and attaches a full-page screenshot under `test-results/` (git-ignored).

## Pre-commit protection

`.githooks/pre-commit` runs `scripts/secret-scan.mjs` on the staged set. Enable it once per clone:

```bash
git config core.hooksPath .githooks
```

The scanner rejects private keys, JWTs, common provider tokens, credential assignments, personal email/phone patterns and this project's PII canaries. CI does not install the hook; it re-runs the scan over all tracked files.

## Continuous integration

`.github/workflows/ci.yml` runs the dependency-free part of the chain on pushes and pull requests: secret scan, syntax check, harness gate, SQLite gate, then `npm run skills` + `npm run skills -- --check` against the public skill source. Gates requiring a configured database, Account or Chrome, and the Playwright smoke suite, remain local/manual — see the table above.
