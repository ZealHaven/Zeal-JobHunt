// Database access layer: PostgreSQL (`pg`) by default, or SQLite (`node:sqlite`)
// when DATABASE_URL uses `sqlite:` or `file:`. Schema lives in migrations/*.sql;
// this module provides connection management, `?` placeholder translation,
// numeric BIGINT normalization, and `withTransaction`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DATA_DIR = path.join(__dirname, '..', 'data');
export const DOCS_DIR = path.join(DATA_DIR, 'generated');
/** Per-persona blob dir: generated docs live under data/generated/<personaId>/. */
export const docsDir = (personaId) => path.join(DOCS_DIR, String(personaId));

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  // Fail fast at startup: a missing URL must not surface as a confusing
  // connection error on the first request.
  console.error(
    '[jobhunt] DATABASE_URL is not set — run `npm run setup` first ' +
    '(it creates .env from .env.example and applies migrations).'
  );
  process.exit(1);
}

export function isSqliteUrl(url) {
  return /^(sqlite:|file:)/i.test(String(url || '').trim());
}

export function resolveSqlitePath(url) {
  const raw = String(url).trim();
  if (/^sqlite::memory:$/i.test(raw) || raw === 'file::memory:') return ':memory:';
  let p = raw.replace(/^sqlite:\/\//i, '').replace(/^sqlite:/i, '').replace(/^file:/i, '');
  if (!p || p === ':memory:') return ':memory:';
  if (p.startsWith('//') && !p.startsWith('///')) p = p.slice(1);
  return path.isAbsolute(p) ? p : path.resolve(__dirname, '..', p);
}

export const dbDialect = isSqliteUrl(DATABASE_URL) ? 'sqlite' : 'postgres';
export const isSqlite = dbDialect === 'sqlite';

export let pool = null;
let sqliteDb = null;

if (isSqlite) {
  const { DatabaseSync } = await import('node:sqlite');
  const dbPath = resolveSqlitePath(DATABASE_URL);
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  sqliteDb = new DatabaseSync(dbPath);
  sqliteDb.exec('PRAGMA foreign_keys = ON;');
  if (dbPath !== ':memory:') {
    sqliteDb.exec('PRAGMA journal_mode = WAL;');
  }
  sqliteDb.exec('PRAGMA busy_timeout = 5000;');
} else {
  const { default: pg } = await import('pg');
  pool = new pg.Pool({ connectionString: DATABASE_URL, max: 10 });
  // Idle-client errors would otherwise be unhandled 'error' events.
  pool.on('error', (e) => console.error('[db] idle client error:', e));

  // BIGSERIAL/BIGINT arrive as strings by default (precision safety); every
  // bigint here is an id or an epoch-ms timestamp that fits in a double, and
  // the old SQLite API returned numbers — the API responses must not change.
  pg.types.setTypeParser(20, (v) => Number(v));
}

// `?` placeholders → $1..$n: pg only understands $n, and hand-numbering
// every call site is how off-by-one bugs happen. Skips `?` inside quoted
// string/identifier literals (with '' / "" escapes) so literal question
// marks in SQL text stay intact.
function toPg(sql, params = []) {
  let text = '';
  let n = 0;
  let quote = null;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (quote) {
      text += c;
      if (c === quote) {
        if (sql[i + 1] === quote) {
          text += sql[++i]; // escaped quote stays inside the literal
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      text += c;
      continue;
    }
    if (c === '?') {
      text += `$${++n}`;
      continue;
    }
    text += c;
  }
  return [text, params];
}

function toSqliteParams(params = []) {
  return params.map((v) => {
    if (v === undefined) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return v;
  });
}

function normalizeSqliteRow(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = typeof v === 'bigint' ? Number(v) : v;
  }
  return out;
}

function normalizeSqliteError(err) {
  if (err && err.code === 'ERR_SQLITE_ERROR') {
    if (err.errcode === 2067 || err.errcode === 1555 || /UNIQUE constraint failed/i.test(err.message)) {
      err.code = '23505';
    } else if (/no such table:/i.test(err.message)) {
      err.code = '42P01';
    }
  }
  return err;
}

function sqliteReturnsRows(sql) {
  const trimmed = sql.trimStart();
  return /^(SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed);
}

/** Run a query → rows array. Pass `client` to run inside an open transaction. */
export async function q(sql, params = [], client = null) {
  if (isSqlite) {
    try {
      const stmt = sqliteDb.prepare(sql);
      const bound = toSqliteParams(params);
      if (sqliteReturnsRows(sql)) {
        return stmt.all(...bound).map(normalizeSqliteRow);
      }
      stmt.run(...bound);
      return [];
    } catch (e) {
      throw normalizeSqliteError(e);
    }
  }
  const [text, values] = toPg(sql, params);
  const res = await (client || pool).query(text, values);
  return res.rows;
}

/** First row or null. */
export async function q1(sql, params = [], client = null) {
  const rows = await q(sql, params, client);
  return rows[0] ?? null;
}

/** Run `fn(client)` inside a database transaction. */
export async function withTransaction(fn) {
  if (isSqlite) {
    sqliteDb.exec('BEGIN IMMEDIATE');
    try {
      const res = await fn(null);
      sqliteDb.exec('COMMIT');
      return res;
    } catch (e) {
      try { sqliteDb.exec('ROLLBACK'); } catch {}
      throw e;
    }
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const res = await fn(client);
    await client.query('COMMIT');
    return res;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export function getSqliteDb() {
  return sqliteDb;
}

/** Translate Postgres migration DDL into SQLite-compatible DDL. */
export function toSqliteMigrationSql(sql) {
  return String(sql)
    .replace(/\bBIGSERIAL\s+PRIMARY\s+KEY\b/gi, 'INTEGER PRIMARY KEY AUTOINCREMENT')
    .replace(/\bJSONB\b/gi, 'TEXT')
    .replace(/\bBOOLEAN\s+NOT\s+NULL\s+DEFAULT\s+false\b/gi, 'INTEGER NOT NULL DEFAULT 0')
    .replace(/\bBOOLEAN\s+NOT\s+NULL\s+DEFAULT\s+true\b/gi, 'INTEGER NOT NULL DEFAULT 1')
    .replace(/\bBOOLEAN\b/gi, 'INTEGER')
    .replace(/ALTER\s+TABLE\s+(\S+)\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+/gi, 'ALTER TABLE $1 ADD COLUMN ');
}

export async function closeDb() {
  if (sqliteDb) {
    sqliteDb.close();
    sqliteDb = null;
  }
  if (pool) {
    await pool.end();
    pool = null;
  }
}

export async function getSetting(personaId, key, fallback = null) {
  const row = await q1('SELECT value FROM settings WHERE persona_id = ? AND key = ?', [personaId, key]);
  return row ? row.value : fallback;
}

export async function setSetting(personaId, key, value) {
  await q(
    `INSERT INTO settings (persona_id, key, value) VALUES (?, ?, ?)
     ON CONFLICT (persona_id, key) DO UPDATE SET value = excluded.value`,
    [personaId, key, String(value)]
  );
}
