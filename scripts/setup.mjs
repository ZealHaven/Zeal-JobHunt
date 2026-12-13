#!/usr/bin/env node
// First-run setup for a fresh clone:
//   npm run setup
//
// Creates .env from .env.example (generating the encryption key), checks that
// Postgres is reachable, applies migrations and reports optional extras.
// Re-running is safe: an existing .env is never overwritten and migrations
// are idempotent.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV = path.join(ROOT, '.env');
const EXAMPLE = path.join(ROOT, '.env.example');

let failed = false;
const ok = (msg) => console.log(`  ok    ${msg}`);
const info = (msg) => console.log(`  info  ${msg}`);
const warn = (msg) => console.log(`  warn  ${msg}`);
const bad = (msg) => { failed = true; console.error(`  FAIL  ${msg}`); };

console.log('\nJobHunt setup\n');

// 1. Node ---------------------------------------------------------------------
const major = Number(process.versions.node.split('.')[0]);
if (major >= 22) ok(`Node ${process.versions.node}`);
else bad(`Node ${process.versions.node} is too old — JobHunt needs Node >= 22`);

// 2. .env ---------------------------------------------------------------------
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

const env = parseEnv(envText);
if (!env.DATABASE_URL) bad('DATABASE_URL is empty in .env');
if (!env.DATA_ENCRYPTION_KEY) bad('DATA_ENCRYPTION_KEY is empty in .env');

// 3. Postgres -----------------------------------------------------------------
const maskUrl = (u) => String(u).replace(/\/\/([^:/@]+):[^@]*@/, '//$1:***@');

async function checkDb() {
  const client = new pg.Client({ connectionString: env.DATABASE_URL, connectionTimeoutMillis: 4000 });
  try {
    await client.connect();
    await client.query('SELECT 1');
    ok(`database reachable — ${maskUrl(env.DATABASE_URL)}`);
    return true;
  } catch (e) {
    const detail = e.code === '3D000'
      ? 'the database does not exist'
      : e.code === '28P01' || e.code === '28000'
        ? 'role or password rejected'
        : e.code === 'ECONNREFUSED'
          ? 'nothing is listening (is Postgres running?)'
          : e.message;
    bad(`cannot reach Postgres — ${detail}`);
    const url = new URL(env.DATABASE_URL);
    const db = url.pathname.replace(/^\//, '');
    console.error(`
  Create the role and database once, then re-run npm run setup:

    sudo -u postgres psql -c "CREATE ROLE ${url.username} LOGIN PASSWORD '${url.password || 'choose-a-password'}'"
    sudo -u postgres psql -c "CREATE DATABASE ${db} OWNER ${url.username}"

  No local Postgres? The bundled compose file starts one on port 5433:

    docker compose up -d db
    # then set in .env:
    # DATABASE_URL=postgres://jobhunt:jobhunt@127.0.0.1:5433/jobhunt
`);
    return false;
  } finally {
    await client.end().catch(() => {});
  }
}

if (!failed && env.DATABASE_URL) {
  const reachable = await checkDb();
  // 4. Migrations -------------------------------------------------------------
  if (reachable) {
    const run = spawnSync(process.execPath, ['--env-file-if-exists=.env', 'scripts/migrate.mjs'], {
      cwd: ROOT,
      stdio: 'inherit',
    });
    if (run.status === 0) ok('schema applied');
    else bad('migrations failed — see the output above');
  }
}

// 5. Optional extras ----------------------------------------------------------
const has = (cmd) => spawnSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }).status === 0;
const chrome = process.env.CHROME_PATH || ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].find(has);
if (chrome) ok('Chrome/Chromium on PATH — CV → PDF export available');
else warn('no Chrome/Chromium found — CVs download as Markdown instead (set CHROME_PATH to enable PDF)');

const opencode = process.env.OPENCODE_BIN || (has('opencode') ? 'opencode' : null);
if (opencode) ok(`AI harness found — ${opencode}`);
else warn('opencode is not on PATH — vacancy fetching still works, AI generation does not (set OPENCODE_BIN)');

// 6. Next steps ---------------------------------------------------------------
if (failed) {
  console.error('\nSetup is not finished — fix the failures above and re-run npm run setup\n');
  process.exit(1);
}

const port = env.PORT || '5101';
const host = env.HOST || '127.0.0.1';
console.log(`
Done. Start the app with:

  npm start

Then open http://${host}:${port}

Sign-in is local single-user mode (JOBHUNT_LOCAL_AUTH=1). For a shared or
multi-user deployment, set JOBHUNT_LOCAL_AUTH=0 and fill in OIDC_* — see
docs/knowledges/local-setup.md.
`);
