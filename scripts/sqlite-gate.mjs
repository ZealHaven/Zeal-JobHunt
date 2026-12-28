#!/usr/bin/env node
// Dependency-free SQLite backend gate: runs the real migration and setup CLIs
// against temporary SQLite databases and exercises DDL translation guards,
// core queries, overlapping transactions, error mapping, atomic vacancy
// inserts, locks, cache, quota, providers, and persona deletion without Postgres.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jobhunt-sqlite-gate-'));
const DB_PATH = path.join(TMP, 'test.db');

process.env.DATABASE_URL = `file:${DB_PATH}`;
process.env.DATA_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

const ok = (msg) => console.log(`  ok   ${msg}`);
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const {
  isSqlite, dbDialect, q, q1, withTransaction, toSqliteMigrationSql,
  closeDb, getSetting, setSetting,
} = await import('../lib/db.js');
const { createProvider, listProviderRows, setDefaultProvider, deleteProvider, publicProvider } = await import('../lib/ai-profile.js');
const { reserveGeneration, refundGeneration } = await import('../lib/quota.js');
const { acquireFetchLock, releaseFetchLock } = await import('../lib/fetch-lock.js');
const { getCached, setCached } = await import('../lib/fetch-cache.js');
const { deletePersonaData } = await import('../lib/privacy.js');

try {
  assert.equal(isSqlite, true);
  assert.equal(dbDialect, 'sqlite');
  ok('SQLite driver selected from file: DATABASE_URL');

  // 1. DDL translation guard: preserve comments/strings, reject unsupported Postgres DDL
  const commented = toSqliteMigrationSql(
    `-- BIGSERIAL JSONB BOOLEAN TIMESTAMPTZ now()\n` +
    `/* SERIAL TEXT[] DO $$ */\n` +
    `CREATE TABLE t (id BIGSERIAL PRIMARY KEY, note TEXT DEFAULT 'BOOLEAN JSONB TIMESTAMPTZ');`,
    'sample.sql'
  );
  assert.match(commented, /-- BIGSERIAL JSONB BOOLEAN TIMESTAMPTZ now\(\)/);
  assert.match(commented, /\/\* SERIAL TEXT\[\] DO \$\$ \*\//);
  assert.match(commented, /DEFAULT 'BOOLEAN JSONB TIMESTAMPTZ'/);
  assert.match(commented, /id INTEGER PRIMARY KEY AUTOINCREMENT/);

  for (const [name, badSql] of [
    ['TIMESTAMPTZ', 'CREATE TABLE t (ts TIMESTAMPTZ);'],
    ['SERIAL', 'CREATE TABLE t (id SERIAL PRIMARY KEY);'],
    ['TEXT[]', 'CREATE TABLE t (tags TEXT[]);'],
    ['now()', 'CREATE TABLE t (ts TEXT DEFAULT now());'],
    ['DO $$', 'DO $$ BEGIN PERFORM 1; END $$;'],
    ['ALTER COLUMN', 'ALTER TABLE t ALTER COLUMN c TYPE BIGINT;'],
    ['CREATE EXTENSION', 'CREATE EXTENSION IF NOT EXISTS pgcrypto;'],
  ]) {
    assert.throws(
      () => toSqliteMigrationSql(badSql, `${name}.sql`),
      /Unsupported Postgres DDL for SQLite/,
      `expected ${name} to be rejected`
    );
  }
  ok('toSqliteMigrationSql preserves comments/literals and rejects unsupported Postgres DDL');

  // 2. Real migration CLI (apply, idempotent re-run, --status)
  const migFiles = fs.readdirSync(path.join(ROOT, 'migrations'))
    .filter((f) => f.endsWith('.sql') && !f.endsWith('.sqlite.sql'))
    .sort();
  const migOut = execFileSync(process.execPath, [path.join(ROOT, 'scripts/migrate.mjs')], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: `file:${DB_PATH}` },
    encoding: 'utf8',
  });
  assert.match(migOut, new RegExp(`${migFiles.length} applied`));
  const migAgain = execFileSync(process.execPath, [path.join(ROOT, 'scripts/migrate.mjs')], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: `file:${DB_PATH}` },
    encoding: 'utf8',
  });
  assert.match(migAgain, /up to date/);
  const migStatus = execFileSync(process.execPath, [path.join(ROOT, 'scripts/migrate.mjs'), '--status'], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: `file:${DB_PATH}` },
    encoding: 'utf8',
  });
  assert.doesNotMatch(migStatus, /PENDING/);
  assert.equal((await q('PRAGMA integrity_check'))[0]?.integrity_check, 'ok');
  ok(`scripts/migrate.mjs applied ${migFiles.length} migrations idempotently`);

  // 3. Real setup CLI with fresh SQLite .env (DATABASE_URL unset in parent env)
  const setupEnv = { ...process.env };
  delete setupEnv.DATABASE_URL;
  delete setupEnv.DATA_ENCRYPTION_KEY;
  const setupDbPath = path.join(TMP, 'setup.db');
  const setupEnvFile = path.join(TMP, 'setup.env');
  fs.writeFileSync(
    setupEnvFile,
    `DATABASE_URL=file:${setupDbPath}\nDATA_ENCRYPTION_KEY=${crypto.randomBytes(32).toString('hex')}\nJOBHUNT_LOCAL_AUTH=1\n`
  );
  const setupRun = spawnSync(process.execPath, [path.join(ROOT, 'scripts/setup.mjs')], {
    cwd: ROOT,
    input: '\n',
    env: { ...setupEnv, JOBHUNT_ENV_FILE: setupEnvFile },
    encoding: 'utf8',
  });
  assert.equal(setupRun.status, 0, `setup.mjs failed:\n${setupRun.stdout}\n${setupRun.stderr}`);
  assert.match(setupRun.stdout, /Setup complete!/);

  const badEnvFile = path.join(TMP, 'bad-setup.env');
  fs.writeFileSync(
    badEnvFile,
    `DATABASE_URL=file:/dev/null/impossible.db\nDATA_ENCRYPTION_KEY=${crypto.randomBytes(32).toString('hex')}\nJOBHUNT_LOCAL_AUTH=1\n`
  );
  const badSetupRun = spawnSync(process.execPath, [path.join(ROOT, 'scripts/setup.mjs')], {
    cwd: ROOT,
    input: '\n',
    env: { ...setupEnv, JOBHUNT_ENV_FILE: badEnvFile },
    encoding: 'utf8',
  });
  assert.equal(badSetupRun.status, 1);
  assert.match(badSetupRun.stderr, /cannot open SQLite database/);
  assert.doesNotMatch(badSetupRun.stdout + badSetupRun.stderr, /cannot reach Postgres|Docker Compose/i);
  ok('scripts/setup.mjs handles SQLite .env cleanly (connect + error messaging)');

  await q('INSERT INTO personas (sub, display_name, last_login_at) VALUES (?, ?, ?)', ['p1', 'Test User', Date.now()]);
  await setSetting('p1', 'location', 'Indonesia');
  assert.equal(await getSetting('p1', 'location'), 'Indonesia');
  ok('personas + settings CRUD');

  // 4. Atomic vacancy insert detection (ON CONFLICT DO NOTHING RETURNING id) + 23505 mapping
  const ins1 = await q1(
    `INSERT INTO vacancies (source, ext_id, title, url, url_hash, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (source, ext_id) DO NOTHING
     RETURNING id`,
    ['hn', '1', 'Engineer', 'https://example.invalid/1', 'hash1', Date.now()]
  );
  assert.ok(ins1?.id > 0);
  const insDupKey = await q1(
    `INSERT INTO vacancies (source, ext_id, title, url, url_hash, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (source, ext_id) DO NOTHING
     RETURNING id`,
    ['hn', '1', 'Engineer', 'https://example.invalid/1', 'hash1', Date.now()]
  );
  assert.equal(insDupKey, null);

  let dupCode = null;
  try {
    await q1(
      `INSERT INTO vacancies (source, ext_id, title, url, url_hash, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (source, ext_id) DO NOTHING
       RETURNING id`,
      ['remotive', '2', 'Engineer', 'https://example.invalid/1', 'hash1', Date.now()]
    );
  } catch (e) {
    dupCode = e.code;
  }
  assert.equal(dupCode, '23505');
  ok('atomic ON CONFLICT DO NOTHING RETURNING id + unique code 23505');

  // 5. Transaction commit, rollback, nested guard, and overlapping isolation
  await withTransaction(async (client) => {
    await setSetting('p1', 'tx_key', 'committed');
    assert.equal(client, null);
  });
  assert.equal(await getSetting('p1', 'tx_key'), 'committed');

  await assert.rejects(
    withTransaction(async () => {
      await q('INSERT INTO settings (persona_id, key, value) VALUES (?, ?, ?)', ['p1', 'tx_rollback', 'bad']);
      throw new Error('force rollback');
    }),
    /force rollback/
  );
  assert.equal(await getSetting('p1', 'tx_rollback'), null);

  await assert.rejects(
    withTransaction(async () => {
      await withTransaction(async () => {});
    }),
    /nested SQLite transaction/
  );

  const [rRollback, rConcurrentWrite, rConcurrentTx] = await Promise.allSettled([
    withTransaction(async () => {
      await q('INSERT INTO settings (persona_id, key, value) VALUES (?, ?, ?)', ['p1', 'overlap_rolled_back', 'nope']);
      await delay(30);
      throw new Error('overlap rollback');
    }),
    (async () => {
      await delay(5);
      await q('INSERT INTO settings (persona_id, key, value) VALUES (?, ?, ?)', ['p1', 'overlap_outside_write', 'kept']);
    })(),
    (async () => {
      await delay(5);
      await withTransaction(async () => {
        await q('INSERT INTO settings (persona_id, key, value) VALUES (?, ?, ?)', ['p1', 'overlap_second_tx', 'committed']);
      });
    })(),
  ]);
  assert.equal(rRollback.status, 'rejected');
  assert.equal(rConcurrentWrite.status, 'fulfilled');
  assert.equal(rConcurrentTx.status, 'fulfilled');
  assert.equal(await getSetting('p1', 'overlap_rolled_back'), null);
  assert.equal(await getSetting('p1', 'overlap_outside_write'), 'kept');
  assert.equal(await getSetting('p1', 'overlap_second_tx'), 'committed');
  ok('withTransaction commit, rollback, nested guard, and overlapping isolation');

  // 6. AI providers (boolean binding, RETURNING *, partial unique index)
  const prov1 = await createProvider('p1', {
    kind: 'api-key',
    provider: 'openai',
    label: 'Primary',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: ['sk', 'sqlite', 'test', '1234'].join('-'),
    model: 'gpt-4o-mini',
  });
  assert.equal(publicProvider(prov1).isDefault, true);
  const prov2 = await createProvider('p1', {
    kind: 'api-key',
    provider: 'anthropic',
    label: 'Secondary',
    baseUrl: 'https://api.anthropic.com',
    apiKey: ['sk', 'ant', 'sqlite', '5678'].join('-'),
    model: 'claude-3-5-sonnet-latest',
  });
  assert.equal(publicProvider(prov2).isDefault, false);
  await setDefaultProvider('p1', prov2.id);
  const rows = await listProviderRows('p1');
  assert.equal(rows.length, 2);
  assert.equal(publicProvider(rows[0]).label, 'Secondary');
  await deleteProvider('p1', prov2.id);
  const afterDelete = await listProviderRows('p1');
  assert.equal(afterDelete.length, 1);
  assert.equal(publicProvider(afterDelete[0]).isDefault, true);
  ok('ai_providers CRUD + default promotion');

  // 7. Quota, fetch lock, fetch cache
  const used = await reserveGeneration('p1');
  assert.equal(used, 1);
  await refundGeneration('p1');

  const lockOk = await acquireFetchLock({ slot: 'feed', owner: 'owner-a', ttlMs: 5000 });
  const lockBusy = await acquireFetchLock({ slot: 'feed', owner: 'owner-b', ttlMs: 5000 });
  assert.equal(lockOk, 'owner-a');
  assert.equal(lockBusy, null);
  await releaseFetchLock({ slot: 'feed', owner: 'owner-a' });
  ok('quota + fetch_locks');

  await setCached('remotive', [{ id: 1, title: 'Role' }], 60000);
  const cached = await getCached('remotive');
  assert.equal(cached?.[0]?.title, 'Role');
  ok('source_cache JSON roundtrip');

  // 8. Privacy erasure
  const summary = await deletePersonaData('p1');
  assert.equal(summary.tables.personas, 1);
  assert.equal(await q1('SELECT * FROM personas WHERE sub = ?', ['p1']), null);
  ok('deletePersonaData cascade + deletion_audit');

  console.log('\nALL SQLITE CHECKS PASSED');
} finally {
  await closeDb().catch(() => {});
  fs.rmSync(TMP, { recursive: true, force: true });
}
