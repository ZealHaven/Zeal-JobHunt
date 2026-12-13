#!/usr/bin/env node
// Materialize project skills declared in .opencode/skills.json.
//
// Skills are dependencies, not vendored files: the committed manifest points at
// the URL (git repo) or local path each skill comes from, and this script copies
// it into .opencode/skills/ — which is git-ignored. OpenCode discovers skills
// there, so each project gets exactly the skills it declares and nothing else.
//
// Usage:
//   node scripts/skills.mjs            sync all (reuses the clone cache)
//   node scripts/skills.mjs --force    re-fetch every source
//   node scripts/skills.mjs --check    exit 1 if a declared skill is missing
//   node scripts/skills.mjs --prune    also delete installed skills not in the manifest
//   node scripts/skills.mjs --list     print declared skills and their sources
//
// Manifest entry:
//   { "source": "git@github.com:me/skills.git", "path": "humanizer", "ref": "main" }
//   { "source": "~/src/my-skill" }                       // local dir, for editing
//   { "source": "https://host/skill/SKILL.md" }          // single remote file
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** Project root = nearest ancestor with .opencode/skills.json (cwd first, then script dir). */
function findRoot() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const start of [process.cwd(), here]) {
    let dir = path.resolve(start);
    for (let i = 0; i < 8; i++) {
      if (fs.existsSync(path.join(dir, '.opencode', 'skills.json'))) return dir;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return path.resolve(here, '..');
}

const ROOT = findRoot();
const MANIFEST = path.join(ROOT, '.opencode', 'skills.json');
const DEST_DIR = path.join(ROOT, '.opencode', 'skills');
const CACHE_DIR = path.join(
  process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
  'opencode-skills'
);

const args = new Set(process.argv.slice(2));
const FORCE = args.has('--force');
const CHECK = args.has('--check');
const LIST = args.has('--list');
const PRUNE = args.has('--prune');

const log = (...a) => console.log(...a);
const fail = (msg) => {
  console.error(`skills: ${msg}`);
  process.exit(1);
};

/** Manifest → { [id]: { source, path?, ref? } } */
function readManifest() {
  if (!fs.existsSync(MANIFEST)) fail(`no manifest at ${path.relative(ROOT, MANIFEST)}`);
  let json;
  try {
    json = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  } catch (e) {
    fail(`invalid JSON in ${path.relative(ROOT, MANIFEST)}: ${e.message}`);
  }
  const skills = json?.skills;
  if (!skills || typeof skills !== 'object' || Array.isArray(skills)) {
    fail('manifest needs a "skills" object mapping id → { source, path?, ref? }');
  }
  for (const [id, entry] of Object.entries(skills)) {
    if (!entry || typeof entry.source !== 'string' || !entry.source.trim()) {
      fail(`skill "${id}" needs a "source"`);
    }
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)) {
      fail(`skill id "${id}" must be lowercase kebab-case (it becomes the directory name)`);
    }
  }
  return skills;
}

const isUrl = (s) => /^(https?|git|ssh):\/\//.test(s) || /^git@/.test(s);
const isRemoteFile = (s) => /^https?:\/\//.test(s) && /\.md$/i.test(new URL(s).pathname);
const isLocal = (s) => s.startsWith('~/') || s.startsWith('/') || s.startsWith('file://');

function localPath(source) {
  if (source.startsWith('file://')) return new URL(source).pathname;
  if (source.startsWith('~/')) return path.join(os.homedir(), source.slice(2));
  return source;
}

/** Shallow-clone `source` at `ref` into the cache (once per source+ref). */
function gitCheckout(source, ref) {
  const key = crypto.createHash('sha1').update(`${source}#${ref || ''}`).digest('hex').slice(0, 12);
  const dir = path.join(CACHE_DIR, key);
  const exists = fs.existsSync(path.join(dir, '.git'));
  if (exists && !FORCE) return dir;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  log(`  fetching ${source}${ref ? `#${ref}` : ''}`);
  try {
    // Branches and tags work with --branch; commit SHAs need a fetch + checkout.
    execFileSync('git', ['clone', '-q', '--depth', '1', ...(ref ? ['--branch', ref] : []), source, dir], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
  } catch {
    fs.rmSync(dir, { recursive: true, force: true });
    execFileSync('git', ['clone', '-q', '--depth', '1', source, dir], { stdio: ['ignore', 'ignore', 'pipe'] });
    if (ref) {
      execFileSync('git', ['-C', dir, 'fetch', '-q', '--depth', '1', 'origin', ref], { stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'checkout', '-q', 'FETCH_HEAD'], { stdio: 'ignore' });
    }
  }
  return dir;
}

async function copySkill(id, entry) {
  const dest = path.join(DEST_DIR, id);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(DEST_DIR, { recursive: true });

  const { source, path: sub = '', ref } = entry;

  if (isLocal(source) && !isUrl(source)) {
    const from = localPath(source);
    if (!fs.existsSync(from)) fail(`${id}: local source does not exist: ${from}`);
    if (fs.statSync(from).isDirectory()) {
      fs.cpSync(from, dest, { recursive: true, dereference: true });
    } else {
      fs.mkdirSync(dest, { recursive: true });
      fs.copyFileSync(from, path.join(dest, 'SKILL.md'));
    }
    return;
  }

  if (isRemoteFile(source)) {
    if (CHECK) return; // nothing to verify without fetching
    const res = await fetch(source);
    if (!res.ok) fail(`${id}: ${res.status} ${res.statusText} for ${source}`);
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, 'SKILL.md'), await res.text());
    return;
  }

  if (!isUrl(source)) fail(`${id}: unsupported source "${source}"`);
  const repo = gitCheckout(source, ref);
  const from = sub ? path.join(repo, sub) : repo;
  if (!fs.existsSync(from)) fail(`${id}: path "${sub}" not found in ${source}`);
  fs.cpSync(from, dest, { recursive: true, dereference: true });
  fs.rmSync(path.join(dest, '.git'), { recursive: true, force: true });
}

function verify(id) {
  const dir = path.join(DEST_DIR, id);
  if (!fs.existsSync(dir)) return `${id}: not installed (run without --check)`;
  const hasMd = (d) =>
    fs.readdirSync(d, { withFileTypes: true }).some(
      (e) => (e.isFile() && e.name.endsWith('.md')) || (e.isDirectory() && hasMd(path.join(d, e.name)))
    );
  if (!hasMd(dir)) return `${id}: installed but contains no Markdown`;
  return null;
}

const skills = readManifest();
const ids = Object.keys(skills).sort();

if (LIST) {
  for (const id of ids) {
    const { source, path: sub, ref } = skills[id];
    log(`${id.padEnd(24)} ${source}${sub ? `:${sub}` : ''}${ref ? `#${ref}` : ''}`);
  }
  process.exit(0);
}

if (CHECK) {
  const problems = ids.map(verify).filter(Boolean);
  if (problems.length) {
    for (const p of problems) console.error(`skills: ${p}`);
    console.error('skills: run `npm run skills` to install the declared skills');
    process.exit(1);
  }
  log(`skills: ${ids.length} declared, all installed`);
  process.exit(0);
}

if (!ids.length) {
  log('skills: manifest declares no skills');
  process.exit(0);
}

for (const id of ids) {
  await copySkill(id, skills[id]);
  log(`  installed ${id}`);
}
let pruned = 0;
if (PRUNE && fs.existsSync(DEST_DIR)) {
  for (const entry of fs.readdirSync(DEST_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory() || ids.includes(entry.name)) continue;
    fs.rmSync(path.join(DEST_DIR, entry.name), { recursive: true, force: true });
    log(`  pruned ${entry.name}`);
    pruned++;
  }
}
log(
  `skills: ${ids.length} skill${ids.length === 1 ? '' : 's'} installed into ${path.relative(ROOT, DEST_DIR)}/` +
    (pruned ? `, ${pruned} pruned` : '')
);
