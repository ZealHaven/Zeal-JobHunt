# Local setup

## Prerequisites

| Requirement | Notes |
|---|---|
| Node.js ≥ 22.13 | Built-in `fetch` and `node:sqlite`; `npm install` pulls `pg` (runtime) and Playwright (dev). |
| PostgreSQL or SQLite | Use an existing Postgres server, the bundled compose file, or built-in SQLite (`DATABASE_URL=file:data/jobhunt.db`, step 2). |
| Chrome / Chromium | Only for PDF export. Without it, CVs fall back to Markdown download. |
| `opencode` v2 | Only for CV/letter generation. Set `OPENCODE_BIN` if it is not on `PATH`. |
| Zeal Account | Only for shared/multi-user deployments. Local use needs no Account. |

## 1. Install and configure

```bash
git clone https://github.com/ZealHaven/Zeal-JobHunt.git
cd Zeal-JobHunt
npm install
npm run setup
```

`npm run setup` creates `.env` from `.env.example`, generates `DATA_ENCRYPTION_KEY`, enables local single-user sign-in, checks Postgres and applies migrations. It is safe to re-run; an existing `.env` is not overwritten. On a terminal it also asks for your country (used to filter locations) and, optionally, an AI provider.

If you prefer doing it by hand:

```bash
cp .env.example .env
# set DATABASE_URL, then:
openssl rand -hex 32   # paste into DATA_ENCRYPTION_KEY
npm run migrate
```

## 2. Create the database

With an existing Postgres:

```sql
CREATE ROLE jobhunt LOGIN PASSWORD 'choose-a-password';
CREATE DATABASE jobhunt OWNER jobhunt;
```

Match that role, password and database in `DATABASE_URL` (the example uses `jobhunt:jobhunt`). Then `npm run migrate` if you did not run `npm run setup`. `npm run setup` prints these statements when the server answers but the role/database is missing.

Without a local Postgres, `npm run setup` offers to start the bundled one:

```bash
docker compose up -d db        # or answer "y" in the wizard
```

It listens on `127.0.0.1:5433` (5432 is often taken). The wizard rewrites `DATABASE_URL` in `.env` to `postgres://jobhunt:jobhunt@127.0.0.1:5433/jobhunt`, waits for the container and then applies migrations — no manual edit needed.

For a single-host local install without Postgres or Docker, set `DATABASE_URL=file:data/jobhunt.db` in `.env` and run `npm run setup` (or `npm run migrate`). It uses Node's built-in `node:sqlite` (Node ≥ 22.13) with no extra dependencies.

## 3. Run

```bash
npm start                       # node --env-file-if-exists=.env server.js
```

Open <http://127.0.0.1:5101>. The default bind is loopback only. To expose the app, set `HOST=0.0.0.0`, disable local sign-in (`JOBHUNT_LOCAL_AUTH=0`), configure OIDC, and put an authenticating reverse proxy in front of it; do not expose it directly.

## 4. First use in the browser

1. You are signed in automatically as the local user. No Account instance or password is involved.
2. Open the **CV** tab and build your master CV timeline, or use **Import from Markdown…** to adopt an existing Markdown CV. A placeholder template is shown on first run. Everything downstream reads it, so accuracy matters.
3. Open **Settings → AI providers** and add at least one provider: an API key (OpenAI/Anthropic-compatible, including gateways) or an `opencode auth export` bundle. Verify, pick a model and save. The top-bar model pill switches the default.
4. Check **Settings → My location**: your country decides which postings are reachable, and **Onsite cities** lists places you will relocate to (e.g. `Jakarta, Makkah, Madinah`). `npm run setup` asks for the country once.
5. Click **Update vacancies** on the main tab. Fetch progress and a retained summary appear under the toolbar.

Your master CV and generated documents are per account and git-ignored: the CV lives in Postgres (encrypted), generated docs under `data/generated/`. Retention for generated documents is controlled by `DOC_RETENTION_DAYS`.

Local sign-in is one fixed persona. If you need separate accounts, per-account data isolation or an allowlist, use the shared deployment below.

## Shared multi-user deployment

1. Set `JOBHUNT_LOCAL_AUTH=0` and fill in the `OIDC_*` values in `.env`.
2. Register an OIDC client in your Account instance with:
   - client ID matching `OIDC_CLIENT_ID`
   - redirect URIs for **every host** the app is browsed on: `<origin>/auth/callback`. The live flow derives the URI from the request `Host` and forwarded scheme; `OIDC_REDIRECT_URI` is only a fallback.
3. Register both `http://127.0.0.1:5101/auth/callback` and `http://localhost:5101/auth/callback` during development — the two hosts are different origins to the OIDC client and a missing one fails with `invalid redirect_uri`.
4. `OIDC_ISSUER_PUBLIC` is optional; set it when the public issuer differs from the local one (see [configuration.md](configuration.md)).
5. Set `JOBHUNT_ALLOWED_PERSONAS` to explicit Persona IDs before exposing the app to others; empty allows everyone.

On the first signed-in request the persona is mirrored into the local `personas` table. Login uses a BFF pattern: state/nonce/PKCE verifier and tokens stay server-side; the browser receives an opaque HttpOnly session cookie.

## Troubleshooting

- **`JOBHUNT_LOCAL_AUTH is for single-user local use, but HOST=… is not loopback`** — expected. Set `JOBHUNT_LOCAL_AUTH=0` and configure OIDC, or bind to `127.0.0.1`.
- **`cannot start — cannot reach Postgres at …`** — nothing is listening on that host/port. `docker compose up -d db` (then point `DATABASE_URL` at port 5433) or re-run `npm run setup`.
- **`cannot start — the database … does not exist` / role rejected** — create the role and database (step 2) and match `.env`.
- **`cannot start — the schema is missing`** — `npm run migrate` (or `npm run setup`).
- **`npm run smoke` fails with `Executable doesn't exist …`** — Playwright downloads browsers separately: `npx playwright install chromium` once per machine.
- **`npm run smoke`/`verify` waits for port 5101** — the runner reads `PORT` from `.env`; if you set `JOBHUNT_APP`, it must match the running instance.
- **401 on every API call / redirect loop** — with OIDC, check that the Account client ID, secret and issuer match, and that the browsed host's redirect URI is registered.
- **`invalid redirect_uri` after clicking Sign in** — the browsed host (e.g. `127.0.0.1`) does not have a registered callback in Account; register it or browse the registered host.
- **No PDF, only Markdown** — Chrome/Chromium is not on `PATH`; set `CHROME_PATH`.
- **Generation fails immediately** — the account has no verified provider, or `opencode` is missing/`OPENCODE_BIN` is wrong.
- **Missing tables** — rerun `npm run migrate` (or `npm run setup`).
- **`.env` seems ignored** — an exported shell variable wins over the file (`node --env-file` semantics). `unset HOST PORT DATABASE_URL` or export the value you want.
