// Job board fetchers — free endpoints, no keys required.
// Sources link back to their sites (ToS): Remotive, Jobicy, Working Nomads,
// Arc and LinkedIn ask for a direct credit link; the UI renders each source
// badge as a link to satisfy it.
// LinkedIn has no official API — we use its public guest endpoints (list +
// jobPosting) with browser-like headers and pacing to stay under rate limits.

import https from 'node:https';
import http from 'node:http';

const UA = 'JobHuntLocalApp/1.0 (personal job tracking tool)';

// Approximate FX → USD (yearly figures are normalized to USD/year).
const FX = {
  USD: 1, EUR: 1.08, GBP: 1.27, CAD: 0.74, AUD: 0.66, CHF: 1.13,
  SEK: 0.095, NOK: 0.09, DKK: 0.14, PLN: 0.25, CZK: 0.043, INR: 0.012,
  SGD: 0.74, JPY: 0.0067, BRL: 0.18, AED: 0.27, ZAR: 0.055, MXN: 0.055,
  IDR: 0.0000625,
};

export function stripHtml(html) {
  if (!html) return '';
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&#x?[0-9a-f]+;/gi, (m) => {
      try {
        return String.fromCodePoint(m[1] === 'x' || m[1] === 'X' ? parseInt(m.slice(2, -1), 16) : parseInt(m.slice(1, -1), 10));
      } catch { return m; }
    })
    .replace(/&amp;/gi, '&')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Parse salary strings like "$70k - $90k", "€40,000–€55,000", "120000-150000 USD". */
function parseMoney(str) {
  if (!str) return null;
  const s = String(str);
  const sym = /€/.test(s) ? 'EUR' : /£/.test(s) ? 'GBP' : /\$/.test(s) ? 'USD' : null;
  const curGuess = (s.match(/\b(USD|EUR|GBP|CAD|AUD|CHF|SEK|NOK|DKK|PLN|CZK|INR|SGD|JPY|BRL|AED|ZAR|MXN)\b/i) || [])[1];
  const currency = (curGuess || sym || 'USD').toUpperCase();
  const nums = [];
  const re = /(\d{1,3}(?:[.,]\d{3})+|\d+(?:[.,]\d+)?)\s*(k|m)?/gi;
  let m;
  while ((m = re.exec(s)) && nums.length < 4) {
    let n = parseFloat(m[1].replace(/,/g, ''));
    if (isNaN(n)) continue;
    if ((m[2] || '').toLowerCase() === 'k') n *= 1000;
    else if ((m[2] || '').toLowerCase() === 'm') n *= 1_000_000;
    // yearly salary sanity: 10k..2M. monthly like "5,000" → likely monthly.
    nums.push(n);
  }
  if (!nums.length) return null;
  let [a, b] = nums.length >= 2 ? [nums[0], nums[1]] : [nums[0], nums[0]];
  if (a > b) [a, b] = [b, a];
  if (b < 10_000) { a *= 12; b *= 12; } // looks monthly → yearly
  if (b < 10_000 || b > 2_000_000) return null;
  const rate = FX[currency];
  if (!rate) return null;
  return { min: Math.round(a * rate), max: Math.round(b * rate) };
}

/** Normalize (min, max, currency, period) to USD/year. */
function normSalary(min, max, currency = 'USD', period = 'yearly') {
  const rate = FX[String(currency || 'USD').toUpperCase()];
  if (!rate) return null;
  let a = Number(min) || 0;
  let b = Number(max) || 0;
  if (!a && !b) return null;
  if (!a) a = b;
  if (!b) b = a;
  if (period === 'monthly' || period === 'month') { a *= 12; b *= 12; }
  if (period === 'hourly' || period === 'hour') { a *= 2080; b *= 2080; }
  a = Math.round(a * rate);
  b = Math.round(b * rate);
  if (b < 10_000 || b > 2_000_000) return null;
  if (a > b) [a, b] = [b, a];
  return { min: a, max: b };
}

const fmt = (n) =>
  n >= 1000 ? `$${Math.round(n / 1000)}k` : `$${n}`;

function salaryDisplay(sal) {
  if (!sal) return '';
  return sal.min && sal.min !== sal.max ? `${fmt(sal.min)}–${fmt(sal.max)}` : `${fmt(sal.max)}`;
}

async function fetchJson(url, timeoutMs = 25000) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (currentAbortSignal?.aborted) throw new Error('cancelled');
    try {
      const sig = currentAbortSignal
        ? AbortSignal.any([AbortSignal.timeout(timeoutMs), currentAbortSignal])
        : AbortSignal.timeout(timeoutMs);
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
        signal: sig,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      lastErr = e;
      if (currentAbortSignal?.aborted) throw new Error('cancelled');
      if (attempt === 0) await sleep(1500); // transient DNS/connection hiccup
    }
  }
  throw lastErr;
}

// --- HTML sources: browser-like headers, retries, pacing -------------------

const BROWSER_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchHtml(url, { timeoutMs = 20000, browserUa = false, retries = 1 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (currentAbortSignal?.aborted) throw new Error('cancelled');
    try {
      const sig = currentAbortSignal
        ? AbortSignal.any([AbortSignal.timeout(timeoutMs), currentAbortSignal])
        : AbortSignal.timeout(timeoutMs);
      const res = await fetch(url, {
        headers: {
          'User-Agent': browserUa ? BROWSER_UA : UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        signal: sig,
      });
      if (res.status === 429) {
        // Rate-limited (LinkedIn guest does this) — back off and retry once.
        lastErr = new Error('HTTP 429 (rate limited)');
        await sleep(4000);
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (!text.trim()) throw new Error('empty response');
      return text;
    } catch (e) {
      lastErr = e;
      if (currentAbortSignal?.aborted) throw new Error('cancelled');
      if (attempt < retries) await sleep(1500);
    }
  }
  throw lastErr;
}

/** Run `fn` over `items` with at most `limit` in flight; never rejects.
 *  `onStep(done, total)` fires after every item so callers can show progress. */
async function mapLimit(items, limit, fn, onStep) {
  const out = new Array(items.length);
  let next = 0;
  let done = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      if (currentAbortSignal?.aborted) throw new Error('cancelled');
      const i = next++;
      try {
        out[i] = await fn(items[i], i);
      } catch (e) {
        if (currentAbortSignal?.aborted) throw e;
        out[i] = undefined; // per-item failures are tolerated
      }
      if (onStep) onStep(++done, items.length);
    }
  });
  await Promise.all(workers);
  return out;
}

/** Report progress inside a source: opts.report({ phase, done, total }). */
function report(opts, info) {
  try {
    opts?.report?.(info);
  } catch {
    /* progress reporting must never break a fetch */
  }
}

/** mapLimit step reporter for a "details" pass of `total` jobs.
 *  Throttled: a source doing 2,000 detail fetches must not flood the stream
 *  (first and last step always get through). */
function detailStep(opts, total) {
  if (!opts?.report || !total) return undefined;
  let last = 0;
  return (done) => {
    const now = Date.now();
    if (done !== total && now - last < 250) return;
    last = now;
    report(opts, { phase: 'details', done, total });
  };
}

/** Inner HTML of the first <div> containing `marker` (depth-aware). */
function divAround(html, marker) {
  const at = html.indexOf(marker);
  if (at === -1) return '';
  const open = html.indexOf('>', at);
  if (open === -1) return '';
  const re = /<div\b|<\/div>/g;
  re.lastIndex = open + 1;
  let depth = 1;
  let m;
  while ((m = re.exec(html))) {
    depth += m[0] === '</div>' ? -1 : 1;
    if (depth === 0) return html.slice(open + 1, m.index);
  }
  return html.slice(open + 1, open + 8000);
}

/** Plain text from an HTML fragment (block tags become newlines). */
function tagText(html) {
  return stripHtml(String(html || '')).replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------- sources --

async function fetchRemotive() {
  const data = await fetchJson('https://remotive.com/api/remote-jobs?limit=200');
  const jobs = Array.isArray(data.jobs) ? data.jobs : [];
  return jobs
    .filter((j) => j && j.id && j.title && j.url)
    .map((j) => {
      const sal = parseMoney(j.salary);
      return {
        source: 'remotive',
        ext_id: String(j.id),
        title: String(j.title).trim(),
        company: j.company_name || 'Unknown',
        location: j.candidate_required_location || 'Remote',
        salary: salaryDisplay(sal) || (j.salary && !/not specified/i.test(j.salary) ? j.salary.trim() : ''),
        salaryMin: sal?.min ?? null,
        salaryMax: sal?.max ?? null,
        remoteKind: 'remote',
        url: j.url,
        tags: Array.isArray(j.tags) ? j.tags.slice(0, 8) : [],
        description: stripHtml(j.description),
        posted_at: j.publication_date ? Date.parse(j.publication_date) : null,
      };
    });
}

function parseTagList(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') {
    try {
      const parsed = JSON.parse(v.replace(/'/g, '"'));
      if (Array.isArray(parsed)) return parsed;
    } catch { /* python-style list, fall through */ }
    return v.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

async function fetchJobicy() {
  const data = await fetchJson('https://jobicy.com/api/v2/remote-jobs?count=100');
  const jobs = Array.isArray(data.jobs) ? data.jobs : [];
  return jobs
    .filter((j) => j && j.id && j.jobTitle && j.url)
    .map((j) => {
      const sal = normSalary(j.salaryMin, j.salaryMax, j.salaryCurrency, j.salaryPeriod);
      return {
        source: 'jobicy',
        ext_id: String(j.id),
        title: String(j.jobTitle).trim(),
        company: j.companyName || 'Unknown',
        location: j.jobGeo || 'Remote',
        salary: salaryDisplay(sal),
        salaryMin: sal?.min ?? null,
        salaryMax: sal?.max ?? null,
        remoteKind: 'remote',
        url: j.url,
        tags: parseTagList(j.jobIndustry).slice(0, 8),
        description: stripHtml(j.jobDescription || j.jobExcerpt || ''),
        posted_at: j.pubDate ? Date.parse(j.pubDate) : null,
      };
    });
}

async function fetchArbeitnow() {
  const data = await fetchJson('https://www.arbeitnow.com/api/job-board-api');
  const jobs = Array.isArray(data.data) ? data.data : [];
  return jobs
    .filter((j) => j && j.slug && j.title && j.url)
    .map((j) => ({
      source: 'arbeitnow',
      ext_id: String(j.slug),
      title: String(j.title).trim(),
      company: j.company_name || 'Unknown',
      location: j.location || 'Unspecified',
      salary: '',
      salaryMin: null,
      salaryMax: null,
      remoteKind: j.remote ? 'remote' : 'onsite',
      url: j.url,
      tags: (Array.isArray(j.tags) ? j.tags : []).slice(0, 8),
      description: stripHtml(decodeEntitiesOnce(j.description || '')),
      posted_at: j.created_at ? Number(j.created_at) * 1000 : null,
    }));
}

// Arbeitnow double-encodes its HTML (&lt;p&gt;) — decode once before stripping.
function decodeEntitiesOnce(s) {
  return s
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/gi, '&');
}

async function fetchHnHiring() {
  // 1) Find the latest "Ask HN: Who is hiring?" thread.
  const res = await fetchJson(
    'https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&hitsPerPage=10'
  );
  const thread = (res.hits || []).find((h) => /^Ask HN: Who is hiring/i.test(h.title || ''));
  if (!thread) throw new Error('No hiring thread found');

  // 2) Top-level comments = job posts (replies have a different parent_id).
  const cRes = await fetchJson(
    `https://hn.algolia.com/api/v1/search_by_date?tags=comment,story_${thread.objectID}&hitsPerPage=1000`
  );
  const jobs = [];
  const threadId = Number(thread.objectID);
  for (const c of cRes.hits || []) {
    if (Number(c.parent_id) !== threadId) continue; // skip replies
    const raw = c.comment_text || '';
    if (raw.length < 60) continue;
    const text = stripHtml(raw);
    const header = stripHtml(raw.split(/<p>/i)[0]);
    const parts = header.split('|').map((p) => p.trim()).filter(Boolean);

    const company = parts[0] || 'Unknown';
    const title = (parts[1] || parts[0] || 'Job').slice(0, 140);
    const location = parts.find((p) => /remote|onsite|on-site|hybrid|,\s*[A-Z]/i.test(p)) || parts[2] || 'Unspecified';
    const headerUpper = header.toUpperCase();
    const remoteKind = /ONSITE|ON-SITE|ON SITE/.test(headerUpper)
      ? 'onsite'
      : /\bREMOTE\b/.test(headerUpper)
        ? 'remote'
        : 'unknown';
    const sal = parseMoney(header);

    jobs.push({
      source: 'hn',
      ext_id: String(c.objectID),
      title,
      company,
      location: location.slice(0, 90),
      salary: salaryDisplay(sal),
      salaryMin: sal?.min ?? null,
      salaryMax: sal?.max ?? null,
      remoteKind,
      url: `https://news.ycombinator.com/item?id=${c.objectID}`,
      tags: ['hn', 'whoishiring'],
      description: text.slice(0, 6000),
      posted_at: c.created_at_i ? c.created_at_i * 1000 : null,
    });
  }
  return jobs;
}

// --- Working Nomads: public JSON API, remote-only board --------------------

// Descriptions mention pay ranges in prose — only trust an explicit "$X – $Y".
const SAL_RANGE = /\$\s?\d{1,3}(?:[.,]\d{3})*\s*k?\s*(?:-|–|to)\s*\$?\s?\d{1,3}(?:[.,]\d{3})*\s*k?/i;

// Working Nomads is intermittently unreachable via Node's built-in fetch
// (undici): it resolves a NAT64 IPv6 address that ENETUNREACHes and the IPv4
// attempt ETIMEDOUTs, while the legacy https module connects reliably. So we
// fetch this source over https with an IPv4-forced agent and a few retries.
function fetchWorkingNomadsJson(url, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(
      url,
      {
        family: 4,
        headers: { 'User-Agent': UA, Accept: 'application/json' },
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          const next = new URL(res.headers.location, url).href;
          res.resume();
          fetchWorkingNomadsJson(next, timeoutMs).then(resolve, reject);
          return;
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`HTTP ${res.statusCode}`));
          res.resume();
          return;
        }
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch {
            reject(new Error('Invalid JSON'));
          }
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('request timed out'));
    });
  });
}

async function fetchWorkingNomads() {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const data = await fetchWorkingNomadsJson('https://www.workingnomads.com/api/exposed_jobs/');
      const jobs = Array.isArray(data) ? data : [];
      return jobs
        .filter((j) => j && j.url && j.title)
        .map((j) => {
          const sal = parseMoney((String(j.description || '').match(SAL_RANGE) || [])[0] || '');
          const path = String(j.url).split('?')[0].split('/').filter(Boolean);
          return {
            source: 'workingnomads',
            ext_id: path[path.length - 1] || String(j.title),
            title: String(j.title).trim(),
            company: j.company_name || 'Unknown',
            location: j.location || 'Remote',
            salary: salaryDisplay(sal),
            salaryMin: sal?.min ?? null,
            salaryMax: sal?.max ?? null,
            remoteKind: 'remote',
            url: j.url,
            tags: parseTagList(j.tags).slice(0, 8),
            description: stripHtml(j.description),
            posted_at: j.pub_date ? Date.parse(j.pub_date) : null,
          };
        });
    } catch (e) {
      lastErr = e;
      if (attempt < 2) await sleep(1500);
    }
  }
  throw lastErr;
}

// --- Arc: Next.js page — jobs live in its embedded __NEXT_DATA__ -----------
// The list has no company/description, so unseen jobs get their detail page
// fetched too (also __NEXT_DATA__); jobs already stored are skipped.

async function fetchArc(opts) {
  const html = await fetchHtml('https://arc.dev/remote-jobs');
  const listData = html.match(/<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/);
  if (!listData) throw new Error('arc.dev: page layout changed (__NEXT_DATA__ missing)');
  let arcJobs;
  try {
    arcJobs = JSON.parse(listData[1])?.props?.pageProps?.arcJobs;
  } catch {
    throw new Error('arc.dev: unreadable __NEXT_DATA__');
  }
  if (!Array.isArray(arcJobs)) throw new Error('arc.dev: no arcJobs in page');

  const jobs = arcJobs
    .filter((j) => j && j.title && j.urlString && j.randomKey)
    .map((j) => {
      const sal = j.minAnnualSalary || j.maxAnnualSalary
        ? normSalary(j.minAnnualSalary, j.maxAnnualSalary, 'USD', 'yearly')
        : j.minHourlyRate || j.maxHourlyRate
          ? normSalary(j.minHourlyRate, j.maxHourlyRate, 'USD', 'hourly')
          : null;
      return {
        source: 'arc',
        ext_id: `${j.urlString}-${j.randomKey}`,
        title: String(j.title).trim(),
        company: '',
        location: 'Remote',
        salary: salaryDisplay(sal),
        salaryMin: sal?.min ?? null,
        salaryMax: sal?.max ?? null,
        remoteKind: 'remote',
        url: `https://arc.dev/remote-jobs/details/${j.urlString}-${j.randomKey}`,
        tags: (j.categories || []).map((c) => c?.name).filter(Boolean).slice(0, 8),
        description: '',
        posted_at: j.postedAt ? j.postedAt * 1000 : null,
      };
    });

  // Detail pass: markdown description, company, precise location.
  const pending = jobs.filter((j) => !opts?.known?.has(`arc:${j.ext_id}`));
  report(opts, { phase: 'details', done: 0, total: pending.length });
  await mapLimit(pending, 4, async (j) => {
    const dhtml = await fetchHtml(j.url, { retries: 0 });
    const m = dhtml.match(/<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/);
    const job = m && JSON.parse(m[1])?.props?.pageProps?.job;
    if (job?.description) {
      j.description = String(job.description)
        .replace(/^#{1,6}\s+/gm, '')
        .replace(/^\s*[-*+]\s+/gm, '- ')
        .replace(/\*\*/g, '')
        .trim();
    }
    const co = dhtml.match(/class="company-name"[^>]*>([^<]*)</);
    if (co && co[1].trim()) j.company = co[1].trim();
    const loc = dhtml.match(
      /<span class="title">Location<\/span><\/h3><div class="value"><div><span>([^<]+)<\/span>/
    );
    if (loc && loc[1].trim()) {
      j.location = loc[1].trim();
      j.remoteKind = /remote|anywhere|worldwide/i.test(j.location) ? 'remote' : 'onsite';
    }
  }, detailStep(opts, pending.length));
  return jobs;
}

// --- LinkedIn: public guest endpoints (no login), paced to avoid 429s ------
// Official API is gone; these guest JSON-ish HTML endpoints are the only
// key-free way in. Lists are 10/page; details carry the description.

const LI_GUEST = 'https://www.linkedin.com/jobs-guest/jobs/api';
// Local markets the candidate is open to (incl. onsite) — remote is already
// covered by the dedicated remote boards above. The persona's country comes
// from Settings; the fallback keeps a personal instance with no country set
// on the deployment's original markets.
const LI_LOCATIONS_FALLBACK = ['Indonesia', 'Saudi Arabia'];
const LI_PAGES = [0, 10];

function parseLinkedInCards(html) {
  const cards = [];
  for (const chunk of html.split(/(?=data-entity-urn="urn:li:jobPosting:)/g).slice(1)) {
    const id = chunk.match(/^data-entity-urn="urn:li:jobPosting:(\d+)"/)?.[1];
    if (!id) continue;
    cards.push({
      ext_id: id,
      title: tagText(chunk.match(/class="base-search-card__title[^"]*"[^>]*>([\s\S]*?)<\/h3>/)?.[1]),
      company: tagText(chunk.match(/class="base-search-card__subtitle[^"]*"[^>]*>([\s\S]*?)<\/h4>/)?.[1]),
      location: tagText(
        chunk.match(/class="job-search-card__location[^"]*"[^>]*>([\s\S]*?)<\/(?:span|div)>/)?.[1]
      ),
      posted_at: Date.parse(chunk.match(/<time[^>]*\bdatetime="([^"]+)"/)?.[1] || '') || null,
    });
  }
  return cards;
}

function parseLinkedInDetail(html) {
  const desc = divAround(html, 'class="description__text');
  return {
    company: tagText(html.match(/class="topcard__org-name[^"]*"[^>]*>([\s\S]*?)<\/(?:div|span|a)>/)?.[1]),
    // The location is the bullet flavor span — plain "topcard__flavor" wraps the company.
    location: tagText(
      html.match(/class="[^"]*topcard__flavor--bullet[^"]*"[^>]*>([\s\S]*?)<\/span>/)?.[1]
    ),
    description: stripHtml(desc).trim(),
  };
}

async function fetchLinkedin(opts) {
  const keywords = opts?.searchTerms || 'software engineer';
  const locations = Array.isArray(opts?.locations) && opts.locations.length
    ? opts.locations.slice(0, 5)
    : LI_LOCATIONS_FALLBACK;
  const byId = new Map();
  let okPages = 0;
  const listTotal = locations.length * LI_PAGES.length;
  let listDone = 0;
  report(opts, { phase: 'listing', done: 0, total: listTotal });
  for (const location of locations) {
    for (const start of LI_PAGES) {
      if (currentAbortSignal?.aborted) throw new Error('cancelled');
      const url =
        `${LI_GUEST}/seeMoreJobPostings/search?keywords=${encodeURIComponent(keywords)}` +
        `&location=${encodeURIComponent(location)}&start=${start}`;
      try {
        for (const c of parseLinkedInCards(await fetchHtml(url, { browserUa: true }))) {
          if (!byId.has(c.ext_id)) byId.set(c.ext_id, c);
        }
        okPages++;
      } catch {
        /* rate-limited page — skip, the others still count */
      }
      report(opts, { phase: 'listing', done: ++listDone, total: listTotal });
      await sleep(1300); // LinkedIn throttles rapid guest calls
    }
  }
  if (!okPages) throw new Error('LinkedIn: all list requests failed (rate limited?)');

  const liRemoteKind = (location) =>
    /hybrid/i.test(location) ? 'unknown' : /remote/i.test(location) ? 'remote' : location ? 'onsite' : 'unknown';

  const jobs = [...byId.values()].map((c) => ({
    source: 'linkedin',
    ext_id: c.ext_id,
    title: c.title || 'LinkedIn job',
    company: c.company || 'Unknown',
    location: c.location || 'Unspecified',
    salary: '',
    salaryMin: null,
    salaryMax: null,
    remoteKind: liRemoteKind(c.location),
    url: `https://www.linkedin.com/jobs/view/${c.ext_id}`,
    tags: ['linkedin'],
    description: '',
    posted_at: c.posted_at,
  }));

  // Detail pass for jobs not stored yet; pacing + abort-on-persistent-429s.
  const pending = jobs.filter((j) => !opts?.known?.has(`linkedin:${j.ext_id}`));
  let limited = 0;
  report(opts, { phase: 'details', done: 0, total: pending.length });
  await mapLimit(pending, 2, async (j) => {
    if (limited >= 3) return; // rate-limited hard — keep the rest list-only
    await sleep(900);
    let html;
    try {
      html = await fetchHtml(`${LI_GUEST}/jobPosting/${j.ext_id}`, { browserUa: true });
    } catch (e) {
      if (/429/.test(String(e?.message || e))) limited++;
      return;
    }
    const d = parseLinkedInDetail(html);
    if (d.description) j.description = d.description;
    if (!j.company || j.company === 'Unknown') j.company = d.company || j.company;
    if (d.location) {
      j.location = d.location;
      j.remoteKind = liRemoteKind(d.location);
    }
  }, detailStep(opts, pending.length));
  return jobs;
}

// --- LinkedIn posts: "we're hiring" posts from people's feeds ---------------
// Not a standard board, but recruiters and founders post roles on their feed
// before they ever hit a job board. LinkedIn gives no post API (its own search
// needs a login), so discovery goes through Google News RSS — it indexes
// linkedin.com/posts and stamps a real publish date. Every wrapped link is
// unwrapped with Google's batchexecute endpoint, then the post page itself is
// read: its JSON-LD carries headline, full articleBody, author and
// datePublished. Only posts younger than LI_POST_MAX_AGE_MS are fetched.

const LI_POST_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000; // 3 days — recent only
const LI_POST_CAP = 15; // posts resolved + read per update

/** Master-CV target roles → a Google News query for hiring posts in them. */
function linkedinPostsQuery(searchTerms) {
  const kws = String(searchTerms || '')
    .split(/[·|,\n]+/)
    .map((s) => s.replace(/["“”'’]/g, '').replace(/\s+/g, ' ').trim())
    .filter((s) => s.length >= 3 && s.length <= 60)
    .slice(0, 5);
  const roles = kws.map((k) => `"${k}"`).join(' OR ');
  return `site:linkedin.com/posts hiring${roles ? ` (${roles})` : ''} when:3d`;
}

/** Google News RSS → [{ gn, title, date }] (date = ms epoch, may be null). */
function parseGoogleNewsRss(xml) {
  const out = [];
  for (const m of String(xml || '').matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const item = m[1];
    const gn = item.match(/<link>([\s\S]*?)<\/link>/)?.[1]?.trim();
    if (!gn) continue;
    const title = stripHtml(item.match(/<title>([\s\S]*?)<\/title>/)?.[1] || '');
    const date = Date.parse(item.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1] || '') || null;
    out.push({ gn, title, date });
  }
  return out;
}

/** POST helper with the same pacing/abort handling as fetchHtml. */
async function postForm(url, body, { timeoutMs = 25000, retries = 1 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (currentAbortSignal?.aborted) throw new Error('cancelled');
    try {
      const sig = currentAbortSignal
        ? AbortSignal.any([AbortSignal.timeout(timeoutMs), currentAbortSignal])
        : AbortSignal.timeout(timeoutMs);
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'User-Agent': BROWSER_UA,
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          Referer: 'https://news.google.com/',
          Accept: '*/*',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        body,
        signal: sig,
      });
      if (res.status === 429) {
        lastErr = new Error('HTTP 429 (rate limited)');
        await sleep(4000);
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (!text.trim()) throw new Error('empty response');
      return text;
    } catch (e) {
      lastErr = e;
      if (currentAbortSignal?.aborted) throw new Error('cancelled');
      if (attempt < retries) await sleep(1500);
    }
  }
  throw lastErr;
}

/** Unwrap a news.google.com/rss/articles/… link to the real target URL. */
async function resolveGoogleNewsUrl(gnUrl) {
  const html = await fetchHtml(gnUrl, { browserUa: true, retries: 1, timeoutMs: 25000 });
  const id = html.match(/data-n-a-id="([^"]+)"/)?.[1];
  const sg = html.match(/data-n-a-sg="([^"]+)"/)?.[1];
  const ts = html.match(/data-n-a-ts="([^"]+)"/)?.[1];
  if (!id || !sg || !ts) throw new Error('google news: link signature missing');
  const payload = JSON.stringify([
    'garturlreq',
    [
      ['X', 'X', ['F'], null, null, 1, 1, 'US:en', null, 1, null, null, null, null, null, 0, 1],
      'X', 'X', 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0,
    ],
    id,
    Number(ts),
    sg,
  ]);
  const freq = JSON.stringify([[['Fbv4je', payload, null, 'generic']]]);
  const out = await postForm(
    'https://news.google.com/_/DotsSplashUi/data/batchexecute?rpcids=Fbv4je',
    new URLSearchParams({ 'f.req': freq })
  );
  const at = out.indexOf('garturlres');
  const url = at === -1 ? null : (out.slice(at, at + 2000).match(/https?:\/\/[^\\"']+/) || [])[0];
  if (!url) throw new Error('google news: link could not be resolved');
  return url.replace(/\\\//g, '/');
}

const lim = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

/** LinkedIn post id from its URL: …/posts/<slug>-activity-<id>-<code>. */
function linkedinActivityId(url) {
  const u = String(url || '');
  return u.match(/activity-(\d+)/)?.[1] || u.split('/').filter(Boolean).pop() || u;
}

/** Location spelled out in the post ("📍 Jakarta" / "Location: Singapore"). */
function postLocation(text) {
  const t = String(text || '');
  const m =
    t.match(/📍\s*([^\n]{2,60})/) ||
    t.match(/\b(?:location|based in|work(?:ing)?\s+location)\s*[:\-–]\s*([^\n]{2,60})/i);
  if (!m) return '';
  const v = m[1]
    .split(/\s*[|·•]\s*/)[0]
    .replace(/[*_`]+/g, '')
    .replace(/^[\s:.,-]+|[\s.,]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!v || v.length > 60) return '';
  if (/\b(apply|link|click|here|hiring|role|position|opportunity|join|team|years?|salary|share|comment)\b/i.test(v)) {
    return ''; // the pin was decorating a sentence, not a place
  }
  return v;
}

function postRemoteKind(text, location) {
  if (/\bremote\b/i.test(location)) return 'remote';
  if (
    /\b(100%\s*remote|fully\s*remote|remote[-\s]first|work(?:ing)?\s+from\s+anywhere|anywhere\s+in\s+(?:the\s+)?(?:world|globe)|worldwide)\b/i.test(
      text
    )
  ) {
    return 'remote';
  }
  if (/\b(on-?site|in-?office)\b/i.test(text)) return 'onsite';
  return 'unknown';
}

/** Pay range only when the post states one ("$80–90K", "salary: $120k"). */
function postSalary(text) {
  const t = String(text || '');
  const range = (t.match(SAL_RANGE) || [])[0];
  if (range) return parseMoney(range);
  const m = t.match(
    /\b(?:salary|comp(?:ensation)?|base(?:\s+salary)?|package|ctc|stipend|pay)\b[^$]{0,40}\$\s?\d[\d,.]*\s*k?/i
  );
  return m ? parseMoney(m[0].slice(m[0].indexOf('$'))) : null;
}

/** Author/company as LinkedIn shows them: og:title is "Author | Org | likes…". */
function postActor(ogTitle, author) {
  const parts = String(ogTitle || '')
    .split('|')
    .map((s) => stripHtml(s).trim())
    .filter((s) => s && !/^linkedin$/i.test(s) && !/\b\d[\d,.]*\s*(likes|comments)\b/i.test(s));
  const name = lim(author || parts[0] || '', 80);
  const org = parts[0] === name ? parts[1] : '';
  return { author: name, company: lim(org || name, 80) };
}

/** Read one LinkedIn post page → a job record (null when too old/empty). */
async function readLinkedInPost(item) {
  const html = await fetchHtml(item.url, { browserUa: true, retries: 1, timeoutMs: 25000 });
  let ld = null;
  for (const m of html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    try {
      const j = JSON.parse(m[1]);
      if (j && j['@type'] === 'SocialMediaPosting') {
        ld = j;
        break;
      }
    } catch {
      /* not JSON-LD we care about */
    }
  }
  const posted = Date.parse(ld?.datePublished || '') || item.date || 0;
  if (!posted || Date.now() - posted > LI_POST_MAX_AGE_MS) return null; // recent only

  const ogTitle = stripHtml(html.match(/property="og:title" content="([^"]*)"/)?.[1] || '');
  const ogDesc = stripHtml(html.match(/property="og:description" content="([\s\S]*?)"\s*\/?>/)?.[1] || '');
  const body = String(ld?.articleBody || ogDesc || '').replace(/\r\n/g, '\n').trim().slice(0, 6000);
  if (!body) return null;

  const { author, company } = postActor(ogTitle, ld?.author?.name);
  const headline = lim(ld?.headline || '', 160);
  // A hashtag-only headline ("#hiring #tech") tells the user nothing — the
  // feed's own title (the post's first line) is the better card title.
  const feedTitle = lim((item.title || '').replace(/\s*[-–|]\s*LinkedIn$/i, ''), 160);
  const title =
    (headline && !/^(?:#\w+\s*)+$/.test(headline) ? headline : '') ||
    feedTitle ||
    lim(ogTitle, 160) ||
    'LinkedIn post';
  const location = postLocation(body);
  const sal = postSalary(body);
  const tags = [
    'linkedin',
    ...new Set(
      [...body.matchAll(/#([\w-]{2,30})/g)].map((m) => m[1].toLowerCase().replace(/-/g, ' '))
    ),
  ].slice(0, 8);

  return {
    source: 'linkedinpost',
    ext_id: linkedinActivityId(item.url),
    title,
    company: company || author || 'Unknown',
    location,
    salary: salaryDisplay(sal),
    salaryMin: sal?.min ?? null,
    salaryMax: sal?.max ?? null,
    remoteKind: postRemoteKind(body, location),
    url: item.url,
    tags,
    description: body,
    posted_at: posted,
  };
}

export async function fetchLinkedinPosts(opts) {
  report(opts, { phase: 'listing', done: 0, total: 0 });

  // 1) Discover: dated results from Google News RSS, fresh posts only.
  const seen = new Set();
  const fresh = [];
  const take = (xml) => {
    for (const it of parseGoogleNewsRss(xml)) {
      if (!it.date || Date.now() - it.date > LI_POST_MAX_AGE_MS) continue; // recent only
      if (seen.has(it.gn)) continue;
      seen.add(it.gn);
      fresh.push(it);
    }
  };
  const search = async (query) => {
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-US&gl=US&ceid=US:en`;
    take(await fetchHtml(url, { browserUa: true, retries: 1, timeoutMs: 25000 }));
  };
  await search(linkedinPostsQuery(opts?.searchTerms));
  if (fresh.length < LI_POST_CAP) {
    // Role-specific hits ran short — top up with the broad hiring feed.
    try {
      await search('site:linkedin.com/posts hiring when:3d');
    } catch {
      /* the first query already produced candidates */
    }
  }
  if (!fresh.length) throw new Error('LinkedIn posts: nothing posted in the last 3 days');
  const candidates = fresh.slice(0, LI_POST_CAP);

  // 2) Unwrap each Google News link to the real LinkedIn post URL (paced).
  const resolved = [];
  report(opts, { phase: 'listing', done: 0, total: candidates.length });
  for (let i = 0; i < candidates.length; i++) {
    if (currentAbortSignal?.aborted) throw new Error('cancelled');
    const c = candidates[i];
    try {
      const url = await resolveGoogleNewsUrl(c.gn);
      if (/linkedin\.com\/posts\//.test(url)) resolved.push({ ...c, url });
    } catch {
      /* rate limited or moved on — the other candidates still count */
    }
    report(opts, { phase: 'listing', done: i + 1, total: candidates.length });
    await sleep(1500); // Google rate-limits unwrapping faster than this
  }
  if (!resolved.length) throw new Error('LinkedIn posts: links could not be resolved (rate limited?)');

  // 3) Read the post pages that aren't stored yet.
  const pending = resolved.filter((r) => !opts?.known?.has(`linkedinpost:${linkedinActivityId(r.url)}`));
  const jobs = [];
  report(opts, { phase: 'details', done: 0, total: pending.length });
  for (let i = 0; i < pending.length; i++) {
    if (currentAbortSignal?.aborted) throw new Error('cancelled');
    try {
      const job = await readLinkedInPost(pending[i]);
      if (job) jobs.push(job);
    } catch {
      /* LinkedIn throttled this one — next update retries it */
    }
    report(opts, { phase: 'details', done: i + 1, total: pending.length });
    await sleep(900);
  }
  return jobs;
}

// --- Satriocs (KerjaBoard): paginated job board, detail pages carry JSON-LD ---
async function fetchSatriocs(opts) {
  const base = 'https://apply.satriocs.com';
  const ids = [];
  const titleById = new Map();
  let page = 1;
  let totalPages = 1;
  report(opts, { phase: 'listing', done: 0, total: 1 });
  while (page <= totalPages && page <= 200) {
    if (currentAbortSignal?.aborted) throw new Error('cancelled');
    const url = page === 1 ? `${base}/` : `${base}/?page=${page}`;
    const html = await fetchHtml(url, { browserUa: true, retries: 1 });
    const pageIds = new Set();
    for (const m of html.matchAll(/\/jobs\/(\d+)/g)) pageIds.add(m[1]);
    for (const m of html.matchAll(/<h2 class="job-title"><a href="\/jobs\/(\d+)">([\s\S]*?)<\/a><\/h2>/g)) {
      const id = m[1];
      const title = tagText(m[2]);
      if (title && !titleById.has(id)) titleById.set(id, title);
    }
    for (const id of pageIds) if (!ids.includes(id)) ids.push(id);
    const tm = html.match(/Page\s+\d+\s+of\s+(\d+)/);
    if (tm) totalPages = Math.max(totalPages, Number(tm[1]));
    report(opts, { phase: 'listing', done: page, total: totalPages });
    if (pageIds.size === 0) break;
    page++;
    if (page <= totalPages) await sleep(250);
  }
  if (!ids.length) throw new Error('Satriocs: no jobs found');

  const jobs = ids.map((id) => ({
    source: 'satriocs',
    ext_id: id,
    title: titleById.get(id) || `Job ${id}`,
    company: '',
    location: '',
    salary: '',
    salaryMin: null,
    salaryMax: null,
    remoteKind: 'unknown',
    url: `${base}/jobs/${id}`,
    tags: [],
    description: '',
    posted_at: null,
  }));

  const pending = jobs.filter((j) => !opts?.known?.has(`satriocs:${j.ext_id}`));
  report(opts, { phase: 'details', done: 0, total: pending.length });
  await mapLimit(pending, 4, async (j) => {
    const html = await fetchHtml(j.url, { browserUa: true, retries: 1 });
    const scripts = [...html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)];
    let jp = null;
    for (const s of scripts) {
      try {
        const parsed = JSON.parse(s[1]);
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        const found = arr.find((x) => x && x['@type'] === 'JobPosting');
        if (found) { jp = found; break; }
      } catch {}
    }
    if (jp) {
      if (jp.title) j.title = String(jp.title).trim();
      if (jp.hiringOrganization?.name) j.company = String(jp.hiringOrganization.name).trim();
      if (jp.description) j.description = stripHtml(String(jp.description));
      if (jp.datePosted) {
        const t = Date.parse(jp.datePosted);
        if (Number.isFinite(t)) j.posted_at = t;
      }
      if (jp.baseSalary?.value) {
        const v = jp.baseSalary.value;
        const min = v.minValue ?? v.value ?? null;
        const max = v.maxValue ?? v.value ?? null;
        const cur = jp.baseSalary.currency || 'USD';
        const unit = String(v.unitText || '').toLowerCase();
        const period = unit.includes('hour') ? 'hourly' : unit.includes('month') ? 'monthly' : 'yearly';
        const sal = normSalary(min, max, cur, period);
        j.salary = salaryDisplay(sal);
        j.salaryMin = sal?.min ?? null;
        j.salaryMax = sal?.max ?? null;
      }
      if (jp.employmentType) j.tags = [String(jp.employmentType).toLowerCase()];
      if (jp.jobLocationType === 'TELECOMMUTE') {
        j.remoteKind = 'remote';
        if (!j.location) j.location = 'Remote';
      }
    }
    const locMatch = html.match(/📍<\/span>([^<]+)/);
    if (locMatch) {
      const loc = tagText(locMatch[1]);
      if (loc) {
        j.location = loc;
        if (/remote/i.test(loc)) j.remoteKind = 'remote';
        else if (/hybrid/i.test(loc)) j.remoteKind = 'unknown';
        else if (/on-?site/i.test(loc)) j.remoteKind = 'onsite';
      }
    }
    if (!j.company) j.company = 'Unknown';
    if (!j.location) j.location = 'Unspecified';
  }, detailStep(opts, pending.length));

  return jobs;
}

// --- Dealls (Sejutacita): Indonesian job portal, paginated REST API -----------
// List endpoint returns basic job cards; detail endpoint (by slug) carries the
// description, responsibilities, requirements, location and salary range.

const DEALLS_API = 'https://api.sejutacita.id';

async function fetchDeallsListPage(page, limit = 55) {
  const url =
    `${DEALLS_API}/v1/explore-job/job?limit=${limit}&page=${page}` +
    `&published=true&status=active`;
  const data = await fetchJson(url);
  const d = data?.data;
  if (!d || !Array.isArray(d.docs)) throw new Error('Dealls: unexpected list response');
  return d;
}

function deallsLocation(j, detail) {
  const r = detail || {};
  if (r.location) {
    const city = r.location.city?.name;
    const country = r.location.country?.name;
    const s = [city, country].filter(Boolean).join(', ');
    if (s) return s;
  }
  if (j.city?.name || j.country?.name) {
    const s = [j.city?.name, j.country?.name].filter(Boolean).join(', ');
    if (s) return s;
  }
  if ((r.workplaceType || j.workplaceType) === 'remote') return 'Remote';
  if (r.company?.location) {
    const c = r.company.location;
    const s = [c.city?.name, c.country?.name].filter(Boolean).join(', ');
    if (s) return s;
  }
  return 'Unspecified';
}

function deallsRemoteKind(j, detail) {
  const wt = (detail?.workplaceType || j.workplaceType || '').toLowerCase();
  if (wt === 'remote') return 'remote';
  if (wt === 'hybrid') return 'unknown';
  if (wt === 'onsite' || wt === 'on-site' || wt === 'onsite') return 'onsite';
  return 'unknown';
}

function deallsSalary(j, detail) {
  const r = detail || {};
  const sr = r.salaryRange || j.salaryRange;
  const start = sr?.start ?? null;
  const end = sr?.end ?? null;
  const sal = (start || end)
    ? normSalary(start, end, 'IDR', 'monthly')
    : null;
  let display = salaryDisplay(sal);
  if (!display && (start || end)) {
    const fmtIdr = (n) => `Rp${Number(n).toLocaleString('id-ID')}`;
    if (start && end && start !== end) display = `${fmtIdr(start)} – ${fmtIdr(end)}/mo`;
    else display = `${fmtIdr(start || end)}/mo`;
  }
  return { salary: display, salaryMin: sal?.min ?? null, salaryMax: sal?.max ?? null };
}

async function fetchDealls(opts) {
  // 1) Collect every job card across all list pages.
  const first = await fetchDeallsListPage(1);
  // Cap to the first 5 pages so a full update stays fast and the
  // "Update vacancies" button doesn't hang for ~20 minutes on 2,000+
  // detail fetches. The newest jobs always come first.
  const totalPages = Math.min(5, Math.max(1, Number(first.totalPages) || 1));
  const allDocs = [...(first.docs || [])];
  report(opts, { phase: 'listing', done: 1, total: totalPages });
  for (let p = 2; p <= totalPages; p++) {
    if (currentAbortSignal?.aborted) throw new Error('cancelled');
    const d = await fetchDeallsListPage(p);
    if (Array.isArray(d.docs)) allDocs.push(...d.docs);
    report(opts, { phase: 'listing', done: p, total: totalPages });
    if (p < totalPages) await sleep(150);
  }
  if (!allDocs.length) throw new Error('Dealls: no jobs found');

  // De-dupe by id.
  const seen = new Set();
  const docs = [];
  for (const d of allDocs) {
    if (!d || !d.id || !d.role || !d.slug) continue;
    if (seen.has(d.id)) continue;
    seen.add(d.id);
    docs.push(d);
  }

  const jobs = docs.map((j) => {
    const company = j.company || {};
    const { salary, salaryMin, salaryMax } = deallsSalary(j, null);
    const tags = Array.isArray(j.skills)
      ? j.skills.map((s) => s?.name).filter(Boolean).slice(0, 8)
      : [];
    const companySlug = company.slug || '';
    const url = companySlug
      ? `https://dealls.com/loker/${j.slug}~${companySlug}`
      : `https://dealls.com/loker/${j.slug}`;
    return {
      source: 'dealls',
      ext_id: String(j.id),
      title: String(j.role).trim(),
      company: company.name || 'Unknown',
      location: deallsLocation(j, null),
      salary,
      salaryMin,
      salaryMax,
      remoteKind: deallsRemoteKind(j, null),
      url,
      tags,
      description: '',
      posted_at: j.publishedAt ? Date.parse(j.publishedAt) : null,
      _slug: j.slug,
    };
  });

  // 2) Detail pass for jobs not already stored.
  const pending = jobs.filter((j) => !opts?.known?.has(`dealls:${j.ext_id}`));
  report(opts, { phase: 'details', done: 0, total: pending.length });
  await mapLimit(pending, 8, async (j) => {
    const slug = j._slug;
    if (!slug) return;
    const res = await fetchJson(`${DEALLS_API}/v1/job-portal/job/slug/${slug}`);
    const r = res?.data?.result;
    if (!r) return;
    if (r.role) j.title = String(r.role).trim();
    if (r.company?.name) j.company = String(r.company.name).trim();
    const loc = deallsLocation(j, r);
    if (loc && loc !== 'Unspecified') j.location = loc;
    j.remoteKind = deallsRemoteKind(j, r);
    const { salary, salaryMin, salaryMax } = deallsSalary(j, r);
    if (salary) j.salary = salary;
    if (salaryMin !== null) j.salaryMin = salaryMin;
    if (salaryMax !== null) j.salaryMax = salaryMax;
    const parts = [r.description, r.responsibilities, r.requirements]
      .filter(Boolean)
      .map((h) => stripHtml(String(h)));
    const desc = parts.join('\n\n').trim();
    if (desc) j.description = desc;
    if (r.publishedAt) {
      const t = Date.parse(r.publishedAt);
      if (Number.isFinite(t)) j.posted_at = t;
    }
    const cs = r.company?.slug;
    if (cs) j.url = `https://dealls.com/loker/${r.slug || slug}~${cs}`;
  }, detailStep(opts, pending.length));

  // Clean up helper field.
  for (const j of jobs) delete j._slug;
  return jobs;
}


export async function fetchDxc(opts) {
  const ORG = '2492';
  const limit = 100;
  let offset = 1;
  const jobs = [];
  let total = 0;
  while (true) {
    if (currentAbortSignal?.aborted) throw new Error('cancelled');
    const params = new URLSearchParams({ Organization: ORG, Limit: String(limit), offset: String(offset), Language: 'en' });
    const data = await fetchJson(`https://jobsapi-internal.m-cloud.io/api/job?${params}`);
    const batch = Array.isArray(data?.queryResult) ? data.queryResult : [];
    total = Number(data?.totalHits) || total;
    for (const j of batch) {
      if (!j || !j.id || !j.title) continue;
      const locParts = [j.primary_city, j.primary_state, j.primary_country].filter(Boolean);
      const location = locParts.join(', ') || 'Unspecified';
      const remoteKind = /remote/i.test(String(j.employment_type || j.location_type || '')) ? 'remote' : 'unknown';
      const tags = [j.primary_category, j.sub_category, j.function, j.industry]
        .filter(Boolean)
        .map(String)
        .slice(0, 8);
      jobs.push({
        source: 'dxc',
        ext_id: String(j.id),
        title: String(j.title).trim(),
        company: j.company_name || 'DXC Technology',
        location,
        salary: '',
        salaryMin: null,
        salaryMax: null,
        remoteKind,
        url: j.url || `https://careers.dxc.com/job/${j.id}`,
        tags,
        description: stripHtml(j.description || ''),
        posted_at: j.open_date ? Date.parse(j.open_date) : null,
      });
    }
    offset += batch.length || limit;
    if (opts?.report) opts.report({ phase: 'listing', done: jobs.length, total: total || jobs.length });
    if (!batch.length || jobs.length >= total || jobs.length >= 500) break;
  }
  return jobs;
}

export async function fetchAramco() {
  const xml = await fetchHtml('https://careers.aramco.com/services/rss/job/?locale=en_US', { browserUa: true, retries: 1 });
  const items = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
  return items.map((item) => {
    const title = (item.match(/<title><!\[CDATA\[([\s\S]*?)\]\]><\/title>/) || [])[1]
      || (item.match(/<title>([\s\S]*?)<\/title>/) || [])[1]
      || '';
    const linkRaw = (item.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || '';
    const link = linkRaw.replace(/&amp;/g, '&').trim();
    const pubDate = (item.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1];
    const desc = (item.match(/<description><!\[CDATA\[([\s\S]*?)\]\]><\/description>/) || [])[1] || '';
    const idMatch = link.match(/\/(\d+)\/?/);
    const ext_id = idMatch ? idMatch[1] : link;
    const locMatch = link.match(/careers\.aramco\.com\/([^/]+)\/job\//);
    const location = locMatch ? locMatch[1].replace(/_/g, ' ') : 'Saudi Arabia';
    return {
      source: 'aramco',
      ext_id: String(ext_id),
      title: String(title).trim(),
      company: 'Aramco',
      location,
      salary: '',
      salaryMin: null,
      salaryMax: null,
      remoteKind: 'unknown',
      url: link,
      tags: [],
      description: stripHtml(desc),
      posted_at: pubDate ? Date.parse(pubDate) : null,
    };
  }).filter((j) => j.title && j.url);
}

const SOURCES = [
  { name: 'linkedin', fetch: fetchLinkedin },
  { name: 'linkedinpost', fetch: fetchLinkedinPosts },
  { name: 'workingnomads', fetch: fetchWorkingNomads },
  { name: 'arc', fetch: fetchArc },
  { name: 'remotive', fetch: fetchRemotive },
  { name: 'jobicy', fetch: fetchJobicy },
  { name: 'arbeitnow', fetch: fetchArbeitnow },
  { name: 'hn', fetch: fetchHnHiring },
  { name: 'satriocs', fetch: fetchSatriocs },
  { name: 'dealls', fetch: fetchDealls },
  { name: 'dxc', fetch: fetchDxc },
  { name: 'aramco', fetch: fetchAramco },
];

/**
 * Fetch every source in parallel; never throws — per-source errors are reported.
 *
 * Progress hooks (all optional):
 *   onStart(names)              — once, with every source name in display order
 *   onSource(result)            — each time a source settles ({name, fetched, added, error})
 *   report(name, {phase,…})     — inside a source: 'listing'/'details' page counts
 */
let currentAbortSignal = null;

export async function fetchAllSources(store, opts) {
  currentAbortSignal = opts?.signal || null;
  try {
    // Plan 3 decision 6: LinkedIn guest endpoints / Google-News post scraping
    // are personal-instance-only. A shared deployment must set
    // JOBHUNT_PERSONAL_INSTANCE=false (the default) and these sources vanish.
    const personal = String(process.env.JOBHUNT_PERSONAL_INSTANCE || '').toLowerCase() === 'true';
    const active = SOURCES.filter(
      (s) => personal || (s.name !== 'linkedin' && s.name !== 'linkedinpost')
    );
    const names = active.map((s) => s.name);
    try {
      opts?.onStart?.(names);
    } catch {
      /* reporting must never break a fetch */
    }
    const results = await Promise.all(
      active.map(async (s) => {
        // Each source sees a report() already bound to its own name.
        const sopts = opts?.report ? { ...opts, report: (info) => opts.report(s.name, info) } : opts;
        report(sopts, { phase: 'listing', done: 0, total: 0 }); // "started, still listing"
        let result;
        try {
          if (currentAbortSignal?.aborted) throw new Error('cancelled');
          const jobs = await Promise.race([
            s.fetch(sopts),
            new Promise((_, reject) => {
              if (currentAbortSignal?.aborted) reject(new Error('cancelled'));
              currentAbortSignal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
            }),
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error('source timed out after 3 min')), 180_000)
            ),
          ]);
          if (currentAbortSignal?.aborted) throw new Error('cancelled');
          const added = await store(jobs);
          result = { name: s.name, fetched: jobs.length, added, error: null };
        } catch (e) {
          const cancelled = currentAbortSignal?.aborted || /cancel/i.test(String(e?.message || e));
          result = { name: s.name, fetched: 0, added: 0, error: cancelled ? 'cancelled' : String(e?.message || e) };
        }
        try {
          opts?.onSource?.(result);
        } catch {
          /* ignore listener errors */
        }
        return result;
      })
    );
    return results;
  } finally {
    currentAbortSignal = null;
  }
}
