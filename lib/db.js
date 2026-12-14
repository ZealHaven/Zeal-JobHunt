// Postgres access layer (Plan 3, Phase B). The schema lives in
// migrations/0001_init.sql — this file only pools connections and provides
// the two query helpers every call site uses. Multi-tenant: rows are keyed
// by persona_id; the vacancy feed itself is global.
import pg from 'pg';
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

export const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 10 });
// Idle-client errors would otherwise be unhandled 'error' events.
pool.on('error', (e) => console.error('[db] idle client error:', e));

// BIGSERIAL/BIGINT arrive as strings by default (precision safety); every
// bigint here is an id or an epoch-ms timestamp that fits in a double, and
// the old SQLite API returned numbers — the API responses must not change.
pg.types.setTypeParser(20, (v) => Number(v));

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

/** Run a query → rows array. Pass `client` to run inside an open transaction. */
export async function q(sql, params, client = null) {
  const [text, values] = toPg(sql, params);
  const res = await (client || pool).query(text, values);
  return res.rows;
}

/** First row or null. */
export async function q1(sql, params, client = null) {
  const rows = await q(sql, params, client);
  return rows[0] ?? null;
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
