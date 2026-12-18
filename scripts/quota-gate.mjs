#!/usr/bin/env node
// Quota gate: per-account override, atomic reservation, and refunds.
//
// A failed model call must give its daily slot back — otherwise a provider
// outage (429/404) silently burns the account's quota. Uses a throwaway
// persona; no provider credentials or network calls.
import crypto from 'node:crypto';
import { q, q1, closeDb, setSetting } from '../lib/db.js';
import { reserveGeneration, refundGeneration } from '../lib/quota.js';
import { generateDocument } from '../lib/ai.js';

let failed = 0;
const ok = (cond, msg, detail = '') => {
  if (cond) console.log(`  ok   ${msg}`);
  else { failed++; console.error(`  FAIL ${msg}${detail ? ` — ${detail}` : ''}`); }
};

const sub = `gate-quota-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

try {
  await q('INSERT INTO personas (sub, display_name) VALUES (?, ?)', [sub, 'Quota Gate']);
  await setSetting(sub, 'ai_daily_quota', '2');

  ok((await reserveGeneration(sub)) === 1, 'per-account override allows the first slot');
  ok((await reserveGeneration(sub)) === 2, 'second slot allowed');

  let limited = null;
  try { await reserveGeneration(sub); } catch (e) { limited = e; }
  ok(limited?.status === 429, 'third slot rejected with 429', limited?.message);

  await refundGeneration(sub);
  ok((await reserveGeneration(sub)) === 2, 'refund frees a slot');

  await refundGeneration(sub);
  await refundGeneration(sub);
  await refundGeneration(sub);
  const floor = Number((await q1('SELECT generations FROM ai_usage WHERE persona_id = ?', [sub]))?.generations || 0);
  ok(floor === 0, 'refund never goes below zero', String(floor));

  // Force the harness to fail before any provider call, then confirm refund.
  process.env.OPENCODE_BIN = '/bin/false';
  let threw = false;
  try {
    await generateDocument({
      kind: 'cv', masterCv: 'x', vacancy: {}, model: 'x', personaId: sub,
      profile: { kind: 'opencode-auth', personaId: sub, auth: {} },
    });
  } catch { threw = true; }
  ok(threw, 'failed generation throws');
  const after = Number((await q1('SELECT generations FROM ai_usage WHERE persona_id = ?', [sub]))?.generations || 0);
  ok(after === 0, 'failed generation refunds its slot', String(after));
} catch (e) {
  failed++;
  console.error(`  FAIL unexpected: ${e.stack || e.message}`);
} finally {
  await q('DELETE FROM personas WHERE sub = ?', [sub]).catch(() => {});
  await closeDb().catch(() => {});
}

console.log(`\n${failed === 0 ? 'ALL QUOTA CHECKS PASSED' : `${failed} CHECK(S) FAILED`}`);
process.exit(failed ? 1 : 0);
