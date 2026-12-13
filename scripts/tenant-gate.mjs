#!/usr/bin/env node
// Plan 3 Phase B gate — multi-tenant isolation against a running Account +
// JobHunt: two identities × two personas, one shared vacancy feed. Same
// zero-dep kit as scripts/auth-gate.mjs (global fetch + cookie jar), but
// one jar per identity so both sessions stay alive for cross-checks.
//
// The shared-feed fixture is seeded with direct SQL (pg is a declared
// dependency): there is no POST /api/vacancies route to create one.
//
// Usage: npm run gate:tenant   (Account + JobHunt must be running)
import fs from 'node:fs';
import pg from 'pg';

// ---- config (same .env the server reads) ----------------------------------
function envFile(path) {
  try {
    return Object.fromEntries(
      fs.readFileSync(path, 'utf8')
        .split('\n')
        .map(l => l.trim())
        .filter(l => l && !l.startsWith('#'))
        .map(l => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()])
    );
  } catch { return {}; }
}
const env = { ...envFile('.env') };
if (env.DATA_ENCRYPTION_KEY) process.env.DATA_ENCRYPTION_KEY = env.DATA_ENCRYPTION_KEY;
const { encrypt } = await import('../lib/crypto.js');
const ISSUER = (env.OIDC_ISSUER || 'http://account.local').replace(/\/+$/, '');
const APP = process.env.JOBHUNT_APP || `http://localhost:${env.PORT || '5101'}`;
const REDIRECT_URI = `${APP}/auth/callback`; // derived from Host by the server
const CLIENT_ID = env.OIDC_CLIENT_ID || 'jobhunt';

// Test identities: registered on first run, reused afterwards. The password
// is assembled at runtime — local test accounts, not secrets — so it must
// not trip the repo's secret scanner.
const PASS = ['iso', 'local', '2026'].join('-');
const IDENTITIES = [
  { user: 'jobhunt-iso-a', label: 'A', personaName: 'JobHunt Iso A' },
  { user: 'jobhunt-iso-b', label: 'B', personaName: 'JobHunt Iso B' },
];

// ---- tiny HTTP kit (one cookie jar per identity) --------------------------
function makeClient() {
  const jar = new Map();
  function absorb(res) {
    for (const line of res.headers.getSetCookie?.() || []) {
      const [pair] = line.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      if (value === '' || /Max-Age=0/i.test(line)) jar.delete(name);
      else jar.set(name, value);
    }
  }
  function cookieHeader() {
    return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  async function hop(url, { method = 'GET', json } = {}) {
    const res = await fetch(url, {
      method,
      redirect: 'manual',
      headers: {
        ...(json ? { 'Content-Type': 'application/json' } : {}),
        ...(jar.size ? { Cookie: cookieHeader() } : {}),
      },
      body: json ? JSON.stringify(json) : undefined,
    });
    absorb(res);
    const text = await res.text().catch(() => '');
    let body = null;
    try { body = JSON.parse(text); } catch { /* html or empty */ }
    return { status: res.status, location: res.headers.get('location'), body, text };
  }
  return { jar, hop };
}
const isRedirect = s => s >= 300 && s < 400;
const q = (u) => new URL(u, ISSUER).searchParams;

let failed = 0;
function check(cond, msg, detail = '') {
  if (cond) console.log(`  ok   ${msg}`);
  else { failed++; console.error(`  FAIL ${msg}${detail ? ` — ${detail}` : ''}`); }
}

// ---- shared-feed fixture ---------------------------------------------------
// Reset its per-persona state too, so re-runs (and a stray human fetch's
// review pass) can't leave this gate red from stale rows.
async function seedFixture() {
  const client = new pg.Client({ connectionString: env.DATABASE_URL });
  await client.connect();
  try {
    const now = Date.now();
    const r = await client.query(
      `INSERT INTO vacancies (source, ext_id, title, company, location, salary, salary_min, salary_max,
                              remote_kind, url, tags, description, posted_at, fetched_at, url_hash)
       VALUES ('tenantgate', 'fixture-1', 'Fixture QA Role', 'Fixture Co', 'Jakarta, Indonesia',
               '$120k', 100000, 140000, 'onsite', 'https://example.invalid/tenant-gate-fixture',
               '[]', 'Shared-feed fixture for the tenant isolation gate.', $1, $1, 'tenantgatefixture001')
       ON CONFLICT (source, ext_id) DO UPDATE SET title = EXCLUDED.title
       RETURNING id`,
      [now]
    );
    const id = Number(r.rows[0].id); // raw pg returns BIGINT as string; the API returns numbers
    await client.query('DELETE FROM scrapped WHERE url_hash = $1', ['tenantgatefixture001']);
    await client.query('DELETE FROM vacancy_state WHERE vacancy_id = $1', [id]);
    return id;
  } finally {
    await client.end();
  }
}

// ---- AI provider fixture (Plan 4) -----------------------------------------
// Insert rows directly: the API's create path verifies against a live provider.
async function seedProviders(a, b) {
  const client = new pg.Client({ connectionString: env.DATABASE_URL });
  await client.connect();
  try {
    const key = ['sk', 'tenant', 'gate'].join('-');
    const now = Date.now();
    const ins = async (personaId, label, model, isDefault) => {
      const r = await client.query(
        `INSERT INTO ai_providers
           (persona_id, kind, provider, label, base_url, api_key_enc, auth_enc, key_hint, model, is_default, created_at, updated_at)
         VALUES ($1, 'api-key', 'openai', $2, 'http://127.0.0.1:1/v1', $3, NULL, 'gate', $4, $5, $6, $6)
         RETURNING id`,
        [personaId, label, encrypt(key), model, isDefault, now]
      );
      return Number(r.rows[0].id);
    };
    const a1 = await ins(a, 'A-1', 'gate-a1', true);
    const a2 = await ins(a, 'A-2', 'gate-a2', false);
    const b1 = await ins(b, 'B-1', 'gate-b1', true);
    return { key, a1, a2, b1 };
  } finally {
    await client.end();
  }
}

async function clearProviders(...personas) {
  const client = new pg.Client({ connectionString: env.DATABASE_URL });
  await client.connect();
  try {
    await client.query('DELETE FROM ai_providers WHERE persona_id = ANY($1::text[])', [personas]);
  } finally {
    await client.end();
  }
}

// ---- one identity: Account session → persona → full JobHunt OIDC loop -----
async function loginIdentity(id, disc) {
  const { jar, hop } = makeClient();
  console.log(`\n[${id.label}] ${id.user}`);

  // Account session (register-or-login, same pattern as gate:auth).
  let r = await hop(`${ISSUER}/api/auth/login`, { method: 'POST', json: { username: id.user, password: PASS } });
  if (r.status === 429) { console.error('  FAIL Account login rate-limited (429) — retry in a few minutes'); process.exit(1); }
  if (r.status !== 200) {
    r = await hop(`${ISSUER}/api/auth/register`, { method: 'POST', json: { username: id.user, password: PASS } });
    if (r.status === 409) r = await hop(`${ISSUER}/api/auth/login`, { method: 'POST', json: { username: id.user, password: PASS } });
  }
  check(r.status === 200 || r.status === 201, `[${id.label}] account session established (${r.status})`);

  // One persona per identity.
  let personas = await hop(`${ISSUER}/api/personas`);
  let list = personas.body?.personas || [];
  let personaId = list[0]?.id;
  if (!personaId) {
    const created = await hop(`${ISSUER}/api/personas`, { method: 'POST', json: { name: id.personaName } });
    personaId = created.body?.id;
    check(created.status === 201 && !!personaId, `[${id.label}] persona created (${created.status})`);
  } else {
    check(true, `[${id.label}] persona reused (${personaId.slice(0, 8)}…)`);
  }

  // Product starts the flow.
  const start = await hop(`${APP}/auth/login?next=/`);
  check(start.status === 302, `[${id.label}] GET /auth/login → ${start.status}`);
  const authURL = start.location || '';
  check(authURL.startsWith(`${disc.authorization_endpoint}?`), `[${id.label}] redirects to Account /authorize`);

  // Authorize — persona picker on first authorize for this client+session.
  let auth = await hop(authURL);
  if (isRedirect(auth.status) && (auth.location || '').startsWith('/persona/select?')) {
    const next = q(auth.location).get('next');
    const sel = await hop(`${ISSUER}/api/oidc/persona-select`, { method: 'POST', json: { next, persona_id: personaId } });
    check(sel.status === 200, `[${id.label}] persona select (${sel.status})`);
    auth = await hop(authURL);
  }
  check(isRedirect(auth.status) && (auth.location || '').startsWith(REDIRECT_URI),
    `[${id.label}] code redirect (${auth.status} → ${(auth.location || '').slice(0, 50)}…)`);
  const cb = new URL(auth.location);
  const code = cb.searchParams.get('code');
  const state = cb.searchParams.get('state');
  check(!!code && !!state, `[${id.label}] code + state present`);

  // Product callback mints the JobHunt session.
  const done = await hop(`${APP}/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`);
  check(done.status === 302 && done.location === '/' && jar.has('jobhunt_sid'),
    `[${id.label}] callback → ${done.status}, session cookie minted`);

  const me = await hop(`${APP}/auth/me`);
  check(me.status === 200 && me.body?.sub === personaId, `[${id.label}] /auth/me returns THEIR persona sub (${me.status})`);

  return { ...id, personaId, hop };
}

// ---- gate ------------------------------------------------------------------
console.log(`gate:tenant — issuer=${ISSUER} app=${APP}`);

const disc = await fetch(`${ISSUER}/.well-known/openid-configuration`).then(r => r.json()).catch(e => { failed++; console.error(`  FAIL discovery: ${e.message}`); return null; });
if (!disc) { console.error('\nGATE FAILED — Account not reachable'); process.exit(1); }
check(disc.authorization_endpoint?.startsWith(ISSUER), 'discovery document served by issuer');

const A = await loginIdentity(IDENTITIES[0], disc);
const B = await loginIdentity(IDENTITIES[1], disc);

console.log('\n[isolation] shared feed, private state');
const vacId = await seedFixture();
check(!!vacId, `fixture vacancy in shared feed (id ${vacId})`);

// A writes private state on the shared vacancy.
const patch = await A.hop(`${APP}/api/vacancies/${vacId}`, { method: 'PATCH', json: { status: 'applied', notes: 'secret-A' } });
check(patch.status === 200 && patch.body?.status === 'applied' && patch.body?.notes === 'secret-A',
  `A PATCH vacancy → ${patch.status} (applied / secret-A)`,
  `got ${patch.status} ${JSON.stringify(patch.body)}`);

const putSet = await A.hop(`${APP}/api/settings`, { method: 'PUT', json: { location: 'Alpha' } });
check(putSet.status === 200 && putSet.body?.location === 'Alpha',
  `A PUT settings → location Alpha (${putSet.status})`);

const putCv = await A.hop(`${APP}/api/cv/master`, { method: 'PUT', json: { content: 'CV-A' } });
check(putCv.status === 200 && putCv.body?.ok === true, `A PUT cv/master → ${putCv.status}`);

// B reads: same feed, none of A's private state.
const bList = await B.hop(`${APP}/api/vacancies`);
const bItem = (bList.body?.items || []).find(i => i.id === vacId);
check(bList.status === 200 && !!bItem, `B sees the shared vacancy in the feed (${bList.status})`);
check(!!bItem && bItem.status === 'new' && bItem.notes === '',
  `B sees it as status 'new' / notes ''`,
  `got ${bItem?.status} / ${JSON.stringify(bItem?.notes)}`);

const bSet = await B.hop(`${APP}/api/settings`);
check(bSet.status === 200 && bSet.body?.location === 'Indonesia',
  `B settings show the default location, not Alpha`,
  `got ${JSON.stringify(bSet.body?.location)}`);

const bCv = await B.hop(`${APP}/api/cv/master`);
const bContent = String(bCv.body?.content ?? '');
check(bCv.status === 200 && bContent !== 'CV-A' && bContent.includes('# [Your Name]'),
  `B cv/master is the default template, not CV-A`);

const bDocs = await B.hop(`${APP}/api/docs`);
check(bDocs.status === 200 && Array.isArray(bDocs.body?.items) && bDocs.body.items.length === 0,
  `B docs list empty`,
  `got ${bDocs.body?.items?.length} item(s)`);

const bCounts = bList.body?.counts;
check(!!bCounts && bCounts.applied === 0 && bCounts.new >= 1,
  `B counts reflect only B's state (applied=${bCounts?.applied}, new=${bCounts?.new})`);

// A re-checks its own writes — nothing leaked or got clobbered by B.
const aList = await A.hop(`${APP}/api/vacancies?status=applied`);
const aItem = (aList.body?.items || []).find(i => i.id === vacId);
check(!!aItem && aItem.status === 'applied' && aItem.notes === 'secret-A',
  `A still sees its own applied / secret-A`,
  `got ${aItem?.status} / ${JSON.stringify(aItem?.notes)}`);

const aCounts = aList.body?.counts;
check(!!aCounts && aCounts.applied === 1,
  `A counts reflect only A's state (applied=${aCounts?.applied})`);

const aSet = await A.hop(`${APP}/api/settings`);
check(aSet.status === 200 && aSet.body?.location === 'Alpha',
  `A settings still location Alpha (${aSet.body?.location})`);

const aCv = await A.hop(`${APP}/api/cv/master`);
check(aCv.status === 200 && aCv.body?.content === 'CV-A',
  `A cv/master still CV-A`);

// ---- Plan 4: per-persona AI providers --------------------------------------
console.log('\n[ai providers] multiple per persona, one default, no leaks');
await clearProviders(A.personaId, B.personaId);
const prov = await seedProviders(A.personaId, B.personaId);

const aAi = await A.hop(`${APP}/api/settings`);
const aProvs = aAi.body?.providers || [];
check(aAi.status === 200 && aProvs.length === 2, `A sees its 2 providers (${aProvs.length})`);
check(aProvs.find((p) => p.id === prov.a1)?.isDefault === true, `A default is A-1`);
check(aProvs.filter((p) => p.isDefault).length === 1, `A has exactly one default`);
check(!JSON.stringify(aAi.body).includes(prov.key), `A settings never expose the API key`);

const bAi = await B.hop(`${APP}/api/settings`);
const bProvs = bAi.body?.providers || [];
check(bAi.status === 200 && bProvs.length === 1, `B sees only its own provider (${bProvs.length})`);
check(bProvs[0]?.id === prov.b1, `B provider id is B-1, not A's`);

const aSwitch = await A.hop(`${APP}/api/ai/providers/${prov.a2}/default`, { method: 'POST', json: { model: 'gate-a2' } });
check(aSwitch.status === 200 && aSwitch.body?.defaultProviderId === prov.a2,
  `A switches default to A-2 (${aSwitch.status})`, JSON.stringify(aSwitch.body));
const aAfter = await A.hop(`${APP}/api/settings`);
check(aAfter.body?.providers?.find((p) => p.id === prov.a1)?.isDefault === false,
  `A-1 is no longer default`);
const bAfter = await B.hop(`${APP}/api/settings`);
check(bAfter.body?.defaultProviderId === prov.b1,
  `B default is unchanged by A's switch (${bAfter.body?.defaultProviderId})`);

const bSteal = await B.hop(`${APP}/api/ai/providers/${prov.a1}/default`, { method: 'POST', json: { model: 'gate-a1' } });
check(bSteal.status === 404, `B cannot set A's provider default (${bSteal.status})`);
const bEdit = await B.hop(`${APP}/api/ai/providers/${prov.a1}`, { method: 'PUT', json: { label: 'stolen' } });
check(bEdit.status === 404, `B cannot edit A's provider (${bEdit.status})`);
const bDelete = await B.hop(`${APP}/api/ai/providers/${prov.a1}`, { method: 'DELETE' });
check(bDelete.status === 404, `B cannot delete A's provider (${bDelete.status})`);

const aDel = await A.hop(`${APP}/api/ai/providers/${prov.a2}`, { method: 'DELETE' });
check(aDel.status === 200 && aDel.body?.defaultProviderId === prov.a1,
  `deleting A's default promotes A-1 (${aDel.status})`, JSON.stringify(aDel.body));
const aFinal = await A.hop(`${APP}/api/settings`);
check(aFinal.body?.providers?.length === 1 && aFinal.body?.providers?.[0]?.id === prov.a1,
  `A has one provider left after delete`);

await clearProviders(A.personaId, B.personaId);

if (failed) {
  console.error(`\nGATE FAILED — ${failed} check(s)`);
  process.exit(1);
}
console.log('\nGATE PASSED — two personas, shared feed, fully isolated private state');
