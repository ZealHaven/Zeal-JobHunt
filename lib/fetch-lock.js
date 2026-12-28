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
  const row = await q1(
    `INSERT INTO fetch_locks (slot, owner, expires_at)
       VALUES (?, ?, ?)
     ON CONFLICT (slot) DO UPDATE SET owner = EXCLUDED.owner,
       expires_at = EXCLUDED.expires_at
     WHERE fetch_locks.expires_at < ?
     RETURNING owner`,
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