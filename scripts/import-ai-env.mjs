#!/usr/bin/env node
// One-shot Plan 4 migration: copy the old server-wide AI env into one account.
//
//   node --env-file=.env scripts/import-ai-env.mjs --persona <sub> [--label "Server default"]
//
// Reads AI_BASE_URL / AI_API_KEY / AI_DEFAULT_MODEL / AI_PROVIDER once, verifies
// the provider, encrypts the key, and makes it the persona's default provider.
// Idempotent: re-runs update the same labelled row. Never prints the key.
import { pathToFileURL } from 'node:url';
import { q1, closeDb } from '../lib/db.js';
import {
  normalizeBaseUrl, assertSafeBaseUrl, discoverModels,
  createProvider, updateProvider, setDefaultProvider, listProviderRows,
} from '../lib/ai-profile.js';

function inferProvider(baseUrl) {
  return /anthropic/i.test(String(baseUrl || '')) ? 'anthropic' : 'openai';
}

export function envConfig(env = process.env) {
  const baseUrlRaw = String(env.AI_BASE_URL || '').trim();
  const apiKey = String(env.AI_API_KEY || '').trim();
  if (!baseUrlRaw) throw new Error('AI_BASE_URL is not set — nothing to import');
  if (!apiKey) throw new Error('AI_API_KEY is not set — nothing to import');
  const provider = String(env.AI_PROVIDER || '').trim() || inferProvider(baseUrlRaw);
  if (provider !== 'openai' && provider !== 'anthropic') {
    throw new Error('AI_PROVIDER must be openai or anthropic');
  }
  const baseUrl = normalizeBaseUrl(provider, baseUrlRaw);
  return { provider, baseUrl, apiKey, model: String(env.AI_DEFAULT_MODEL || '').trim() };
}

/**
 * Import `cfg` into personaId. Returns a summary (never the key).
 * Throws before writing if the provider cannot be verified, unless force.
 */
export async function importEnvProvider({ personaId, label = 'Server default', cfg, force = false, makeDefault = true }) {
  if (!personaId) throw new Error('--persona <sub> is required');
  await assertSafeBaseUrl(cfg.baseUrl);

  let models = [];
  try {
    models = await discoverModels({
      personaId,
      kind: 'api-key',
      provider: cfg.provider,
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      model: cfg.model,
    }, { force: true, timeoutMs: 15_000 });
  } catch (e) {
    if (!force) throw new Error(`Provider verification failed: ${e.message} (use --force to import anyway)`);
    models = cfg.model ? [cfg.model] : [];
  }
  const model = cfg.model && models.includes(cfg.model) ? cfg.model : models[0];
  if (!model) throw new Error('Provider returned no usable models and no AI_DEFAULT_MODEL was set');

  const existing = await q1(
    'SELECT * FROM ai_providers WHERE persona_id = ? AND label = ?',
    [personaId, label]
  );

  let row;
  if (existing) {
    row = await updateProvider(personaId, Number(existing.id), {
      kind: 'api-key',
      provider: cfg.provider,
      label,
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      model,
    });
    if (!row) throw new Error('Provider row disappeared during import');
    if (makeDefault) row = await setDefaultProvider(personaId, Number(row.id), model);
  } else {
    row = await createProvider(personaId, {
      kind: 'api-key',
      provider: cfg.provider,
      label,
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      model,
      isDefault: makeDefault,
    });
  }

  const all = await listProviderRows(personaId);
  return {
    personaId,
    id: Number(row.id),
    label: row.label,
    provider: row.provider,
    model: row.model,
    models: models.length,
    isDefault: all.some((r) => r.id === row.id && r.is_default),
    updated: !!existing,
  };
}

function parseArgs(argv) {
  const out = { force: false, makeDefault: true, label: 'Server default' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--persona') out.personaId = argv[++i];
    else if (a === '--label') out.label = argv[++i] || out.label;
    else if (a === '--force') out.force = true;
    else if (a === '--no-default') out.makeDefault = false;
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.personaId) {
    console.log('usage: node --env-file=.env scripts/import-ai-env.mjs --persona <sub> [--label "Server default"] [--force] [--no-default]');
    process.exit(args.help ? 0 : 1);
  }
  const cfg = envConfig(process.env);
  const result = await importEnvProvider({ personaId: args.personaId, label: args.label, cfg, ...args });
  console.log(JSON.stringify(result, null, 2));
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main()
    .catch((e) => { console.error(`import-ai-env: ${e.message}`); process.exitCode = 1; })
    .finally(() => closeDb().catch(() => {}));
}
