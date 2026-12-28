import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { q, q1, withTransaction, docsDir, getSetting, setSetting, isSqlite, resolveSqlitePath } from './lib/db.js';
import { encrypt, decrypt } from './lib/crypto.js';
import { parseMarkdown, renderMarkdown, validateStructure, STRUCT_VERSION } from './lib/cv.js';
import { fetchAllSources } from './lib/sources.js';
import { generateDocument, streamModel } from './lib/ai.js';
import { mdToPdf } from './lib/pdf.js';
import { scoreAndSort, scoreOne, buildUnfitCriteria, unfitMatch, SHARIA_CRITERIA, SHARIA_REASONS } from './lib/score.js';
import {
  listProviderRows, getProviderRow, createProvider, updateProvider,
  deleteProvider, setDefaultProvider, listModelsForProvider, publicProvider,
  normalizeProviderInput, profileFromRow, effectiveProvider, discoverModels,
} from './lib/ai-profile.js';
import { AiInputError } from './lib/ai-errors.js';
import { opencodeVersion } from './lib/opencode-runner.js';
import { reserveGeneration, refundGeneration, assertAllowed } from './lib/quota.js';
import { acquireFetchLock, releaseFetchLock } from './lib/fetch-lock.js';
import { exportPersonaData, deletePersonaData, purgeOldDocs } from './lib/privacy.js';
import {
  isConfigured, loginUrl, handleCallback, getSession, destroySession,
  sessionCookie, clearSessionCookie, safeNext, redirectUriFrom, issuerFrom,
  localAuthEnabled, createLocalSession,
} from './lib/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 5101);
const HOST = process.env.HOST || '127.0.0.1';

// Local sign-in has no password, so it must never be reachable off-box.
// Refuse to start instead of silently exposing an unauthenticated app.
const LOOPBACK_HOST = /^(localhost|127(?:\.\d{1,3}){3}|::1|\[::1\]|[a-z0-9.-]+\.localhost)$/i;
if (localAuthEnabled() && !LOOPBACK_HOST.test(HOST)) {
  console.error(
    `[jobhunt] JOBHUNT_LOCAL_AUTH is for single-user local use, but HOST=${HOST} is not loopback.\n` +
    '          Set JOBHUNT_LOCAL_AUTH=0 and configure OIDC_* for a shared deployment.'
  );
  process.exit(1);
}

// Cloudflare's default edge TTL for .js/.css is 4 hours, so after a deploy it
// can pair a fresh index.html with a stale bundle — which used to throw during
// boot and block the 401 → /auth/login redirect. Stamp asset URLs in the shell
// with a content hash: a deploy changes the URL, so neither the edge nor the
// browser can serve a mismatched bundle.
//
// The hash is cached but revalidated against file mtimes: editing public/ while
// the dev server keeps running must update the hash, otherwise the shell
// advertises the old URL and a browser that already cached it serves the stale
// bundle against the new markup (avatar menu stayed broken until a restart).
const VERSIONED_ASSETS = ['/app.js', '/style.css', '/tokens.css'];
let assetVersion = null;
let assetStamp = '';
async function assetFilesStamp() {
  const stats = await Promise.all(
    VERSIONED_ASSETS.map(async (rel) => {
      try {
        const s = await fsp.stat(path.join(PUBLIC_DIR, rel));
        return `${rel}:${s.mtimeMs}:${s.size}`;
      } catch {
        return `${rel}:missing`;
      }
    })
  );
  return stats.join('|');
}
async function getAssetVersion() {
  const stamp = await assetFilesStamp();
  if (assetVersion && stamp === assetStamp) return assetVersion;
  const h = crypto.createHash('sha1');
  for (const rel of VERSIONED_ASSETS) {
    try { h.update(await fsp.readFile(path.join(PUBLIC_DIR, rel))); }
    catch { h.update(rel); }
  }
  assetVersion = h.digest('hex').slice(0, 10);
  assetStamp = stamp;
  return assetVersion;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

// ---------------------------------------------------------------- helpers --

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function fail(res, status, message) {
  json(res, status, { error: message });
}

/** Session cookies are Secure only when the browser is actually on https. */
function secureRequest(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  return proto === 'https' || issuerFrom(req.headers.host).startsWith('https:');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 2_000_000) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

const parseTags = (v) => {
  try {
    return JSON.parse(v || '[]');
  } catch {
    return [];
  }
};

const vacancyView = (row) => ({
  ...row,
  tags: parseTags(row.tags),
  starred: !!row.starred,
  unsuitable: !!row.unsuitable,
});

function slugify(s) {
  return (
    String(s)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'doc'
  );
}

// ---- AI providers (Plan 4) ------------------------------------------------
/** Shape returned by GET /api/settings: metadata only, never secrets. */
async function aiSettings(personaId) {
  const rows = await listProviderRows(personaId);
  const catalogs = await Promise.all(rows.map(async (row) => {
    try {
      return await listModelsForProvider(row, { timeoutMs: 5_000 });
    } catch {
      return [];
    }
  }));
  const providers = rows.map((row, i) => {
    const models = catalogs[i]?.length ? catalogs[i] : [row.model];
    return publicProvider(row, models);
  });
  const defIndex = Math.max(0, rows.findIndex((r) => r.is_default));
  const defRow = rows[defIndex] || null;
  const defModels = providers[defIndex]?.models || [];
  let model = defRow?.model || null;
  let staleModel = null;
  if (model && defModels.length && !defModels.includes(model)) {
    staleModel = model;
    model = defModels[0];
  }
  return {
    providers,
    defaultProviderId: defRow ? Number(defRow.id) : null,
    defaultModel: model,
    // Legacy top-bar fields kept for the existing client contract.
    model,
    models: defModels,
    staleModel,
  };
}

/** Parse an incoming provider body; existing row supplies unchanged secrets. */
function providerInput(body, existingRow = null) {
  const existing = existingRow ? profileFromRow(existingRow) : null;
  return normalizeProviderInput(body, existing);
}

function providerFail(res, e) {
  if (e?.status) return fail(res, e.status, e.message);
  console.error('[ai] provider operation failed:', e);
  return fail(res, 500, 'AI provider operation failed');
}

// Validation calls fetch a user URL; keep a small per-persona fixed window.
const verifyHits = new Map();
function checkVerifyRate(personaId) {
  const now = Date.now();
  const windowMs = 60 * 60_000;
  const hits = (verifyHits.get(personaId) || []).filter((t) => now - t < windowMs);
  if (hits.length >= 20) {
    const e = new AiInputError('Too many provider checks — try again later');
    e.status = 429;
    throw e;
  }
  hits.push(now);
  verifyHits.set(personaId, hits);
  if (verifyHits.size > 500) verifyHits.delete(verifyHits.keys().next().value);
}

/** Candidate's country — jobs restricted to other countries are de-ranked.
 * Empty when the user has not set one (no location filtering). */
async function myCountry(personaId) {
  return getSetting(personaId, 'location', '');
}

/** Cities the candidate accepts onsite work in, whatever their country. */
async function myOnsiteCities(personaId) {
  const raw = await getSetting(personaId, 'onsite_cities', '');
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 20);
}

/** Minimum fit score a job must reach to be stored at fetch time. */
async function fetchMinFit(personaId) {
  const v = Number(await getSetting(personaId, 'fetch_min_fit', '40'));
  return Number.isFinite(v) && v >= 0 ? v : 40;
}

// Fallback for a persona that never saved a CV — keeps fetch/generation
// working on first login (same as the old first-run template seed, now
// returned instead of written to disk).
const MASTER_CV_TEMPLATE = `# [Your Name]

[City, Country] · [phone] · [email] · [linkedin.com/in/you] · [github.com/you]

## Target role

Senior Frontend Engineer / Full-Stack Developer

## Professional summary

3+ years building web applications with React, Next.js, TypeScript and Node.js.
Comfortable owning features end to end: design, implementation, testing, deployment.
Strong focus on performance, accessibility and clean, maintainable code.

## Core skills

- **Frontend:** React, Next.js, TypeScript, Tailwind CSS, Radix UI
- **Backend:** Node.js, Express, PostgreSQL, Prisma, REST APIs
- **Tools:** Git, Docker, Vitest, Playwright, CI/CD (GitHub Actions)
- **Practices:** Agile/Scrum, code review, TDD, accessibility (WCAG)

## Experience

### [Job Title] — [Company], [City] (MM/YYYY – Present)

- Rewrote the checkout flow, reducing page load from 3.2s to 1.1s and lifting conversion by 12%.
- Built a design-system component library used by 4 product teams.
- Mentored 2 junior developers through weekly pairing and code review.

### [Previous Job Title] — [Previous Company], [City] (MM/YYYY – MM/YYYY)

- Shipped a customer dashboard used by 8,000 monthly active users.
- Cut API response times 40% by adding caching and query optimization.

## Education

### [Degree] — [University], [City] (YYYY – YYYY)

## Certifications

- [Certification name] — [Issuer], YYYY

## Projects

- **[Project name]** — [one-line description, tech stack, link]. Impact: [metric if possible].

## Languages

- English (professional working proficiency)
- [Other language] (native)
`;

/** This persona's master CV (decrypted), or the default template if none saved. */
async function readMasterCv(personaId) {
  const row = await q1('SELECT content_enc FROM cv_master WHERE persona_id = ?', [personaId]);
  if (!row) return MASTER_CV_TEMPLATE;
  try {
    return decrypt(row.content_enc);
  } catch {
    return ''; // wrong key / corrupted row: refuse rather than score on garbage
  }
}

async function writeMasterCv(personaId, content) {
  await q(
    `INSERT INTO cv_master (persona_id, content_enc, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (persona_id) DO UPDATE SET content_enc = excluded.content_enc, updated_at = excluded.updated_at`,
    [personaId, encrypt(content), Date.now()]
  );
}

// ---- structured CV (CV tab) -----------------------------------------------
// cv_structure holds the timeline + private notes (encrypted row, like
// cv_master); the master markdown stays what scoring/generation/PDF read.
// sourceHash detects the CV being edited elsewhere (e.g. the Settings
// textarea) so the UI can warn.
const cvHash = (text) => crypto.createHash('sha1').update(String(text), 'utf8').digest('hex');

async function readCvStructureFile(personaId) {
  const row = await q1('SELECT data_enc FROM cv_structure WHERE persona_id = ?', [personaId]);
  if (!row) return null;
  try {
    const data = JSON.parse(decrypt(row.data_enc));
    if (!data || typeof data !== 'object' || !data.structure) return null;
    return data;
  } catch {
    return null;
  }
}

async function writeCvStructureFile(personaId, structure, sourceMd) {
  const data = { version: STRUCT_VERSION, sourceHash: cvHash(sourceMd), structure };
  await q(
    `INSERT INTO cv_structure (persona_id, data_enc, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (persona_id) DO UPDATE SET data_enc = excluded.data_enc, updated_at = excluded.updated_at`,
    [personaId, encrypt(JSON.stringify(data)), Date.now()]
  );
  return data;
}

async function saveStructure(personaId, structure) {
  const markdown = renderMarkdown(structure);
  // The old `.bak` file backup is gone: overwriting the cv_master row IS the
  // recovery point now (restore from DB snapshots, not sibling files).
  await writeCvStructureFile(personaId, structure, markdown);
  await writeMasterCv(personaId, markdown);
  return markdown;
}

async function cvPayload(personaId) {
  const markdown = await readMasterCv(personaId);
  const saved = await readCvStructureFile(personaId);
  if (!saved) return { structure: null, markdown, stale: false };
  return {
    structure: saved.structure,
    markdown,
    stale: saved.sourceHash !== cvHash(markdown),
  };
}

/**
 * Keywords for search-based sources (LinkedIn): the master CV's
 * "Target role(s)" line, e.g. "Senior Frontend Engineer / Full-Stack Developer".
 */
function targetRoleTerms(cv) {
  const m = cv.match(/^##\s*Target roles?\s*\n+([^\n#]+)/im);
  const line = (m?.[1] || '').replace(/[·|]/g, ' ').replace(/\s+/g, ' ').trim();
  return (line || 'software engineer').slice(0, 150);
}

/**
 * Every "not suitable" reason the persona has ever given — from their live
 * vacancy_state AND their scrapped ones (a reason survives the job it was
 * given for). Compiled into the keyword criteria used at fetch time and while scoring.
 */
async function unfitCriteria(personaId) {
  const live = await q(
    "SELECT unfit_reason AS reason FROM vacancy_state WHERE persona_id = ? AND unsuitable = 1 AND unfit_reason <> ''",
    [personaId]
  );
  const gone = await q(
    "SELECT reason FROM scrapped WHERE persona_id = ? AND reason IS NOT NULL AND reason <> ''",
    [personaId]
  );
  // Built-in sharia screen is always on for every vacancy — merged ahead of
  // the candidate's own flag reasons so it applies at fetch, review and score.
  // Scrapped rows carrying a screen reason are dropped from the user list:
  // the screen itself is constant, it doesn't need reinforcement.
  const own = [...new Set([...live, ...gone].map((r) => r.reason))].filter(
    (r) => !SHARIA_REASONS.has(r)
  );
  return [...SHARIA_CRITERIA, ...buildUnfitCriteria(own)];
}

// ------------------------------------------------------------------- data --

// Global feed + this persona's state in one row: no state row = the same
// defaults SQLite used to ship ('new', unstarred, unflagged, no notes).
const VACANCY_STATE_COLS = `COALESCE(st.status, 'new') AS status,
  COALESCE(st.starred, 0) AS starred, COALESCE(st.notes, '') AS notes,
  COALESCE(st.unsuitable, 0) AS unsuitable, COALESCE(st.unfit_reason, '') AS unfit_reason`;

/** One vacancy as this persona sees it, or null if it isn't in the feed. */
function vacancyRow(personaId, id) {
  return q1(
    `SELECT v.*, ${VACANCY_STATE_COLS}
     FROM vacancies v
     LEFT JOIN vacancy_state st ON st.vacancy_id = v.id AND st.persona_id = ?
     WHERE v.id = ?`,
    [personaId, id]
  );
}

/**
 * Global feed upsert — shared across personas: no blacklist and no persona
 * logic here (per-persona rejects live in `scrapped`). Refreshes the
 * score-relevant fields of known jobs. Returns the Set of url_hashes newly
 * added to the feed (callers count "added" from it).
 */
async function storeJobs(jobs) {
  const fresh = new Set();
  const now = Date.now();
  for (const j of jobs) {
    const urlHash = hashUrl(j.url);
    try {
      const inserted = await q1(
        `INSERT INTO vacancies
           (source, ext_id, title, company, location, salary, salary_min, salary_max, remote_kind,
            url, tags, description, posted_at, fetched_at, url_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (source, ext_id) DO NOTHING
         RETURNING id`,
        [
          j.source,
          j.ext_id,
          j.title,
          j.company,
          j.location,
          j.salary,
          j.salaryMin ?? null,
          j.salaryMax ?? null,
          j.remoteKind ?? 'unknown',
          j.url,
          JSON.stringify(j.tags || []),
          j.description,
          j.posted_at,
          now,
          urlHash,
        ]
      );
      if (inserted) {
        fresh.add(urlHash);
      } else {
        await q(
          `UPDATE vacancies
              SET salary = ?, salary_min = ?, salary_max = ?, remote_kind = ?,
                  posted_at = COALESCE(?, posted_at)
            WHERE source = ? AND ext_id = ?`,
          [
            j.salary,
            j.salaryMin ?? null,
            j.salaryMax ?? null,
            j.remoteKind ?? 'unknown',
            j.posted_at,
            j.source,
            j.ext_id,
          ]
        );
      }
    } catch (e) {
      // Same URL already in the feed under another source — the old
      // INSERT OR IGNORE skipped it too.
      if (e.code !== '23505') throw e;
    }
  }
  return fresh;
}

/**
 * Scrap a set of vacancies FOR ONE PERSONA: stash them in their `scrapped`
 * (reason rides along so the rejection criterion keeps working), detach
 * their generated docs, delete their state rows. The global vacancies row
 * stays — other personas may still be viewing it. Returns the number scrapped.
 */
async function scrapVacancies(personaId, jobs) {
  if (!jobs || !jobs.length) return 0;
  await withTransaction(async (client) => {
    for (const j of jobs) {
      await q(
        `INSERT INTO scrapped (persona_id, url_hash, title, company, fit, scrapped_at, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (persona_id, url_hash) DO UPDATE SET
           reason = CASE WHEN excluded.reason <> '' THEN excluded.reason ELSE scrapped.reason END`,
        [
          personaId,
          j.url_hash,
          j.title,
          j.company,
          j._fit ?? j.score?.fit ?? null,
          Date.now(),
          j._reason || (j.unsuitable ? j.unfit_reason || '' : ''),
        ],
        client
      );
      await q('UPDATE docs SET vacancy_id = NULL WHERE vacancy_id = ? AND persona_id = ?', [j.id, personaId], client);
      await q('DELETE FROM vacancy_state WHERE vacancy_id = ? AND persona_id = ?', [j.id, personaId], client);
    }
  });
  return jobs.length;
}

function hashUrl(url) {
  const s = String(url || '')
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '');
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 20);
}

async function listVacancies(personaId, query) {
  const where = [];
  const params = [];
  // Default filter is 'new' (was 'all'); explicit 'all' means no status filter.
  const statusFilter = (query.status === undefined || query.status === '' || query.status === null) ? 'new' : query.status;
  if (statusFilter && statusFilter !== 'all') {
    where.push(`COALESCE(st.status, 'new') = ?`);
    params.push(statusFilter);
  }
  if (query.source) {
    where.push('v.source = ?');
    params.push(query.source);
  }
  if (query.starred === '1') where.push('COALESCE(st.starred, 0) = 1');
  if (query.hideFlagged === '1') where.push('COALESCE(st.unsuitable, 0) = 0');
  if (query.q) {
    where.push('(v.title LIKE ? OR v.company LIKE ? OR v.tags LIKE ? OR v.location LIKE ?)');
    const like = `%${query.q}%`;
    params.push(like, like, like, like);
  }
  // Anti-join: jobs this persona scrapped never show for them (the old
  // permanent blacklist, now per-persona).
  where.push('NOT EXISTS (SELECT 1 FROM scrapped sc WHERE sc.persona_id = ? AND sc.url_hash = v.url_hash)');
  params.push(personaId);
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = Math.min(Number(query.limit) || 300, 1000);
  const rows = await q(
    `SELECT v.*, ${VACANCY_STATE_COLS}
     FROM vacancies v
     LEFT JOIN vacancy_state st ON st.vacancy_id = v.id AND st.persona_id = ?
     ${clause}
     ORDER BY v.id`,
    [personaId, ...params]
  );
  const jobs = rows.map(vacancyView);

  // Value score always computed (fit depends on this persona's master CV).
  const cv = await readMasterCv(personaId);
  const criteria = await unfitCriteria(personaId);
  const country = await myCountry(personaId);
  const scoreOpts = { onsiteCities: await myOnsiteCities(personaId) };
  const scored = query.sort === 'newest'
    ? jobs.map((j) => ({ ...j, ...scoreOne(j, cv, country, criteria, scoreOpts) }))
        .sort((a, b) => (b.posted_at || 0) - (a.posted_at || 0))
    : scoreAndSort(jobs, cv, country, criteria, scoreOpts);

  // minfit: show only jobs whose fit score meets the threshold ("fits me").
  const minfit = Number(query.minfit);
  const items = Number.isFinite(minfit) && minfit > 0
    ? scored.filter((j) => (j.score?.fit ?? 0) >= minfit)
    : scored;

  return items.slice(0, limit);
}

async function statusCounts(personaId) {
  // Effective status for THIS persona: no state row = 'new'. Jobs they
  // scrapped are invisible (their state row went with the scrap), so they
  // must not count here either or the badges drift from the visible list.
  const rows = await q(
    `SELECT COALESCE(st.status, 'new') AS status, COUNT(*) AS n
     FROM vacancies v
     LEFT JOIN vacancy_state st ON st.vacancy_id = v.id AND st.persona_id = ?
     WHERE NOT EXISTS (SELECT 1 FROM scrapped sc WHERE sc.persona_id = ? AND sc.url_hash = v.url_hash)
     GROUP BY 1`,
    [personaId, personaId]
  );
  const counts = { all: 0, new: 0, applied: 0, interview: 0, offer: 0, rejected: 0 };
  for (const r of rows) {
    counts[r.status] = (counts[r.status] ?? 0) + r.n;
    counts.all += r.n;
  }
  counts.flagged = (
    await q1('SELECT COUNT(*) AS n FROM vacancy_state WHERE persona_id = ? AND unsuitable = 1', [personaId])
  ).n;
  return counts;
}

// ------------------------------------------------------------------ routes --

// One update at a time: a second click while sources are in flight gets a 409
// instead of a second, overlapping run against the same shared feed.
// lastFetchResult holds the live run's payload for status polling; durable
// per-persona history lives in fetch_runs (see the status route).
let fetchRunning = false;
let fetchAbortController = null;
let fetchStartedAt = null;
let lastFetchResult = null;

/** Persist a finished fetch for this persona (replaces lastFetchResult as history). */
function persistFetchRun(personaId, startedAt, summary) {
  return q(
    'INSERT INTO fetch_runs (persona_id, started_at, finished_at, summary_json) VALUES (?, ?, ?, ?)',
    [personaId, startedAt, Date.now(), JSON.stringify(summary)]
  );
}

const routes = [
  ['GET', /^\/api\/health$/, async (req, res) => json(res, 200, { ok: true })],

  ['GET', /^\/api\/settings$/, async (req, res, ctx) => {
    const ai = await aiSettings(ctx.personaId);
    json(res, 200, {
      ...ai,
      location: await myCountry(ctx.personaId),
      onsiteCities: (await myOnsiteCities(ctx.personaId)).join(', '),
      fetchMinFit: await fetchMinFit(ctx.personaId),
    });
  }],

  ['PUT', /^\/api\/settings$/, async (req, res, ctx) => {
    const body = await readBody(req);
    if (body.location !== undefined) {
      await setSetting(ctx.personaId, 'location', String(body.location).trim().slice(0, 60));
    }
    if (body.onsiteCities !== undefined) {
      const cities = String(body.onsiteCities)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 20)
        .join(', ');
      await setSetting(ctx.personaId, 'onsite_cities', cities.slice(0, 400));
    }
    if (body.fetchMinFit !== undefined) {
      const v = Number(body.fetchMinFit);
      if (!Number.isFinite(v) || v < 0 || v > 100) return fail(res, 400, 'fetchMinFit must be 0-100');
      await setSetting(ctx.personaId, 'fetch_min_fit', String(Math.round(v)));
    }
    json(res, 200, {
      ...(await aiSettings(ctx.personaId)),
      location: await myCountry(ctx.personaId),
      onsiteCities: (await myOnsiteCities(ctx.personaId)).join(', '),
      fetchMinFit: await fetchMinFit(ctx.personaId),
    });
  }],

  // ---- AI providers (Plan 4) ----
  ['POST', /^\/api\/ai\/providers$/, async (req, res, ctx) => {
    try {
      await assertAllowed(ctx.personaId);
      checkVerifyRate(ctx.personaId);
      const body = await readBody(req);
      const input = providerInput({ ...body, model: body.model || '__pending__' });
      const profile = {
        personaId: ctx.personaId,
        kind: input.kind,
        provider: input.provider,
        baseUrl: input.baseUrl,
        apiKey: input.apiKey,
        auth: input.auth,
        model: input.model,
      };
      const models = await discoverModels(profile, { force: true, timeoutMs: 15_000 });
      const wanted = String(body.model || '').trim();
      if (wanted && !models.includes(wanted)) {
        throw new AiInputError(`Unknown model "${wanted}" — verify the provider first`);
      }
      input.model = wanted || models[0];
      const row = await createProvider(ctx.personaId, input);
      json(res, 200, { provider: publicProvider(row, models), ...(await aiSettings(ctx.personaId)) });
    } catch (e) { return providerFail(res, e); }
  }],

  ['POST', /^\/api\/ai\/providers\/verify$/, async (req, res, ctx) => {
    try {
      await assertAllowed(ctx.personaId);
      checkVerifyRate(ctx.personaId);
      const body = await readBody(req);
      const existing = body.id ? await getProviderRow(ctx.personaId, Number(body.id)) : null;
      if (body.id && !existing) return fail(res, 404, 'Provider not found');
      const draft = existing ? profileFromRow(existing) : null;
      const input = providerInput({ ...body, model: body.model || draft?.model || '__verify__' }, existing);
      const models = await discoverModels({
        personaId: ctx.personaId, kind: input.kind, provider: input.provider,
        baseUrl: input.baseUrl, apiKey: input.apiKey, auth: input.auth, model: input.model,
      }, { force: true, timeoutMs: 15_000 });
      const wanted = String(body.model || '').trim();
      json(res, 200, {
        ok: true,
        models,
        model: wanted && models.includes(wanted) ? wanted : models[0],
      });
    } catch (e) { return providerFail(res, e); }
  }],

  ['POST', /^\/api\/ai\/providers\/(\d+)\/models$/, async (req, res, ctx) => {
    try {
      await assertAllowed(ctx.personaId);
      checkVerifyRate(ctx.personaId);
      const row = await getProviderRow(ctx.personaId, Number(ctx.match[1]));
      if (!row) return fail(res, 404, 'Provider not found');
      const models = await listModelsForProvider(row, { force: true, timeoutMs: 15_000 });
      json(res, 200, { models });
    } catch (e) { return providerFail(res, e); }
  }],

  ['POST', /^\/api\/ai\/providers\/(\d+)\/default$/, async (req, res, ctx) => {
    try {
      const body = await readBody(req);
      const row = await getProviderRow(ctx.personaId, Number(ctx.match[1]));
      if (!row) return fail(res, 404, 'Provider not found');
      const model = String(body.model || row.model).trim();
      if (model !== row.model) {
        const models = await listModelsForProvider(row, { force: true, timeoutMs: 10_000 });
        if (!models.includes(model)) return fail(res, 400, `Unknown model "${model}" — verify the provider first`);
      }
      const updated = await setDefaultProvider(ctx.personaId, Number(row.id), model);
      json(res, 200, { ok: true, provider: publicProvider(updated), ...(await aiSettings(ctx.personaId)) });
    } catch (e) { return providerFail(res, e); }
  }],

  ['PUT', /^\/api\/ai\/providers\/(\d+)$/, async (req, res, ctx) => {
    try {
      await assertAllowed(ctx.personaId);
      checkVerifyRate(ctx.personaId);
      const id = Number(ctx.match[1]);
      const existing = await getProviderRow(ctx.personaId, id);
      if (!existing) return fail(res, 404, 'Provider not found');
      const body = await readBody(req);
      const input = providerInput(body, existing);
      const models = await discoverModels({
        personaId: ctx.personaId, kind: input.kind, provider: input.provider,
        baseUrl: input.baseUrl, apiKey: input.apiKey, auth: input.auth, model: input.model,
      }, { force: true, timeoutMs: 15_000 });
      const wanted = String(body.model || '').trim();
      if (wanted && !models.includes(wanted)) {
        return fail(res, 400, `Unknown model "${wanted}" — verify the provider first`);
      }
      input.model = wanted || (models.includes(input.model) ? input.model : models[0]);
      const row = await updateProvider(ctx.personaId, id, input);
      json(res, 200, { provider: publicProvider(row, models), ...(await aiSettings(ctx.personaId)) });
    } catch (e) { return providerFail(res, e); }
  }],

  ['DELETE', /^\/api\/ai\/providers\/(\d+)$/, async (req, res, ctx) => {
    try {
      const row = await deleteProvider(ctx.personaId, Number(ctx.match[1]));
      if (!row) return fail(res, 404, 'Provider not found');
      json(res, 200, { ok: true, ...(await aiSettings(ctx.personaId)) });
    } catch (e) { return providerFail(res, e); }
  }],

  ['GET', /^\/api\/cv\/master$/, async (req, res, ctx) =>
    json(res, 200, { content: await readMasterCv(ctx.personaId) })],

  ['PUT', /^\/api\/cv\/master$/, async (req, res, ctx) => {
    const body = await readBody(req);
    if (typeof body.content !== 'string') return fail(res, 400, 'content is required');
    await writeMasterCv(ctx.personaId, body.content);
    json(res, 200, { ok: true });
  }],

  // ---- structured CV (CV tab) ----
  ['GET', /^\/api\/cv\/structure$/, async (req, res, ctx) => json(res, 200, await cvPayload(ctx.personaId))],

  ['PUT', /^\/api\/cv\/structure$/, async (req, res, ctx) => {
    const body = await readBody(req);
    const structure = body.structure;
    const invalid = validateStructure(structure);
    if (invalid) return fail(res, 400, `Invalid CV structure: ${invalid}`);
    const markdown = await saveStructure(ctx.personaId, structure);
    json(res, 200, { ok: true, markdown, stale: false });
  }],

  // Render without saving — powers the Preview/Raw views with unsaved edits.
  ['POST', /^\/api\/cv\/render$/, async (req, res, ctx) => {
    const body = await readBody(req);
    if (!body.structure) return json(res, 200, { markdown: await readMasterCv(ctx.personaId) });
    const invalid = validateStructure(body.structure);
    if (invalid) return fail(res, 400, `Invalid CV structure: ${invalid}`);
    json(res, 200, { markdown: renderMarkdown(body.structure) });
  }],

  // One-time (re)import: parse the master CV into the timeline and persist it.
  ['POST', /^\/api\/cv\/structure\/import$/, async (req, res, ctx) => {
    const markdown = await readMasterCv(ctx.personaId);
    if (!markdown.trim()) return fail(res, 400, 'Your master CV is empty — nothing to import');
    const structure = parseMarkdown(markdown);
    await writeCvStructureFile(ctx.personaId, structure, markdown);
    json(res, 200, { structure, markdown, stale: false });
  }],

  ['GET', /^\/api\/vacancies$/, async (req, res, ctx) => {
    const items = await listVacancies(ctx.personaId, ctx.query);
    json(res, 200, { items, counts: await statusCounts(ctx.personaId) });
  }],

  ['POST', /^\/api\/vacancies\/fetch$/, async (req, res, ctx) => {
    if (fetchRunning) return fail(res, 409, 'An update is already running — wait for it to finish');
    const personaId = ctx.personaId;
    // Fetch-time filter: ONLY jobs that fit THIS persona (fit >= fetch_min_fit,
    // which bakes in location/seniority/domain validity) ever show for them.
    const cv = await readMasterCv(personaId);
    // Without a CV, "fit" is meaningless (neutral scores) — refuse rather than
    // flood the list with everything.
    if (!cv.trim()) {
      return fail(res, 400, 'Master CV is empty — fill it in on the CV tab before fetching');
    }
    const country = await myCountry(personaId);
    const scoreOpts = { onsiteCities: await myOnsiteCities(personaId) };
    const minFit = await fetchMinFit(personaId);
    // LinkedIn posts are short prose (100-1,300 chars), not dense skill lists —
    // the fit scorer rates them far lower than board listings with identical
    // seniority/domain/location validity, so they get their own (lower) bar.
    // Everything else — location, seniority, domain, "not suitable" flags —
    // is still enforced at full strength.
    const POST_MIN_FIT = 15;
    const fitBarFor = (source) =>
      source === 'linkedinpost' ? Math.min(minFit, POST_MIN_FIT) : minFit;
    // Your "not suitable" reasons are fitness criteria here too: any incoming
    // job tripping one is rejected outright, before the fit-score threshold.
    const criteria = await unfitCriteria(personaId);
    // The log shows your own reasons; the always-on sharia screen is reported
    // as a rule count so the line stays readable.
    const criteriaPayload = () =>
      criteria.map((c) => c.reason).filter((r) => !SHARIA_REASONS.has(r));
    const shariaRules = SHARIA_CRITERIA.length;
    const skipped = { count: 0, flagged: 0 };
    const store = async (jobs) => {
      // Global upsert first — the feed is shared, no per-persona blacklist here.
      const fresh = await storeJobs(jobs);
      // Per-persona pass for the REQUESTING persona: jobs failing their screens
      // go into THEIR `scrapped` (never show for them — the old never-stored
      // UX); a job already in their scrapped that now PASSES comes back (the
      // old re-eval semantics). Jobs they progressed past (status ≠ new) or
      // manually flagged are left untouched — same rules as the review pass.
      // Returns how many jobs became newly visible to them.
      let personaAdded = 0;
      for (const j of jobs) {
        const urlHash = hashUrl(j.url);
        const reason = unfitMatch(j, criteria);
        const fit = scoreOne(j, cv, country, criteria, scoreOpts).score?.fit ?? 0;
        if (reason) skipped.flagged++;
        else if (fit < fitBarFor(j.source)) skipped.count++;
        const passes = !reason && fit >= fitBarFor(j.source);
        const scrapped = await q1('SELECT url_hash FROM scrapped WHERE persona_id = ? AND url_hash = ?', [
          personaId,
          urlHash,
        ]);
        if (passes) {
          if (fresh.has(urlHash)) personaAdded++;
          // CV improved past the old rejection — let it reappear for them.
          if (scrapped) await q('DELETE FROM scrapped WHERE persona_id = ? AND url_hash = ?', [personaId, urlHash]);
          continue;
        }
        if (scrapped) continue; // already hidden for them — nothing to do
        const st = await q1(
          `SELECT COALESCE(s.status, 'new') AS status, COALESCE(s.unsuitable, 0) AS unsuitable
           FROM vacancies v
           LEFT JOIN vacancy_state s ON s.vacancy_id = v.id AND s.persona_id = ?
           WHERE v.url_hash = ?`,
          [personaId, urlHash]
        );
        if (!st || st.status !== 'new' || st.unsuitable) continue; // progressed past or flagged
        await scrapVacancies(personaId, [{ ...j, url_hash: urlHash, _fit: fit, _reason: reason || '' }]);
      }
      return personaAdded;
    };

    // ---- streamed progress (Server-Sent Events) --------------------------
    // Events: start → step*/source* → review → done (or error). The client
    // renders each source as it settles so the wait is never a black box.
    // The whole stream lives inside try/finally so `fetchRunning` can never
    // be left stuck on after a failure (which would block every later update).
    const startedAt = Date.now();
    let clientGone = false;
    let opened = false;
    let heartbeat = null;
    const send = (event, data) => {
      if (!opened || clientGone || res.writableEnded || res.destroyed) return;
      try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch {
        /* client vanished mid-write */
      }
    };

    // Cross-process single-flight: the in-memory flag only covers this process,
    // the DB lease stops a second instance from stampeding the shared sources.
    const lockOwner = crypto.randomUUID();
    let haveLock = false;
    try {
      haveLock = await acquireFetchLock({ slot: 'vacancy-fetch', owner: lockOwner, ttlMs: 10 * 60_000 });
    } catch (e) {
      console.warn('[fetch] lock unavailable, using in-process guard:', e.message);
      haveLock = true; // DB down: don't block the user, fetchRunning still applies
    }
    if (!haveLock) return fail(res, 409, 'An update is already running — wait for it to finish');

    fetchRunning = true;
    fetchAbortController = new AbortController();
    const fetchSignal = fetchAbortController.signal;
    fetchStartedAt = startedAt;
    try {
      res.on('close', () => {
        clientGone = true;
      });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      opened = true;
      // Keep the stream alive through nginx (proxy_read_timeout) and the
      // browser even when a source is quiet for a long stretch (retried fetches).
      heartbeat = setInterval(() => send('ping', { t: Date.now() }), 15_000);

      const results = await fetchAllSources(store, {
        // Search-based sources (LinkedIn) get keywords from the REQUESTING
        // persona's CV target-roles — a documented bias: one persona's fetch
        // tunes the shared feed's search terms until someone else runs it.
        // The known ids are global so sources skip detail fetches for jobs
        // the shared feed already has.
        signal: fetchSignal,
        searchTerms: targetRoleTerms(cv),
        // Search-based sources also need to know where to look: the requesting
        // persona's country (LinkedIn guest search), if they set one.
        locations: country ? [country] : [],
        known: new Set(
          (await q('SELECT source, ext_id FROM vacancies')).map((r) => `${r.source}:${r.ext_id}`)
        ),
        onStart: (sources) =>
          send('start', {
            sources,
            startedAt,
            minFit,
            criteria: criteriaPayload(), shariaRules,
          }),
        onSource: (r) => send('source', r),
        report: (name, info) => send('step', { name, ...info }),
      });

      if (fetchSignal.aborted) {
        const cancelledPayload = {
          results,
          skipped: skipped.count,
          flagged: skipped.flagged,
          reviewed: 0,
          criteria: criteriaPayload(), shariaRules,
          minFit,
          added: results.reduce((n, r) => n + (r.added || 0), 0),
          fetchedAt: Date.now(),
          durationMs: Date.now() - startedAt,
          cancelled: true,
        };
        lastFetchResult = cancelledPayload;
        await persistFetchRun(personaId, startedAt, cancelledPayload);
        send('cancelled', cancelledPayload);
        return;
      }

      // Review pass: this persona's existing 'new' (unflagged) jobs that are
      // now invalid — they trip a "not suitable" reason added since, or fall
      // below the fetch filter after a CV/criteria change — are scrapped for
      // THEM (global row stays) so their list stays clean. Applied/interview/
      // offer/rejected and manually flagged jobs are left untouched.
      const existingRows = await q(
        `SELECT v.*, ${VACANCY_STATE_COLS}
         FROM vacancies v
         LEFT JOIN vacancy_state st ON st.vacancy_id = v.id AND st.persona_id = ?
         WHERE COALESCE(st.status, 'new') = 'new' AND COALESCE(st.unsuitable, 0) = 0
           AND NOT EXISTS (SELECT 1 FROM scrapped sc WHERE sc.persona_id = ? AND sc.url_hash = v.url_hash)
         ORDER BY v.id`,
        [personaId, personaId]
      );
      const existingNew = existingRows.map(vacancyView);
      send('review', { checking: existingNew.length });
      const nowInvalid = [];
      for (const j of existingNew) {
        if (fetchSignal.aborted) break;
        const fit = scoreOne(j, cv, country, criteria, scoreOpts).score?.fit ?? 0;
        const reason = unfitMatch(j, criteria);
        if (reason || fit < fitBarFor(j.source)) {
          nowInvalid.push({ ...j, _fit: fit, _reason: reason || '' });
        }
      }
      const reviewed = fetchSignal.aborted ? 0 : await scrapVacancies(personaId, nowInvalid);

      if (fetchSignal.aborted) {
        const cancelledPayload = {
          results,
          skipped: skipped.count,
          flagged: skipped.flagged,
          reviewed: 0,
          criteria: criteriaPayload(), shariaRules,
          minFit,
          added: results.reduce((n, r) => n + (r.added || 0), 0),
          fetchedAt: Date.now(),
          durationMs: Date.now() - startedAt,
          cancelled: true,
        };
        lastFetchResult = cancelledPayload;
        await persistFetchRun(personaId, startedAt, cancelledPayload);
        send('cancelled', cancelledPayload);
        return;
      }

      const donePayload = {
        results,
        skipped: skipped.count,
        flagged: skipped.flagged,
        reviewed,
        criteria: criteriaPayload(), shariaRules,
        minFit,
        added: results.reduce((n, r) => n + r.added, 0),
        fetched: results.reduce((n, r) => n + r.fetched, 0),
        fetchedAt: Date.now(),
        counts: await statusCounts(personaId),
        durationMs: Date.now() - startedAt,
        cancelled: false,
      };
      lastFetchResult = donePayload;
      // Persist BEFORE the done event: the client may poll status instantly
      // and must find the run in fetch_runs, not a stale row.
      await persistFetchRun(personaId, startedAt, donePayload);
      send('done', donePayload);
    } catch (e) {
      console.error('[fetch] update failed:', e);
      if (fetchSignal.aborted) {
        const cancelledPayload = { message: 'Update cancelled', cancelled: true, durationMs: Date.now() - startedAt };
        lastFetchResult = cancelledPayload;
        await persistFetchRun(personaId, startedAt, cancelledPayload).catch(() => {});
        if (opened) send('cancelled', cancelledPayload);
      } else if (opened) send('error', { message: e.message || String(e) });
      else fail(res, 500, e.message || 'Update failed');
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      if (!res.writableEnded && !res.destroyed) res.end();
      await releaseFetchLock({ slot: 'vacancy-fetch', owner: lockOwner }).catch(() => {});
      fetchRunning = false;
      fetchAbortController = null;
      fetchStartedAt = null;
    }
  }],

  ['POST', /^\/api\/vacancies\/fetch\/cancel$/, async (req, res) => {
    if (!fetchRunning || !fetchAbortController) return fail(res, 409, 'No update is running');
    try { fetchAbortController.abort(); } catch {}
    json(res, 200, { ok: true });
  }],

  ['GET', /^\/api\/vacancies\/fetch\/status$/, async (req, res, ctx) => {
    if (fetchRunning) {
      // Live run: single-flight, so the in-memory payload is the current one.
      return json(res, 200, { running: true, startedAt: fetchStartedAt, result: lastFetchResult });
    }
    // Idle: this persona's latest persisted run replaces the old global
    // lastFetchResult (which only ever held one user's history).
    const row = await q1(
      'SELECT started_at, summary_json FROM fetch_runs WHERE persona_id = ? ORDER BY id DESC LIMIT 1',
      [ctx.personaId]
    );
    let result = null;
    if (row) {
      try { result = JSON.parse(row.summary_json); } catch { /* corrupt row → no result */ }
    }
    json(res, 200, { running: false, startedAt: row?.started_at ?? null, result });
  }],

  ['POST', /^\/api\/vacancies\/prune$/, async (req, res, ctx) => {
    const body = await readBody(req);
    const minfit = Number(body.minfit);
    if (!Number.isFinite(minfit) || minfit <= 0) {
      return fail(res, 400, 'minfit (positive number) is required');
    }
    // Only vacancies visible to this persona (global feed minus their scraps).
    const rows = await q(
      `SELECT v.*, ${VACANCY_STATE_COLS}
       FROM vacancies v
       LEFT JOIN vacancy_state st ON st.vacancy_id = v.id AND st.persona_id = ?
       WHERE NOT EXISTS (SELECT 1 FROM scrapped sc WHERE sc.persona_id = ? AND sc.url_hash = v.url_hash)
       ORDER BY v.id`,
      [ctx.personaId, ctx.personaId]
    );
    const all = rows.map(vacancyView);
    const criteria = await unfitCriteria(ctx.personaId);
    const scored = scoreAndSort(all, await readMasterCv(ctx.personaId), await myCountry(ctx.personaId), criteria, {
      onsiteCities: await myOnsiteCities(ctx.personaId),
    });
    const doomed = scored.filter((j) => (j.score?.fit ?? 0) < minfit);

    if (doomed.length) {
      // Reason rides along into this persona's scrapped so the rejection
      // criterion keeps working after the vacancy itself is gone from
      // their view (the global row stays for everyone else).
      await scrapVacancies(
        ctx.personaId,
        doomed.map((j) => ({
          ...j,
          _fit: j.score?.fit ?? null,
          _reason: j.unsuitable ? j.unfit_reason || '' : '',
        }))
      );
    }
    json(res, 200, {
      removed: doomed.length,
      minfit,
      remaining: all.length - doomed.length,
      counts: await statusCounts(ctx.personaId),
    });
  }],

  ['PATCH', /^\/api\/vacancies\/(\d+)$/, async (req, res, ctx) => {
    const body = await readBody(req);
    const id = Number(ctx.match[1]);
    const personaId = ctx.personaId;
    const row = await q1('SELECT * FROM vacancies WHERE id = ?', [id]);
    if (!row) return fail(res, 404, 'Vacancy not found');
    // Per-persona state: no row yet = the SQLite defaults ('new', unstarred…).
    const prev = (await q1('SELECT * FROM vacancy_state WHERE persona_id = ? AND vacancy_id = ?', [personaId, id])) || {};
    const status = body.status ?? prev.status ?? 'new';
    const starred = body.starred === undefined ? prev.starred ?? 0 : body.starred ? 1 : 0;
    const notes = body.notes === undefined ? prev.notes ?? '' : String(body.notes);
    // "Not suitable" flag — the reason doubles as a fitness criterion on the
    // next Update vacancies (see unfitCriteria()).
    let unsuitable = prev.unsuitable ?? 0;
    let unfitReason = prev.unfit_reason || '';
    if (body.unsuitable !== undefined) unsuitable = body.unsuitable ? 1 : 0;
    if (body.unfitReason !== undefined) unfitReason = String(body.unfitReason).trim().slice(0, 300);
    if (unsuitable && !unfitReason) {
      return fail(res, 400, 'A reason is required when flagging a job as not suitable');
    }
    if (!unsuitable) unfitReason = '';
    await q(
      `INSERT INTO vacancy_state (persona_id, vacancy_id, status, starred, notes, unsuitable, unfit_reason, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (persona_id, vacancy_id) DO UPDATE SET
         status = excluded.status, starred = excluded.starred, notes = excluded.notes,
         unsuitable = excluded.unsuitable, unfit_reason = excluded.unfit_reason,
         updated_at = excluded.updated_at`,
      [personaId, id, status, starred, notes, unsuitable, unfitReason, Date.now()]
    );
    json(res, 200, vacancyView({ ...row, status, starred, notes, unsuitable, unfit_reason: unfitReason }));
  }],

  ['GET', /^\/api\/vacancies\/(\d+)$/, async (req, res, ctx) => {
    const id = Number(ctx.match[1]);
    const row = await vacancyRow(ctx.personaId, id);
    if (!row) return fail(res, 404, 'Vacancy not found');
    const docs = await q(
      'SELECT id, kind, title, model, created_at FROM docs WHERE vacancy_id = ? AND persona_id = ? ORDER BY created_at DESC',
      [id, ctx.personaId]
    );
    json(res, 200, { vacancy: vacancyView(row), docs });
  }],

  ['GET', /^\/api\/docs$/, async (req, res, ctx) => {
    const kind = ctx.query.kind;
    const rows = kind
      ? await q('SELECT * FROM docs WHERE persona_id = ? AND kind = ? ORDER BY created_at DESC', [ctx.personaId, kind])
      : await q('SELECT * FROM docs WHERE persona_id = ? ORDER BY created_at DESC', [ctx.personaId]);
    const items = [];
    for (const d of rows) {
      let vacancyTitle = null;
      if (d.vacancy_id) {
        const v = await q1('SELECT title FROM vacancies WHERE id = ?', [d.vacancy_id]);
        vacancyTitle = v?.title || null;
      }
      items.push({ ...d, vacancyTitle });
    }
    json(res, 200, { items });
  }],

  ['GET', /^\/api\/docs\/(\d+)$/, async (req, res, ctx) => {
    // Scoped by persona: another tenant's doc id must404, not leak.
    const row = await q1('SELECT * FROM docs WHERE id = ? AND persona_id = ?', [
      Number(ctx.match[1]),
      ctx.personaId,
    ]);
    if (!row) return fail(res, 404, 'Document not found');
    let content = '';
    try {
      content = await fsp.readFile(path.join(docsDir(ctx.personaId), row.file), 'utf8');
    } catch {
      content = '(file missing on disk)';
    }
    json(res, 200, { doc: row, content });
  }],

  ['DELETE', /^\/api\/docs\/(\d+)$/, async (req, res, ctx) => {
    const id = Number(ctx.match[1]);
    const row = await q1('SELECT * FROM docs WHERE id = ? AND persona_id = ?', [id, ctx.personaId]);
    if (row) {
      await q('DELETE FROM docs WHERE id = ? AND persona_id = ?', [id, ctx.personaId]);
      fsp.unlink(path.join(docsDir(ctx.personaId), row.file)).catch(() => {});
      if (row.pdf_file) fsp.unlink(path.join(docsDir(ctx.personaId), row.pdf_file)).catch(() => {});
    }
    json(res, 200, { ok: true });
  }],

  // Serves the deliverable: CVs as PDF (Markdown source as fallback), letters as .txt.
  ['GET', /^\/api\/docs\/(\d+)\/download$/, async (req, res, ctx) => {
    const row = await q1('SELECT * FROM docs WHERE id = ? AND persona_id = ?', [
      Number(ctx.match[1]),
      ctx.personaId,
    ]);
    if (!row) return fail(res, 404, 'Document not found');
    const asPdf = row.kind === 'cv' && row.pdf_file;
    const ext = asPdf ? '.pdf' : row.kind === 'cv' ? '.md' : '.txt';
    const file = asPdf ? row.pdf_file : row.file;
    let data;
    try {
      data = await fsp.readFile(path.join(docsDir(ctx.personaId), file));
    } catch {
      return fail(res, 404, 'File missing on disk');
    }
    const type = asPdf
      ? 'application/pdf'
      : ext === '.txt'
        ? 'text/plain; charset=utf-8'
        : 'text/markdown; charset=utf-8';
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Disposition': `attachment; filename="${slugify(row.title)}${ext}"`,
      'Cache-Control': 'no-store',
    });
    res.end(data);
  }],

  ['POST', /^\/api\/vacancies\/(\d+)\/apply$/, async (req, res, ctx) => {
    const id = Number(ctx.match[1]);
    const row = await vacancyRow(ctx.personaId, id);
    if (!row) return fail(res, 404, 'Vacancy not found');
    const docs = await q(
      'SELECT id, kind, title, file, pdf_file, created_at FROM docs WHERE vacancy_id = ? AND persona_id = ? ORDER BY created_at DESC',
      [id, ctx.personaId]
    );
    const chrome = process.env.CHROME_PATH || 'google-chrome';
    let launched = false;
    try {
      const child = spawn(chrome, [row.url], { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
      launched = true;
    } catch (e) {
      launched = false;
    }
    json(res, 200, {
      launched,
      applyUrl: row.url,
      vacancy: vacancyView(row),
      docs,
    });
  }],

  ['POST', /^\/api\/chat$/, async (req, res, ctx) => {
    const body = await readBody(req);
    const message = String(body.message || '').trim();
    if (!message) return fail(res, 400, 'message is required');
    let effective;
    try { effective = await effectiveProvider(ctx.personaId); }
    catch (e) { return fail(res, e.status || 409, e.message); }
    const model = effective.model;
    const cv = await readMasterCv(ctx.personaId);
    const counts = await statusCounts(ctx.personaId);
    const country = await myCountry(ctx.personaId);
    const minFit = await fetchMinFit(ctx.personaId);
    const history = Array.isArray(body.history)
      ? body.history
          .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
          .slice(-10)
      : [];
    const prompt = `You are JobHunt's helpful assistant. JobHunt is a local job-hunting app that fetches vacancies from 12 free sources, scores them against the user's master CV, and generates tailored CVs/cover letters.

Answer the user's question about the app's features, processes, or job hunting. Be concise and practical.

Context:
- Master CV (truncated): ${cv.slice(0, 3000)}
- Vacancy counts: ${JSON.stringify(counts)}
- User location setting: ${country}
- Fetch filter (min fit): ${minFit}
- Sharia screen: always on for all vacancies — rejects interest-based finance (banking/lending/insurance), alcohol, gambling, pork, tobacco, adult content and music/entertainment jobs (Islamic-finance jobs are exempt); ${SHARIA_CRITERIA.length} rules

Conversation so far:
${history.map((m) => `${m.role}: ${m.content}`).join('\\n')}

user: ${message}
assistant:`;
    // Entry policy + quota are checked BEFORE switching to SSE so the client
    // gets a normal 403/429 instead of an event error mid-stream.
    try {
      await assertAllowed(ctx.personaId);
      await reserveGeneration(ctx.personaId);
    } catch (e) {
      return fail(res, e.status || 500, e.message);
    }

    // Stream the answer (Server-Sent Events) so the client shows tokens as
    // they arrive instead of waiting up to 4 minutes for one JSON response.
    let clientGone = false;
    res.on('close', () => { clientGone = true; });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (event, data) => {
      if (clientGone || res.writableEnded || res.destroyed) return;
      try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch {}
    };
    let full = '';
    try {
      const answer = await streamModel({
        profile: effective.profile,
        model,
        prompt,
        onChunk: (t) => {
          full += t;
          send('chunk', { text: t });
        },
      });
      full = answer || full;
      send('done', { answer: full, model });
    } catch (e) {
      // No answer was produced, so the reservation must go back.
      await refundGeneration(ctx.personaId).catch(() => {});
      send('error', { message: e.message || 'Chat failed' });
    } finally {
      if (!res.writableEnded && !res.destroyed) res.end();
    }
  }],

  ['POST', /^\/api\/generate$/, async (req, res, ctx) => {
    const body = await readBody(req);
    // One request produces both documents by default: CV (PDF) + cover letter (.txt).
    const kinds = body.kind === 'cv' || body.kind === 'letter' ? [body.kind] : ['cv', 'letter'];

    let vacancy = null;
    if (body.vacancyId) {
      const row = await q1('SELECT * FROM vacancies WHERE id = ?', [Number(body.vacancyId)]);
      if (!row) return fail(res, 404, 'Vacancy not found');
      vacancy = vacancyView(row);
    } else if (body.jobText) {
      // Standalone generation from pasted job description.
      vacancy = {
        title: body.jobTitle || 'Custom role',
        company: body.company || 'Unspecified company',
        location: 'n/a',
        salary: '',
        tags: [],
        description: String(body.jobText).slice(0, 8000),
      };
    } else {
      return fail(res, 400, 'vacancyId or jobText is required');
    }

    const masterCv = await readMasterCv(ctx.personaId);
    if (!masterCv.trim()) return fail(res, 400, 'Master CV is empty — fill it in on the CV tab first');

    // Plan 3 decision 4: only allowlisted personas may spend AI tokens.
    try { await assertAllowed(ctx.personaId); } catch (e) { return fail(res, e.status || 403, e.message); }

    let effective;
    try { effective = await effectiveProvider(ctx.personaId); }
    catch (e) { return fail(res, e.status || 409, e.message); }
    const model = effective.model;
    // Both generations run in parallel (the AI queue caps concurrency at 2);
    // keep whichever succeeds — one model failure shouldn't lose the other doc.
    const settled = await Promise.allSettled(
      kinds.map(async (kind) => {
        const { content } = await generateDocument({
          kind,
          masterCv,
          vacancy,
          notes: body.notes || '',
          profile: effective.profile,
          model,
          personaId: ctx.personaId,
        });
        if (!content) throw new Error('Model returned no output — try again or switch model in Settings');
        return { kind, content };
      })
    );
    const rejected = settled.filter((s) => s.status === 'rejected');
    const errors = rejected.map((s) => s.reason?.message || 'failed');
    const limited = rejected.find((s) => s.reason?.status === 429);
    if (limited) return fail(res, 429, limited.reason.message);
    const generated = settled.filter((s) => s.status === 'fulfilled').map((s) => s.value);
    if (!generated.length) return fail(res, 502, errors[0] || 'Generation failed');

    const stamp = new Date().toISOString().slice(0, 10);
    const title = `${vacancy.title} @ ${vacancy.company}`;
    // Files live in this persona's dir only (mkdir recursive on write).
    const dir = docsDir(ctx.personaId);
    await fsp.mkdir(dir, { recursive: true });
    const docs = [];
    for (const { kind, content } of generated) {
      const base = `${kind}-${slugify(vacancy.company)}-${slugify(vacancy.title)}-${stamp}-${crypto
        .randomBytes(3)
        .toString('hex')}`;
      // CVs keep a Markdown source + PDF deliverable; letters are plain .txt.
      const file = `${base}.${kind === 'cv' ? 'md' : 'txt'}`;
      await fsp.writeFile(path.join(dir, file), content, 'utf8');

      let pdfFile = null;
      if (kind === 'cv') {
        try {
          await mdToPdf(content, path.join(dir, `${base}.pdf`));
          pdfFile = `${base}.pdf`;
        } catch (e) {
          // Keep the doc usable without a PDF (download falls back to .md).
          console.warn(`[pdf] export failed for "${title}": ${e.message}`);
        }
      }

      const doc = await q1(
        `INSERT INTO docs (persona_id, vacancy_id, kind, title, model, file, pdf_file, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING *`,
        [ctx.personaId, vacancy.id ?? null, kind, title, model, file, pdfFile, Date.now()]
      );
      docs.push({ doc, content });
    }

    json(res, 200, { docs, errors });
  }],
  // ------------------------------------------------ privacy (Plan 3 D) ----
  // Subject export: the user downloads everything this app holds about them.
  ['GET', /^\/api\/me\/export$/, async (req, res, ctx) => {
    json(res, 200, await exportPersonaData(ctx.personaId));
  }],

  // Right to erasure: cascade-delete the persona's rows + blobs, keep only a
  // salted audit hash, then clear the now-invalid session cookie.
  ['DELETE', /^\/api\/me$/, async (req, res, ctx) => {
    const summary = await deletePersonaData(ctx.personaId);
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Set-Cookie': clearSessionCookie(secureRequest(req)),
    });
    res.end(JSON.stringify({ ok: true, ...summary }));
  }],

  // Retention sweep for generated docs (default DOC_RETENTION_DAYS).
  ['POST', /^\/api\/me\/purge$/, async (req, res, ctx) => {
    const body = await readBody(req);
    const days = body.retentionDays === undefined ? undefined : Number(body.retentionDays);
    const result = await purgeOldDocs(ctx.personaId, days === undefined ? {} : { retentionDays: days });
    json(res, 200, result);
  }],

  // ---------------------------------------------------- Zeal Account auth --
  ['GET', /^\/auth\/login$/, async (req, res, ctx) => {
    // Local mode: no Account round-trip, one fixed persona, loopback only
    // (enforced at boot). Everything downstream is persona-scoped as usual.
    if (localAuthEnabled()) {
      const sid = await createLocalSession();
      res.writeHead(302, {
        Location: safeNext(ctx.query.next),
        'Set-Cookie': sessionCookie(sid, false),
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }
    if (!isConfigured()) return fail(res, 500, 'OIDC not configured — copy .env.example to .env');
    const target = await loginUrl(
      ctx.query.next,
      redirectUriFrom(req.headers.host, req.headers['x-forwarded-proto']),
      ctx.query.prompt,
      issuerFrom(req.headers.host)
    );
    res.writeHead(302, { Location: target, 'Cache-Control': 'no-store' });
    res.end();
  }],

  ['GET', /^\/auth\/callback$/, async (req, res, ctx) => {
    try {
      const { sid, next, issuer } = await handleCallback(ctx.query.code, ctx.query.state);
      res.writeHead(302, {
        Location: safeNext(next),
        'Set-Cookie': sessionCookie(sid, issuer.startsWith('https:')),
        'Cache-Control': 'no-store',
      });
      res.end();
    } catch (e) {
      // Never leak token/verification detail to the query string beyond a
      // short message; the full error is logged server-side.
      console.error('[auth] callback failed:', e);
      res.writeHead(302, { Location: `/?auth=${encodeURIComponent(e.message)}`, 'Cache-Control': 'no-store' });
      res.end();
    }
  }],

  ['GET', /^\/auth\/logout$/, async (req, res) => {
    await destroySession(req);
    // Land on a signed-out screen instead of "/" — returning straight to the
    // SPA would 401, re-enter the OIDC flow, and Account SSO would silently
    // mint a new session (looked like logout "bouncing back in").
    res.writeHead(302, {
      Location: '/signed-out',
      'Set-Cookie': clearSessionCookie(secureRequest(req)),
      'Cache-Control': 'no-store',
    });
    res.end();
  }],

  ['GET', /^\/auth\/me$/, async (req, res) => {
    const session = await getSession(req);
    if (!session) return fail(res, 401, 'unauthorized');
    const { claims } = session;
    // Prefer the ID-token claims; fall back to the mirrored personas row so the
    // top-bar persona chip always has a label to show.
    const row = await q1('SELECT display_name FROM personas WHERE sub = ?', [session.personaId]);
    json(res, 200, {
      sub: session.personaId,
      name:
        claims.zeal_persona_name ||
        claims.name ||
        claims.preferred_username ||
        row?.display_name ||
        null,
    });
  }],
];

// ------------------------------------------------------------------ server --

// Tab routes are client-side: /vacancies, /documents, /cv, /settings all render
// index.html and app.js activates the matching tab (history API).
const SPA_ROUTES = /^\/(vacancies|documents|docs|cv|settings)\/?$/;

async function serveStatic(req, res, urlPath) {
  // Tab deep-links serve the app shell; app.js reads location.pathname.
  if (SPA_ROUTES.test(urlPath)) return serveStatic(req, res, '/');
  if (urlPath === '/signed-out') urlPath = '/signed-out.html';
  const rel = urlPath === '/' ? '/index.html' : urlPath;
  const filePath = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!filePath.startsWith(PUBLIC_DIR)) return fail(res, 404, 'Not found');
  try {
    if (path.extname(filePath) === '.html') {
      const version = await getAssetVersion();
      let html = (await fsp.readFile(filePath, 'utf8'))
        .replace(/(href|src)="(\/(?:app\.js|style\.css|tokens\.css))"/g, `$1="$2?v=${version}"`)
        .replaceAll('__ACCOUNT_URL__', issuerFrom(req.headers.host));
      // Local mode has no Account persona picker or Account session to escape
      // from; drop those controls instead of advertising dead links.
      if (localAuthEnabled()) {
        html = html.replace(/<!--\s*account-only:start\s*-->[\s\S]*?<!--\s*account-only:end\s*-->/g, '');
      }
      // The shell must be revalidated so it always advertises the current
      // asset hashes (Cloudflare already treats extension-less HTML as dynamic).
      res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
      res.end(html);
      return;
    }
    const data = await fsp.readFile(filePath);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  } catch {
    fail(res, 404, 'Not found');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const query = Object.fromEntries(url.searchParams);

  try {
    // Zeal Account session gate: every API route except /api/health requires
    // a valid session (Plan 3, Phase A). The browser notices the 401 and
    // redirects to /auth/login (see public/app.js api()). Resolved once here
    // and handed to handlers as ctx.personaId — the multi-tenant scoping key.
    const session = await getSession(req);
    if (url.pathname.startsWith('/api/') && url.pathname !== '/api/health' && !session) {
      return fail(res, 401, 'unauthorized');
    }
    for (const [method, pattern, handler] of routes) {
      if (req.method !== method) continue;
      const match = url.pathname.match(pattern);
      if (!match) continue;
      return await handler(req, res, { match, query, url, personaId: session?.personaId });
    }
    if (req.method === 'GET') return await serveStatic(req, res, url.pathname);
    fail(res, 404, 'Not found');
  } catch (e) {
    console.error(`[error] ${req.method} ${url.pathname}:`, e);
    if (!res.headersSent) fail(res, 500, e.message || 'Internal error');
  }
});

// Transient DNS/network failures (MagicDNS restarts, tailscaled reconfigs, etc.)
// must never take the server down — retry until the name resolves again.
const RETRYABLE_BIND_CODES = new Set([
  'EAI_AGAIN', 'ENOTFOUND', 'EAI_NONAME', 'EADDRNOTAVAIL', 'ECONNREFUSED',
  'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRINUSE',
]);
server.on('error', (e) => {
  const isDns = e.code === 'EAI_AGAIN' || e.code === 'ENOTFOUND' || e.code === 'EAI_NONAME';
  if (isDns) {
    // MagicDNS can transiently fail (tailscaled restarts, DNS reconfigs).
    // Don't wait for the hostname to come back — bind to all interfaces so
    // the service stays reachable (nginx proxies to 127.0.0.1 anyway).
    console.warn(`[jobhunt] cannot resolve ${HOST} (${e.code}) — falling back to 0.0.0.0`);
    try {
      server.listen(PORT, '0.0.0.0', () => {
        console.log(`\n  JobHunt running at http://0.0.0.0:${PORT} (fallback)\n`);
      });
      return;
    } catch {
      /* fall through to retry */
    }
  }
  if (RETRYABLE_BIND_CODES.has(e.code)) {
    console.warn(`[jobhunt] cannot bind ${HOST}:${PORT} (${e.code}) — retrying in 10s`);
    setTimeout(() => {
      try {
        server.listen(PORT, HOST);
      } catch {
        /* next 'error' event schedules another retry */
      }
    }, 10_000);
    return;
  }
  console.error('[jobhunt] fatal bind error:', e);
  // Fall back to all interfaces instead of crashing the process.
  try {
    server.listen(PORT, '0.0.0.0', () => {
      console.log(`\n  JobHunt running at http://0.0.0.0:${PORT} (fallback)\n`);
    });
  } catch {
    process.exit(1);
  }
});

/** Turn a database connection/schema failure into an instruction, not a stack trace. */
function explainDbFailure(e) {
  let where = 'DATABASE_URL';
  if (isSqlite) {
    where = resolveSqlitePath(process.env.DATABASE_URL);
  } else {
    try {
      const u = new URL(process.env.DATABASE_URL);
      where = `${u.hostname}:${u.port || 5432}${u.pathname}`;
    } catch {
      /* keep the generic label */
    }
  }
  const code = e?.code;
  if (['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT'].includes(code)) {
    return (
      `cannot reach Postgres at ${where}\n` +
      '  Start the bundled one:  docker compose up -d db   (then point DATABASE_URL at port 5433)\n' +
      '  Or re-run:              npm run setup'
    );
  }
  if (code === '3D000') return `the database in ${where} does not exist — run \`npm run setup\` or create it`;
  if (code === '28P01' || code === '28000') return `Postgres rejected the role/password for ${where} — run \`npm run setup\``;
  if (code === '42P01') return `the schema is missing in ${where} — run \`npm run migrate\` (or \`npm run setup\`)`;
  return `${where}: ${e?.message || e}`;
}

// Probe the database before accepting traffic: a wrong URL or a missing schema
// must fail here, with instructions, instead of 500-ing on every request.
async function checkDatabase(attempts = 5) {
  for (let i = 1; i <= attempts; i++) {
    try {
      await q('SELECT 1');
      await q('SELECT 1 FROM schema_migrations LIMIT 1');
      return;
    } catch (e) {
      if (i === attempts) {
        console.error(`\n[jobhunt] cannot start — ${explainDbFailure(e)}\n`);
        process.exit(1);
      }
      // A freshly started container needs a moment before it accepts clients.
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
}

async function start() {
  await checkDatabase();
  server.listen(PORT, HOST, () => {
    console.log(`\n  JobHunt running at http://${HOST}:${PORT}\n`);
  });
  opencodeVersion()
    .then((v) => console.log(`[opencode] harness ${v}`))
    .catch((e) => console.warn(`[opencode] ${e.message}`));
}

// Never let a stray async error take the whole service down (would surface
// as a 502 through nginx). Log and keep running.
process.on('uncaughtException', (e) => {
  console.error('[jobhunt] uncaughtException:', e);
});
process.on('unhandledRejection', (e) => {
  console.error('[jobhunt] unhandledRejection:', e);
});

start();
