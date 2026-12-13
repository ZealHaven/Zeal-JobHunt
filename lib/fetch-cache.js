import { q, q1 } from './db.js';

const DEFAULT_TTL_MS = 3600000; // 1h

/** Read parsed JSONB payload from source_cache if not expired. */
export async function getCached(key, ttlMs = Number(process.env.FETCH_CACHE_TTL_MS) || DEFAULT_TTL_MS) {
  const row = await q1(
    `SELECT payload FROM source_cache WHERE source_key = ? AND expires_at > ?`,
    [key, Date.now()]
  );
  if (!row) return null;
  // pg returns JSONB columns as parsed objects; if already an object, return directly
  if (typeof row.payload === 'object') return row.payload;
  try {
    return JSON.parse(row.payload);
  } catch {
    return null;
  }
}

/** Upsert payload into source_cache with fetched_at and expires_at. */
export async function setCached(key, payload, ttlMs = Number(process.env.FETCH_CACHE_TTL_MS) || DEFAULT_TTL_MS) {
  const now = Date.now();
  await q(
    `INSERT INTO source_cache (source_key, payload, fetched_at, expires_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (source_key) DO UPDATE SET payload = EXCLUDED.payload,
         fetched_at = EXCLUDED.fetched_at, expires_at = EXCLUDED.expires_at`,
    [key, JSON.stringify(payload), now, now + ttlMs]
  );
}

/** Invalidate a cached entry. */
export async function clearCached(key) {
  await q(
    `DELETE FROM source_cache WHERE source_key = ?`,
    [key]
  );
}