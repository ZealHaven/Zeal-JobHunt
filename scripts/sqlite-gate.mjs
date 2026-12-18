#!/usr/bin/env node
// Dependency-free SQLite backend gate: runs all migrations against a temporary
// SQLite database and exercises core queries, transactions, error mapping,
// locks, cache, quota, providers, and persona deletion without Postgres.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jobhunt-sqlite-gate-'));
const DB_PATH = path.join(TMP, 'test.db');

process.env.DATABASE_URL = `file:${DB_PATH}`;
process.env.DATA_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

const ok = (msg) => console.log(`  ok   ${msg}`);

const {
  isSqlite, dbDialect, q, q1, withTransaction, getSqliteDb,
  toSqliteMigrationSql, closeDb, getSetting, setSetting,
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

  const db = getSqliteDb();
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (filename TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)');
  const files = fs.readdirSync(path.join(ROOT, 'migrations')).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    const sql = toSqliteMigrationSql(fs.readFileSync(path.join(ROOT, 'migrations', file), 'utf8'));
    db.exec('BEGIN IMMEDIATE');
    db.exec(sql);
    await q('INSERT INTO schema_migrations (filename, applied_at) VALUES (?, ?)', [file, Date.now()]);
    db.exec('COMMIT');
  }
  ok(`applied ${files.length} migrations on SQLite`);

  await q('INSERT INTO personas (sub, display_name, last_login_at) VALUES (?, ?, ?)', ['p1', 'Test User', Date.now()]);
  await setSetting('p1', 'location', 'Indonesia');
  assert.equal(await getSetting('p1', 'location'), 'Indonesia');
  ok('personas + settings CRUD');

  // Unique violation error code normalization (23505)
  await q(
    `INSERT INTO vacancies (source, ext_id, title, url, url_hash, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    ['hn', '1', 'Engineer', 'https://example.invalid/1', 'hash1', Date.now()]
  );
  let dupCode = null;
  try {
    await q(
      `INSERT INTO vacancies (source, ext_id, title, url, url_hash, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ['remotive', '2', 'Engineer', 'https://example.invalid/1', 'hash1', Date.now()]
    );
  } catch (e) {
    dupCode = e.code;
  }
  assert.equal(dupCode, '23505');
  ok('unique constraint maps to code 23505');

  // Transaction commit + rollback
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
  ok('withTransaction commit and rollback');

  // AI providers (boolean binding, RETURNING *, partial unique index)
  const prov1 = await createProvider('p1', {
    kind: 'api-key',
    provider: 'openai',
    label: 'Primary',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test-1234',
    model: 'gpt-4o-mini',
  });
  assert.equal(publicProvider(prov1).isDefault, true);
  const prov2 = await createProvider('p1', {
    kind: 'api-key',
    provider: 'anthropic',
    label: 'Secondary',
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'sk-ant-5678',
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

  // Quota, fetch lock, fetch cache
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

  // Privacy erasure
  const summary = await deletePersonaData('p1');
  assert.equal(summary.tables.personas, 1);
  assert.equal(await q1('SELECT * FROM personas WHERE sub = ?', ['p1']), null);
  ok('deletePersonaData cascade + deletion_audit');

  console.log('\nALL SQLITE CHECKS PASSED');
} finally {
  await closeDb().catch(() => {});
  fs.rmSync(TMP, { recursive: true, force: true });
}
