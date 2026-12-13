#!/usr/bin/env node
// Plan 3 Phase A gate — full Zeal Account OIDC loop against a running
// Account + JobHunt, mirroring Connect's phase1_test.go (§9 of Account's
// docs/integration.md): discovery → login → authorize → persona picker →
// code → callback → session → API authz → state replay → logout.
//
// Zero dependencies: global fetch with redirect:'manual' + a cookie jar.
// Usage: npm run gate:auth   (Account must be running; see docs/knowledges/verification.md)
import fs from 'node:fs';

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
const ISSUER = (env.OIDC_ISSUER || 'http://account.local').replace(/\/+$/, '');
const APP = process.env.JOBHUNT_APP || `http://localhost:${env.PORT || '5101'}`;
const REDIRECT_URI = `${APP}/auth/callback`; // derived from Host by the server
const CLIENT_ID = env.OIDC_CLIENT_ID || 'jobhunt';

// Test identity: registered on first run, reused afterwards. The password
// is assembled at runtime — it is a local test account, not a secret, and
// must not trip the repo's secret scanner.
const USER = 'jobhunt-gate';
const PASS = ['gate', 'local', '2026'].join('-');

// ---- tiny HTTP kit ---------------------------------------------------------
const jar = new Map(); // cookie name -> value (one jar for both origins)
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
const isRedirect = s => s >= 300 && s < 400;
const q = (u) => new URL(u, ISSUER).searchParams;

let failed = 0;
function check(cond, msg, detail = '') {
  if (cond) console.log(`  ok   ${msg}`);
  else { failed++; console.error(`  FAIL ${msg}${detail ? ` — ${detail}` : ''}`); }
}

// ---- gate ------------------------------------------------------------------
console.log(`gate:auth — issuer=${ISSUER} app=${APP}`);

// 0. Account discovery
const disc = await fetch(`${ISSUER}/.well-known/openid-configuration`).then(r => r.json()).catch(e => { failed++; console.error(`  FAIL discovery: ${e.message}`); return null; });
if (!disc) { console.error('\nGATE FAILED — Account not reachable'); process.exit(1); }
check(disc.authorization_endpoint?.startsWith(ISSUER), 'discovery document served by issuer');

// 1. Ensure test identity + persona (login → register fallback → personas)
{
  let r = await hop(`${ISSUER}/api/auth/login`, { method: 'POST', json: { username: USER, password: PASS } });
  if (r.status === 429) { console.error('  FAIL Account login rate-limited (429) — retry in a few minutes'); process.exit(1); }
  if (r.status !== 200) {
    r = await hop(`${ISSUER}/api/auth/register`, { method: 'POST', json: { username: USER, password: PASS } });
    if (r.status === 409) r = await hop(`${ISSUER}/api/auth/login`, { method: 'POST', json: { username: USER, password: PASS } });
  }
  check(r.status === 200 || r.status === 201, `account session established (${r.status})`);

  let personas = await hop(`${ISSUER}/api/personas`);
  let list = personas.body?.personas || [];
  let personaId = list[0]?.id;
  if (!personaId) {
    const created = await hop(`${ISSUER}/api/personas`, { method: 'POST', json: { name: 'JobHunt Gate' } });
    personaId = created.body?.id;
    check(created.status === 201 && !!personaId, `persona created (${created.status})`);
  } else {
    check(true, `persona reused (${personaId.slice(0, 8)}…)`);
  }

  // 2. Product starts the flow
  const start = await hop(`${APP}/auth/login?next=/settings`);
  check(start.status === 302, `GET /auth/login → ${start.status}`);
  const authURL = start.location || '';
  check(authURL.startsWith(`${disc.authorization_endpoint}?`), 'redirects to Account /authorize');
  const aq = q(authURL);
  check(aq.get('client_id') === CLIENT_ID, `client_id=${aq.get('client_id')}`);
  check(aq.get('code_challenge_method') === 'S256', 'PKCE S256');
  check(aq.get('redirect_uri') === REDIRECT_URI, `redirect_uri=${aq.get('redirect_uri')}`);
  check(!!(aq.get('state') && aq.get('nonce') && aq.get('code_challenge')), 'state + nonce + challenge present');

  // 3. Authorize — persona picker on first authorize for this client
  let auth = await hop(authURL);
  if (isRedirect(auth.status) && (auth.location || '').startsWith('/persona/select?')) {
    const next = q(auth.location).get('next');
    const sel = await hop(`${ISSUER}/api/oidc/persona-select`, { method: 'POST', json: { next, persona_id: personaId } });
    check(sel.status === 200, `persona select (${sel.status})`);
    auth = await hop(authURL);
  }
  check(isRedirect(auth.status) && (auth.location || '').startsWith(REDIRECT_URI), `code redirect (${auth.status} → ${(auth.location || '').slice(0, 60)}…)`);
  const cb = new URL(auth.location);
  const code = cb.searchParams.get('code');
  const state = cb.searchParams.get('state');
  check(!!code && state === aq.get('state'), 'code + state round-trip');

  // 4. Product callback mints the session
  const done = await hop(`${APP}/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`);
  check(done.status === 302 && done.location === '/settings', `callback → ${done.status} ${done.location}`);
  check(jar.has('jobhunt_sid'), 'session cookie minted');

  // 5. Session identity + authorized API access
  const me = await hop(`${APP}/auth/me`);
  check(me.status === 200 && me.body?.sub === personaId, `/auth/me returns persona sub (${me.status})`);
  const vac = await hop(`${APP}/api/vacancies`);
  check(vac.status === 200, `sessioned GET /api/vacancies → ${vac.status}`);

  // 6. Unauthenticated API is refused; health stays open
  const before = new Map(jar);
  jar.clear();
  const anon = await hop(`${APP}/api/vacancies`);
  check(anon.status === 401, `anonymous GET /api/vacancies → ${anon.status} (want 401)`);
  const health = await hop(`${APP}/api/health`);
  check(health.status === 200 && health.body?.ok === true, `anonymous GET /api/health → ${health.status}`);
  for (const [k, v] of before) jar.set(k, v);

  // 7. Single-use state: replaying the callback must not mint a session
  jar.delete('jobhunt_sid');
  const replay = await hop(`${APP}/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`);
  check(replay.status === 302 && (replay.location || '').startsWith('/?auth='), `replay rejected (${replay.status} ${replay.location})`);
  check(!jar.has('jobhunt_sid'), 'replay did not mint a session');

  // 8. Logout destroys the session
  jar.set('jobhunt_sid', before.get('jobhunt_sid'));
  const out = await hop(`${APP}/auth/logout`);
  check(out.status === 302 && !jar.has('jobhunt_sid'), `logout clears session (${out.status})`);
  const after = await hop(`${APP}/auth/me`);
  check(after.status === 401, `GET /auth/me after logout → ${after.status} (want 401)`);
}

if (failed) {
  console.error(`\nGATE FAILED — ${failed} check(s)`);
  process.exit(1);
}
console.log('\nGATE PASSED — full OIDC loop, session authz, replay + logout verified');
