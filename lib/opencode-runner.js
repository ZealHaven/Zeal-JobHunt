// OpenCode harness runner (Plan 4).
//
// Every generation gets a throwaway HOME/XDG tree, an allowlisted environment
// (never the jobhunt service env), the account's provider config, and a
// deny-all tool policy. Prompt travels on stdin, never argv.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AiProviderError } from './ai-errors.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.join(__dirname, '..', 'data', 'opencode');
const MAX_OUTPUT = 2 * 1024 * 1024;
const DENY_ALL = [{ action: '*', resource: '*', effect: 'deny' }];
const ANTHROPIC_PACKAGE = '@opencode/ai/providers/anthropic-compatible';
const OPENAI_PACKAGE = '@opencode/ai/providers/openai-compatible';
const KEY_ENV_REF = '{env:JOBHUNT_AI_KEY}';

let versionCache = null;

export function opencodeBin() {
  return process.env.OPENCODE_BIN || 'opencode';
}

/** Test/gate hook: forget the cached --version (used when swapping binaries). */
export function resetOpencodeVersionCache() {
  versionCache = null;
}

function tmpRoot() {
  return process.env.OPENCODE_TMP_DIR || DEFAULT_ROOT;
}

function safeId(id) {
  return String(id || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'unknown';
}

/** Cached `opencode --version`; throws a clear 503 when the harness is absent. */
export async function opencodeVersion() {
  if (versionCache) return versionCache;
  const out = await new Promise((resolve, reject) => {
    const child = spawn(opencodeBin(), ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let buf = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('timeout')); }, 5_000);
    child.stdout.on('data', (d) => { buf += d.toString(); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`opencode --version exited ${code}`));
      else resolve(buf.trim());
    });
  }).catch((e) => {
    throw new AiProviderError(
      `opencode harness is not available (${e.message}). Install opencode or set OPENCODE_BIN.`,
      503
    );
  });
  versionCache = out.split('\n')[0].trim();
  return versionCache;
}

function anthropicConfigBase(baseUrl) {
  const u = new URL(baseUrl);
  const p = u.pathname.replace(/\/+$/, '');
  u.pathname = /\/v1$/i.test(p) ? p : `${p}/v1`;
  u.search = '';
  u.hash = '';
  return u.toString().replace(/\/+$/, '');
}

function configFor(profile, model) {
  if (profile.kind === 'opencode-auth') {
    return { permissions: DENY_ALL };
  }
  const pkg = profile.provider === 'anthropic' ? ANTHROPIC_PACKAGE : OPENAI_PACKAGE;
  return {
    providers: {
      jobhunt: {
        name: 'JobHunt',
        package: pkg,
        settings: {
          // The anthropic-compatible package appends /messages, so its base
          // must include /v1 (the OpenAI package includes its own version path).
          baseURL: profile.provider === 'anthropic' ? anthropicConfigBase(profile.baseUrl) : profile.baseUrl,
          apiKey: KEY_ENV_REF,
        },
        models: {
          [model]: { name: model, modelID: model },
        },
      },
    },
    permissions: DENY_ALL,
  };
}

function envFor(profile, root, model) {
  const env = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    LANG: process.env.LANG || 'C.UTF-8',
    TZ: process.env.TZ || 'UTC',
    TMPDIR: path.join(root, 'tmp'),
    HOME: path.join(root, 'home'),
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_CACHE_HOME: path.join(root, 'cache'),
    XDG_STATE_HOME: path.join(root, 'state'),
    OPENCODE_CONFIG_CONTENT: JSON.stringify(configFor(profile, model)),
    OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
    OPENCODE_DISABLE_AUTOUPDATE: 'true',
    OPENCODE_DISABLE_CLAUDE_CODE: 'true',
    OPENCODE_LOG_LEVEL: 'none',
    OPENCODE_DB: path.join(root, 'state', 'opencode.db'),
  };
  if (profile.kind === 'api-key') env.JOBHUNT_AI_KEY = profile.apiKey;
  return env;
}

async function prepareRoot(personaId, profile) {
  const base = path.join(tmpRoot(), safeId(personaId));
  await fs.mkdir(base, { recursive: true, mode: 0o700 });
  const root = await fs.mkdtemp(path.join(base, 'run-'));
  for (const dir of ['home', 'data', 'config', 'cache', 'state', 'tmp', 'work']) {
    await fs.mkdir(path.join(root, dir), { recursive: true, mode: 0o700 });
  }
  if (profile.kind === 'opencode-auth') {
    // v2 stores credentials via `auth import`, not a plain auth.json in the
    // data dir — importing into the isolated tree is what makes the user's
    // opencode-go / zen accounts visible to this run.
    await spawnAndWait(opencodeBin(), ['auth', 'import', '--standalone'], {
      cwd: path.join(root, 'work'),
      env: envFor(profile, root, profile.model || 'placeholder'),
      input: JSON.stringify(profile.auth),
      timeoutMs: 15_000,
    }).catch((e) => {
      throw new AiProviderError(`Could not import the OpenCode credentials: ${sanitize(e.message)}`, 400);
    });
  }
  return root;
}

function spawnAndWait(bin, args, { cwd, env, input, timeoutMs = 15_000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '';
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
      done(reject, new Error('timeout'));
    }, timeoutMs);
    child.stderr.on('data', (d) => { if (err.length < 4_000) err += d.toString(); });
    child.on('error', (e) => done(reject, e));
    child.on('close', (code) => {
      if (code === 0) done(resolve);
      else done(reject, new Error(err.trim() || `exited ${code}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(String(input || ''));
  });
}

function cleanOutput(text) {
  let s = String(text || '').trim();
  const fenced = s.match(/^```(?:markdown|md|text|txt|plain)?\s*\n([\s\S]*?)\n```\s*$/);
  if (fenced) s = fenced[1].trim();
  return s;
}

function sanitize(text) {
  return String(text || '')
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/\b(sk|pk|ghp|gho|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/g, '[token]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g, '[jwt]')
    .trim()
    .slice(0, 400);
}

function errorFromEvent(ev) {
  const e = ev?.error || {};
  const status = Number(e.status || e.response?.status || 0);
  const message = sanitize(e.message || e.type || 'AI provider error');
  if (status === 429) return new AiProviderError(message || 'AI usage limit reached', 429);
  if (status === 401 || status === 403) return new AiProviderError(message || 'Provider rejected the credentials', 400);
  return new AiProviderError(message || 'AI provider error', 502);
}

/**
 * Run one prompt through opencode. Resolves { content, usage:{input,output}, model }.
 * onChunk(text) fires for each `text` event (opencode emits one at the end).
 */
export async function runOpencode({ profile, model, prompt, timeoutMs = Number(process.env.AI_TIMEOUT_MS || 240_000), onChunk }) {
  await opencodeVersion();
  const root = await prepareRoot(profile.personaId, profile);
  const args = [
    'run', '--standalone', '--format', 'json', '--archived',
    '--title', 'JobHunt',
    '--model', profile.kind === 'api-key' ? `jobhunt/${model}` : model,
  ];

  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(opencodeBin(), args, {
        cwd: path.join(root, 'work'),
        env: envFor(profile, root, model),
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stdout = '';
      let buf = '';
      let stderr = '';
      let texts = '';
      let usage = { input: 0, output: 0 };
      let eventError = null;
      let timedOut = false;
      let overflow = false;
      let settled = false;
      let hardTimer = null;

      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (hardTimer) clearTimeout(hardTimer);
        fn(value);
      };

      const timer = setTimeout(() => {
        timedOut = true;
        try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
        // If the process group refuses to die, fail instead of hanging forever.
        hardTimer = setTimeout(() => {
          finish(reject, new AiProviderError(`AI request timed out after ${Math.round(timeoutMs / 1000)}s`, 504));
        }, 5_000);
      }, timeoutMs);

      const handleLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let ev;
        try { ev = JSON.parse(trimmed); } catch { return; }
        if (ev.type === 'text' && ev.part?.text) {
          texts += ev.part.text;
          if (onChunk) onChunk(ev.part.text);
        } else if (ev.type === 'step_finish' && ev.part?.tokens) {
          usage.input += Number(ev.part.tokens.input || 0);
          usage.output += Number(ev.part.tokens.output || 0);
        } else if (ev.type === 'error') {
          eventError = errorFromEvent(ev);
        }
      };

      child.stdout.on('data', (chunk) => {
        if (overflow) return;
        stdout += chunk.toString();
        if (stdout.length > MAX_OUTPUT) {
          overflow = true;
          try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
          return;
        }
        buf += chunk.toString();
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          handleLine(line);
        }
      });

      child.stderr.on('data', (chunk) => {
        if (stderr.length < 8_000) stderr += chunk.toString();
      });

      child.on('error', (e) => {
        finish(reject, new AiProviderError(`Could not start opencode: ${e.message}`, 503));
      });

      child.on('close', (code) => {
        if (buf.trim()) handleLine(buf);
        if (overflow) return finish(reject, new AiProviderError('AI response was too large', 502));
        if (timedOut) {
          return finish(reject, new AiProviderError(`AI request timed out after ${Math.round(timeoutMs / 1000)}s`, 504));
        }
        const content = cleanOutput(texts);
        if (content) return finish(resolve, { content, usage, model });
        if (eventError) return finish(reject, eventError);
        const detail = sanitize(stderr || stdout);
        return finish(reject, new AiProviderError(
          `opencode exited with code ${code}${detail ? `: ${detail}` : ''}`,
          502
        ));
      });

      child.stdin.on('error', () => { /* child may exit before reading stdin */ });
      child.stdin.end(String(prompt || ''));
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * List models available to an opencode-auth profile. Runs `opencode models`
 * in the same isolated env and keeps only providers present in the bundle.
 */
export async function listOpencodeModels(profile, { allowedProviders = [], timeoutMs = 20_000 } = {}) {
  await opencodeVersion();
  const root = await prepareRoot(profile.personaId, profile);
  try {
    return await new Promise((resolve) => {
      const child = spawn(opencodeBin(), ['models', '--standalone'], {
        cwd: path.join(root, 'work'),
        env: envFor(profile, root, profile.model || 'placeholder'),
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
        done([]);
      }, timeoutMs);
      child.stdout.on('data', (d) => {
        out += d.toString();
        if (out.length > MAX_OUTPUT) {
          try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
        }
      });
      child.on('error', () => done([]));
      child.on('close', () => {
        const allowed = new Set(allowedProviders || []);
        const ids = out
          .split('\n')
          .map((s) => s.trim())
          .filter((s) => /^[a-zA-Z0-9._-]+\/[^/\s]+$/.test(s))
          .filter((s) => !allowed.size || allowed.has(s.split('/')[0]));
        done([...new Set(ids)]);
      });
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

/** Exposed for gates: the exact environment a child receives. */
export function debugEnv(profile, model) {
  const root = path.join(tmpRoot(), 'debug');
  return envFor(profile, root, model);
}

export function debugConfig(profile, model) {
  return configFor(profile, model);
}
