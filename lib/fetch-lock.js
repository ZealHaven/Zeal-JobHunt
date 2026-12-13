import { q, q1 } from './db.js';

const DEFAULT_TTL_MS = 300000; // 5 min

/** Acquire a DB-backed lease lock.
 *  Atomic INSERT ON CONFLICT DO UPDATE ... WHERE expired; RETURNING owner.
 *  Returns the owner string if acquired, or null if another process holds it.
 *  Safe across processes via PostgreSQL row-level atomicity.
 */
export async function acquireFetchLock({ slot = 'vacancy-fetch', owner, ttlMs = DEFAULT_TTL_MS } = {}) {
  const now = Date.now();
  const expiresAt = now + ttlMs;
  // Use a CTE to atomically insert or update, only if the existing lock is expired.
  // RETURNING owner tells us if we acquired it (row returned) or not (null).
  // Compare against current time (now) to check if the existing lock has expired.
  const row = await q1(
    `WITH upsert AS (
       INSERT INTO fetch_locks (slot, owner, expires_at)
         VALUES (?, ?, ?)
       ON CONFLICT (slot) DO UPDATE SET owner = EXCLUDED.owner,
         expires_at = EXCLUDED.expires_at
       WHERE fetch_locks.expires_at < ? -- only refresh if existing lock is expired
       RETURNING owner
     )
     SELECT owner FROM upsert
     UNION ALL
     SELECT NULL WHERE NOT EXISTS (SELECT 1 FROM upsert)`,
    [slot, owner, expiresAt, now]  // use now (not expiresAt) for the expiration check
  );
  return row ? row.owner : null;
}

/** Release a lease lock — deletes only if the owner matches. */
export async function releaseFetchLock({ slot, owner }) {
  await q(
    `DELETE FROM fetch_locks WHERE slot = ? AND owner = ?`,
    [slot, owner]
  );
}

/** optionally refresh the lock's TTL. Returns the new expires_at or null. */
export async function renewFetchLock({ slot, owner, ttlMs = DEFAULT_TTL_MS }) {
  const now = Date.now();
  const expiresAt = now + ttlMs;
  const row = await q1(
    `UPDATE fetch_locks SET expires_at = ? WHERE slot = ? AND owner = ?`,
    [expiresAt, slot, owner]
  );
  return row ? expiresAt : null;
}