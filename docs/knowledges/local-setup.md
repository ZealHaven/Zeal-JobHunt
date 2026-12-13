# Local setup

## Prerequisites

| Requirement | Notes |
|---|---|
| Node.js ≥ 22 | Built-in `fetch`; `npm install` pulls `pg` (runtime) and Playwright (dev). |
| PostgreSQL | Create a role and database for the app; see step 2. |
| `opencode` v2 | Used with `--standalone` to run generation with the account's own provider credentials. Set `OPENCODE_BIN` if it is not on `PATH`. |
| Chrome / Chromium | Only for PDF export. Without it, CVs fall back to Markdown download. |
| Zeal Account | JobHunt delegates login to an Account OIDC instance. |

## 1. Install and configure

```bash
git clone https://github.com/ZealHaven/Zeal-JobHunt.git
cd Zeal-JobHunt
npm install
cp .env.example .env
```

Edit `.env`. At minimum set:

- `DATABASE_URL` — e.g. `postgres://jobhunt:jobhunt@127.0.0.1:5432/jobhunt`
- `DATA_ENCRYPTION_KEY` — generate with `openssl rand -hex 32`; used for CVs and stored provider credentials at rest
- `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URI` — match your Account instance
- `JOBHUNT_ALLOWED_PERSONAS` — leave empty for open entry; set explicit Persona IDs before exposing the app to others

See [configuration.md](configuration.md) for the full list, including optional values that already have safe defaults. `.env` is git-ignored; never commit it.

## 2. Create the database

```sql
CREATE ROLE jobhunt LOGIN PASSWORD 'choose-a-password';
CREATE DATABASE jobhunt OWNER jobhunt;
```

Then apply the schema:

```bash
npm run migrate
```

Migrations are idempotent and live in `migrations/`.

## 3. Register the OIDC client

In your Account instance, register a client with:

- client ID matching `OIDC_CLIENT_ID`
- redirect URI `${APP_ORIGIN}/auth/callback`, where `APP_ORIGIN` is the origin users browse (the live flow derives it from the request `Host` and forwarded scheme; `OIDC_REDIRECT_URI` is only a fallback)

If the app is reachable on more than one host, register a redirect URI for each one. `OIDC_ISSUER_PUBLIC` is optional when the issuer differs by host; see [configuration.md](configuration.md).

## 4. Run

```bash
npm start                       # node --env-file-if-exists=.env server.js
```

Open <http://127.0.0.1:5101>. The default bind is loopback only. To expose the app, set `HOST=0.0.0.0` and put an authenticating reverse proxy in front of it; do not expose it directly.

## 5. First use in the browser

1. Log in through Account. The first signed-in user is mirrored into the local `personas` table.
2. Open the **CV** tab and build your master CV timeline, or use **Import from Markdown…** to adopt an existing `data/master-cv.md`. A placeholder template is seeded on first run. Everything downstream reads this file, so accuracy matters.
3. Open **Settings → AI providers** and add at least one provider: an API key (OpenAI/Anthropic-compatible, including gateways) or an `opencode auth export` bundle. Verify, pick a model and save. The top-bar model pill switches the default.
4. Click **Update vacancies** on the main tab. Fetch progress and a retained summary appear under the toolbar.

Your master CV and generated documents under `data/` are local and git-ignored. Retention for generated documents is controlled by `DOC_RETENTION_DAYS`.

## Troubleshooting

- **401 on every API call / redirect loop** — check that the Account client ID, secret and issuer match, and that the browsed host's redirect URI is registered.
- **No PDF, only Markdown** — Chrome/Chromium is not on `PATH`; set `CHROME_PATH`.
- **Generation fails immediately** — the account has no verified provider, or `opencode` is missing/`OPENCODE_BIN` is wrong.
- **Missing tables** — rerun `npm run migrate`.
