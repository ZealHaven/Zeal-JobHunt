# Manual installation

Step-by-step setup without the `npm run setup` wizard. For the guided path and
the first-use walkthrough, see the [README](README.md#quick-start) and
[local setup](docs/knowledges/local-setup.md).

`npm run setup` performs steps 2–4 for you, generates `DATA_ENCRYPTION_KEY` and
optionally asks for your country and an AI provider. Use this page when you want
to see or control every change.

## Requirements

| Requirement | Notes |
|---|---|
| Node.js ≥ 22.13 | `node -v` — the app uses built-in `fetch` and `node:sqlite` (unflagged from 22.13). |
| PostgreSQL or SQLite | An existing Postgres server, Docker for the bundled one, or built-in SQLite via `file:`/`sqlite:` URL (step 3). |
| Chrome / Chromium | Optional. Needed for CV → PDF; without it CVs download as Markdown. Set `CHROME_PATH` if it is not on `PATH`. |
| `opencode` v2 | Optional. Needed for CV / cover-letter generation. Set `OPENCODE_BIN` if it is not on `PATH`. |
| Zeal Account | Not needed for a local single-user install. Only for shared deployments (last section). |

## 1. Clone and install

```bash
git clone https://github.com/ZealHaven/Zeal-JobHunt.git
cd Zeal-JobHunt
npm install
```

`pg` is the only runtime dependency. `@playwright/test` is a dev dependency and
its browsers are not downloaded by `npm install` (see Verification).

## 2. Create `.env`

```bash
cp .env.example .env
openssl rand -hex 32        # copy the output into DATA_ENCRYPTION_KEY
```

Edit `.env` and set at least:

```dotenv
PORT=5101
HOST=127.0.0.1              # loopback only; required while JOBHUNT_LOCAL_AUTH=1
JOBHUNT_LOCAL_AUTH=1        # single local user, no password, no Account
DATABASE_URL=postgres://jobhunt:choose-a-password@127.0.0.1:5432/jobhunt
# Or for zero-dependency local SQLite (no Postgres/Docker needed):
# DATABASE_URL=file:data/jobhunt.db
DATA_ENCRYPTION_KEY=<the 64 hex characters from openssl>
```

Every other value has a safe default; the full list is in
[configuration](docs/knowledges/configuration.md).

> **Keep `.env` safe and backed up.** `DATA_ENCRYPTION_KEY` encrypts your master
> CV and provider credentials in the database. If it is lost, that data cannot be
> decrypted — even with a database backup.

> **Shell variables win over `.env`.** `node --env-file` does not override an
> exported variable. If a value seems ignored, check `env | grep -E 'HOST|PORT|DATABASE_URL'`.

## 3. Create the database

### Option A — existing PostgreSQL

Create the role and database once, as a superuser:

```sql
CREATE ROLE jobhunt LOGIN PASSWORD 'choose-a-password';
CREATE DATABASE jobhunt OWNER jobhunt;
```

Make the password and database name match `DATABASE_URL`.

### Option B — bundled PostgreSQL (Docker)

```bash
docker compose up -d db
```

It listens on `127.0.0.1:5433` (5432 is often already taken), so point
`DATABASE_URL` at it:

```dotenv
DATABASE_URL=postgres://jobhunt:jobhunt@127.0.0.1:5433/jobhunt
```

Wait until it accepts connections:

```bash
docker compose ps          # STATUS: healthy
```

### Option C — local SQLite (no external database)

Requires Node.js ≥ 22.13 (uses the built-in `node:sqlite` module; no extra packages). Point `DATABASE_URL` at a local file in `.env`:

```dotenv
DATABASE_URL=file:data/jobhunt.db
```

`npm run migrate` (or `npm run setup`) creates the file and parent directory automatically. Recommended for single-host personal installs; use PostgreSQL for multi-user or multi-process deployments.

## 4. Apply migrations

```bash
npm run migrate
```

Each migration prints `applied  <file>`. Re-running is safe — applied files are
skipped. Check the state at any time:

```bash
npm run migrate -- --status
```

## 5. Start

```bash
npm start
```

Open <http://127.0.0.1:5101>.

The server checks the database and schema before listening. If something is
wrong it exits with an instruction instead of serving errors:

| Message | Fix |
|---|---|
| `DATABASE_URL is not set — run npm run setup first` | Do step 2. |
| `cannot reach Postgres at host:port/db` | Start PostgreSQL (step 3) or fix `DATABASE_URL`. |
| `the database in … does not exist` / `Postgres rejected the role/password` | Create the role and database (step 3). |
| `the schema is missing in …` | `npm run migrate` (step 4). |
| `cannot bind 0.0.0.0:5101 (EADDRINUSE)` | Another instance holds the port. Stop it or set a different `PORT`. |

Stop the app with `Ctrl+C`.

## 6. First use

1. You are signed in automatically as the local user — no password, no Account.
2. **CV** tab — replace the placeholder template (or **Import from Markdown…**).
   Everything downstream reads it: scoring, generation and PDF.
3. **Settings → My location** — your country, and **Onsite cities** you will
   relocate to (e.g. `Jakarta, Makkah, Madinah`). Postings restricted to other
   countries are rejected at fetch time; leave the country blank to disable
   location filtering.
4. **Settings → AI providers** — add an OpenAI/Anthropic-compatible API key or an
   `opencode auth export` bundle, verify it, pick a model and save. Without a
   provider you can still fetch and browse vacancies, but not generate documents.
5. **Update vacancies** on the main tab. The first run scans all sources and
   takes about a minute.

## Verification (optional)

```bash
npx playwright install chromium   # once per machine
npm run verify
```

That runs the secret scan, syntax check, the SQLite/database/AI/PDF/privacy gates and
the Playwright smoke suite. Locally it ends with `10 passed, 1 skipped`; the
skipped test needs two OIDC hosts. Database gates work on either PostgreSQL or SQLite; see
[verification](docs/knowledges/verification.md) for what each one requires.

## Shared (multi-user) deployment

Local sign-in has no password and only works on loopback. For a shared instance:

1. Set `JOBHUNT_LOCAL_AUTH=0` and fill in the `OIDC_*` values in `.env` against
   your [Zeal Account](https://github.com/ZealHaven/Zeal-Account) instance.
2. Register a client in Account with `OIDC_CLIENT_ID` and a redirect URI for
   **every host** the app is browsed on: `<origin>/auth/callback`.
3. Set `JOBHUNT_ALLOWED_PERSONAS` to the Persona IDs allowed in, before exposing
   the app to anyone else.
4. Keep `HOST=127.0.0.1` and put an authenticating reverse proxy (or a
   Cloudflare Tunnel behind an Access policy) in front of it. Never expose the
   app directly.

Details and troubleshooting: [local setup → shared deployment](docs/knowledges/local-setup.md#shared-multi-user-deployment).

## Next

- [Configuration](docs/knowledges/configuration.md) — every environment variable.
- [Scoring and filtering](docs/knowledges/scoring-and-filtering.md) — how jobs are
  scored against your CV and filtered.
- [Architecture](docs/knowledges/architecture.md) — modules, data flow, schema.
