#!/usr/bin/env node
// Plan 3 Phase D privacy gate: export → purge → erase → idempotent erase.
// Run: node --env-file-if-exists=.env scripts/privacy-gate.mjs
// Needs DATABASE_URL + DATA_ENCRYPTION_KEY. Uses a throwaway persona and
// cleans up in `finally`, so a failure never leaves test data behind.
import fs from 'node:fs';
import path from 'node:path';
import { q, q1, docsDir } from '../lib/db.js';
import { encrypt } from '../lib/crypto.js';
import { exportPersonaData, deletePersonaData, purgeOldDocs, redact } from '../lib/privacy.js';

const id = `gate-privacy-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
let failed = 0;
const ok = (cond, msg) => {
  if (cond) console.log(`  ok   ${msg}`);
  else { failed++; console.error(`  FAIL ${msg}`); }
};

try {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL not set');
  if (!process.env.DATA_ENCRYPTION_KEY) throw new Error('DATA_ENCRYPTION_KEY not set');

  const dir = docsDir(id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.md'), 'exported body');

  await q('INSERT INTO personas (sub, display_name) VALUES (?, ?)', [id, 'Privacy Gate']);
  await q('INSERT INTO settings (persona_id, key, value) VALUES (?, ?, ?)', [id, 'model', 'x']);
  const fakeKey = ['sk', 'privacy', 'gate', '1234'].join('-');
  await q(
    `INSERT INTO ai_providers
       (persona_id, kind, provider, label, base_url, api_key_enc, auth_enc, key_hint, model, is_default, created_at, updated_at)
     VALUES (?, 'api-key', 'openai', 'Gate API', 'https://api.example.invalid/v1', ?, NULL, '1234', 'gate-model', true, ?, ?)`,
    [id, encrypt(fakeKey), Date.now(), Date.now()]
  );
  await q(
    `INSERT INTO ai_providers
       (persona_id, kind, provider, label, base_url, api_key_enc, auth_enc, key_hint, model, is_default, created_at, updated_at)
     VALUES (?, 'opencode-auth', 'opencode', 'Gate Auth', NULL, NULL, ?, 'opencode-go', 'opencode-go/gate', false, ?, ?)`,
    [id, encrypt(JSON.stringify([{ integrationID: 'opencode-go', value: { type: 'key', key: fakeKey } }])), Date.now(), Date.now()]
  );
  await q('INSERT INTO cv_master (persona_id, content_enc, updated_at) VALUES (?, ?, ?)', [
    id, encrypt('# Gate CV'), Date.now(),
  ]);
  await q(
    'INSERT INTO docs (persona_id, kind, title, file, created_at) VALUES (?, ?, ?, ?, ?)',
    [id, 'cv', 'gate doc', 'a.md', 1]
  );

  const exp = await exportPersonaData(id);
  ok(exp.persona?.sub === id, 'export includes the persona');
  ok(exp.cv_master?.content === '# Gate CV', 'export decrypts the master CV');
  ok(
    exp.docs?.[0]?.files?.file?.content_base64 === Buffer.from('exported body').toString('base64'),
    'export includes generated file bytes'
  );
  ok(!JSON.stringify(exp).includes('another persona'), 'export is persona-scoped');
  ok(exp.ai_providers?.length === 2, 'export includes AI provider metadata');
  ok(exp.ai_providers?.some((p) => p.label === 'Gate API' && p.key_hint === '1234'), 'export includes the provider key hint');
  ok(!JSON.stringify(exp).includes(fakeKey), 'export omits API keys and auth bundles');

  const purge = await purgeOldDocs(id, { retentionDays: 90, now: Date.now() + 200 * 86_400_000 });
  ok(purge.rows === 1 && purge.files === 1, 'purgeOldDocs deletes the expired row + file');
  ok(!fs.existsSync(path.join(dir, 'a.md')), 'purgeOldDocs removes the file from disk');

  const summary = await deletePersonaData(id);
  ok(!(await q1('SELECT 1 FROM personas WHERE sub = ?', [id])), 'delete removes the persona row');
  ok(!(await q1('SELECT 1 FROM settings WHERE persona_id = ?', [id])), 'delete cascades persona rows');
  ok(!fs.existsSync(dir), 'delete removes the persona blob directory');
  ok(summary.tables.personas === 1, 'delete summary counts before erasing');
  ok(summary.tables.ai_providers === 2, 'delete summary includes AI providers');

  const again = await deletePersonaData(id);
  ok(again.tables.personas === 0, 'delete is idempotent (second call reports zeroes)');

  const fakeToken = ['sk', 'abcdefghijklmnop'].join('-');
  const fakePhone = ['+62', '812', '3456', '7890'].join(' ');
  const redacted = redact(`boom ${fakeToken} user@example.com ${fakePhone}`);
  ok(!redacted.includes('sk-') && !redacted.includes('user@') && !redacted.includes('+62'),
    'redact strips tokens, emails and phone numbers');
} catch (e) {
  failed++;
  console.error(`  FAIL ${e.message}`);
} finally {
  await q('DELETE FROM personas WHERE sub = ?', [id]).catch(() => {});
  fs.rmSync(docsDir(id), { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? 'ALL PRIVACY CHECKS PASSED' : `${failed} CHECK(S) FAILED`}`);
process.exit(failed ? 1 : 0);
