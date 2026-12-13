// Per-account AI provider profiles (Plan 4).
//
// A persona can have many provider connections; exactly one is the default.
// Secrets are AES-256-GCM encrypted with DATA_ENCRYPTION_KEY. This module owns
// the DB rows, URL safety and model discovery; execution lives in
// lib/opencode-runner.js.
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { q, q1, pool } from './db.js';
import { encrypt, decrypt } from './crypto.js';
import { AiProviderError, AiConfigError, AiInputError } from './ai-errors.js';
import { listOpencodeModels } from './opencode-runner.js';

const TTL_MS = 10 * 60_000;
const MAX_CACHE = 200;
const PROVIDERS = new Set(['openai', 'anthropic']);
const KINDS = new Set(['api-key', 'opencode-auth']);
const ANTHROPIC_VERSION = '2023-06-01';

const cache = new Map();

function allowPrivate() {
  return String(process.env.AI_ALLOW_PRIVATE_BASE_URLS || '').toLowerCase() === 'true';
}

// ---------------------------------------------------------------- URL safety
function isPrivateIp(ip) {
  if (!ip) return true;
  const v = String(ip).toLowerCase().replace(/^\[|\]$/g, '');
  if (v === '::1' || v === '::' || v === '0.0.0.0') return true;
  if (v.startsWith('fe80:') || v.startsWith('fc') || v.startsWith('fd')) return true;
  const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIp(mapped[1]);
  if (net.isIP(v) === 4) {
    const o = v.split('.').map(Number);
    return (
      o[0] === 0 || o[0] === 10 || o[0] === 127 ||
      (o[0] === 169 && o[1] === 254) ||
      (o[0] === 172 && o[1] >= 16 && o[1] <= 31) ||
      (o[0] === 192 && o[1] === 168) ||
      (o[0] === 100 && o[1] >= 64 && o[1] <= 127) ||
      o[0] >= 224
    );
  }
  return false;
}

function blockedHostname(host) {
  const h = String(host).toLowerCase();
  return h === 'metadata.google.internal' || h.startsWith('metadata.');
}

/** Link-local metadata endpoints are never allowed, even with private URLs on. */
function isAlwaysBlockedIp(ip) {
  const v = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  const mapped = v.match(/^::ffff:(.+)$/);
  const x = mapped ? mapped[1] : v;
  return x === '169.254.169.254' || x.startsWith('169.254.');
}

/** Reject loopback/private/link-local targets unless explicitly allowed. */
export async function assertSafeBaseUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new AiInputError('Base URL is not a valid URL'); }
  if (u.username || u.password) throw new AiInputError('Base URL must not contain credentials');
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new AiInputError('Base URL must use http:// or https://');
  }
  if (u.protocol === 'http:' && !allowPrivate()) {
    throw new AiInputError('Base URL must use https:// (set AI_ALLOW_PRIVATE_BASE_URLS=true for local gateways)');
  }
  if (blockedHostname(u.hostname)) throw new AiInputError('That host is not allowed');
  if (isAlwaysBlockedIp(u.hostname)) throw new AiInputError('That host is not allowed');

  if (isPrivateIp(u.hostname)) {
    if (!allowPrivate()) throw new AiInputError('Private/loopback base URLs are disabled on this server');
    return raw;
  }
  let addresses;
  try {
    addresses = await dns.lookup(u.hostname, { all: true });
  } catch {
    throw new AiInputError(`Cannot resolve base URL host "${u.hostname}"`);
  }
  if (addresses.some((a) => isAlwaysBlockedIp(a.address))) throw new AiInputError('That host is not allowed');
  const isPrivate = addresses.some((a) => isPrivateIp(a.address));
  if (isPrivate && !allowPrivate()) {
    throw new AiInputError('Base URL resolves to a private address — disabled on this server');
  }
  // http is only acceptable for a local/private gateway, never a public host.
  if (u.protocol === 'http:' && !isPrivate) {
    throw new AiInputError('http:// is only allowed for local/private base URLs');
  }
  return raw;
}

/**
 * Validate + canonicalize a user base URL.
 * OpenAI-compatible keeps its full path (e.g. .../v1, .../v1beta/openai).
 * Anthropic-compatible stores the API root; a trailing /v1 is removed because
 * the adapter/opencode package appends /v1/messages itself.
 */
export function normalizeBaseUrl(provider, raw) {
  const s = String(raw || '').trim();
  if (!s) throw new AiInputError('Base URL is required');
  let u;
  try { u = new URL(s); } catch { throw new AiInputError('Base URL is not a valid URL'); }
  if (u.username || u.password) throw new AiInputError('Base URL must not contain credentials');
  let pathname = u.pathname.replace(/\/+$/, '');
  if (provider === 'anthropic') pathname = pathname.replace(/\/v1$/i, '');
  u.pathname = pathname;
  u.search = '';
  u.hash = '';
  return u.toString().replace(/\/+$/, '');
}

function anthropicRoot(baseUrl) {
  const u = new URL(baseUrl);
  const path = u.pathname.replace(/\/+$/, '');
  u.pathname = /\/v1$/i.test(path) ? path : `${path}/v1`;
  u.search = '';
  u.hash = '';
  return u.toString().replace(/\/+$/, '');
}

// --------------------------------------------------------------- model cache
function fingerprint(profile) {
  const secret = profile.kind === 'opencode-auth'
    ? JSON.stringify(profile.auth || null)
    : String(profile.apiKey || '');
  const hash = crypto.createHash('sha256').update(secret).digest('hex').slice(0, 24);
  return `${profile.kind}|${profile.provider}|${profile.baseUrl || ''}|${hash}`;
}

function cacheGet(key) {
  const hit = cache.get(key);
  return hit && Date.now() - hit.at < TTL_MS ? hit.ids : null;
}

function cacheSet(key, ids) {
  cache.set(key, { at: Date.now(), ids });
  if (cache.size > MAX_CACHE) {
    const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) cache.delete(oldest[0]);
  }
}

function normalizeIds(rows) {
  const out = [];
  const seen = new Set();
  for (const r of rows || []) {
    const id = String(typeof r === 'string' ? r : r?.id || '').replace(/^models\//, '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function providerError(res, text) {
  const raw = String(text || '').trim().slice(0, 400);
  if (res.status === 401 || res.status === 403) {
    return new AiProviderError('Provider rejected the API key', 400);
  }
  return new AiProviderError(`Provider model list failed (HTTP ${res.status})${raw ? `: ${raw}` : ''}`);
}

async function openaiModels(profile, timeoutMs) {
  const res = await fetch(`${profile.baseUrl}/models`, {
    headers: {
      ...(profile.apiKey ? { Authorization: `Bearer ${profile.apiKey}` } : {}),
      Accept: 'application/json',
    },
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw providerError(res, await res.text().catch(() => ''));
  const data = await res.json();
  return normalizeIds(Array.isArray(data) ? data : data?.data);
}

async function anthropicModels(profile, timeoutMs) {
  const root = anthropicRoot(profile.baseUrl);
  const ids = [];
  let after = null;
  for (let page = 0; page < 5; page++) {
    const url = new URL(`${root}/models`);
    url.searchParams.set('limit', '1000');
    if (after) url.searchParams.set('after_id', after);
    const res = await fetch(url, {
      headers: {
        'x-api-key': profile.apiKey || '',
        'anthropic-version': ANTHROPIC_VERSION,
        Accept: 'application/json',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw providerError(res, await res.text().catch(() => ''));
    const data = await res.json();
    ids.push(...normalizeIds(data?.data));
    if (!data?.has_more || !data?.last_id) break;
    after = data.last_id;
  }
  return normalizeIds(ids);
}

/**
 * Live catalog for a profile. Falls back to the last good cached list on
 * transient provider failure; never invents models for a user key.
 */
export async function discoverModels(profile, { force = false, timeoutMs = 15_000 } = {}) {
  if (!profile) throw new AiConfigError();
  const key = fingerprint(profile);
  if (!force) {
    const hit = cacheGet(key);
    if (hit) return hit;
  }
  try {
    let ids;
    if (profile.kind === 'opencode-auth') {
      const allowed = authIntegrationIds(profile.auth);
      if (!allowed.length) throw new AiInputError('Auth bundle has no provider integrations');
      ids = await listOpencodeModels(profile, { allowedProviders: allowed, timeoutMs });
    } else {
      await assertSafeBaseUrl(profile.baseUrl);
      ids = profile.provider === 'anthropic'
        ? await anthropicModels(profile, timeoutMs)
        : await openaiModels(profile, timeoutMs);
    }
    if (!ids.length) throw new AiProviderError('Provider returned no usable models');
    cacheSet(key, ids);
    return ids;
  } catch (e) {
    const stale = cache.get(key)?.ids;
    if (stale?.length) return stale;
    throw e;
  }
}

// ------------------------------------------------------------------ profiles
export function profileFromRow(row) {
  return {
    id: Number(row.id),
    personaId: row.persona_id,
    kind: row.kind,
    provider: row.provider,
    label: row.label,
    baseUrl: row.base_url || null,
    apiKey: row.api_key_enc ? decrypt(row.api_key_enc) : null,
    auth: row.auth_enc ? JSON.parse(decrypt(row.auth_enc)) : null,
    keyHint: row.key_hint || '',
    model: row.model,
  };
}

export function publicProvider(row, models = null) {
  return {
    id: Number(row.id),
    kind: row.kind,
    provider: row.provider,
    label: row.label,
    baseUrl: row.base_url || null,
    hasKey: !!row.api_key_enc,
    hasAuth: !!row.auth_enc,
    keyHint: row.key_hint || '',
    model: row.model,
    models,
    isDefault: !!row.is_default,
  };
}

export function authIntegrationIds(auth) {
  const list = Array.isArray(auth) ? auth : auth ? [auth] : [];
  return [...new Set(list.map((x) => String(x?.integrationID || '')).filter(Boolean))];
}

function authHint(auth) {
  const ids = authIntegrationIds(auth).filter((id) => !id.startsWith('mcp_'));
  return (ids.join(', ') || 'opencode auth').slice(0, 60);
}

export function normalizeAuthBundle(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  let parsed = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch { throw new AiInputError('Auth bundle is not valid JSON'); }
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const valid = list.filter((x) => x && typeof x === 'object' && x.integrationID);
  if (!valid.length) throw new AiInputError('Auth bundle has no provider integrations');
  return parsed;
}

export function normalizeProviderInput(body, existing = null) {
  const kind = String(body.kind || existing?.kind || 'api-key');
  if (!KINDS.has(kind)) throw new AiInputError('kind must be api-key or opencode-auth');
  const label = String(body.label ?? existing?.label ?? '').trim().slice(0, 60);
  if (!label) throw new AiInputError('Label is required');
  const model = String(body.model ?? existing?.model ?? '').trim();
  if (!model) throw new AiInputError('Model is required');

  if (kind === 'api-key') {
    const provider = String(body.provider || existing?.provider || 'openai');
    if (!PROVIDERS.has(provider)) throw new AiInputError('provider must be openai or anthropic');
    const baseUrl = normalizeBaseUrl(provider, body.baseUrl ?? existing?.baseUrl ?? '');
    const providedKey = body.apiKey !== undefined && body.apiKey !== null && String(body.apiKey).trim() !== '';
    const apiKey = providedKey ? String(body.apiKey).trim() : existing?.apiKey ?? null;
    if (!apiKey) throw new AiInputError('API key is required');
    const changedIdentity = existing?.kind === 'api-key' &&
      (provider !== existing.provider || baseUrl !== existing.baseUrl);
    if (changedIdentity && !providedKey) {
      throw new AiInputError('Re-enter the API key when changing the provider or base URL');
    }
    return { kind, provider, label, baseUrl, apiKey, model };
  }

  const rawAuth = body.authBundle !== undefined ? body.authBundle : body.auth;
  const auth = rawAuth === undefined || rawAuth === null || rawAuth === ''
    ? existing?.auth ?? null
    : normalizeAuthBundle(rawAuth);
  if (!auth) throw new AiInputError('OpenCode auth export is required');
  return { kind, provider: 'opencode', label, baseUrl: null, auth, model };
}

// --------------------------------------------------------------------- CRUD
export async function listProviderRows(personaId) {
  return q(
    `SELECT * FROM ai_providers
      WHERE persona_id = ?
      ORDER BY is_default DESC, created_at ASC, id ASC`,
    [personaId]
  );
}

export async function getProviderRow(personaId, id) {
  return q1('SELECT * FROM ai_providers WHERE persona_id = ? AND id = ?', [personaId, id]);
}

export async function resolveDefaultRow(personaId) {
  const row = await q1('SELECT * FROM ai_providers WHERE persona_id = ? AND is_default = true', [personaId]);
  if (row) return row;
  return q1('SELECT * FROM ai_providers WHERE persona_id = ? ORDER BY created_at ASC, id ASC LIMIT 1', [personaId]);
}

export async function createProvider(personaId, input) {
  const now = Date.now();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const count = Number((await q1('SELECT COUNT(*)::int AS n FROM ai_providers WHERE persona_id = ?', [personaId], client))?.n || 0);
    const isDefault = input.isDefault ?? count === 0;
    if (isDefault) {
      await q('UPDATE ai_providers SET is_default = false WHERE persona_id = ?', [personaId], client);
    }
    const isApi = input.kind === 'api-key';
    const row = await q1(
      `INSERT INTO ai_providers
         (persona_id, kind, provider, label, base_url, api_key_enc, auth_enc, key_hint, model, is_default, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`,
      [
        personaId, input.kind, input.provider, input.label,
        isApi ? input.baseUrl : null,
        isApi ? encrypt(input.apiKey) : null,
        isApi ? null : encrypt(JSON.stringify(input.auth)),
        isApi ? String(input.apiKey).slice(-4) : authHint(input.auth),
        input.model, isDefault, now, now,
      ],
      client
    );
    await client.query('COMMIT');
    return row;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e?.code === '23505') throw new AiInputError('A provider with that label already exists');
    throw e;
  } finally {
    client.release();
  }
}

export async function updateProvider(personaId, id, input) {
  const existingRow = await getProviderRow(personaId, id);
  if (!existingRow) return null;
  const existing = profileFromRow(existingRow);
  const merged = normalizeProviderInput(input, existing);
  const isApi = merged.kind === 'api-key';
  try {
    const row = await q1(
      `UPDATE ai_providers
          SET kind = ?, provider = ?, label = ?, base_url = ?, api_key_enc = ?, auth_enc = ?,
              key_hint = ?, model = ?, updated_at = ?
        WHERE persona_id = ? AND id = ?
        RETURNING *`,
      [
        merged.kind, merged.provider, merged.label,
        isApi ? merged.baseUrl : null,
        isApi ? encrypt(merged.apiKey) : null,
        isApi ? null : encrypt(JSON.stringify(merged.auth)),
        isApi ? String(merged.apiKey).slice(-4) : authHint(merged.auth),
        merged.model, Date.now(), personaId, id,
      ]
    );
    return row;
  } catch (e) {
    if (e?.code === '23505') throw new AiInputError('A provider with that label already exists');
    throw e;
  }
}

export async function deleteProvider(personaId, id) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const row = await q1('SELECT * FROM ai_providers WHERE persona_id = ? AND id = ?', [personaId, id], client);
    if (!row) { await client.query('ROLLBACK'); return null; }
    await q('DELETE FROM ai_providers WHERE persona_id = ? AND id = ?', [personaId, id], client);
    if (row.is_default) {
      const next = await q1(
        'SELECT id FROM ai_providers WHERE persona_id = ? ORDER BY created_at ASC, id ASC LIMIT 1',
        [personaId], client
      );
      if (next) await q('UPDATE ai_providers SET is_default = true WHERE persona_id = ? AND id = ?', [personaId, next.id], client);
    }
    await client.query('COMMIT');
    return row;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function setDefaultProvider(personaId, id, model) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const row = await q1('SELECT * FROM ai_providers WHERE persona_id = ? AND id = ?', [personaId, id], client);
    if (!row) { await client.query('ROLLBACK'); return null; }
    await q('UPDATE ai_providers SET is_default = false WHERE persona_id = ?', [personaId], client);
    await q(
      'UPDATE ai_providers SET is_default = true, model = ?, updated_at = ? WHERE persona_id = ? AND id = ?',
      [model || row.model, Date.now(), personaId, id], client
    );
    const updated = await q1('SELECT * FROM ai_providers WHERE persona_id = ? AND id = ?', [personaId, id], client);
    await client.query('COMMIT');
    return updated;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function listModelsForProvider(row, opts = {}) {
  return discoverModels(profileFromRow(row), opts);
}

/**
 * The account's effective generation target. Stored model wins when the live
 * catalog still offers it; otherwise the first catalog model is used and the
 * stale id is reported (never a silent provider/protocol switch).
 */
export async function effectiveProvider(personaId) {
  const row = await resolveDefaultRow(personaId);
  if (!row) throw new AiConfigError();
  const profile = profileFromRow(row);
  let models = [];
  try { models = await listModelsForProvider(row, { timeoutMs: 8_000 }); } catch { /* use stored model */ }
  let model = row.model;
  let staleModel = null;
  if (models.length && !models.includes(model)) {
    staleModel = model;
    model = models[0];
  }
  return { profile, model, models, staleModel, row };
}
