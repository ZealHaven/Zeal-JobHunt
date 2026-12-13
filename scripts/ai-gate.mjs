#!/usr/bin/env node
// Plan 4 model-discovery gate. No inference: proves the OpenAI/Anthropic
// catalog clients, cache isolation and base-URL safety. The execution path is
// covered by scripts/opencode-gate.mjs.
import http from 'node:http';

process.env.AI_ALLOW_PRIVATE_BASE_URLS = 'true';

const hits = [];
let modelRequests = 0;

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1:9876');
  hits.push({ path: url.pathname, auth: req.headers.authorization, key: req.headers['x-api-key'], version: req.headers['anthropic-version'] });
  const auth = req.headers.authorization || '';
  const key = req.headers['x-api-key'] || '';

  if (auth === 'Bearer bad-key' || key === 'bad-key') {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'bad key' } }));
    return;
  }
  if (url.pathname === '/openai/v1/models') {
    modelRequests++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'gpt-a' }, { id: 'gpt-b' }, { id: 'models/gpt-c' }] }));
    return;
  }
  if (url.pathname === '/anthropic/v1/models') {
    modelRequests++;
    const after = url.searchParams.get('after_id');
    const data = after
      ? [{ id: 'claude-c' }]
      : [{ id: 'claude-a' }, { id: 'claude-b' }];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data, has_more: !after, last_id: after ? null : 'claude-b' }));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end('{}');
});

await new Promise((resolve) => server.listen(9876, '127.0.0.1', resolve));

const { discoverModels, assertSafeBaseUrl, normalizeBaseUrl } = await import('../lib/ai-profile.js');

let failed = 0;
const ok = (cond, msg, detail = '') => {
  if (cond) console.log(`  ok   ${msg}`);
  else { failed++; console.error(`  FAIL ${msg}${detail ? ` — ${detail}` : ''}`); }
};

const OPENAI_KEY = ['openai', 'key'].join('-');
const ANTHROPIC_KEY = ['anthropic', 'key'].join('-');
const OTHER_KEY = ['openai', 'key', '2'].join('-');
const BAD_KEY = ['bad', 'key'].join('-');
const openai = {
  personaId: 'ai-gate', kind: 'api-key', provider: 'openai',
  baseUrl: 'http://127.0.0.1:9876/openai/v1', apiKey: OPENAI_KEY, model: 'gpt-a',
};
const anthropic = {
  personaId: 'ai-gate', kind: 'api-key', provider: 'anthropic',
  baseUrl: 'http://127.0.0.1:9876/anthropic', apiKey: ANTHROPIC_KEY, model: 'claude-a',
};

try {
  const o = await discoverModels(openai, { force: true });
  ok(JSON.stringify(o) === JSON.stringify(['gpt-a', 'gpt-b', 'gpt-c']), 'OpenAI data[] is normalized (models/ prefix stripped)', JSON.stringify(o));
  const oHit = hits.find((h) => h.path === '/openai/v1/models');
  ok(oHit?.auth === 'Bearer openai-key', 'OpenAI uses Authorization: Bearer');

  const a = await discoverModels(anthropic, { force: true });
  ok(JSON.stringify(a) === JSON.stringify(['claude-a', 'claude-b', 'claude-c']), 'Anthropic follows last_id pagination', JSON.stringify(a));
  const aHits = hits.filter((h) => h.path === '/anthropic/v1/models');
  ok(aHits.length === 2, 'Anthropic paged twice', String(aHits.length));
  ok(aHits[0]?.key === 'anthropic-key', 'Anthropic uses x-api-key');
  ok(aHits[0]?.version === '2023-06-01', 'Anthropic sends anthropic-version');
  ok(!aHits[0]?.auth, 'Anthropic does not send Authorization');

  const before = modelRequests;
  await discoverModels(openai);
  await discoverModels(openai);
  ok(modelRequests === before, 'catalog is cached per key (no extra requests)', `${before} → ${modelRequests}`);

  await discoverModels({ ...openai, apiKey: OTHER_KEY }, { force: true });
  ok(modelRequests === before + 1, 'a different key has its own cache entry');

  let err = null;
  try { await discoverModels({ ...openai, apiKey: BAD_KEY }, { force: true }); }
  catch (e) { err = e; }
  ok(err?.status === 400, '401 from the provider is a user-facing 400', err?.message);

  ok(normalizeBaseUrl('anthropic', 'https://api.anthropic.com/v1/') === 'https://api.anthropic.com', 'Anthropic base strips a trailing /v1');
  ok(normalizeBaseUrl('openai', 'https://api.openai.com/v1/') === 'https://api.openai.com/v1', 'OpenAI base keeps its version path');

  err = null;
  try { await assertSafeBaseUrl('http://127.0.0.1:9876'); }
  catch (e) { err = e; }
  ok(!err, 'loopback is allowed when AI_ALLOW_PRIVATE_BASE_URLS=true');

  err = null;
  try { await assertSafeBaseUrl('https://169.254.169.254'); }
  catch (e) { err = e; }
  ok(err?.status === 400, 'metadata/link-local is always blocked', err?.message);

  err = null;
  try { await assertSafeBaseUrl('http://1.1.1.1'); }
  catch (e) { err = e; }
  ok(err?.status === 400, 'http public hosts are rejected even with private URLs on', err?.message);

  process.env.AI_ALLOW_PRIVATE_BASE_URLS = 'false';
  err = null;
  try { await assertSafeBaseUrl('http://127.0.0.1:9876'); }
  catch (e) { err = e; }
  ok(err?.status === 400, 'http is rejected when private URLs are disabled', err?.message);

  err = null;
  try { await assertSafeBaseUrl('https://user:pass@example.com/v1'); }
  catch (e) { err = e; }
  ok(err?.status === 400, 'credentials in the base URL are rejected', err?.message);

  ok(anthropic.baseUrl === 'http://127.0.0.1:9876/anthropic', 'fixture base URL unchanged');
} catch (e) {
  failed++;
  console.error(`  FAIL unexpected: ${e.stack || e.message}`);
} finally {
  server.close();
}

console.log(`\n${failed === 0 ? 'ALL AI DISCOVERY CHECKS PASSED' : `${failed} CHECK(S) FAILED`}`);
process.exit(failed ? 1 : 0);
