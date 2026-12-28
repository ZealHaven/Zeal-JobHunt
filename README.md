# JobHunt

[![CI](https://github.com/ZealHaven/Zeal-JobHunt/actions/workflows/ci.yml/badge.svg)](https://github.com/ZealHaven/Zeal-JobHunt/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)

Self-hosted job-hunting assistant. It fetches vacancies from public job boards, scores them against your own master CV, and generates a tailored CV (PDF) and cover letter using an AI provider you configure for your account.

Your vacancies, notes and generated documents live in your own PostgreSQL or local SQLite database. The app does make outbound requests: job sources are fetched from their public endpoints, login uses your Zeal Account instance, and CV/letter generation sends your master CV and the job text to the AI provider you selected. Nothing is sent to the project maintainers.

## Features

- **Vacancy feed** — Working Nomads, Arc, Remotive, Jobicy, Arbeitnow, HN "Who is hiring?", KerjaBoard/Satrio, Dealls, DXC, Aramco, LinkedIn public job search and LinkedIn posts discovered via Google News. Deduplicated by apply URL, searchable, with status tracking (new → applied → interview → offer/rejected), starring, notes and "not suitable" flags. One update runs at a time.
- **Fetch-time filtering** — every posting is scored against your CV and location before it is stored. Built-in screens reject interest-based finance, alcohol, gambling, pork/non-halal food, tobacco, adult content and music/entertainment roles; your own rejection reasons, location restrictions, seniority and domain mismatches apply too. Details: [scoring and filtering](docs/knowledges/scoring-and-filtering.md).
- **Value-first ranking** — `value = (60% fit + 25% salary + 15% remote) × freshness`, switchable to newest-first. The score badge shows its breakdown.
- **One-click documents** — a job-tailored CV exported as PDF (headless Chrome) plus a 250–350 word cover letter as plain text. Also works from a pasted job description. Documents live together in one tab with view/copy/download/delete.
- **Live progress** — updates stream progress and a retained result summary to the browser (added / removed / filtered / rejected, sources scanned, failures).
- **Per-account AI providers** — OpenAI- or Anthropic-compatible API keys or an `opencode auth export` bundle, stored encrypted per account; the server does not hold a provider key.
- **Multi-tenant** — login through Zeal Account (OIDC), session cookies, per-account data isolation, an optional persona allowlist, and privacy export/erase/purge.

## Requirements

- Node.js ≥ 22.13 (built-in `fetch` and `node:sqlite`) and either PostgreSQL or SQLite (`DATABASE_URL=file:data/jobhunt.db`). The only runtime dependency is `pg`.
- [`opencode`](https://opencode.ai) v2 on the server (`OPENCODE_BIN` if not on `PATH`) for AI generation. Each account adds its own provider in Settings.
- Google Chrome or Chromium for CV → PDF export (`google-chrome` on `PATH`, or set `CHROME_PATH`). Without it, CVs are downloadable as Markdown instead.
- A [Zeal Account](https://github.com/ZealHaven/Zeal-Account) instance only for shared or multi-user deployments. A fresh clone runs as a single local user without one.

## Quick start

```bash
git clone https://github.com/ZealHaven/Zeal-JobHunt.git
cd Zeal-JobHunt
npm install
npm run setup                 # creates .env, checks Postgres, applies migrations
npm start
```

Open <http://127.0.0.1:5101>. No Account instance is needed: `npm run setup` enables local single-user sign-in (`JOBHUNT_LOCAL_AUTH=1`), which is loopback-only. On first use: build your master CV in the CV tab, set your country in Settings, add an AI provider in Settings, then click **Update vacancies**. Full walkthrough: [local setup](docs/knowledges/local-setup.md).

Postgres is the default for shared deployments. If you do not have one, answer "y" when `npm run setup` offers the bundled instance — it starts Docker Postgres on port 5433 and points `DATABASE_URL` at it. For a zero-dependency single-host install without Postgres or Docker, set `DATABASE_URL=file:data/jobhunt.db` in `.env` before running `npm run setup`.

For a shared deployment, set `JOBHUNT_LOCAL_AUTH=0` and configure `OIDC_*` against your Account instance; see [local setup](docs/knowledges/local-setup.md#shared-multi-user-deployment).

The app binds to loopback by default; set `HOST` only if you deliberately expose it, and put a reverse proxy with authentication in front of it.

## Documentation

| Topic | Document |
|---|---|
| Install and first run | [Local setup](docs/knowledges/local-setup.md) |
| Manual install (step by step) | [INSTALL.md](INSTALL.md) |
| Environment variables | [Configuration](docs/knowledges/configuration.md) |
| Modules, data flow, schema | [Architecture](docs/knowledges/architecture.md) |
| Filtering, scoring, value formula | [Scoring and filtering](docs/knowledges/scoring-and-filtering.md) |
| Gates and test suites | [Verification](docs/knowledges/verification.md) |
| Agent skills | [Project skills](docs/knowledges/project-skills.md) |
| Planned structured CV editor | [CV editor design](docs/knowledges/cv-editor-design.md) · [mockup](docs/knowledges/cv-menu-mockup.html) |

## Development

```bash
npx playwright install chromium   # once per machine
npm run verify      # secret scan + syntax + gates + Playwright smoke
npm run smoke       # Playwright smoke only (needs a running app)
npm run skills      # materialize declared agent skills
```

Some gates need a live Account instance, Postgres or Chrome; see [verification](docs/knowledges/verification.md). Contributions are welcome — read [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md) first.

## License

[AGPL-3.0-only](LICENSE). If you modify JobHunt and run it as a network service, section 13 of the AGPL requires you to offer users of that service access to the Corresponding Source of your modified version.
