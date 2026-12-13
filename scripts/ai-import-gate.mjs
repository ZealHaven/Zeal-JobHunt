#!/usr/bin/env node
// Plan 4 import gate: copies a fake server env into a throwaway persona,
// proves encryption, default selection and idempotency. No real provider key.
import http from 'node:http';
import { q, q1, pool } from '../lib/db.js';
import { decrypt } from '../lib/crypto.js';
import { importEnvProvider, envConfig } from './import-ai-env.mjs';

process.env.AI_ALLOW_PRIVATE_BASE_URLS = 'true';

const server = http.createServer((req, res) => {
  if (req.url === '/v1/models' || req.url === '/v1/models/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'gate-model-a' }, { id: 'gate-model-b' }] }));
    return;
  }
  res.writeHead(404);
  res.end('{}');
});
await new Promise((resolve) => server.listen(9878, '127.0.0.1', resolve));

let failed = 0;
const ok = (cond, msg, detail = '') => {
  if (cond) console.log(`  ok   ${msg}`);
  else { failed++; console.error(`  FAIL ${msg}${detail ? ` — ${detail}` : ''}`); }
};

const sub = `gate-ai-import-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

try {
  await q('INSERT INTO personas (sub, display_name) VALUES (?, ?)', [sub, 'AI Import Gate']);

  const env = {
    AI_BASE_URL: 'http://127.0.0.1:9878/v1',
    AI_API_KEY: ['sk', 'import', 'gate', '1234'].join('-'),
    AI_DEFAULT_MODEL: 'gate-model-b',
  };
  const cfg = envConfig(env);
  ok(cfg.provider === 'openai', 'env provider is inferred as OpenAI-compatible');
  ok(cfg.baseUrl === 'http://127.0.0.1:9878/v1', 'env base URL is normalized');

  const first = await importEnvProvider({ personaId: sub, cfg });
  ok(first.id > 0 && first.model === 'gate-model-b', 'imported the env default model', JSON.stringify(first));
  ok(first.isDefault === true, 'first provider becomes default');

  const row = await q1('SELECT * FROM ai_providers WHERE persona_id = ?', [sub]);
  ok(!!row && row.label === 'Server default', 'row uses the server-default label');
  ok(row.api_key_enc && row.api_key_enc !== cfg.apiKey, 'API key is encrypted at rest');
  ok(decrypt(row.api_key_enc) === cfg.apiKey, 'stored key decrypts to the env key');
  ok(row.key_hint === '1234', 'key hint stores only the last four characters');
  ok(row.base_url === cfg.baseUrl, 'base URL stored on the row');

  const second = await importEnvProvider({ personaId: sub, cfg });
  ok(second.id === first.id && second.updated === true, 're-run updates the same row');
  const count = Number((await q1('SELECT COUNT(*)::int AS n FROM ai_providers WHERE persona_id = ?', [sub]))?.n || 0);
  ok(count === 1, 're-run does not duplicate the provider', String(count));

  const noKey = await q1('SELECT api_key_enc FROM ai_providers WHERE persona_id = ?', [sub]);
  ok(noKey.api_key_enc !== cfg.apiKey, 'no plaintext key column value');
} catch (e) {
  failed++;
  console.error(`  FAIL unexpected: ${e.stack || e.message}`);
} finally {
  server.close();
  await q('DELETE FROM personas WHERE sub = ?', [sub]).catch(() => {});
  await pool.end().catch(() => {});
}

console.log(`\n${failed === 0 ? 'ALL AI IMPORT CHECKS PASSED' : `${failed} CHECK(S) FAILED`}`);
process.exit(failed ? 1 : 0);
