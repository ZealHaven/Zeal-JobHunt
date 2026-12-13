#!/usr/bin/env node
// Plan 3 Phase C gate: cache + rate-limit + distributed lock
// Run: node scripts/fetch-gate.mjs
// Assumes migrations applied (0004_fetch_cache.sql).

import assert from 'node:assert';
import pg from 'pg';
import { createLimiter } from '../lib/rate-limit.js';
import { acquireFetchLock, releaseFetchLock } from '../lib/fetch-lock.js';
import { getCached, setCached, clearCached } from '../lib/fetch-cache.js';

// ---- DB helper ---------------------------------------------------------
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) { console.error('DATABASE_URL not set'); process.exit(1); }
const client = new pg.Client({ connectionString: DATABASE_URL });
await client.connect();

// clean test keys (prefix 'gate-test-')
async function cleanKeys() {
  await client.query(
    `DELETE FROM source_cache WHERE source_key LIKE 'gate-test-%'`,
    []
  );
  await client.query(
    `DELETE FROM fetch_locks WHERE slot LIKE 'gate-test-%'`,
    []
  );
}
await cleanKeys();

// ---- mock HTTP source server with request counter --------------------
let globalCallCount = 0;
const mockSources = new Map();

function mockSourceServer(baseUrl, ttlMs = 3600000) {
  const key = baseUrl;
  if (!mockSources.has(key)) {
    mockSources.set(key, { count: 0, ttlMs, cache: null, expiresAt: 0 });
  }
  const rec = mockSources.get(key);
  rec.count++;
  // If we have a fresh cache entry (within TTL), return it without counting as a new fetch
  if (rec.cache && Date.now() < rec.expiresAt) {
    return Promise.resolve({ json: () => Promise.resolve(rec.cache), ok: true });
  }
  // simulate real fetch: generate deterministic jobs
  const jobs = [
    { source: 'mock', ext_id: `mock-${rec.count}`, title: `Mock Job ${rec.count}`, company: 'Mock Co', location: 'Remote', salary: '', salaryMin: null, salaryMax: null, remoteKind: 'remote', url: `${baseUrl}/job/${rec.count}`, tags: [], description: '', posted_at: Date.now() },
  ];
  rec.cache = jobs;
  rec.expiresAt = Date.now() + rec.ttlMs;
  return Promise.resolve({ json: () => Promise.resolve(jobs), ok: true });
}

// ---- test configuration ------------------------------------------------
const CACHE_TTL_MS = Number(process.env.FETCH_CACHE_TTL_MS) || 3600000;
const MIN_INTERVAL_MS = Number(process.env.FETCH_MIN_INTERVAL_MS) || 1500;

// ---- main --------------------------------------------------------------
(async () => {
  let passed = 0;
  let failed = 0;
  function ok(cond, msg) {
    if (cond) { passed++; console.log(`  ok   ${msg}`); }
    else { failed++; console.error(`  FAIL ${msg}`); }
  }
  function bail(msg) { console.error(`  FAIL ${msg}`); process.exit(1); }

  try {
    // --- 1. Cache: setCached / getCached round-trip ---
    console.log('\n--- Cache tests ---');
    const cacheKey1 = `gate-test-cache1-${Date.now()}`;
    // set then get
    await setCached(cacheKey1, { test: 'data' }, CACHE_TTL_MS);
    const got = await getCached(cacheKey1);
    ok(got && got.test === 'data', 'getCached returns payload after setCached');

    // second call within TTL should hit cache (same payload)
    const got2 = await getCached(cacheKey1);
    ok(got2 && got2.test === 'data', 'getCached returns same payload on second call');

    // clearCached makes it null
    await clearCached(cacheKey1);
    const got3 = await getCached(cacheKey1);
    ok(!got3, 'getCached returns null after clearCached');

    // TTL expiry test: set with very short TTL, wait, then refetch
    const cacheKey2 = `gate-test-cache2-${Date.now()}`;
    await setCached(cacheKey2, { soon: 'expire' }, 1); // 1ms TTL
    // Wait for expiry
    await new Promise(r => setTimeout(r, 5));
    const got4 = await getCached(cacheKey2);
    ok(!got4, 'getCached returns null after TTL expiry (1ms)');

    // --- 2. Lock: acquire returns false for second owner, true after release ---
    console.log('\n--- Lock tests ---');
    const lockSlot = `gate-test-lock-${Date.now()}`;
    const acquired1 = await acquireFetchLock({ slot: lockSlot, owner: 'gate-a', ttlMs: 300000 });
    ok(acquired1 === 'gate-a', 'acquireFetchLock returns owner for first owner');
    const acquired2 = await acquireFetchLock({ slot: lockSlot, owner: 'gate-b', ttlMs: 300000 });
    ok(acquired2 === null, 'acquireFetchLock returns false when lock held by another');
    await releaseFetchLock({ slot: lockSlot, owner: 'gate-a' });
    const acquired3 = await acquireFetchLock({ slot: lockSlot, owner: 'gate-b', ttlMs: 300000 });
    ok(acquired3 === 'gate-b', 'acquireFetchLock returns true after release');

    // --- 3. Limiter: spacing >= minIntervalMs ---
    console.log('\n--- Rate-limit tests ---');
    const { wait: waitLimiter } = createLimiter({ minIntervalMs: MIN_INTERVAL_MS });
    const limKey = `gate-test-limiter-${Date.now()}`;
    // First call: should proceed immediately
    await waitLimiter(limKey);
    // Second call immediately: should wait until minIntervalMs passes
    const start = Date.now();
    await waitLimiter(limKey);
    const elapsed = Date.now() - start;
    ok(elapsed >= MIN_INTERVAL_MS, `limiter spacing >= ${MIN_INTERVAL_MS}ms (got ${elapsed}ms)`);

    // --- Summary ---
    console.log(`\n${passed}/${passed + failed} checks passed`);
    if (failed) process.exit(1);
    else console.log('GATE PASSED');
  } catch (e) {
    console.error('GATE ERROR:', e);
    process.exit(1);
  } finally {
    await cleanKeys();
    await client.end();
  }
})();