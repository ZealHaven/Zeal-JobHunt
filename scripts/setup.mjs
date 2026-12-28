#!/usr/bin/env node
// Guided first-run setup for JobHunt:
//   npm run setup
//
// A step-by-step wizard that:
//   1. Creates .env from .env.example (if missing)
//   2. Checks Node version, Postgres reachability
//   3. Applies migrations
//   4. Guides the user through AI provider setup if not already configured
//   5. Reports next steps
//
// Safe to re-run: existing .env is never overwritten, migrations are idempotent.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import readline from 'node:readline';
import { isSqliteUrl, resolveSqlitePath, loadNodeSqlite } from '../lib/sqlite-path.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV = process.env.JOBHUNT_ENV_FILE ? path.resolve(process.env.JOBHUNT_ENV_FILE) : path.join(ROOT, '.env');
const EXAMPLE = path.join(ROOT, '.env.example');

let failed = false;
const ok = (msg) => console.log(`  ok    ${msg}`);
const info = (msg) => console.log(`  info  ${msg}`);
const warn = (msg) => console.log(`  warn  ${msg}`);
const bad = (msg) => { failed = true; console.error(`  FAIL  ${msg}`); };

function parseEnv(text) {
  const out = {};
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i > 0) out[t.slice(0, i).trim()] = t.slice(i + 1).trim();
  }
  return out;
}

function maskUrl(u) {
  return String(u).replace(/\/\/([^:/@]+):[^@]*@/, '//$1:***@');
}

function which(cmd) {
  try { execFileSync('which', [cmd], { stdio: 'ignore' }); return true; } catch { return false; }
}

// One shared reader for the whole wizard with an explicit line queue.
// rl.question() loses lines that arrive while no question is active (the
// classic `printf "..." | npm run setup` stall: second prompt never answered,
// process exits 0 mid-wizard). Queueing 'line' events fixes that, and EOF
// resolves pending/future prompts with their safe default (skip/default URL).
let rlInstance = null;
let lineQueue = [];
let lineResolvers = [];
let inputClosed = false;
function ensureReader() {
  if (rlInstance) return;
  rlInstance = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: Boolean(process.stdin.isTTY),
  });
  rlInstance.on('line', (line) => {
    if (lineResolvers.length) lineResolvers.shift()(line);
    else lineQueue.push(line);
  });
  rlInstance.on('close', () => {
    inputClosed = true;
    while (lineResolvers.length) lineResolvers.shift()(null);
  });
}
async function prompt(question, defaultVal = '') {
  ensureReader();
  process.stdout.write(question);
  let answer;
  if (lineQueue.length) answer = lineQueue.shift();
  else if (inputClosed) answer = null;
  else answer = await new Promise((resolve) => lineResolvers.push(resolve));
  return answer === null || answer === undefined || answer === '' ? defaultVal : answer;
}
function closePrompt() {
  rlInstance?.close();
  rlInstance = null;
  while (lineResolvers.length) lineResolvers.shift()(null);
}

console.log('\n🚀 JobHunt Guided Setup\n');

// ============================================================
// Step 1: Node version
// ============================================================
const [major, minor] = process.versions.node.split('.').map(Number);
if (major > 22 || (major === 22 && minor >= 13)) ok(`Node ${process.versions.node}`);
else bad(`Node ${process.versions.node} is too old — JobHunt needs Node >= 22.13`);

// ============================================================
// Step 2: .env
// ============================================================
let envText;
let envChanged = false;
if (fs.existsSync(ENV)) {
  envText = fs.readFileSync(ENV, 'utf8');
  info('.env already exists — keeping it');
} else {
  envText = fs.readFileSync(EXAMPLE, 'utf8');
  // Local single-user sign-in is the zero-config path; HOST stays loopback.
  envText = envText.replace(/^JOBHUNT_LOCAL_AUTH=.*$/m, 'JOBHUNT_LOCAL_AUTH=1');
  envChanged = true;
  ok('created .env from .env.example');
}

// Fill in a missing/blank encryption key without touching other values.
const envBefore = parseEnv(envText);
if (!envBefore.DATA_ENCRYPTION_KEY) {
  const key = crypto.randomBytes(32).toString('hex');
  envText = /^DATA_ENCRYPTION_KEY=/m.test(envText)
    ? envText.replace(/^DATA_ENCRYPTION_KEY=.*$/m, `DATA_ENCRYPTION_KEY=${key}`)
    : `${envText.replace(/\s*$/, '')}\nDATA_ENCRYPTION_KEY=${key}\n`;
  envChanged = true;
  ok('generated DATA_ENCRYPTION_KEY in .env');
}
if (envChanged) fs.writeFileSync(ENV, envText);

// ============================================================
// Step 3: Postgres
// ============================================================
// The bundled compose file listens on 5433 (5432 is often taken), so pointing
// .env at it is part of starting it — retrying the old URL just fails again.
const COMPOSE_URL = 'postgres://jobhunt:jobhunt@127.0.0.1:5433/jobhunt';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function writeEnvValue(key, value) {
  const re = new RegExp(`^${key}=.*$`, 'm');
  envText = re.test(envText)
    ? envText.replace(re, `${key}=${value}`)
    : `${envText.replace(/\s*$/, '')}\n${key}=${value}\n`;
  fs.writeFileSync(ENV, envText);
}

async function tryConnect(url) {
  if (isSqliteUrl(url)) {
    try {
      const { DatabaseSync } = await loadNodeSqlite();
      const dbPath = resolveSqlitePath(url);
      if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      const db = new DatabaseSync(dbPath);
      db.prepare('SELECT 1').get();
      db.close();
      return { ok: true };
    } catch (error) {
      return { ok: false, error };
    }
  }
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 4000 });
  try {
    await client.connect();
    await client.query('SELECT 1');
    await client.end();
    return { ok: true };
  } catch (error) {
    await client.end().catch(() => {});
    return { ok: false, error };
  }
}

function dbDetail(e) {
  if (e.code === '3D000') return 'the database does not exist';
  if (e.code === '28P01' || e.code === '28000') return 'role or password rejected';
  if (e.code === 'ECONNREFUSED') return 'nothing is listening (is Postgres running?)';
  if (e.code === 'ENOTFOUND' || e.code === 'EAI_AGAIN') return 'the host name does not resolve';
  return e.message;
}

function printCreateSql() {
  console.log('\n  A Postgres server answered, but this role/database does not exist yet.');
  console.log('  Create them once, then re-run `npm run setup`:\n');
  console.log(`    sudo -u postgres psql -c "CREATE ROLE jobhunt LOGIN PASSWORD 'choose-a-password'"`);
  console.log(`    sudo -u postgres psql -c "CREATE DATABASE jobhunt OWNER jobhunt"\n`);
  console.log('  Then put that role/password/database in DATABASE_URL in .env.\n');
}

async function startBundledDb() {
  if (!which('docker')) {
    bad('Docker is not installed — install Postgres or Docker, then re-run `npm run setup`');
    return false;
  }
  console.log('Starting Postgres via Docker Compose...');
  const compose = path.join(ROOT, 'compose.yaml');
  if (!fs.existsSync(compose)) {
    bad('compose.yaml not found in repo root');
    return false;
  }
  const up = spawnSync('docker', ['compose', '-f', compose, 'up', '-d', 'db'], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  if (up.status !== 0) {
    bad('Docker compose failed — see output above');
    return false;
  }
  ok('Docker Postgres started');
  writeEnvValue('DATABASE_URL', COMPOSE_URL);
  ok(`.env now points at it — DATABASE_URL=${COMPOSE_URL}`);
  // The container needs a moment to accept connections.
  for (let i = 1; i <= 20; i++) {
    const retry = await tryConnect(COMPOSE_URL);
    if (retry.ok) {
      ok('database reachable');
      return true;
    }
    if (i === 20) {
      bad(`still cannot reach the bundled Postgres: ${retry.error.message}`);
      return false;
    }
    await sleep(1000);
  }
  return false;
}

async function checkDb() {
  const dbUrl = parseEnv(envText).DATABASE_URL;
  if (!dbUrl) { bad('DATABASE_URL is empty in .env'); return false; }
  const first = await tryConnect(dbUrl);
  if (first.ok) {
    ok(`database reachable — ${maskUrl(dbUrl)}`);
    return true;
  }
  if (isSqliteUrl(dbUrl)) {
    bad(`cannot open SQLite database — ${first.error.message}`);
    return false;
  }
  const failedBefore = failed;
  bad(`cannot reach Postgres — ${dbDetail(first.error)}`);

  // A server is up but the role/database is missing: Docker cannot fix that.
  if (['3D000', '28P01', '28000'].includes(first.error.code)) {
    printCreateSql();
    return false;
  }

  const startDocker = (await prompt('Start bundled Postgres via Docker Compose? (y/N): '))
    .toLowerCase()
    .trim();
  if (startDocker !== 'y' && startDocker !== 'yes') return false;
  const started = await startBundledDb();
  // Recovering from the failure must not fail the wizard: `failed` is sticky
  // for the final summary, and this branch proved the database works.
  if (started) failed = failedBefore;
  return started;
}

// ============================================================
// Step 4: Migrations
// ============================================================
async function runMigrations() {
  if (! (await checkDb())) return false;
  const run = spawnSync(process.execPath, [`--env-file-if-exists=${ENV}`, 'scripts/migrate.mjs'], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  if (run.status === 0) ok('schema applied');
  else bad('migrations failed — see the output above');
  return run.status === 0;
}

// ============================================================
// Step 5: Optional tooling
// ============================================================
function whichChrome() {
  if (process.env.CHROME_PATH) return true;
  return ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].some(which);
}

function checkTools() {
  if (whichChrome()) ok('Chrome/Chromium on PATH — CV → PDF export available');
  else warn('no Chrome/Chromium found — CVs download as Markdown instead (set CHROME_PATH to enable PDF)');

  if (process.env.OPENCODE_BIN ? fs.existsSync(process.env.OPENCODE_BIN) : which('opencode')) {
    ok('opencode on PATH — CV / cover-letter generation available');
  } else {
    warn('no `opencode` found — generation will fail until you install it (or set OPENCODE_BIN)');
  }
}

// ============================================================
// Step 6: Country (location filtering)
// ============================================================
// lib/db.js + lib/crypto.js read process.env at import time; .env is the
// source of truth here (setup.mjs does not load it into process.env).
function applyEnvForDb(envCfg) {
  process.env.DATABASE_URL = envCfg.DATABASE_URL;
  process.env.DATA_ENCRYPTION_KEY = envCfg.DATA_ENCRYPTION_KEY;
  if (envCfg.AI_ALLOW_PRIVATE_BASE_URLS !== undefined) {
    process.env.AI_ALLOW_PRIVATE_BASE_URLS = envCfg.AI_ALLOW_PRIVATE_BASE_URLS;
  }
}

async function ensureLocalPersona(db) {
  await db.q(
    `INSERT INTO personas (sub, display_name, last_login_at) VALUES (?, ?, ?)
     ON CONFLICT (sub) DO NOTHING`,
    ['local', 'Local user', Date.now()]
  );
}

// Where the user is based decides which postings are reachable, so ask once.
// Only on a real terminal: a piped run must not eat the AI wizard's answers.
async function countryWizard() {
  const envCfg = parseEnv(envText);
  const isLocal = /^(1|true|yes|on)$/i.test(envCfg.JOBHUNT_LOCAL_AUTH || '');
  if (!isLocal) return true;
  if (!process.stdin.isTTY) {
    info('country not asked (no interactive terminal) — set it in Settings → My location');
    return true;
  }
  try {
    applyEnvForDb(envCfg);
    const db = await import('../lib/db.js');
    await ensureLocalPersona(db);
    const existing = await db.q1(
      `SELECT value FROM settings WHERE persona_id = 'local' AND key = 'location'`
    );
    if (existing?.value) {
      ok(`country already set — ${existing.value}`);
      return true;
    }
    const answer = (
      await prompt('Your country (jobs restricted to other countries score lower; blank = no filter): ')
    ).trim();
    if (!answer) {
      info('no country set — every location scores the same until you add one in Settings');
      return true;
    }
    await db.q(
      `INSERT INTO settings (persona_id, key, value) VALUES (?, ?, ?)
       ON CONFLICT (persona_id, key) DO UPDATE SET value = excluded.value`,
      ['local', 'location', answer.slice(0, 60)]
    );
    ok(`country saved — location filtering uses "${answer}"`);
    return true;
  } catch (e) {
    warn(`country step skipped (${e.message}) — set it later in Settings → My location`);
    return true;
  }
  // The pool stays open: aiProviderWizard reuses the same module instance.
}

// ============================================================
// Step 7: AI provider onboarding wizard
// ============================================================
// Providers are per-persona DB rows (Settings → AI providers), NOT server-wide
// .env vars — the app never reads OPENAI_API_KEY/ANTHROPIC_API_KEY. So the
// wizard verifies the key against the provider and stores it encrypted for
// the local persona, reusing the legacy-env import helper. In OIDC mode the
// persona is unknown until first sign-in, so it defers to the Settings UI
// (whose first-run onboarding banner handles the empty state).
async function aiProviderWizard() {
  const envCfg = parseEnv(envText);
  const isLocal = /^(1|true|yes|on)$/i.test(envCfg.JOBHUNT_LOCAL_AUTH || '');
  if (!isLocal) {
    info('AI providers are per-account — add one after first sign-in via Settings → AI providers');
    return true;
  }

  applyEnvForDb(envCfg);
  let closeDb;
  try {
    const db = await import('../lib/db.js');
    closeDb = db.closeDb;
    const { importEnvProvider } = await import('./import-ai-env.mjs');

    // FK target for the provider row (first local sign-in creates it too).
    await ensureLocalPersona(db);
    const existing = await db.q1(
      'SELECT COUNT(*) AS n FROM ai_providers WHERE persona_id = ?', ['local']
    );
    if (Number(existing?.n || 0) > 0) {
      ok('AI provider already configured for the local account');
      return true;
    }

    console.log('\n🤖 AI Provider Setup Wizard');
    console.log('JobHunt needs an AI provider for CV/cover-letter generation.');
    console.log('You can skip this for now — vacancies will still be fetched and displayed.');
    console.log('To use an OpenCode auth export instead, add it later in Settings → AI providers.\n');

    const choices = [
      { name: 'OpenAI-compatible (OpenAI, gateways…)', provider: 'openai', defaultBaseUrl: 'https://api.openai.com/v1' },
      { name: 'Anthropic-compatible (Claude, gateways…)', provider: 'anthropic', defaultBaseUrl: 'https://api.anthropic.com' },
      { name: 'Skip — add one later in Settings', provider: null },
    ];
    console.log('Please choose how you want to provide AI credentials:');
    choices.forEach((c, i) => console.log(`  ${i + 1}. ${c.name}`));

    let choice = null;
    while (!choice) {
      const selection = (await prompt('Enter choice (1-3, default 3): ', '3')).trim();
      choice = choices[Number(selection) - 1] || null;
      if (!choice) warn(`"${selection}" is not a valid choice — try 1, 2 or 3`);
    }
    if (!choice.provider) {
      warn('Skipped — you can add a provider later via Settings → AI providers');
      return true;
    }

    const baseUrl = (await prompt(`Base URL [${choice.defaultBaseUrl}]: `, choice.defaultBaseUrl)).trim();
    const apiKey = (await prompt('API key: ')).trim();
    if (!apiKey) {
      warn('No API key entered — nothing saved. Add one later via Settings → AI providers');
      return true;
    }
    const model = (await prompt('Model (blank = provider default): ')).trim();
    const label = (await prompt('Label [Server default]: ', 'Server default')).trim() || 'Server default';

    try {
      const result = await importEnvProvider({
        personaId: 'local',
        label,
        cfg: { provider: choice.provider, baseUrl, apiKey, model },
      });
      ok(`Verified and saved "${result.label}" (${result.provider} · ${result.model}) for the local account — see Settings → AI providers`);
    } catch (e) {
      // The import helper's "(use --force …)" hint is a CLI flag, meaningless
      // in the wizard — drop it.
      const msg = String(e.message).replace(/\s*\(use --force[^)]*\)/i, '');
      warn(`Could not save provider: ${msg} — nothing was written`);
      warn('You can try again later via Settings → AI providers');
    }
    return true;
  } catch (e) {
    warn(`AI wizard skipped (${e.message}) — add a provider later via Settings → AI providers`);
    return true;
  } finally {
    await closeDb?.().catch(() => {});
  }
}

// ============================================================
// Step 7: Summary & Next steps
// ============================================================
async function main() {
  // 1. Node check already done
  // 2. .env handled
  // 3. Postgres + migrations
  await runMigrations();
  // 4. Optional tooling (warn only, never blocks)
  checkTools();
  // 5. Country for location filtering
  await countryWizard();
  // 6. AI provider wizard
  await aiProviderWizard();

  if (failed) {
    console.error('\n❌ Setup failed — fix the issues above and re-run `npm run setup`');
    process.exit(1);
  }

  const port = parseEnv(envText).PORT || '5101';
  const host = parseEnv(envText).HOST || '127.0.0.1';
  console.log(`
🎉 Setup complete!

Next steps:
1.  Start the app:  npm start
2.  Open your browser: http://${host}:${port}
3.  You're signed in as the local user — no Account needed
4.  Open the CV tab — a placeholder template is waiting
5.  Open Settings → AI providers — add your API key (or skip for Markdown CVs)
6.  Click "Update vacancies" to fetch jobs

For shared/multi-user deployments:
  - Set JOBHUNT_LOCAL_AUTH=0 in .env
  - Configure OIDC_* values against your Zeal Account instance
  - Register redirect URIs for every host you'll browse on

Run  npm run verify  to check your setup (first time: npx playwright install chromium).
  `);
  closePrompt();
}

main().catch((e) => {
  console.error('❌ Unexpected error:', e.message);
  closePrompt();
  process.exit(1);
});