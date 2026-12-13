# Contributing to JobHunt

Thanks for helping improve JobHunt. By contributing you agree that your contribution is licensed under [AGPL-3.0-only](LICENSE) and that you will follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Before you start

- Read [local setup](docs/knowledges/local-setup.md) and [configuration](docs/knowledges/configuration.md) to get a working instance.
- For bugs and feature proposals, open an issue first so the approach can be agreed before you spend time on code.
- Keep changes focused. One concern per pull request.

## Development workflow

1. Fork/branch from `main`.
2. Make your change. Keep the app dependency-light: runtime code uses Node built-ins and `pg`; new runtime dependencies need a clear justification.
3. Add or update a gate/script test for behavior that can be checked without a live Account or AI provider. Existing gates live in `scripts/*-gate.mjs`; the Playwright smoke suite lives in `e2e/`.
4. Run verification before opening a PR:

   ```bash
   npm run verify
   ```

   Some gates need Postgres, Chrome or a running Account; see [verification](docs/knowledges/verification.md) for the exact requirements. Report anything you could not run in the PR description.

5. Enable the local secret-scan hook:

   ```bash
   git config core.hooksPath .githooks
   ```

## Commit and PR conventions

- Use [Conventional Commits](https://www.conventionalcommits.org/) style: `feat:`, `fix:`, `docs:`, `chore:`, `refactor:`, `test:`.
- Explain *why* in the commit body when it is not obvious from the diff.
- PRs should describe the change, how it was verified (exact commands and results), and any follow-up work.
- Do not commit generated documents, databases, `.env`, credentials or personal CV data. `data/` and `.env` are git-ignored on purpose; do not force-add them.
- Do not add deployment-specific host names, IPs or internal URLs to source or tests. Use environment variables with safe generic defaults.

## Documentation

- User-facing and operator documentation belongs in `docs/knowledges/`; link it from [README.md](README.md).
- Design notes and decision records that are safe for a public repo can also live there.
- Never put secrets, personal data or internal deployment topology in the public repo.

## Reporting problems

- Security vulnerabilities: follow [SECURITY.md](SECURITY.md). Do not open a public issue.
- Bugs and feature requests: open a GitHub issue with reproduction steps and the output of `npm run verify` where relevant.

## License

JobHunt is free software under [AGPL-3.0-only](LICENSE). Note section 13: if you run a modified version as a network service, you must offer its users access to the Corresponding Source of your modified version.
