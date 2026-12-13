// Value scoring: how valuable is this vacancy *for this candidate*?
//   value = 60% fit (likelihood to get the job) + 25% salary + 15% remote
// Fit compares each job against the candidate's master CV terms, penalized
// when seniority levels don't line up (senior CV vs intern role, etc.).
// Salary uses a log scale between $30k..$300k. Remote: remote=100, unknown=50, onsite=0.

const STOP = new Set(`
a an and are as at be been but by for from has have how i if in into is it its me my not of on or
our so than that the their them then there these they this to too up us use used using was we were
what when where which who will with would you your job jobs role work working experience years year
strong good great excellent skills skill ability able looking seeking join team company position
including include across among per via under over out down more most other others new like need
needs must required require requirements preferred plus etc least about do does done can may able
fit offer offers well within youll you're we're us-based youll
`.trim().split(/\s+/));

let cache = { text: null, phrases: [], words: null };

// ---- seniority: a keyword match is worthless if the level is wrong --------
const RE_JUNIOR = /\b(intern|internship|apprentice|junior|jr\.?|graduate|new grad|trainee|student|entry[- ]level|associate)\b/i;
const RE_SENIOR = /\b(senior|sr\.?|lead|head|principal|staff|architect|manager|director|vp|chief)\b/i;
const RE_LEAD = /\b(tech lead|technical lead|team lead|lead engineer|head of|principal|staff engineer|director|vp|chief|architect)\b/i;

/** 0=junior 1=mid 2=senior 3=lead+ — inferred from the master CV. */
function cvLevel(masterCv) {
  const lower = masterCv.toLowerCase();
  let level = 0;
  if (RE_LEAD.test(lower)) level = 3;
  else if (RE_SENIOR.test(lower)) level = 2;
  // Years of experience from the earliest year mentioned (CV date ranges).
  let earliest = null;
  for (const m of lower.matchAll(/\b(19|20)\d{2}\b/g)) {
    const y = Number(m[0]);
    if (y >= 1990 && y <= new Date().getFullYear() && (earliest === null || y < earliest)) earliest = y;
  }
  if (earliest !== null) {
    const years = new Date().getFullYear() - earliest;
    if (years >= 8) level = Math.max(level, 2);
    else if (years >= 4) level = Math.max(level, 1);
  }
  return level;
}

/** 0=junior 1=mid 2=senior 3=lead+ — inferred from the job title. */
function jobLevel(title) {
  const t = String(title || '');
  if (RE_JUNIOR.test(t)) return 0;
  if (RE_LEAD.test(t)) return 3;
  if (RE_SENIOR.test(t)) return 2;
  return 1;
}

/** Multiplier applied to fit when candidate/job levels don't line up. */
function levelMultiplier(cvLvl, jobLvl) {
  if (cvLvl >= 2 && jobLvl === 0) return 0.15; // senior CV vs intern/junior role
  if (cvLvl === 3 && jobLvl === 1) return 0.8; // lead CV vs plain mid role
  if (cvLvl >= 2 && jobLvl === 3) return 1.15; // senior fits lead roles well
  if (cvLvl <= 1 && jobLvl === 3) return 0.55; // too junior for lead roles
  if (cvLvl === 0 && jobLvl >= 2) return 0.5; // junior CV vs senior role
  return 1;
}

// ---- location: "remote" often isn't worldwide ------------------------------
// Regions/zones that INCLUDE Indonesia → no penalty. Plain "Remote" is open
// (restricted variants like "US Remote" are caught by the country checks first).
const RE_GEO_OPEN =
  /\b(remote|worldwide|global(?:ly)?|anywhere|any location|apac|asean|asia|southeast asia)\b/i;
// Countries/regions that EXCLUDE Indonesia (word-boundary safe: no false hit
// on "Indianapolis" etc.).
const RE_GEO_COUNTRY =
  /\b(us|usa|u\.s\.a?\.?|united states|americas?|latin america|uk|united kingdom|great britain|britain|england|scotland|wales|northern ireland|canada|australia|new zealand|europe|eu|european|schengen|germany|netherlands|belgium|spain|france|portugal|italy|poland|romania|sweden|norway|denmark|finland|switzerland|austria|ireland|india|pakistan|bangladesh|sri lanka|singapore|malaysia|thailand|vietnam|philippines|japan|korea|china|hong kong|taiwan|brazil|mexico|argentina|chile|colombia|peru|latam|emea|mena|middle east|africa|nigeria|kenya|egypt|oceania)\b/i;
// Major hiring cities imply a country even when the country isn't named
// (e.g. location "Redwood City" = US-only in practice).
const RE_GEO_CITY =
  /\b(redwood city|san francisco|sunnyvale|mountain view|palo alto|san mateo|new york|nyc|austin|seattle|boston|denver|chicago|los angeles|san jose|dallas|houston|atlanta|london|manchester|berlin|munich|cologne|köln|koln|frankfurt|hamburg|stuttgart|vienna|zurich|geneva|brussels|helsinki|stockholm|oslo|copenhagen|milan|rome|rotterdam|eindhoven|amsterdam|paris|dublin|madrid|barcelona|lisbon|prague|warsaw|krakow|toronto|vancouver|montreal|ottawa|sydney|melbourne|brisbane|auckland|dubai|abu dhabi|riyadh|doha|bangkok|manila|kuala lumpur|hong kong|shanghai|beijing|seoul|tokyo|osaka|mumbai|bangalore|bengaluru|delhi|chennai|hyderabad|sao paulo|são paulo|buenos aires|mexico city|cape town)\b/i;
// Cities that count as "me" for specific countries (name alone, no country word).
const ME_CITIES = {
  indonesia: /\b(jakarta|bali|surabaya|bandung|medan|yogyakarta|makassar)\b/i,
};
// Cities the candidate explicitly accepts ONSITE work in — never penalized,
// whatever the configured home country: Jakarta (Indonesia) and
// Makkah/Madinah (Saudi Arabia).
const RE_ONSITE_OPEN = /\b(jakarta|makkah|madinah|madina|mecca|medina)\b/i;
// "…is not considering candidates that need any type of US work authorization…"
// (negative exclusion clauses — scanned across the FULL description).
const RE_AUTH_NEG =
  /(?:not|n't)\s+(?:currently\s+)?(?:considering|consider|accept(?:ing)?|review(?:ing)?|eligible)[^.]{0,140}(?:work authori[sz]ation|visa|sponsorship|work permit|immigration status)/i;
// "we do not/cannot sponsor visas"
const RE_NO_SPONSOR =
  /(?:\b(?:do|does|will|would|can|could|shall|may)\s+)?\bnot\s+(?:currently\s+)?(?:sponsor|provide|offer)[^.]{0,60}(?:visa|sponsorship|immigration|work permit)/i;
// Positive work-auth requirements anchored to a specific country.
const RE_US_AUTH =
  /\bus\s+work\s+authori[sz]ation\b|\bwork\s+authori[sz]ation\s+in\s+the\s+us\b|\b(?:authorized|authorised)\s+to\s+work\s+in\s+(?:the\s+)?(?:us|usa|u\.s\.|united states|uk|canada|australia|germany|netherlands|france|spain|italy|japan|singapore)\b/i;
// "US time zones" / "Pacific time zone" hiring-window restrictions.
const RE_TZ =
  /\b(?:us|usa|united states|american)\s+time\s?zones?\b|\b(?:pacific|pst|pt|eastern|est|et|central|cst|mountain|mst|cet|cest)\s+(?:time\s?zone|hours|business hours)\b/i;
// Structured "you must be authorized/eligible/hired in X" clauses in the intro.
const RE_GEO_BODY =
  /\b(authori[sz]ed|eligible|permitted|must be|required|need(?:ed)?|hires?|hiring|candidates?|roles?|positions?)\b[^.?!]{0,70}\b(in|within|for)\b[^.?!]{0,25}\b(us|usa|u\.s\.|united states|uk|united kingdom|europe|eu|canada|australia|india|germany|netherlands|brazil|japan|singapore|mexico|spain|france|poland|italy|portugal|ireland|sweden|argentina|chile|colombia|latin america|emea)\b/i;

/**
 * 1 = appliable, 0.1 = effectively impossible from the candidate's country,
 * 0.5 = ambiguous ("US, UK, AU, +35 other countries").
 */
function locationMultiplier(job, myCountry) {
  const me = String(myCountry || '').trim().toLowerCase();
  if (!me) return 1;
  const loc = String(job.location || '').toLowerCase().trim();
  const title = String(job.title || '').toLowerCase();
  const hay = `${loc} ${title}`;
  const intro = String(job.description || '').slice(0, 1200).toLowerCase();
  const desc = String(job.description || '').toLowerCase(); // full text for auth clauses

  // Explicitly about my country/cities → fine. NOTE: only location/title count —
  // a boilerplate mention of Indonesia in the description proves nothing.
  const meRe = ME_CITIES[me];
  if (hay.includes(me) || (meRe && meRe.test(hay))) return 1;

  // Onsite-open cities — Makkah/Madinah (SA) and Jakarta count as "me"
  // even though the configured home country is different.
  if (RE_ONSITE_OPEN.test(hay)) return 1;

  // RESTRICTION FIRST — a named country/city in the location field is
  // authoritative, even if the title says "Asia" or "Remote".
  if (/\b[a-z .]{2,20}\s+only\b/.test(loc)) return 0.1; // "USA Only"
  if (RE_GEO_COUNTRY.test(loc) || RE_GEO_CITY.test(loc)) return 0.1;
  if (/\+\s*\d+\s*other countries/.test(hay)) return 0.5; // partial list + "others"
  // Open words only count in the LOCATION field — "Global" in a title describes
  // the company, not where you're allowed to live.
  if (RE_GEO_OPEN.test(loc)) return 1;
  // Country/city named in the TITLE with a generic location ("Engineer (US)").
  if (RE_GEO_COUNTRY.test(title) || RE_GEO_CITY.test(title)) return 0.1;

  // Work-authorization clauses: intro scan for positive forms, FULL scan for
  // negative exclusion clauses ("not considering candidates that need…").
  if (
    RE_GEO_BODY.test(intro) ||
    RE_AUTH_NEG.test(desc) ||
    RE_NO_SPONSOR.test(desc) ||
    RE_US_AUTH.test(desc) ||
    RE_TZ.test(desc)
  ) {
    return 0.1;
  }

  // A specific location that isn't open and isn't me (e.g. "Cologne", "Portland, OR"):
  // can't verify it accepts Indonesians → penalize; unlisted location stays neutral.
  if (loc) return 0.3;
  return 1;
}

// ---- domain: sales/marketing roles can't be won with an engineering CV ---
const RE_NON_ENG =
  /\b(sales|account executive|account director|business development|pricing|marketing|recruiter|recruiting|talent acquisition|customer success|partnerships?|sdr|bdr|account manager)\b/i;

/**
 * Multiplier for job-family mismatch (0.35 when the posting is clearly a
 * sales/BD role but the CV contains no such experience).
 */
function domainMultiplier(job, masterCv) {
  const inTitle = RE_NON_ENG.test(String(job.title || ''));
  const tagStr = Array.isArray(job.tags) ? job.tags.join(' ') : String(job.tags || '');
  const inBody = !inTitle && RE_NON_ENG.test(tagStr);
  if (!inTitle && !inBody) return 1;
  // Does the candidate actually hold non-eng *roles*? (Mere mentions like an
  // ERP "sales module" in a product description don't count.)
  const cvHasNonEng =
    /\b(sales (manager|director|executive|lead|engineer)|business development (manager|lead|director)|account (executive|director)|marketing (manager|director|lead)|recruiter|talent acquisition|customer success (manager|lead|director))\b/i.test(
      masterCv || ''
    );
  if (cvHasNonEng) return 1;
  return inTitle ? 0.35 : 0.7; // title-level mismatch hurts most
}

// ---- candidate flags: "not suitable because …" ---------------------------
// Reasons the user gives when flagging a job are compiled into negative
// criteria: postings that trip one are rejected at fetch time and
// down-scored in the list, alongside the location/domain penalties.
const REASON_STOP = new Set([
  'suitable', 'unsuitable', 'because', 'cause', 'causes', 'reason', 'reasons', 'really', 'very',
  'just', 'thing', 'things', 'stuff', 'anything', 'something', 'everything', 'always', 'never',
  'dont', 'didnt', 'cant', 'wont', 'isnt', 'arent', 'wasnt', 'being', 'seems', 'seem', 'look',
  'looks', 'looking', 'feel', 'feels', 'felt', 'think', 'thought', 'lot', 'lots', 'much', 'many',
  'them', 'they', 'their', 'this', 'that', 'these', 'those', 'than', 'then', 'while', 'where',
  'which', 'when', 'what', 'have', 'has', 'had', 'does', 'done', 'could', 'should', 'would',
  'shall', 'might', 'must', 'will', 'can',
]);

/** Lowercased word tokens — the same tokenizer the fit scorer uses. */
const tokenize = (s) =>
  new Set(String(s || '').toLowerCase().match(/[a-z0-9+#][a-z0-9+#.+-]{2,}/g) || []);

/** Does a token set contain `w` (or its simple plural)? */
const hasWord = (set, w) => set.has(w) || set.has(`${w}s`);

/**
 * Compile flag reasons into matchable criteria: [{ reason, words:Set }].
 * Unusable reasons (pure stop-words) are dropped; returns [] when there is
 * nothing to enforce, in which case every check below is a no-op.
 */
export function buildUnfitCriteria(reasons) {
  const criteria = [];
  for (const raw of reasons || []) {
    const reason = String(raw || '').trim();
    if (!reason) continue;
    const words = new Set(
      (reason.toLowerCase().match(/[a-z0-9+#][a-z0-9+#.+-]{2,}/g) || []).filter(
        (w) => !STOP.has(w) && !REASON_STOP.has(w)
      )
    );
    if (!words.size) continue;
    criteria.push({ reason, words });
  }
  return criteria;
}

/**
 * Does this posting trip one of the candidate's "not suitable" reasons?
 * A single keyword hit in title/tags (or the company, for criteria flagged
 * `company`) is enough; the description needs hits from 2 distinct keywords
 * to avoid boilerplate false positives (a lone "only" from "US only" must not
 * trip every other posting) — criteria with a single usable keyword only ever
 * match title/tags.
 * Returns the offending reason string, or null.
 */
export function unfitMatch(job, criteria) {
  if (!criteria || !criteria.length) return null;
  const tags = Array.isArray(job.tags) ? job.tags.join(' ') : String(job.tags || '');
  const hay = tokenize(`${job.title || ''} ${tags}`);
  const body = tokenize(String(job.description || '').slice(0, 4000));
  const company = String(job.company || '');
  // Title + company + tags — the identity a `company` criterion matches on.
  const identity = tokenize(`${job.title || ''} ${company} ${tags}`);
  // Islamic-finance wording exempts the finance criteria only: a job at Bank
  // Syariah or a takaful provider is compliant, not riba.
  const halalOk =
    /\b(syariah|shariah|sharia|islamic|takaful)\b/i.test(`${job.title || ''} ${company} ${tags}`);
  for (const c of criteria) {
    if (c.halalOk && halalOk) continue;
    const single = c.company ? identity : hay;
    for (const w of c.words) if (hasWord(single, w)) return c.reason;
    // Descriptions use the specific list when a criterion has one — generic
    // words ("interest", "portfolio") must not count there.
    const bodySet = c.bodyWords || c.words;
    if (bodySet.size < 2) continue;
    let distinct = 0;
    for (const w of bodySet) if (hasWord(body, w)) distinct++;
    if (distinct >= 2) return c.reason;
  }
  return null;
}

// ---- always-on sharia screen ----------------------------------------------
// Every vacancy from every source is screened against these, on top of the
// candidate's own flag reasons. Matching is two-tier, because generic finance
// words ("interest", "portfolio", "investment", "capital") appear in ordinary
// tech job ads ("areas of interest", "product portfolio", "Sequoia Capital"):
//   - `words`      one hit in title/company/tags, or two distinct in description
//   - `bodyWords`  only two distinct description hits (specific terms only),
//                  never a title/tag hit — so a headline can't false-positive
// The two finance criteria carry `halalOk` so Islamic-finance jobs (Bank
// Syariah, takaful) pass. Merged into the criteria list by server.js, so the
// screen applies at fetch time, in the review pass, and while scoring.
const sharia = (reason, words, opts = {}) => ({
  reason,
  words: new Set(words),
  bodyWords: new Set(opts.bodyWords || words),
  company: true,
  ...opts,
});

export const SHARIA_CRITERIA = [
  sharia(
    'Sharia screen: interest-based banking, lending & investments (riba)',
    [
      'bank', 'banking', 'banker', 'lender', 'lending', 'loan', 'credit',
      'mortgage', 'interest', 'riba', 'apr', 'overdraft', 'refinance',
      'refinancing', 'fintech', 'investment', 'hedge', 'bond', 'treasury',
      'securities', 'wealth', 'equity', 'stocks', 'trading', 'trader',
      'brokerage', 'broker', 'bnpl',
      // Major interest-based banks, recognized from the company name alone.
      // (No "deutsche" — it matches Deutsche Bahn and other non-bank firms.)
      'jpmorgan', 'hsbc', 'barclays', 'santander', 'citi', 'goldman',
    ],
    {
      // Descriptions must talk about actual banking/lending work — generic
      // corporate language must not trip the screen.
      bodyWords: [
        'bank', 'banking', 'banker', 'lender', 'lending', 'loan', 'mortgage',
        'refinance', 'refinancing', 'riba', 'apr', 'overdraft', 'credit',
        'fintech', 'bnpl', 'hedge', 'securities', 'treasury', 'brokerage',
        'broker',
      ],
      halalOk: true,
    }
  ),
  sharia(
    'Sharia screen: conventional insurance (gharar)',
    [
      // No "assurance": it matches "Quality Assurance" in every QA job title.
      'insurance', 'insurer', 'underwriting', 'underwriter',
      'actuarial', 'actuary', 'claims', 'policyholder',
    ],
    { halalOk: true }
  ),
  sharia('Sharia screen: alcohol', [
    'alcohol', 'beer', 'brewery', 'breweries', 'wine', 'winery', 'distillery',
    'distilleries', 'distilling', 'liquor', 'spirits', 'tavern', 'pub', 'bartender',
    'bartending', 'heineken', 'diageo', 'bacardi', 'carlsberg', 'budweiser',
  ]),
  sharia('Sharia screen: gambling & betting', [
    'gambling', 'casino', 'betting', 'bet', 'sportsbook', 'poker', 'lottery', 'lotteries',
    'wager', 'wagering', 'bookmaker', 'jackpot', 'igaming', 'draftkings', 'fanduel', 'bet365',
  ]),
  sharia('Sharia screen: pork & non-halal food', [
    // No "ham" (matches the HAM asset-management acronym) and no "tyson"
    // (matches Tysons, Virginia) — too ambiguous outside food contexts.
    'pork', 'bacon', 'sausage', 'gelatin', 'lard', 'jbs', 'smithfield',
  ]),
  sharia('Sharia screen: tobacco & vaping', [
    'tobacco', 'cigarette', 'nicotine', 'vape', 'vaping', 'cigar',
    'marlboro',
  ]),
  sharia('Sharia screen: adult content & dating', [
    'porn', 'pornography', 'onlyfans', 'dating', 'tinder', 'bumble', 'grindr', 'escort',
    'xxx', 'nsfw', 'hookup',
  ]),
  sharia('Sharia screen: music & entertainment', [
    'music', 'musical', 'spotify', 'netflix', 'concert', 'festival', 'nightclub',
    'entertainment', 'discography', 'vinyl',
  ]),
];

/** Reason strings of the built-in screen — filtered back out of user criteria. */
export const SHARIA_REASONS = new Set(SHARIA_CRITERIA.map((c) => c.reason));

/** Extract matchable terms from the master CV (memoized on content). */
function cvTerms(masterCv) {
  if (cache.text === masterCv) return cache;
  const lower = masterCv.toLowerCase();
  // Multi-word phrases: markdown-bold segments and "Core skills"-ish lines.
  const phrases = new Set();
  for (const m of masterCv.matchAll(/\*\*([^*]+)\*\*/g)) {
    const p = m[1].toLowerCase().replace(/[^a-z0-9+#\s.+-]/g, '').trim();
    if (p.length > 3 && !STOP.has(p)) phrases.add(p);
  }
  const words = new Set(
    (lower.match(/[a-z0-9+#][a-z0-9+#.+-]{2,}/g) || [])
      .filter((w) => !STOP.has(w) && !/^\d+$/.test(w) && w.length >= 3)
  );
  cache = { text: masterCv, phrases: [...phrases].slice(0, 60), words };
  return cache;
}

/** Score one job against CV terms. Returns 0..100. */
function fitScore(job, terms) {
  const title = job.title.toLowerCase();
  const tags = (job.tags || []).map((t) => String(t).toLowerCase()).join(' ');
  const body = `${title} ${tags} ${(job.description || '').slice(0, 4000).toLowerCase()}`;
  const bodyWords = new Set(body.match(/[a-z0-9+#][a-z0-9+#.+-]{2,}/g) || []);

  let total = 0;
  let matched = 0;

  for (const w of terms.words) {
    total += 1;
    if (bodyWords.has(w)) {
      // Title/tag hits weigh more: matching the headline skill matters most.
      matched += title.includes(w) ? 3 : tags.includes(w) ? 2 : 1;
      total += title.includes(w) || tags.includes(w) ? 1 : 0;
    }
  }
  for (const p of terms.phrases) {
    total += 3;
    if (body.includes(p)) matched += title.includes(p) ? 6 : 4;
  }

  if (!total) return 50; // empty CV → neutral fit
  const ratio = matched / total;
  // Scale: a perfect-for-this-CV posting should land near 100, median real-world
  // matches 20-45. Calibrated against live distribution from 5 job sources.
  return Math.max(0, Math.min(100, Math.round(ratio * 450)));
}

/** Salary 0..100 on log scale $30k..$300k; unknown salary → neutral 50. */
function salaryScore(job) {
  const max = job.salary_max || job.salary_min;
  if (!max) return 50;
  const lo = Math.log(30_000);
  const hi = Math.log(300_000);
  const v = (Math.log(Math.min(Math.max(max, 20_000), 500_000)) - lo) / (hi - lo);
  return Math.round(Math.max(0, Math.min(1, v)) * 100);
}

const REMOTE_SCORE = { remote: 100, unknown: 50, onsite: 0 };

/** Freshness multiplier from posting age: last week = 1, ~2 weeks = 0.8,
 *  older drops sharply. Missing posted_at → neutral (no penalty). */
function freshnessMultiplier(job) {
  const posted = Number(job?.posted_at);
  if (!Number.isFinite(posted) || posted <= 0) return 1;
  const ageDays = (Date.now() - posted) / 86400000;
  if (ageDays <= 7) return 1;
  if (ageDays <= 14) return 0.8;
  if (ageDays <= 30) return 0.4;
  return 0.2;
}

/** Compute score breakdown + value for a single job (does not sort). */
export function scoreOne(job, masterCv, myCountry, criteria) {
  const terms = cvTerms(masterCv || '');
  if (cache.cvlvlFor !== masterCv) {
    cache.cvlvlFor = masterCv;
    cache.cvlvl = cvLevel(masterCv || '');
  }
  const lvl = levelMultiplier(cache.cvlvl, jobLevel(job.title)) * domainMultiplier(job, masterCv || '');
  const loc = locationMultiplier(job, myCountry);
  let fit = Math.max(0, Math.min(100, Math.round(fitScore(job, terms) * lvl * loc)));
  // The candidate's own "not suitable" verdict outweighs keyword luck — a
  // flag on this row counts outright, otherwise trip one via its keywords.
  const flagged = job.unsuitable
    ? job.unfit_reason || 'flagged by you'
    : unfitMatch(job, criteria);
  if (flagged) fit = Math.round(fit * 0.15);
  const salary = salaryScore(job);
  const remote = REMOTE_SCORE[job.remote_kind] ?? 50;
  const freshness = freshnessMultiplier(job);
  const baseValue = fit * 0.6 + salary * 0.25 + remote * 0.15;
  const value = Math.round(baseValue * freshness);
  return { score: { fit, salary, remote, level: lvl, location: loc, flagged: flagged || null, freshness }, value };
}

/**
 * Compute `value` (0..100) for each job and return a new sorted array.
 * Sorts by value desc, then recency desc.
 */
export function scoreAndSort(jobs, masterCv, myCountry, criteria) {
  const scored = jobs.map((j) => ({ ...j, ...scoreOne(j, masterCv, myCountry, criteria) }));
  scored.sort((a, b) => {
    if (b.value !== a.value) return b.value - a.value;
    return (b.posted_at || 0) - (a.posted_at || 0);
  });
  return scored;
}

export function invalidateCache() {
  cache = { text: null, phrases: [], words: null };
}
