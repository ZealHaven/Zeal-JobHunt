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
// The candidate's home country is free text from Settings. Nothing below is
// tied to one country: a posting is appliable when its location names MY
// country (or one of its hiring cities), effectively impossible when it names
// another country while excluding mine, and open when it says Remote/Worldwide.
// Plain "Remote" is open; restricted variants like "US Remote" are caught by
// the country checks first.
const RE_GEO_OPEN = /\b(remote|worldwide|global(?:ly)?|anywhere|any location)\b/i;

// Regex-safe, whole-term matching: no "Indianapolis" for "India", no "usa"
// inside "us". Terms are escaped and sorted longest-first so "united states"
// wins over "us".
const termRe = (terms, flags = 'i') =>
  new RegExp(
    `(?<![a-z0-9])(?:${[...terms]
      .sort((a, b) => b.length - a.length)
      .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('|')})(?![a-z0-9])`,
    flags
  );

// Countries a job ad is likely to name, with the cities that imply them. They
// only need to cover big hiring markets: an unknown country still works through
// its raw name (see resolveGeo).
const GEO = [
  { name: 'indonesia', aliases: ['indonesia'], cities: ['jakarta', 'bali', 'surabaya', 'bandung', 'medan', 'yogyakarta', 'makassar'] },
  { name: 'saudi arabia', aliases: ['saudi arabia', 'saudi', 'ksa'], cities: ['riyadh', 'jeddah', 'makkah', 'madinah', 'medina', 'mecca', 'dammam', 'khobar', 'jubail'] },
  { name: 'united arab emirates', aliases: ['united arab emirates', 'uae', 'u.a.e.'], cities: ['dubai', 'abu dhabi', 'sharjah'] },
  { name: 'united states', aliases: ['united states', 'united states of america', 'usa', 'u.s.a.', 'u.s.', 'us'], cities: ['new york', 'nyc', 'san francisco', 'bay area', 'silicon valley', 'seattle', 'austin', 'boston', 'denver', 'chicago', 'los angeles', 'san diego', 'san jose', 'dallas', 'houston', 'atlanta', 'miami', 'phoenix', 'philadelphia', 'minneapolis', 'salt lake city', 'raleigh', 'washington dc', 'redwood city', 'sunnyvale', 'mountain view', 'palo alto', 'san mateo', 'bellevue', 'portland'] },
  { name: 'canada', aliases: ['canada'], cities: ['toronto', 'vancouver', 'montreal', 'ottawa', 'calgary', 'edmonton', 'waterloo'] },
  { name: 'united kingdom', aliases: ['united kingdom', 'great britain', 'britain', 'uk', 'u.k.', 'england', 'scotland', 'wales', 'northern ireland'], cities: ['london', 'manchester', 'birmingham', 'edinburgh', 'glasgow', 'leeds', 'bristol', 'cardiff', 'belfast'] },
  { name: 'ireland', aliases: ['ireland'], cities: ['dublin', 'cork', 'galway', 'limerick'] },
  { name: 'germany', aliases: ['germany', 'deutschland'], cities: ['berlin', 'munich', 'münchen', 'cologne', 'köln', 'frankfurt', 'hamburg', 'stuttgart', 'düsseldorf', 'dusseldorf', 'leipzig', 'dresden'] },
  { name: 'netherlands', aliases: ['netherlands', 'holland'], cities: ['amsterdam', 'rotterdam', 'eindhoven', 'utrecht', 'the hague', 'delft'] },
  { name: 'belgium', aliases: ['belgium'], cities: ['brussels', 'antwerp', 'ghent', 'leuven'] },
  { name: 'france', aliases: ['france'], cities: ['paris', 'lyon', 'marseille', 'toulouse', 'lille', 'nice'] },
  { name: 'spain', aliases: ['spain', 'españa'], cities: ['madrid', 'barcelona', 'valencia', 'seville', 'bilbao', 'malaga'] },
  { name: 'portugal', aliases: ['portugal'], cities: ['lisbon', 'lisboa', 'porto'] },
  { name: 'italy', aliases: ['italy', 'italia'], cities: ['milan', 'milano', 'rome', 'roma', 'turin', 'bologna', 'florence'] },
  { name: 'switzerland', aliases: ['switzerland'], cities: ['zurich', 'zürich', 'geneva', 'basel', 'lausanne', 'bern'] },
  { name: 'austria', aliases: ['austria'], cities: ['vienna', 'wien', 'graz', 'linz', 'salzburg'] },
  { name: 'sweden', aliases: ['sweden'], cities: ['stockholm', 'gothenburg', 'malmö', 'malmo', 'uppsala'] },
  { name: 'norway', aliases: ['norway'], cities: ['oslo', 'bergen', 'trondheim', 'stavanger'] },
  { name: 'denmark', aliases: ['denmark'], cities: ['copenhagen', 'københavn', 'aarhus', 'odense'] },
  { name: 'finland', aliases: ['finland'], cities: ['helsinki', 'espoo', 'tampere', 'oulu'] },
  { name: 'poland', aliases: ['poland'], cities: ['warsaw', 'warszawa', 'krakow', 'kraków', 'wroclaw', 'wrocław', 'poznan', 'gdansk', 'gdańsk'] },
  { name: 'czechia', aliases: ['czechia', 'czech republic'], cities: ['prague', 'praha', 'brno', 'ostrava'] },
  { name: 'romania', aliases: ['romania'], cities: ['bucharest', 'cluj', 'timisoara', 'iasi'] },
  { name: 'hungary', aliases: ['hungary'], cities: ['budapest', 'debrecen', 'szeged'] },
  { name: 'greece', aliases: ['greece'], cities: ['athens', 'thessaloniki', 'heraklion'] },
  { name: 'ukraine', aliases: ['ukraine'], cities: ['kyiv', 'kiev', 'lviv', 'kharkiv', 'odesa'] },
  { name: 'turkey', aliases: ['turkey', 'türkiye', 'turkiye'], cities: ['istanbul', 'ankara', 'izmir', 'antalya'] },
  { name: 'israel', aliases: ['israel'], cities: ['tel aviv', 'jerusalem', 'haifa', 'herzliya'] },
  { name: 'india', aliases: ['india'], cities: ['bangalore', 'bengaluru', 'mumbai', 'delhi', 'new delhi', 'gurgaon', 'gurugram', 'noida', 'hyderabad', 'pune', 'chennai', 'kolkata', 'ahmedabad'] },
  { name: 'pakistan', aliases: ['pakistan'], cities: ['karachi', 'lahore', 'islamabad', 'rawalpindi'] },
  { name: 'bangladesh', aliases: ['bangladesh'], cities: ['dhaka', 'chittagong', 'sylhet'] },
  { name: 'sri lanka', aliases: ['sri lanka'], cities: ['colombo', 'kandy'] },
  { name: 'singapore', aliases: ['singapore'], cities: ['singapore'] },
  { name: 'malaysia', aliases: ['malaysia'], cities: ['kuala lumpur', 'penang', 'johor bahru', 'cyberjaya'] },
  { name: 'thailand', aliases: ['thailand'], cities: ['bangkok', 'chiang mai', 'phuket'] },
  { name: 'vietnam', aliases: ['vietnam', 'viet nam'], cities: ['ho chi minh', 'hanoi', 'da nang'] },
  { name: 'philippines', aliases: ['philippines'], cities: ['manila', 'makati', 'cebu', 'davao', 'taguig'] },
  { name: 'japan', aliases: ['japan'], cities: ['tokyo', 'osaka', 'kyoto', 'yokohama', 'nagoya'] },
  { name: 'south korea', aliases: ['south korea', 'korea', 'republic of korea'], cities: ['seoul', 'busan', 'incheon'] },
  { name: 'china', aliases: ['china', 'prc'], cities: ['beijing', 'shanghai', 'shenzhen', 'guangzhou', 'hangzhou', 'chengdu'] },
  { name: 'hong kong', aliases: ['hong kong'], cities: ['hong kong'] },
  { name: 'taiwan', aliases: ['taiwan'], cities: ['taipei', 'hsinchu', 'kaohsiung'] },
  { name: 'australia', aliases: ['australia'], cities: ['sydney', 'melbourne', 'brisbane', 'perth', 'adelaide', 'canberra'] },
  { name: 'new zealand', aliases: ['new zealand'], cities: ['auckland', 'wellington', 'christchurch'] },
  { name: 'mexico', aliases: ['mexico', 'méxico'], cities: ['mexico city', 'ciudad de mexico', 'guadalajara', 'monterrey'] },
  { name: 'brazil', aliases: ['brazil', 'brasil'], cities: ['sao paulo', 'são paulo', 'rio de janeiro', 'belo horizonte', 'curitiba', 'porto alegre'] },
  { name: 'argentina', aliases: ['argentina'], cities: ['buenos aires', 'cordoba', 'rosario', 'mendoza'] },
  { name: 'chile', aliases: ['chile'], cities: ['santiago', 'valparaiso', 'concepcion'] },
  { name: 'colombia', aliases: ['colombia'], cities: ['bogota', 'bogotá', 'medellin', 'medellín', 'cali'] },
  { name: 'peru', aliases: ['peru', 'perú'], cities: ['lima', 'arequipa'] },
  { name: 'south africa', aliases: ['south africa'], cities: ['cape town', 'johannesburg', 'durban', 'pretoria'] },
  { name: 'nigeria', aliases: ['nigeria'], cities: ['lagos', 'abuja', 'ibadan'] },
  { name: 'kenya', aliases: ['kenya'], cities: ['nairobi', 'mombasa'] },
  { name: 'egypt', aliases: ['egypt'], cities: ['cairo', 'alexandria', 'giza'] },
  { name: 'morocco', aliases: ['morocco'], cities: ['casablanca', 'rabat', 'marrakesh'] },
  { name: 'qatar', aliases: ['qatar'], cities: ['doha'] },
  { name: 'kuwait', aliases: ['kuwait'], cities: ['kuwait city'] },
  { name: 'bahrain', aliases: ['bahrain'], cities: ['manama'] },
  { name: 'oman', aliases: ['oman'], cities: ['muscat'] },
  { name: 'jordan', aliases: ['jordan'], cities: ['amman'] },
  { name: 'lebanon', aliases: ['lebanon'], cities: ['beirut'] },
];

// Two/three-letter codes are matched CASE-SENSITIVELY in titles ("Engineer
// (US)"), so "Join us" can't be read as the United States.
const SHORT_CODES = new Set(['us', 'usa', 'u.s.', 'u.s.a.', 'uk', 'u.k.', 'uae', 'u.a.e.', 'eu', 'ksa']);

// Regions a posting may name instead of a country ("Remote - Europe"). A
// posting open to my region includes me; one open to another region does not.
const REGIONS = {
  europe: ['united kingdom', 'ireland', 'germany', 'netherlands', 'belgium', 'france', 'spain', 'portugal', 'italy', 'switzerland', 'austria', 'sweden', 'norway', 'denmark', 'finland', 'poland', 'czechia', 'romania', 'hungary', 'greece', 'ukraine'],
  schengen: ['germany', 'netherlands', 'belgium', 'france', 'spain', 'portugal', 'italy', 'switzerland', 'austria', 'sweden', 'norway', 'denmark', 'finland', 'poland', 'czechia', 'hungary', 'greece'],
  eu: ['ireland', 'germany', 'netherlands', 'belgium', 'france', 'spain', 'portugal', 'italy', 'sweden', 'denmark', 'finland', 'poland', 'czechia', 'romania', 'hungary', 'greece'],
  emea: ['united kingdom', 'ireland', 'germany', 'netherlands', 'belgium', 'france', 'spain', 'portugal', 'italy', 'switzerland', 'austria', 'sweden', 'norway', 'denmark', 'finland', 'poland', 'czechia', 'romania', 'hungary', 'greece', 'ukraine', 'turkey', 'israel', 'saudi arabia', 'united arab emirates', 'qatar', 'kuwait', 'bahrain', 'oman', 'jordan', 'lebanon', 'egypt', 'morocco', 'south africa', 'nigeria', 'kenya'],
  'middle east': ['saudi arabia', 'united arab emirates', 'qatar', 'kuwait', 'bahrain', 'oman', 'jordan', 'lebanon', 'israel', 'turkey', 'egypt'],
  mena: ['saudi arabia', 'united arab emirates', 'qatar', 'kuwait', 'bahrain', 'oman', 'jordan', 'lebanon', 'israel', 'turkey', 'egypt', 'morocco'],
  asia: ['indonesia', 'singapore', 'malaysia', 'thailand', 'vietnam', 'philippines', 'japan', 'south korea', 'china', 'hong kong', 'taiwan', 'india', 'pakistan', 'bangladesh', 'sri lanka'],
  'southeast asia': ['indonesia', 'singapore', 'malaysia', 'thailand', 'vietnam', 'philippines'],
  asean: ['indonesia', 'singapore', 'malaysia', 'thailand', 'vietnam', 'philippines'],
  apac: ['indonesia', 'singapore', 'malaysia', 'thailand', 'vietnam', 'philippines', 'japan', 'south korea', 'china', 'hong kong', 'taiwan', 'india', 'pakistan', 'bangladesh', 'sri lanka', 'australia', 'new zealand'],
  americas: ['united states', 'canada', 'mexico', 'brazil', 'argentina', 'chile', 'colombia', 'peru'],
  'latin america': ['mexico', 'brazil', 'argentina', 'chile', 'colombia', 'peru'],
  latam: ['mexico', 'brazil', 'argentina', 'chile', 'colombia', 'peru'],
  africa: ['south africa', 'nigeria', 'kenya', 'egypt', 'morocco'],
  oceania: ['australia', 'new zealand'],
};

const GEO_ENTRIES = GEO.map((g) => {
  const long = [...g.aliases.filter((a) => !SHORT_CODES.has(a)), ...g.cities];
  const short = g.aliases.filter((a) => SHORT_CODES.has(a));
  return {
    ...g,
    locRe: termRe([...g.aliases, ...g.cities]),
    titleRe: termRe(long),
    // Codes must be upper-case to count: "Engineer (US)" is a country, "Join us"
    // is not. Hence termRe without the case-insensitive flag.
    codeRe: short.length ? termRe(short.map((s) => s.toUpperCase()), '') : null,
  };
});

const normCountry = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');

/** GEO entry for a free-text country ("USA", "United Kingdom", or a city). */
function resolveGeo(me) {
  if (!me) return null;
  const exact = GEO_ENTRIES.find((g) => g.name === me || g.aliases.includes(me));
  if (exact) return exact;
  const city = GEO_ENTRIES.find((g) => g.cities.includes(me));
  if (city) return city;
  return GEO_ENTRIES.find(
    (g) => g.name.length > 4 && (me.includes(g.name) || g.name.includes(me))
  ) || null;
}

// Per-country regex sets are built once: mine, everyone else, my regions and
// regions that are not mine.
const geoCache = new Map();
function geoRe(me) {
  const mine = resolveGeo(me);
  const key = mine?.name || me;
  if (geoCache.has(key)) return geoCache.get(key);
  const others = GEO_ENTRIES.filter((g) => g !== mine);
  const myRegions = Object.entries(REGIONS)
    .filter(([, members]) => mine && members.includes(mine.name))
    .map(([r]) => r);
  const otherRegions = Object.keys(REGIONS).filter((r) => !myRegions.includes(r));
  const set = {
    mine,
    mineLoc: mine ? mine.locRe : termRe([me]),
    mineTitle: mine ? mine.titleRe : termRe([me]),
    mineCode: mine?.codeRe || null,
    otherLoc: termRe(others.flatMap((g) => [...g.aliases, ...g.cities])),
    otherTitle: termRe(others.flatMap((g) => [...g.aliases.filter((a) => !SHORT_CODES.has(a)), ...g.cities])),
    otherCode: termRe(others.flatMap((g) => g.aliases.filter((a) => SHORT_CODES.has(a))).map((s) => s.toUpperCase()), ''),
    myRegion: myRegions.length ? termRe(myRegions) : null,
    otherRegion: termRe(otherRegions),
    others,
  };
  geoCache.set(key, set);
  if (geoCache.size > 200) geoCache.delete(geoCache.keys().next().value);
  return set;
}

// Cities the candidate accepts ONSITE work in — a per-account setting, empty by
// default: Jakarta is in the GEO list above, so it is "mine" for an Indonesian
// user without any extra setting.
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

/** Does a hiring-window / time-zone clause exclude the candidate's country? */
function tzExcludesMe(clause, mine) {
  const m = String(clause || '').toLowerCase();
  if (/\b(cet|cest)\b/.test(m)) return !(mine && REGIONS.europe.includes(mine.name));
  // US-anchored windows ("US time zones", "PST hours") — fine for a US candidate.
  if (/\b(us|usa|united states|american|pacific|pst|pt|eastern|est|et|central|cst|mountain|mst)\b/.test(m)) {
    return mine?.name !== 'united states';
  }
  return true;
}

/**
 * 1 = appliable, 0.1 = effectively impossible from the candidate's country,
 * 0.5 = ambiguous ("US, UK, AU, +35 other countries").
 *
 * opts.onsiteCities — cities the candidate accepts onsite work in, whatever
 * their home country (Settings → Onsite cities). Empty = none.
 */
function locationMultiplier(job, myCountry, opts = {}) {
  const me = normCountry(myCountry);
  const loc = String(job.location || '').toLowerCase().trim();
  const title = String(job.title || '').toLowerCase();
  const titleRaw = String(job.title || '');
  const hay = `${loc} ${title}`;

  // Cities I explicitly accept onsite work in → never penalized.
  const onsite = (opts.onsiteCities || []).map(normCountry).filter(Boolean);
  if (onsite.length && termRe(onsite).test(hay)) return 1;

  // No home country configured → location cannot disqualify anything.
  if (!me) return 1;

  const { mine, mineLoc, mineTitle, mineCode, otherLoc, otherTitle, otherCode, myRegion, otherRegion } = geoRe(me);
  const intro = String(job.description || '').slice(0, 1200);
  const desc = String(job.description || ''); // full text for auth clauses

  // My country or one of its hiring cities → fine. Only location/title count:
  // a boilerplate mention of a country in the description proves nothing.
  if (mineLoc.test(loc) || mineTitle.test(title) || (mineCode && mineCode.test(titleRaw))) return 1;

  // RESTRICTION FIRST — a named country/city in the location field is
  // authoritative, even if the title says "Asia" or "Remote".
  if (/\b[a-z .]{2,20}\s+only\b/.test(loc)) return 0.1; // "USA Only"
  if (otherLoc.test(loc)) return 0.1;
  if (/\+\s*\d+\s*other countries/.test(hay)) return 0.5; // partial list + "others"

  // Region-only postings: open to my region includes me, another region does
  // not. Checked before the open words so "Remote - Europe" isn't open to
  // everyone.
  if (myRegion && myRegion.test(hay)) return 1;
  if (otherRegion.test(hay)) return 0.1;

  // Open words only count in the LOCATION field — "Global" in a title describes
  // the company, not where you're allowed to live.
  if (RE_GEO_OPEN.test(loc)) return 1;

  // Country/city named in the TITLE with a generic location ("Engineer (US)").
  if (otherTitle.test(title) || (otherCode && otherCode.test(titleRaw))) return 0.1;

  // Work-authorization clauses: intro scan for positive forms, FULL scan for
  // negative exclusion clauses ("not considering candidates that need…").
  // A clause that names MY country is satisfied, not a rejection.
  const bodyAuth = intro.match(RE_GEO_BODY);
  if (bodyAuth && !mineLoc.test(bodyAuth[0])) return 0.1;
  if (RE_AUTH_NEG.test(desc) || RE_NO_SPONSOR.test(desc)) return 0.1;
  const usAuth = desc.match(RE_US_AUTH);
  if (usAuth && !mineLoc.test(usAuth[0])) return 0.1;
  const tz = desc.match(RE_TZ);
  if (tz && tzExcludesMe(tz[0], mine)) return 0.1;

  // A specific location that isn't open and isn't mine (e.g. "Cologne",
  // "Portland, OR"): can't verify it accepts me → penalize; unlisted stays neutral.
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
export function scoreOne(job, masterCv, myCountry, criteria, opts = {}) {
  const terms = cvTerms(masterCv || '');
  if (cache.cvlvlFor !== masterCv) {
    cache.cvlvlFor = masterCv;
    cache.cvlvl = cvLevel(masterCv || '');
  }
  const lvl = levelMultiplier(cache.cvlvl, jobLevel(job.title)) * domainMultiplier(job, masterCv || '');
  const loc = locationMultiplier(job, myCountry, opts);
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
export function scoreAndSort(jobs, masterCv, myCountry, criteria, opts = {}) {
  const scored = jobs.map((j) => ({ ...j, ...scoreOne(j, masterCv, myCountry, criteria, opts) }));
  scored.sort((a, b) => {
    if (b.value !== a.value) return b.value - a.value;
    return (b.posted_at || 0) - (a.posted_at || 0);
  });
  return scored;
}

export function invalidateCache() {
  cache = { text: null, phrases: [], words: null };
}
