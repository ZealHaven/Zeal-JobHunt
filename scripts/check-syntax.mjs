#!/usr/bin/env node
// Definition-of-done helper: node --check every JS file in the repo.
// Zero deps. Skips node_modules and generated output. Used by `npm run verify`.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const skip = new Set(['node_modules', '.git', 'dist', 'build', '.svelte-kit']);
const files = [];

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith('.mjs') || entry.name.endsWith('.js')) files.push(full);
  }
}
walk(root);

let failed = 0;
for (const file of files.sort()) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (e) {
    failed++;
    const detail = String(e.stderr || e.message).split('\n').slice(0, 4).join('\n');
    console.error(`check-syntax: FAIL ${path.relative(root, file)}\n${detail}`);
  }
}

if (failed) {
  console.error(`check-syntax: ${failed}/${files.length} file(s) failed`);
  process.exit(1);
}
console.log(`check-syntax: OK (${files.length} files)`);
