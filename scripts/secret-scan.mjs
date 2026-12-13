#!/usr/bin/env node
// Pre-commit secret / PII scanner (zero dependencies).
//
// Default: scan the staged set (files added/modified, not deleted).
//   node scripts/secret-scan.mjs          staged files (what the hook runs)
//   node scripts/secret-scan.mjs --all    every git-tracked file (verify/CI)
//
// Exits 1 on any hit, printing file:line + the matched pattern name.
// Patterns are high-confidence (keys, tokens, credentials) plus this repo's
// known PII canaries so a reverted strip is caught immediately.
import { execFileSync } from 'node:child_process';

const ALL = process.argv.includes('--all');

const PATTERNS = [
  ['private key',        /-----BEGIN (?:RSA |OPENSSH |EC |DSA |PGP )?PRIVATE KEY-----/],
  ['jwt',                /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/],
  ['aws access key',     /\bAKIA[0-9A-Z]{16}\b/],
  ['github token',       /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/],
  ['slack token',        /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
  ['openai-style key',   /\bsk-[A-Za-z0-9_-]{20,}\b/],
  ['credential assign',  /\b(?:api[_-]?key|secret|token|passwd|password)\s*[:=]\s*["'][^"'\s]{8,}["']/i],
  ['personal email',     /\b[\w.+-]+@(?:gmail|yahoo|hotmail|outlook|icloud)\.\w{2,}\b/],
  ['personal phone ID',  /\+62\s?8\d{2}[\s-]?\d{4}[\s-]?\d{4}\b/],
  // Repo canaries — must never come back after the Zeal import strip.
  ['PII canary: name',   /\bRiadhi\b|\bHermawan\b/],
  ['PII canary: handle', /\bridzeal@gmail\b|\bridzeal\.zealhaven\b/],
];

const files = ALL
  ? execFileSync('git', ['ls-files'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
  : execFileSync(
      'git',
      ['diff', '--cached', '--name-only', '--diff-filter=ACM', '-z'],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
    ).split('\0').filter(Boolean);

let hits = 0;
for (const file of files) {
  let text;
  try {
    text = await import('node:fs/promises').then(fs => fs.readFile(file, 'utf8'));
  } catch {
    continue; // unreadable / binary-ish / gone
  }
  if (text.includes('\0')) continue; // binary
  text.split('\n').forEach((line, i) => {
    for (const [name, re] of PATTERNS) {
      if (re.test(line)) {
        console.error(`secret-scan: ${file}:${i + 1}  [${name}]  ${line.trim().slice(0, 120)}`);
        hits++;
      }
    }
  });
}

if (hits) {
  console.error(`\nsecret-scan: ${hits} hit(s) — refusing to commit. Fix or, if intentional, drop the pattern.`);
  process.exit(1);
}
console.log(`secret-scan: OK (${files.length} file${files.length === 1 ? '' : 's'} scanned)`);
