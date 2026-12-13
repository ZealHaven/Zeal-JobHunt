// Per-persona AI quota accounting (Plan 3 Phase C) + entry allowlist (Phase D).
//
// reserveGeneration() atomically increments today's counter only if it is below
// the daily cap. The UPDATE ... WHERE is what makes concurrent requests safe:
// two requests cannot both take the last slot. recordUsage() adds tokens after a
// successful generation. assertAllowed() enforces JOBHUNT_ALLOWED_PERSONAS.
//
// AI_DAILY_QUOTA <= 0 disables the cap (dev). Unset defaults to 20.

import { q, getSetting } from './db.js';

export const DEFAULT_DAILY_QUOTA = 20;
export const DAILY_QUOTA_SETTING = 'ai_daily_quota';

export function dayKey(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10); // UTC YYYY-MM-DD
}

export class QuotaError extends Error {
  constructor(message = 'AI daily quota reached — try again tomorrow') {
    super(message);
    this.name = 'QuotaError';
    this.status = 429;
  }
}

export class AccessError extends Error {
  constructor(message = 'Access denied') {
    super(message);
    this.name = 'AccessError';
    this.status = 403;
  }
}

/** Per-persona override (settings.ai_daily_quota), then the env default. */
async function dailyLimit(personaId) {
  const override = await getSetting(personaId, DAILY_QUOTA_SETTING, null);
  if (override !== null && String(override).trim() !== '') {
    const n = Number(override);
    if (Number.isFinite(n)) return n;
  }
  const raw = process.env.AI_DAILY_QUOTA;
  if (raw === undefined || raw === '') return DEFAULT_DAILY_QUOTA;
  const n = Number(raw);
  return Number.isFinite(n) ? n : DEFAULT_DAILY_QUOTA;
}

/** Reserve one generation for personaId. Throws QuotaError when the cap is hit. */
export async function reserveGeneration(personaId) {
  const limit = await dailyLimit(personaId);
  if (limit <= 0) return 0; // cap disabled

  const day = dayKey();
  const rows = await q(
    `INSERT INTO ai_usage (persona_id, day, generations, tokens)
     VALUES (?, ?, 1, 0)
     ON CONFLICT (persona_id, day) DO UPDATE
       SET generations = ai_usage.generations + 1
       WHERE ai_usage.generations < ?
     RETURNING generations`,
    [personaId, day, limit]
  );
  if (!rows.length) {
    throw new QuotaError(`AI daily quota of ${limit} generations reached — try again tomorrow`);
  }
  return rows[0].generations;
}

/** Give back a reserved generation when the model call produced no document. */
export async function refundGeneration(personaId) {
  await q(
    `UPDATE ai_usage SET generations = generations - 1
      WHERE persona_id = ? AND day = ? AND generations > 0`,
    [personaId, dayKey()]
  );
}

/** Add token usage to today's row (no-op when the row is missing). */
export async function recordUsage(personaId, tokens) {
  const n = Number(tokens) || 0;
  if (n <= 0) return;
  await q(
    `UPDATE ai_usage SET tokens = tokens + ? WHERE persona_id = ? AND day = ?`,
    [n, personaId, dayKey()]
  );
}

/**
 * Enforce the entry allowlist. Unset or '*' = allow all (dev default).
 * The error never echoes the persona id — subs must not leak into responses/logs.
 */
export async function assertAllowed(personaId) {
  const allowed = (process.env.JOBHUNT_ALLOWED_PERSONAS || '').trim();
  if (!allowed || allowed === '*') return;
  const list = allowed.split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.includes(personaId)) {
    throw new AccessError('This account is not allowed to use this instance');
  }
}
