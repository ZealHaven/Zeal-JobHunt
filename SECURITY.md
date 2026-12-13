# Security policy

## Supported versions

Security fixes are applied to the latest `main` branch. There are no separately maintained release branches yet; update to the latest commit before reporting a bug that may already be fixed.

## Reporting a vulnerability

Use GitHub's **private vulnerability reporting** on this repository (Security → Report a vulnerability). If that is unavailable, contact a maintainer privately rather than opening a public issue.

Please include:

- affected version/commit and deployment shape (loopback-only, reverse proxy, shared instance)
- step-by-step reproduction or a proof of concept
- impact you believe is possible
- any suggested fix

You should receive an acknowledgement within 7 days and an update on the fix or mitigation within 30 days. We will coordinate disclosure with you and credit you unless you prefer otherwise.

Do **not** report security issues in public issues, discussions or pull requests.

## Scope

In scope:

- authentication, session handling and OIDC callback validation (`lib/auth.js`)
- per-account isolation and the persona allowlist
- encryption and key handling for CVs and stored provider credentials (`lib/crypto.js`, `lib/ai-profile.js`)
- SSRF and base-URL validation for AI providers (`lib/ai-profile.js`)
- command/process isolation of the `opencode` generation harness (`lib/opencode-runner.js`)
- log redaction and privacy export/erase (`lib/privacy.js`)
- fetch-time input handling and source adapters (`lib/sources.js`)

Out of scope:

- misconfiguration of a deployment (exposing the app directly, weak database passwords, missing TLS at your proxy)
- vulnerabilities in third-party AI providers, Zeal Account or job source sites — report those to their owners
- social engineering and physical access to the host running the app

## Hardening notes for operators

- Bind to loopback (`HOST=127.0.0.1`) and use an authenticating reverse proxy for remote access.
- Set `JOBHUNT_ALLOWED_PERSONAS` to explicit Persona IDs before sharing an instance; the default allows everyone and only guards AI spend.
- Keep `AI_ALLOW_PRIVATE_BASE_URLS=false` unless you intentionally use a local gateway.
- Register one redirect URI per browsed host in Account, and keep `OIDC_CLIENT_SECRET` and `DATA_ENCRYPTION_KEY` only in git-ignored `.env`.
- Keep generated documents and `data/` out of version control; set `DOC_RETENTION_DAYS` to a suitable retention window.
