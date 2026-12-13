#!/usr/bin/env node
// Plan 4 runner gate. Uses a stub opencode binary to prove isolation, env
// hygiene, stdin prompting, JSON parsing, error mapping and cleanup without
// spending a real model call.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobhunt-opencode-gate-'));
const recordPath = path.join(dir, 'record.json');
const authPath = path.join(dir, 'auth.json');
const modePath = path.join(dir, 'mode');
const tmpRoot = path.join(dir, 'runs');
const stubPath = path.join(dir, 'opencode');

fs.mkdirSync(tmpRoot, { recursive: true });

const stub = `#!/usr/bin/env node
const fs = require('node:fs');
const p = ${JSON.stringify(recordPath)};
const auth = ${JSON.stringify(authPath)};
const modeFile = ${JSON.stringify(modePath)};
const args = process.argv.slice(2);
function readStdin(cb) {
  let s = '';
  process.stdin.on('data', (d) => { s += d.toString(); });
  process.stdin.on('end', () => cb(s));
}
if (args.includes('--version')) { console.log('9.9.9-gate'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'import') {
  readStdin((s) => {
    fs.writeFileSync(auth, s, { mode: 0o600 });
    fs.writeFileSync(p, JSON.stringify({ argv: args, cwd: process.cwd(), env: pick(), stdin: s }), 'utf8');
    console.log('Imported 1 credentials');
    process.exit(0);
  });
} else if (args[0] === 'models') {
  console.log('opencode-go/one');
  console.log('other/two');
  console.log('opencode/three');
  process.exit(0);
} else {
  readStdin((s) => {
    fs.writeFileSync(p, JSON.stringify({ argv: args, cwd: process.cwd(), env: pick(), stdin: s }), 'utf8');
    let mode = '';
    try { mode = fs.readFileSync(modeFile, 'utf8').trim(); } catch {}
    if (mode === 'error') {
      console.log(JSON.stringify({ type: 'error', error: { message: 'quota', status: 429 } }));
      process.exit(0);
    }
    if (mode === 'sleep') { setTimeout(() => process.exit(0), 60000); return; }
    if (mode === 'big') { process.stdout.write('x'.repeat(3 * 1024 * 1024)); process.exit(0); }
    console.log(JSON.stringify({ type: 'text', part: { text: 'MOCK-OK' } }));
    console.log(JSON.stringify({ type: 'step_finish', part: { tokens: { input: 3, output: 2 } } }));
    process.exit(0);
  });
}
function pick() {
  const keys = ['HOME','XDG_DATA_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_STATE_HOME',
    'JOBHUNT_AI_KEY','DATABASE_URL','DATA_ENCRYPTION_KEY','OPENAI_API_KEY','GEMINI_API_KEY',
    'OPENCODE_API_KEY','OPENCODE_CONFIG_CONTENT','PATH'];
  const out = {};
  for (const k of keys) out[k] = process.env[k] ?? null;
  return out;
}
`;
fs.writeFileSync(stubPath, stub, { mode: 0o755 });
fs.writeFileSync(modePath, 'success');

process.env.OPENCODE_BIN = stubPath;
process.env.OPENCODE_TMP_DIR = tmpRoot;
// Deliberately present in the parent env: the runner must NOT pass these on.
process.env.DATABASE_URL = 'postgres://should-not-leak';
process.env.DATA_ENCRYPTION_KEY = 'should-not-leak';
process.env.OPENAI_API_KEY = 'should-not-leak';
process.env.GEMINI_API_KEY = 'should-not-leak';

const {
  runOpencode, listOpencodeModels, debugConfig, debugEnv,
  resetOpencodeVersionCache,
} = await import('../lib/opencode-runner.js');

let failed = 0;
const ok = (cond, msg, detail = '') => {
  if (cond) console.log(`  ok   ${msg}`);
  else { failed++; console.error(`  FAIL ${msg}${detail ? ` — ${detail}` : ''}`); }
};

const profile = {
  personaId: 'runner-gate',
  kind: 'api-key',
  provider: 'openai',
  baseUrl: 'https://api.example.invalid/v1',
  apiKey: ['sk', 'gate', 'test', '1234'].join('-'),
  model: 'test-model',
};

try {
  const cfg = debugConfig(profile, 'test-model');
  const cfgText = JSON.stringify(cfg);
  ok(cfg.providers?.jobhunt?.package === '@opencode/ai/providers/openai-compatible', 'OpenAI provider package selected');
  ok(cfg.providers?.jobhunt?.settings?.baseURL === profile.baseUrl, 'config carries the account base URL');
  ok(cfg.providers?.jobhunt?.settings?.apiKey === '{env:JOBHUNT_AI_KEY}', 'config references the key via env, not inline');
  ok(!cfgText.includes(profile.apiKey), 'raw API key is absent from the config');
  ok(Array.isArray(cfg.permissions) && cfg.permissions[0]?.effect === 'deny', 'tool permissions deny all');

  const anthropicCfg = debugConfig({ ...profile, provider: 'anthropic', baseUrl: 'https://api.anthropic.com' }, 'claude-mock');
  ok(anthropicCfg.providers?.jobhunt?.settings?.baseURL === 'https://api.anthropic.com/v1',
    'Anthropic base URL gets the /v1 suffix the package expects',
    anthropicCfg.providers?.jobhunt?.settings?.baseURL);

  const env = debugEnv(profile, 'test-model');
  ok(env.JOBHUNT_AI_KEY === profile.apiKey, 'per-run key is the account key');
  ok(!('DATABASE_URL' in env) && !('DATA_ENCRYPTION_KEY' in env), 'service secrets are not in the child env');
  ok(!('OPENAI_API_KEY' in env) && !('GEMINI_API_KEY' in env), 'provider env keys are not inherited');
  ok(String(env.HOME).startsWith(tmpRoot) && String(env.XDG_DATA_HOME).startsWith(tmpRoot), 'HOME/XDG point inside the temp root');

  const res = await runOpencode({ profile, model: 'test-model', prompt: 'PROMPT-SENTINEL', timeoutMs: 10_000 });
  ok(res.content === 'MOCK-OK', 'text events are concatenated');
  ok(res.usage.input === 3 && res.usage.output === 2, 'step_finish token usage is captured');

  const rec = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  ok(rec.stdin === 'PROMPT-SENTINEL', 'prompt travels on stdin');
  ok(rec.argv.includes('run') && rec.argv.includes('--standalone') && rec.argv.includes('--archived'), 'run uses standalone + archived');
  ok(rec.argv.includes('--title') && rec.argv.includes('JobHunt'), 'title avoids the extra model call');
  ok(rec.argv.includes('jobhunt/test-model'), 'model is namespaced to the jobhunt provider');
  ok(rec.env.JOBHUNT_AI_KEY === profile.apiKey, 'stub received the account key');
  ok(rec.env.DATABASE_URL === null && rec.env.DATA_ENCRYPTION_KEY === null, 'stub env has no service secrets');
  ok(String(rec.cwd).includes('opencode'), 'cwd is the isolated temp workspace');
  const leftovers = fs.readdirSync(path.join(tmpRoot, 'runner-gate')).filter((n) => n.startsWith('run-'));
  ok(leftovers.length === 0, 'temp run directory is removed after success');

  fs.writeFileSync(modePath, 'error');
  let err = null;
  try { await runOpencode({ profile, model: 'test-model', prompt: 'x', timeoutMs: 10_000 }); }
  catch (e) { err = e; }
  ok(err?.status === 429, 'error event maps to 429', err?.message);

  fs.writeFileSync(modePath, 'sleep');
  err = null;
  const t0 = Date.now();
  try { await runOpencode({ profile, model: 'test-model', prompt: 'x', timeoutMs: 400 }); }
  catch (e) { err = e; }
  ok(err?.status === 504, 'timeout maps to 504', err?.message);
  ok(Date.now() - t0 < 5_000, 'timeout kills the child promptly');

  fs.writeFileSync(modePath, 'success');
  const authProfile = {
    personaId: 'auth-gate',
    kind: 'opencode-auth',
    provider: 'opencode',
    auth: [{ integrationID: 'opencode-go', value: { type: 'key', key: 'opencode-gate-secret' } }],
    model: 'opencode-go/one',
  };
  const models = await listOpencodeModels(authProfile, { allowedProviders: ['opencode-go'], timeoutMs: 10_000 });
  ok(models.length === 1 && models[0] === 'opencode-go/one', 'auth model list is filtered to the bundle providers', JSON.stringify(models));
  ok(fs.existsSync(authPath) && fs.readFileSync(authPath, 'utf8').includes('opencode-go'), 'auth bundle is imported into the isolated dir');
  ok(!JSON.stringify(debugConfig(authProfile, 'opencode-go/one')).includes('opencode-gate-secret'), 'auth bundle secret is not in the config');

  resetOpencodeVersionCache();
  process.env.OPENCODE_BIN = path.join(dir, 'missing-opencode');
  err = null;
  try { await runOpencode({ profile, model: 'test-model', prompt: 'x', timeoutMs: 1_000 }); }
  catch (e) { err = e; }
  ok(err?.status === 503, 'missing opencode is a clear 503', err?.message);
} catch (e) {
  failed++;
  console.error(`  FAIL unexpected: ${e.stack || e.message}`);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? 'ALL OPENCODE CHECKS PASSED' : `${failed} CHECK(S) FAILED`}`);
process.exit(failed ? 1 : 0);
