# Scoring and filtering

The app is built around one rule: your list should only contain jobs you can actually get. Filtering happens at **fetch time**, before a posting is stored.

## Fetch-time validity check

Every fetched job is scored against your master CV and location; anything below the **Fetch filter** threshold (Settings, default fit ≥ 40) is rejected on the spot. LinkedIn posts are prose rather than dense skill lists, so they are judged at fit ≥ 15 — location, seniority, domain and your own "not suitable" reasons still apply at full strength. Rejected jobs are re-evaluated on every fetch, so improving your CV or a changed posting can let them in later.

Checks applied at fetch:

- **Sharia screen — always on, every source.** Eight built-in rule sets reject interest-based finance (banks, lending, mortgages, credit, conventional insurance, investments — recognized from the company too), alcohol, gambling and betting, pork and non-halal food, tobacco and vaping, adult content and dating, and music and entertainment. One company/title hit or two distinct description keywords trips it; Islamic-finance roles (e.g. Bank Syariah, takaful) are exempt. It also runs in the review pass and during scoring (a job that slips through is down-scored to fit × 0.15). Your own reasons can only add rejections.
- **Location and work authorization.** Your country (Settings → My location) decides what is reachable: postings restricted to another country or region ("USA Only", "US time zones", "EU", "Remote - APAC") are rejected, while your own country, its hiring cities, your region and "Worldwide"/"Remote"/"Anywhere" pass. Cities you list under **Onsite cities** are never penalized. Leave the country blank to score every location the same. Full-description clauses such as "not considering candidates that need US work authorization" are restrictions unless they name your own country.
- **LinkedIn coverage.** Public guest searches use target roles from your master CV and your country from Settings (a personal instance with no country set falls back to Indonesia and Saudi Arabia), paced with delays and aborts. LinkedIn posts are discovered via Google News RSS (`site:linkedin.com/posts`), unwrapped and read for full text, author, pay range and timestamp; only posts under three days old are fetched. Both sources are gated by `JOBHUNT_PERSONAL_INSTANCE`.
- **Seniority mismatch.** An intern role cannot beat a 15-year Tech Lead CV (× 0.15).
- **Domain mismatch.** Sales/BD roles against an engineering-only CV (× 0.35).
- **Skill fit.** Keyword/skill overlap between the posting and your master CV; title/tag hits weigh more.
- **Your own flags.** Mark a job "Not suitable" with a reason ("salary too low", "US only", "on-site only"). The reason's keywords become rejection criteria on the next update and down-score matching jobs already in your list (fit × 0.15). Flagged jobs stay visible with a red banner; hide them with "hide flagged". Reasons survive scraping and keep working after the original job is deleted.
- **Review pass.** Every update re-checks jobs still in status `new` (excluding ones you flagged manually): those that now trip a reason or fall below the Fetch filter are scrapped. Jobs moved to applied/interview/offer/rejected are never touched. Closed postings are not auto-detected — delete them manually.

## Value-first sorting

Stored jobs are ranked most valuable first (switchable to newest-first):

```
value = (60% fit + 25% salary + 15% remote) × freshness
```

- **Fit (60%)** — how well the posting matches your CV, penalized for seniority, domain and location mismatches. "Likely to get the job".
- **Salary (25%)** — log scale $30k→$300k, normalized to USD/year across currencies; unstated salary is neutral 50.
- **Remote (15%)** — remote 100, unstated 50, on-site 0.
- **Freshness** — within a week ×1.0; up to two weeks ×0.8; ×0.4 within a month; ×0.2 beyond. Jobs without a posting date are not penalized.

Hover the score badge on a card for its breakdown. Scores recompute from your master CV after you edit it.

## Live progress and result summary

**Update vacancies** streams progress over Server-Sent Events: each source shows a live state (`listing 23/49`, `reading details 1858/2199`), an elapsed timer and an `n/12 sources finished` counter. The result stays on screen with added / removed / filtered / rejected counts, postings scanned, duration and any failed source with its error; the last summary is restored from `localStorage` after reload. Only one update runs at a time — a second click returns `409`.
