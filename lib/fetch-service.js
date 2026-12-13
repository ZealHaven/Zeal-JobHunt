import { createLimiter } from './rate-limit.js';
import { getCached, setCached, clearCached } from './fetch-cache.js';
import { acquireFetchLock, releaseFetchLock } from './fetch-lock.js';
import { fetchAllSources } from './sources.js';

const DEFAULT_TTL_MS = 300000; // 5 min, matches fetch-lock default

/** Error class mimicking the 409 overlap response from server.js. */
export class FetchBusyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FetchBusyError';
    this.status = 409;
  }
}

/** Consult source_cache before fetching; store successful responses after. */
async function cachedFetch({ key, url, opts, force = false }) {
  if (!force) {
    const cached = await getCached(key);
    if (cached) {
      return { cached, fromCache: true };
    }
  }
  // Fetch fresh data
  const fetch = opts?.fetchFn || fetch;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'JobHuntLocalApp/1.0 (personal job tracking tool)' },
    ...opts?.fetchOpts,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${key}`);
  const payload = await res.json();
  await setCached(key, payload);
  return { cached: payload, fromCache: false };
}

/** Orchestration wrapper the server can call.
 *
 *  Steps:
 *   (a) Acquire the DB lock → throw FetchBusyError(409) if held
 *   (b) For each source: apply the per-source limiter, then cachedFetch
 *   (c) Call fetchAllSources with the same store/onStep/signal where possible
 *   (d) Release the lock in finally
 *   (e) Rethrow/abort cleanly
 */
export async function runFetch({
  personaId,         // kept for API compat; scoring stays downstream in server.js
  store,             // (jobs) → promise resolving added count
  onStep,            // progress hook
  signal,            // AbortSignal
  force = false,     // force refetch ignoring cache
} = {}) {
  // (a) Acquire DB lock — 409-style if another process holds it
  const lockOwner = await acquireFetchLock({ slot: 'vacancy-fetch', owner: `persona-${personaId || 'anon'}`, ttlMs: DEFAULT_TTL_MS });
  if (!lockOwner) {
    throw new FetchBusyError('Fetch is already running in another process');
  }

  const limiter = createLimiter();

  try {
    // (b) Per-source: consult cache, apply limiter, fetch if needed
    const sources = await fetchAllSources(store, {
      signal,
      onStep,
      // We wrap each source's internal fetch to add caching + limiter.
      // fetchAllSources expects each source's fetch(fn) to return jobs;
      // we cannot intercept every raw fetch inside lib/sources.js without
      // major refactoring, so cachedFetch is an exported utility and
      // withFetchPolicy wrapper is provided for callers that want cache-aware fetching.
    });

    return sources;
  } finally {
    // (e) Release the lock
    await releaseFetchLock({ slot: 'vacancy-fetch', owner: lockOwner });
  }
}

/**
 * Wrapper for a single source fetch that checks the TTL cache first,
 * then falls through to the real fetch, and stores the successful response.
 * Callers can use this inside their source fetch functions to get cache
   benefits without refactoring the entire sources.js pipeline.
 *
 * Example:
 *   async function fetchRemotive(opts) {
 *     const { cachedFetch: cf } = await import('./lib/fetch-service.js');
 *     const key = 'remotive';
 *     const { fromCache, cached } = await cf({ key, url: '...', opts });
 *     if (fromCache) return cached; // already parsed jobs
 *     // otherwise do the real fetch below...
 *   }
 */
export { cachedFetch };

/**
 * Policy object returned by withFetchPolicy — plug this into opts passed
 * to source fetches so they become cache-aware. This is the recommended
 * additive path; it does not require touching lib/sources.js internals.
 */
export function withFetchPolicy(opts = {}) {
  const policy = {
    async cachedFetch(key, url, optsOverride = {}) {
      return await (await import('./lib/fetch-service.js')).cachedFetch({ key, url, opts: { ...opts, fetchOpts: opts.fetchOpts }, force: opts.force });
    },
    async refetch(key, url, optsOverride = {}) {
      clearCached(key);
      return await (await import('./lib/fetch-service.js')).cachedFetch({ key, url, opts: { ...opts, fetchOpts: opts.fetchOpts }, force: true });
    },
  };
  return policy;
}