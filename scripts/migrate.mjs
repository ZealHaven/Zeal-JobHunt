#!/usr/bin/env node
// Forward-only migration runner (no framework — one tracked table).
//   node scripts/migrate.mjs          apply pending migrations
//   node scripts/migrate.mjs --status  show applied/pending
// Files: migrations/NNNN_name.sql applied in filename order, each wrapped
// in a transaction, recorded in schema_migrations. Supports Postgres and SQLite.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, 'migrations');
const url = process.env.DATABASE_URL;
if (!url) {
  console.error('migrate: DATABASE_URL is not set (copy .env.example → .env)');
  process.exit(1);
}

const {
  isSqlite, q, withTransaction, getSqliteDb, toSqliteMigrationSql, closeDb,
} = await import('../lib/db.js');

const files = fs.readdirSync(DIR)
  .filter((f) => f.endsWith('.sql') && !f.endsWith('.sqlite.sql'))
  .sort();
const statusOnly = process.argv.includes('--status');

if (isSqlite) {
  const db = getSqliteDb();
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    filename TEXT PRIMARY KEY,
    applied_at BIGINT NOT NULL
  )`);
  const applied = new Set((await q('SELECT filename FROM schema_migrations')).map((r) => r.filename));
  let pending = 0;
  for (const file of files) {
    const isApplied = applied.has(file);
    if (statusOnly) {
      console.log(`${isApplied ? 'applied ' : 'PENDING '} ${file}`);
      if (!isApplied) pending++;
      continue;
    }
    if (isApplied) continue;
    pending++;
    const sidecarPath = path.join(DIR, file.replace(/\.sql$/, '.sqlite.sql'));
    let sql;
    try {
      sql = fs.existsSync(sidecarPath)
        ? fs.readFileSync(sidecarPath, 'utf8')
        : toSqliteMigrationSql(fs.readFileSync(path.join(DIR, file), 'utf8'), file);
      await withTransaction(async () => {
        db.exec(sql);
        await q('INSERT INTO schema_migrations (filename, applied_at) VALUES (?, ?)', [file, Date.now()]);
      });
      console.log(`applied  ${file}`);
    } catch (e) {
      console.error(`FAILED   ${file}: ${e.message}`);
      await closeDb();
      process.exit(1);
    }
  }
  if (!statusOnly) console.log(pending ? `${pending} applied` : 'up to date');
  await closeDb();
} else {
  const { default: pg } = await import('pg');
  await closeDb();
  const client = new pg.Client({ connectionString: url });
  await client.connect();

  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    filename TEXT PRIMARY KEY,
    applied_at BIGINT NOT NULL
  )`);

  const applied = new Set((await client.query('SELECT filename FROM schema_migrations')).rows.map((r) => r.filename));
  let pending = 0;
  for (const file of files) {
    const isApplied = applied.has(file);
    if (statusOnly) {
      console.log(`${isApplied ? 'applied ' : 'PENDING '} ${file}`);
      if (!isApplied) pending++;
      continue;
    }
    if (isApplied) continue;
    pending++;
    const sql = fs.readFileSync(path.join(DIR, file), 'utf8');
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (filename, applied_at) VALUES ($1, $2)', [file, Date.now()]);
      await client.query('COMMIT');
      console.log(`applied  ${file}`);
    } catch (e) {
      await client.query('ROLLBACK');
      console.error(`FAILED   ${file}: ${e.message}`);
      await client.end();
      process.exit(1);
    }
  }
  if (!statusOnly) console.log(pending ? `${pending} applied` : 'up to date');
  await client.end();
}
