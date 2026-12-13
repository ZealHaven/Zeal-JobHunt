// Plan 3 Phase D privacy controls: subject export, right-to-erasure, doc
// retention, and log hygiene. Everything here is persona-scoped — the global
// `vacancies` feed and any shared cache are deliberately never touched.
//
// Raw persona ids (`sub`) never leave this module into logs or the audit
// table: deletion_audit stores only a salted sha256.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pool, q, q1, docsDir } from './db.js';
import { decrypt } from './crypto.js';

const DAY_MS = 86_400_000;
const AUDIT_SALT_FALLBACK = 'jobhunt-privacy-audit-v1';

/** Salted hash stored in deletion_audit — never the raw OIDC subject. */
function auditHash(personaId) {
  const salt = process.env.DATA_ENCRYPTION_KEY || AUDIT_SALT_FALLBACK;
  return crypto.createHash('sha256').update(`${salt}:${personaId}`).digest('hex');
}

function parseMaybeJson(text) {
  try { return JSON.parse(text); } catch { return text; }
}

/** Resolve a relative docs row name inside the persona's own blob dir. */
function safeDocPath(personaId, name) {
  if (!name) return null;
  const dir = path.resolve(docsDir(personaId));
  const file = path.resolve(dir, name);
  return file === dir || !file.startsWith(dir + path.sep) ? null : file;
}

function readDocFile(personaId, name) {
  const file = safeDocPath(personaId, name);
  if (!file) return { name, missing: true }; // traversal attempt / bad row: never read outside
  try {
    const buf = fs.readFileSync(file);
    return { name, content_base64: buf.toString('base64'), bytes: buf.length };
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'EISDIR') return { name, missing: true };
    throw e;
  }
}

function countFiles(dir) {
  let n = 0;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (e) { if (e.code === 'ENOENT') return 0; throw e; }
  for (const entry of entries) {
    if (entry.isDirectory()) n += countFiles(path.join(dir, entry.name));
    else if (entry.isFile()) n++;
  }
  return n;
}

/**
 * Full, JSON-serializable copy of one persona's private data. CV text is
 * decrypted here (the only place it leaves the DB as plaintext, on purpose).
 * Missing files are recorded with `missing:true` rather than aborting export.
 */
export async function exportPersonaData(personaId) {
  const id = String(personaId);
  const persona = await q1('SELECT * FROM personas WHERE sub = ?', [id]);
  const empty = {
    persona: null, cv_master: null, cv_structure: null,
    settings: [], vacancy_state: [], scrapped: [], fetch_runs: [], ai_usage: [],
    ai_providers: [], docs: [],
  };
  if (!persona) return empty;

  const [cvRow, structureRow, settings, vacancyState, scrapped, fetchRuns, aiUsage, aiProviders, docs] =
    await Promise.all([
      q1('SELECT * FROM cv_master WHERE persona_id = ?', [id]),
      q1('SELECT * FROM cv_structure WHERE persona_id = ?', [id]),
      q('SELECT * FROM settings WHERE persona_id = ? ORDER BY key', [id]),
      q('SELECT * FROM vacancy_state WHERE persona_id = ? ORDER BY vacancy_id', [id]),
      q('SELECT * FROM scrapped WHERE persona_id = ? ORDER BY url_hash', [id]),
      q('SELECT * FROM fetch_runs WHERE persona_id = ? ORDER BY id', [id]),
      q('SELECT * FROM ai_usage WHERE persona_id = ? ORDER BY day', [id]),
      q(
        `SELECT id, kind, provider, label, base_url, key_hint, model, is_default, created_at, updated_at
           FROM ai_providers WHERE persona_id = ? ORDER BY id`,
        [id]
      ),
      q('SELECT * FROM docs WHERE persona_id = ? ORDER BY id', [id]),
    ]);

  return {
    persona,
    cv_master: cvRow
      ? { content: decrypt(cvRow.content_enc), updated_at: cvRow.updated_at }
      : null,
    cv_structure: structureRow
      ? { data: parseMaybeJson(decrypt(structureRow.data_enc)), updated_at: structureRow.updated_at }
      : null,
    settings,
    vacancy_state: vacancyState,
    scrapped,
    fetch_runs: fetchRuns,
    ai_usage: aiUsage,
    ai_providers: aiProviders,
    docs: docs.map((row) => ({
      ...row,
      files: {
        file: row.file ? readDocFile(id, row.file) : null,
        pdf_file: row.pdf_file ? readDocFile(id, row.pdf_file) : null,
      },
    })),
  };
}

// Counts are taken BEFORE any deletion for the erasure summary.
const COUNT_QUERIES = [
  ['personas', 'SELECT COUNT(*)::int AS n FROM personas WHERE sub = ?'],
  ['vacancy_state', 'SELECT COUNT(*)::int AS n FROM vacancy_state WHERE persona_id = ?'],
  ['scrapped', 'SELECT COUNT(*)::int AS n FROM scrapped WHERE persona_id = ?'],
  ['docs', 'SELECT COUNT(*)::int AS n FROM docs WHERE persona_id = ?'],
  ['settings', 'SELECT COUNT(*)::int AS n FROM settings WHERE persona_id = ?'],
  ['cv_master', 'SELECT COUNT(*)::int AS n FROM cv_master WHERE persona_id = ?'],
  ['cv_structure', 'SELECT COUNT(*)::int AS n FROM cv_structure WHERE persona_id = ?'],
  ['fetch_runs', 'SELECT COUNT(*)::int AS n FROM fetch_runs WHERE persona_id = ?'],
  ['ai_usage', 'SELECT COUNT(*)::int AS n FROM ai_usage WHERE persona_id = ?'],
  ['ai_providers', 'SELECT COUNT(*)::int AS n FROM ai_providers WHERE persona_id = ?'],
  ['sessions', 'SELECT COUNT(*)::int AS n FROM sessions WHERE persona_id = ?'],
];

/**
 * Erase one persona: blob dir, sessions, then the personas row (every other
 * table FKs to it ON DELETE CASCADE). Idempotent — a second call reports
 * zeroes. Global vacancies/shared cache are never deleted.
 */
export async function deletePersonaData(personaId) {
  const id = String(personaId);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const tables = {};
    for (const [name, sql] of COUNT_QUERIES) {
      const row = await q1(sql, [id], client);
      tables[name] = Number(row?.n ?? 0);
    }

    const filesRemoved = countFiles(docsDir(id));
    fs.rmSync(docsDir(id), { recursive: true, force: true });

    // auth_flows has no persona column; the persona-scoped auth data lives in
    // sessions, which has no FK, so it must be deleted explicitly first.
    await q('DELETE FROM sessions WHERE persona_id = ?', [id], client);
    await q('DELETE FROM personas WHERE sub = ?', [id], client);

    const summary = { filesRemoved, tables };
    try {
      await q(
        `INSERT INTO deletion_audit (persona_hash, deleted_at, summary_json)
         VALUES (?, ?, ?) ON CONFLICT (persona_hash) DO NOTHING`,
        [auditHash(id), Date.now(), JSON.stringify(summary)], client
      );
    } catch (e) {
      if (e?.code === '42P01') {
        throw new Error('deletion_audit table missing — apply migrations/0005_privacy.sql (node scripts/migrate.mjs)', { cause: e });
      }
      throw e;
    }
    await client.query('COMMIT');
    return summary;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Retention sweep for generated docs (Plan 3 decision: keep blobs only for
 * DOC_RETENTION_DAYS, default 90). `created_at` is epoch-ms.
 */
export async function purgeOldDocs(personaId, {
  retentionDays = Number(process.env.DOC_RETENTION_DAYS || 90),
  now = Date.now(),
} = {}) {
  const id = String(personaId);
  const cutoff = now - Number(retentionDays) * DAY_MS;
  const old = await q(
    'SELECT id, file, pdf_file FROM docs WHERE persona_id = ? AND created_at < ?',
    [id, cutoff]
  );
  if (!old.length) return { rows: 0, files: 0 };

  await q('DELETE FROM docs WHERE persona_id = ? AND created_at < ?', [id, cutoff]);
  const seen = new Set();
  let files = 0;
  for (const row of old) {
    for (const name of [row.file, row.pdf_file]) {
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const file = safeDocPath(id, name);
      if (!file) continue;
      try { fs.unlinkSync(file); files++; }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
  }
  return { rows: old.length, files };
}

/**
 * Log hygiene: turn an Error/string into a short message with tokens, emails,
 * phone numbers, persona hints and prompt bodies stripped. For server.js
 * error logging — never log CV content, prompts or raw persona identifiers.
 */
export function redact(value) {
  let s = value instanceof Error ? (value.message || value.name) : String(value ?? '');
  // Anything after a prompt-body marker goes away entirely.
  s = s.split(/\n\s*(?:MASTER CV|TARGET JOB)/i)[0];
  s = s
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[token]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[token]')
    .replace(/\b[0-9a-fA-F]{32,}\b/g, '[token]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[email]')
    .replace(/\+62[\d\s().-]{5,}\d/g, '[phone]')
    .replace(/\b(?:sub|persona[_-]?id)\s*[=:]\s*['"]?[^\s'",;]+['"]?/gi, '[persona]')
    .replace(/[\r\n]+/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return '[redacted]';
  return s.length > 200 ? `${s.slice(0, 197)}...` : s;
}
