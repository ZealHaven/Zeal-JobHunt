// Side-effect-free SQLite URL/path helpers and node:sqlite loader.
// Safe to import before process.env.DATABASE_URL is populated (e.g. setup.mjs).
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function isSqliteUrl(url) {
  return /^(sqlite:|file:)/i.test(String(url || '').trim());
}

export function resolveSqlitePath(url) {
  const raw = String(url).trim();
  if (/^sqlite::memory:$/i.test(raw) || raw === 'file::memory:') return ':memory:';
  let p = raw.replace(/^sqlite:\/\//i, '').replace(/^sqlite:/i, '').replace(/^file:/i, '');
  if (!p || p === ':memory:') return ':memory:';
  if (p.startsWith('//') && !p.startsWith('///')) p = p.slice(1);
  return path.isAbsolute(p) ? p : path.resolve(ROOT, p);
}

/** Load Node's built-in node:sqlite with a clear minimum-version message. */
export async function loadNodeSqlite() {
  try {
    const mod = await import('node:sqlite');
    if (mod?.DatabaseSync) return mod;
  } catch (err) {
    if (err?.code !== 'ERR_UNKNOWN_BUILTIN_MODULE' && err?.code !== 'ERR_MODULE_NOT_FOUND') {
      throw err;
    }
  }
  throw new Error(
    `SQLite backend requires Node.js >= 22.13 for unflagged node:sqlite ` +
    `(current: Node ${process.versions.node}). Upgrade Node or use a Postgres DATABASE_URL.`
  );
}
