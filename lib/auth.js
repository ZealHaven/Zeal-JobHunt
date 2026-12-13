// Zeal Account OIDC — BFF session layer (Plan 3, Phase A).
//
// Pattern mirrors Account's integration doc (docs/integration.md §3–§4)
// and Connect's reference implementation: the browser only ever holds an
// opaque HttpOnly session cookie; state/nonce/PKCE verifier and tokens
// live server-side in Postgres (lib/db.js). Products key authorization
// data off `sub` — the Persona ID.
//
//   GET /auth/login     →302 Account /authorize (state+nonce+PKCE S256)
//   GET /auth/callback  → token exchange → JWKS-verified ID token → session
//   GET /auth/me        → persona claims or401
//   GET /auth/logout    → session destroyed, cookie cleared
//
// Config comes from .env (see .env.example): OIDC_ISSUER, OIDC_CLIENT_ID,
// OIDC_CLIENT_SECRET, OIDC_REDIRECT_URI. No SESSION_SECRET needed —
// session ids are opaque256-bit randoms looked up server-side.
import crypto from 'node:crypto';
import { q, q1 } from './db.js';

const ISSUER = (process.env.OIDC_ISSUER || '').replace(/\/+$/, '');
// Public Account origin (e.g. https://account.example.com). Account resolves
// its issuer per request host, so when JobHunt is reached on a public host it
// must start and verify the flow against that public issuer instead of the
// loopback-only OIDC_ISSUER. Left empty = always use OIDC_ISSUER (single-origin
// deployments, tests).
const PUBLIC_ISSUER = (process.env.OIDC_ISSUER_PUBLIC || '').replace(/\/+$/, '');
const CLIENT_ID = process.env.OIDC_CLIENT_ID || 'jobhunt';
const CLIENT_SECRET = process.env.OIDC_CLIENT_SECRET || '';
const REDIRECT_URI = process.env.OIDC_REDIRECT_URI || 'http://localhost:5101/auth/callback';

// Single-user local sign-in (opt-in via .env). Fresh clones have no Account
// instance, and standing one up just to try the app is a lot of work — local
// mode mints a session for one fixed persona instead of starting OIDC.
// It is loopback-only: server.js refuses to boot if HOST is not loopback.
// Shared/multi-user deployments must set JOBHUNT_LOCAL_AUTH=0 and use OIDC.
const LOCAL_AUTH = /^(1|true|yes|on)$/i.test(String(process.env.JOBHUNT_LOCAL_AUTH || '').trim());
export const LOCAL_PERSONA = 'local';
export const LOCAL_DISPLAY_NAME = 'Local user';

export function localAuthEnabled() {
  return LOCAL_AUTH;
}

function hostname(host) {
  try { return new URL(`http://${host}`).hostname.toLowerCase(); }
  catch { return String(host || '').toLowerCase(); }
}

function isLoopbackHost(host) {
  const h = hostname(host);
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]'
    || h.endsWith('.local') || h.endsWith('.localhost');
}

/** Account issuer for a JobHunt request host (public vs loopback origin). */
export function issuerFrom(host) {
  if (PUBLIC_ISSUER && !isLoopbackHost(host)) return PUBLIC_ISSUER;
  return ISSUER;
}

/**
 * The redirect URI for a login started on this host. Browsing happens on
 * several local hosts (localhost:5101 direct, http://jobhunt.local via the
 * nginx front door, the tailscale name), and the session cookie must land
 * on the host the user is actually using — so the flow records the URI
 * derived from the request Host, and fosite's exact-match check against
 * Account's registered URIs rejects anything unexpected.
 */
export function redirectUriFrom(host, proto) {
  if (!host) return REDIRECT_URI;
  // Behind Cloudflare the browser origin is https while our socket is
  // plain http — trust the forwarded proto (spoofing it can only produce
  // an unregistered URI, which fosite exact-match rejects).
  const scheme = String(proto || 'http').split(',')[0].trim() === 'https' ? 'https' : 'http';
  return `${scheme}://${host}/auth/callback`;
}

export const SESSION_COOKIE = 'jobhunt_sid';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30d, matches Account refresh window
const FLOW_TTL_MS = 10 * 60 * 1000; // state/nonce/PKCE are short-lived
const CACHE_TTL_MS = 10 * 60 * 1000;

export function isConfigured() {
  return Boolean(ISSUER && CLIENT_ID && CLIENT_SECRET);
}

// ------------------------------------------------------------ discovery ----
// Cached per issuer: local and public origins may be served by one Account
// instance but advertise different canonical issuers.
const discoveryCache = new Map(); // issuer -> { doc, at }
const jwksCache = new Map();      // issuer -> { doc, at }

async function discovery(issuer = ISSUER) {
  const hit = discoveryCache.get(issuer);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.doc;
  const res = await fetch(`${issuer}/.well-known/openid-configuration`, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Account discovery failed (HTTP ${res.status}) — is Account running?`);
  const doc = await res.json();
  discoveryCache.set(issuer, { doc, at: Date.now() });
  return doc;
}

async function jwks(issuer = ISSUER, refresh = false) {
  const hit = jwksCache.get(issuer);
  if (!refresh && hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.doc;
  const doc = await discovery(issuer);
  const res = await fetch(doc.jwks_uri, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Account JWKS fetch failed (HTTP ${res.status})`);
  const keys = await res.json();
  jwksCache.set(issuer, { doc: keys, at: Date.now() });
  return keys;
}

// ------------------------------------------------------------- login flow --
const b64 = (buf) => Buffer.from(buf).toString('base64url');

/** Same-site only: must be a path, not //host or scheme-relative. */
export function safeNext(next) {
  return typeof next === 'string' && next.startsWith('/') && !next.startsWith('//') ? next : '/';
}

/** Create a flow row and return the Account /authorize URL to redirect to. */
export async function loginUrl(next, redirectUri, prompt, issuer) {
  if (!isConfigured()) throw new Error('OIDC is not configured — copy .env.example to .env and fill it in');
  const iss = issuer || ISSUER;
  const state = b64(crypto.randomBytes(16));
  const nonce = b64(crypto.randomBytes(16));
  const verifier = b64(crypto.randomBytes(32));
  const challenge = b64(crypto.createHash('sha256').update(verifier).digest());
  const uri = redirectUri || REDIRECT_URI;

  await q('DELETE FROM auth_flows WHERE created_at < ?', [Date.now() - FLOW_TTL_MS]);
  await q(
    'INSERT INTO auth_flows (state, nonce, verifier, next, redirect_uri, issuer, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [state, nonce, verifier, safeNext(next), uri, iss, Date.now()]
  );

  const doc = await discovery(iss);
  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: 'code',
    scope: 'openid profile',
    redirect_uri: uri,
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  // Account supports prompt=select_account (forces the persona picker). Used
  // after sign-out so the user can pick a persona instead of being silently
  // re-authenticated by the still-active Account session.
  if (prompt === 'select_account') params.set('prompt', 'select_account');
  return `${doc.authorization_endpoint}?${params}`;
}

// ------------------------------------------------------- local sign-in -----
/**
 * Mint a session for the fixed local persona. Used only when
 * JOBHUNT_LOCAL_AUTH is enabled; mirrors the row that OIDC login creates so
 * every persona-keyed table has its FK target. Calling it repeatedly is
 * idempotent and replaces nothing — each call starts a fresh session row.
 */
export async function createLocalSession() {
  const now = Date.now();
  await q(
    `INSERT INTO personas (sub, display_name, last_login_at) VALUES (?, ?, ?)
     ON CONFLICT (sub) DO UPDATE SET
       display_name = excluded.display_name, last_login_at = excluded.last_login_at`,
    [LOCAL_PERSONA, LOCAL_DISPLAY_NAME, now]
  );
  const sid = b64(crypto.randomBytes(32));
  await q('DELETE FROM sessions WHERE expires_at < ?', [now]);
  await q(
    `INSERT INTO sessions (id, persona_id, claims_json, access_token, refresh_token, expires_at, created_at)
     VALUES (?, ?, ?, NULL, NULL, ?, ?)`,
    [sid, LOCAL_PERSONA, JSON.stringify({ name: LOCAL_DISPLAY_NAME }), now + SESSION_TTL_MS, now]
  );
  return sid;
}

// --------------------------------------------------------- ID token check --
async function verifyIdToken(idToken, expectedNonce, issuer) {
  const iss = issuer || ISSUER;
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw new Error('malformed ID token');
  const [h, p, s] = parts;
  const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));

  if (claims.iss !== iss) throw new Error('ID token issuer mismatch');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(CLIENT_ID)) throw new Error('ID token audience mismatch');
  if (!claims.exp || claims.exp * 1000 < Date.now()) throw new Error('ID token expired');
  if (claims.nonce !== expectedNonce) throw new Error('ID token nonce mismatch');
  if (claims.sub !== undefined && claims.sub === '') throw new Error('ID token missing sub');

  const data = Buffer.from(`${h}.${p}`);
  const sig = Buffer.from(s, 'base64url');
  const attempt = async (refresh) => {
    const keys = (await jwks(iss, refresh)).keys || [];
    for (const jwk of keys) {
      if (jwk.kty !== 'RSA') continue;
      if (header.kid && jwk.kid && header.kid !== jwk.kid) continue;
      try {
        const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
        if (crypto.verify('RSA-SHA256', data, key, sig)) return claims;
      } catch {
        /* try next key */
      }
    }
    return null;
  };
  // Key rotation: one forced JWKS refresh before giving up.
  const ok = (await attempt(false)) || (await attempt(true));
  if (!ok) throw new Error('ID token signature verification failed');
  return ok;
}

// --------------------------------------------------------------- callback --
/** Single-use state → token exchange → verified claims → new session row. */
export async function handleCallback(code, state) {
  if (!code || !state) throw new Error('missing code or state');
  const flow = await q1('SELECT * FROM auth_flows WHERE state = ?', [state]);
  if (!flow || flow.used || Date.now() - flow.created_at > FLOW_TTL_MS) {
    throw new Error('invalid or expired state');
  }
  // Mark used BEFORE the exchange so a replay can never mint a session,
  // even if the exchange itself fails halfway.
  await q('UPDATE auth_flows SET used = 1 WHERE state = ?', [state]);

  const iss = flow.issuer || ISSUER;
  const doc = await discovery(iss);
  const redirectUri = flow.redirect_uri || REDIRECT_URI;
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    code_verifier: flow.verifier,
  });
  const basic = Buffer.from(
    `${encodeURIComponent(CLIENT_ID)}:${encodeURIComponent(CLIENT_SECRET)}`
  ).toString('base64');
  const res = await fetch(doc.token_endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${basic}`,
    },
    body,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`token exchange failed (HTTP ${res.status})${detail ? `: ${detail.slice(0, 200)}` : ''}`);
  }
  const tokens = await res.json();
  const claims = await verifyIdToken(tokens.id_token, flow.nonce, iss);

  const sid = b64(crypto.randomBytes(32));
  const now = Date.now();
  // Account's persona contract uses `zeal_persona_name` (docs/integration.md §6);
  // `name`/`preferred_username` are only OIDC fallbacks.
  const displayName =
    claims.zeal_persona_name || claims.name || claims.preferred_username || null;
  // Mirror the persona into our own table right after the token verifies:
  // every persona-keyed table (settings, CV, docs, …) FKs to personas(sub),
  // so the row must exist before the first API write of this session.
  await q(
    `INSERT INTO personas (sub, display_name, last_login_at) VALUES (?, ?, ?)
     ON CONFLICT (sub) DO UPDATE SET
       display_name = excluded.display_name, last_login_at = excluded.last_login_at`,
    [String(claims.sub), displayName, now]
  );
  await q('DELETE FROM sessions WHERE expires_at < ?', [now]);
  await q(
    `INSERT INTO sessions (id, persona_id, claims_json, access_token, refresh_token, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      sid,
      String(claims.sub),
      JSON.stringify(claims),
      tokens.access_token || null,
      tokens.refresh_token || null,
      now + SESSION_TTL_MS,
      now,
    ]
  );
  return { sid, next: flow.next || '/', sub: String(claims.sub), issuer: iss };
}

// --------------------------------------------------------------- sessions --
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

/** Valid session for this request, or null. Expired rows are swept here. */
export async function getSession(req) {
  const sid = parseCookies(req)[SESSION_COOKIE];
  if (!sid || sid.length > 128) return null;
  const now = Date.now();
  await q('DELETE FROM sessions WHERE expires_at < ?', [now]);
  const row = await q1('SELECT * FROM sessions WHERE id = ?', [sid]);
  if (!row) return null;
  let claims = {};
  try { claims = JSON.parse(row.claims_json); } catch { /* keep {} */ }
  return { sid, personaId: row.persona_id, claims };
}

export async function destroySession(req) {
  const sid = parseCookies(req)[SESSION_COOKIE];
  if (sid) await q('DELETE FROM sessions WHERE id = ?', [sid]);
  return sid;
}

const cookieBase = (secure) =>
  `Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;

export function sessionCookie(sid, secure = ISSUER.startsWith('https:')) {
  return `${SESSION_COOKIE}=${sid}; ${cookieBase(secure)}; Max-Age=${SESSION_TTL_MS / 1000}`;
}

export function clearSessionCookie(secure = ISSUER.startsWith('https:')) {
  return `${SESSION_COOKIE}=; ${cookieBase(secure)}; Max-Age=0`;
}
