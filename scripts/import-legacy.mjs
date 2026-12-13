#!/usr/bin/env node
// One-shot import of pre-Phase-B local data (SQLite + files) into the
// multi-tenant Postgres schema, for ONE persona.
//
//   node --env-file-if-exists=.env scripts/import-legacy.mjs --persona <sub>
//   ... --dry-run          show what would be imported, change nothing
//
// Idempotent: CV rows and docs never overwrite existing target rows
// (ON CONFLICT DO NOTHING / skip), vacancies upsert into the global feed,
// per-persona state/scrapped/settings only fill keys that are absent.
// The legacy data/ files are left untouched (untracked, git-ignored).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';
import { encrypt } from '../lib/crypto.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const LEGACY_DB = path.join(ROOT, 'data', 'jobhunt.db');
const LEGACY_CV = path.join(ROOT, 'data', 'master-cv.md');
const LEGACY_STRUCTURE = path.join(ROOT, 'data', 'cv-structure.json');
const LEGACY_DOCS = path.join(ROOT, 'data', 'generated');

const args = process.argv.slice(2);
const DRY = args.includes('--dry-run');
const persona = args[args.indexOf('--persona') + 1];
if (!persona || persona.startsWith('--')) {
  console.error('usage: import-legacy --persona <sub> [--dry-run]   (sub = your Persona ID from GET /auth/me)');
  process.exit(1);
}
if (!fs.existsSync(LEGACY_DB)) {
  console.error(`no legacy DB at ${LEGACY_DB} — nothing to import`);
  process.exit(0);
}

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const q = (sql, p) => pool.query(sql, p);

// Persona must exist (it is upserted at OIDC login).
const per = await q('SELECT sub FROM personas WHERE sub = $1', [persona]);
if (!per.rows.length) {
  console.error(`persona ${persona} not found — log in to JobHunt once first (GET /auth/me)`);
  process.exit(1);
}

const legacy = new DatabaseSync(LEGACY_DB, { readOnly: true });
const counts = {
  vacancies: 0, state: 0, scrapped: 0, docs: 0, settings: 0,
  cv_master: 0, cv_structure: 0, files: 0, skipped: 0,
};

// ---- global feed + per-persona state --------------------------------------
const lVac = legacy.prepare('SELECT * FROM vacancies').all();
const now = Date.now();
for (const v of lVac) {
  counts.vacancies++;
  const hasState = v.status !== 'new' || v.starred || v.notes || v.unsuitable;
  if (hasState) counts.state++;
  if (DRY) continue;
  await q(
    `INSERT INTO vacancies (source, ext_id, title, company, location, salary, salary_min, salary_max,
       remote_kind, url, tags, description, posted_at, fetched_at, url_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (source, ext_id) DO UPDATE SET
       salary = EXCLUDED.salary, salary_min = EXCLUDED.salary_min, salary_max = EXCLUDED.salary_max,
       remote_kind = EXCLUDED.remote_kind, posted_at = COALESCE(EXCLUDED.posted_at, vacancies.posted_at)`,
    [v.source, v.ext_id, v.title, v.company, v.location, v.salary, v.salary_min, v.salary_max,
     v.remote_kind || 'unknown', v.url, v.tags || '[]', v.description, v.posted_at, v.fetched_at, v.url_hash]
  );
  if (hasState) {
    await q(
      `INSERT INTO vacancy_state (persona_id, vacancy_id, status, starred, notes, unsuitable, unfit_reason, updated_at)
       SELECT $1, id, $2, $3, $4, $5, $6, $7 FROM vacancies WHERE source = $8 AND ext_id = $9
       ON CONFLICT (persona_id, vacancy_id) DO NOTHING`,
      [persona, v.status || 'new', v.starred || 0, v.notes || '', v.unsuitable || 0,
       v.unfit_reason || '', now, v.source, v.ext_id]
    );
  }
}

// ---- per-persona rejects ---------------------------------------------------
for (const s of legacy.prepare('SELECT * FROM scrapped').all()) {
  counts.scrapped++;
  if (DRY) continue;
  await q(
    `INSERT INTO scrapped (persona_id, url_hash, title, company, fit, scrapped_at, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (persona_id, url_hash) DO NOTHING`,
    [persona, s.url_hash, s.title, s.company, s.fit, s.scrapped_at, s.reason || '']
  );
}

// ---- generated documents (files copied into the persona's dir) -------------
const docsDir = path.join(LEGACY_DOCS, persona);
if (!DRY) fs.mkdirSync(docsDir, { recursive: true });
for (const d of legacy.prepare('SELECT * FROM docs').all()) {
  counts.docs++;
  const already = await q('SELECT 1 FROM docs WHERE persona_id = $1 AND file = $2', [persona, d.file]);
  if (already.rows.length) { counts.skipped++; continue; }
  for (const rel of [d.file, d.pdf_file].filter(Boolean)) {
    const src = path.join(LEGACY_DOCS, rel);
    const dst = path.join(docsDir, rel);
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      if (!DRY) fs.copyFileSync(src, dst);
      counts.files++;
    }
  }
  if (DRY) continue;
  await q(
    `INSERT INTO docs (persona_id, vacancy_id, kind, title, model, file, pdf_file, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [persona, null /* legacy vacancy ids don't survive the feed re-key */, d.kind, d.title,
     d.model, d.file, d.pdf_file, d.created_at]
  );
}

// ---- settings --------------------------------------------------------------
for (const s of legacy.prepare('SELECT key, value FROM settings').all()) {
  counts.settings++;
  if (DRY) continue;
  await q(
    `INSERT INTO settings (persona_id, key, value) VALUES ($1,$2,$3)
     ON CONFLICT (persona_id, key) DO NOTHING`,
    [persona, s.key, s.value]
  );
}

// ---- CV (encrypted at rest; never overwrites an existing target) -----------
if (fs.existsSync(LEGACY_CV)) {
  const md = fs.readFileSync(LEGACY_CV, 'utf8');
  if (md.trim()) {
    counts.cv_master++;
    if (!DRY) {
      const r = await q(
        'INSERT INTO cv_master (persona_id, content_enc, updated_at) VALUES ($1,$2,$3) ON CONFLICT (persona_id) DO NOTHING',
        [persona, encrypt(md), now]
      );
      if (!r.rowCount) counts.skipped++;
    }
  }
}
if (fs.existsSync(LEGACY_STRUCTURE)) {
  const raw = fs.readFileSync(LEGACY_STRUCTURE, 'utf8');
  try {
    const data = JSON.parse(raw);
    if (data && data.structure) {
      counts.cv_structure++;
      if (!DRY) {
        const r = await q(
          'INSERT INTO cv_structure (persona_id, data_enc, updated_at) VALUES ($1,$2,$3) ON CONFLICT (persona_id) DO NOTHING',
          [persona, encrypt(raw), now]
        );
        if (!r.rowCount) counts.skipped++;
      }
    }
  } catch { /* unparseable legacy structure — skip */ }
}

legacy.close();
await pool.end();
console.log(`${DRY ? '[dry-run] ' : ''}import for persona ${persona}:`);
for (const [k, v] of Object.entries(counts)) console.log(`  ${k}: ${v}`);
