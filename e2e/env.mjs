// Test-runner view of .env. Playwright starts the server with
// `node --env-file-if-exists=.env`, but the test files themselves do not get
// those values, so they read the file directly.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

export function readEnvFile() {
  const out = {};
  let text = '';
  try {
    text = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
  } catch {
    return out; // no .env → server defaults
  }
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i > 0) out[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^['"]|['"]$/g, '');
  }
  return out;
}

/** Effective config: the shell wins, exactly like `node --env-file`. */
export function testEnv() {
  return { ...readEnvFile(), ...process.env };
}

export function localAuthEnabled(env = testEnv()) {
  return /^(1|true|yes|on)$/i.test(env.JOBHUNT_LOCAL_AUTH || '');
}

export function appUrl(env = testEnv()) {
  return env.JOBHUNT_APP || `http://127.0.0.1:${env.PORT || 5101}`;
}
