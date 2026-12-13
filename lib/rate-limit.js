/**
 * Per-source pacing limiter.
 * In-memory per-process state: tracks the last start time per source key.
 * This is safe because each process serializes its own fetches; the DB-backed
 * fetch_locks (in fetch-lock.js) handle cross-process coordination.
 * No timers lasting beyond the call — wait() resolves asynchronously via
 * setTimeout only to yield the event loop, then returns.
 */

const defaultMinInterval = 1500; // ms

export function createLimiter({ minIntervalMs = Number(process.env.FETCH_MIN_INTERVAL_MS) || defaultMinInterval } = {}) {
  // lastStart[sourceKey] = last time a fetch for that key actually started
  const lastStart = new Map();

  async function wait(sourceKey) {
    const now = Date.now();
    const last = lastStart.get(sourceKey);
    if (last === undefined) {
      // First fetch for this key — record start and proceed immediately.
      lastStart.set(sourceKey, now);
      return;
    }
    const elapsed = now - last;
    if (elapsed >= minIntervalMs) {
      // Enough time has passed; update the start time.
      lastStart.set(sourceKey, now);
      return;
    }
    // Need to wait until minIntervalMs has passed since last start.
    const waitMs = minIntervalMs - elapsed;
    return new Promise((resolve) => {
      // Yield the event loop briefly then re-check. This loop runs once;
      // the caller is expected to await the returned promise before proceeding.
      setTimeout(() => {
        const t2 = Date.now();
        const elapsed2 = t2 - lastStart.get(sourceKey) || 0;
        if (elapsed2 >= minIntervalMs) {
          lastStart.set(sourceKey, t2);
        } else {
          // Still not enough time; extend once more.
          lastStart.set(sourceKey, t2 + (minIntervalMs - elapsed2) || now);
        }
        resolve();
      }, waitMs);
    });
  }

  return { wait };
}