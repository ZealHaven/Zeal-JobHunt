// Structured master-CV model ↔ Markdown.
//
// The Markdown render and the timeline are stored per account in Postgres
// (cv_master / cv_structure) — that is what every consumer reads (scoring,
// generation, PDF). The CV tab edits the JSON structure; this module imports
// the Markdown into that structure and renders it back on save. Notes live
// only in the structure — they are never written to Markdown.

export const STRUCT_VERSION = 1;

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const EN_DASH = '\u2013';
const EM_DASH = '\u2014';
const EMD = ` ${EM_DASH} `; // " — "
const DASHES = /\s*[\u2013\u2014-]\s*/;

// ------------------------------------------------------------------ dates ---

/** "June 2026" | "Jun 2026" | "2026-06" | "2026" → "2026-06" | "2026" | raw. */
export function parseDateToken(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}$/.test(s) || /^\d{4}$/.test(s)) return s;
  const m = s.match(/^([A-Za-z]{3,9})\.?\s+(\d{4})$/);
  if (m) {
    const key = m[1].toLowerCase().slice(0, 3);
    const i = MONTHS.findIndex((x) => x.toLowerCase().slice(0, 3) === key);
    if (i >= 0) return `${m[2]}-${String(i + 1).padStart(2, '0')}`;
  }
  return s; // unknown format — keep verbatim so nothing is lost
}

/** Canonical date → "June 2026"; year-only and unknown strings pass through. */
export function fmtDate(raw) {
  const v = String(raw || '').trim();
  const m = v.match(/^(\d{4})-(\d{2})$/);
  if (m) {
    const i = Number(m[2]);
    return `${MONTHS[i - 1] || m[2]} ${m[1]}`;
  }
  return v;
}

/** Sortable month index (unknown/garbage dates sort oldest). */
function sortKey(raw) {
  const v = String(raw || '').trim();
  let m = v.match(/^(\d{4})-(\d{2})$/);
  if (m) return Number(m[1]) * 12 + Number(m[2]);
  m = v.match(/^(\d{4})$/);
  if (m) return Number(m[1]) * 12;
  const y = parseDateToken(v);
  if (y !== v) return sortKey(y);
  return -1;
}

export const sortDate = sortKey;

// ---------------------------------------------------------------- parsing ---

const stripBullet = (line) => line.replace(/^[-*+] +/, '').trim();
const isBullet = (line) => /^[-*+] +\S/.test(line.trim());

function bullets(lines) {
  return lines.map((l) => l.trim()).filter(isBullet).map(stripBullet);
}

function trimBody(body) {
  return body.join('\n').trim();
}

/** "### Title — Company, Location (June 2026 – Present)" → parts. */
function parseRoleHeading(text) {
  const parts = text.split(EMD);
  if (parts.length < 2) return null;
  const title = parts[0].trim();
  const rest = parts.slice(1).join(EMD);
  const dm = rest.match(/^(.*?), (.+) \((.*)\)$/);
  if (!dm) return { title, company: rest.trim(), location: '', start: '', end: null, dated: false };
  const dates = dm[3].split(DASHES).map((x) => x.trim()).filter(Boolean);
  const start = parseDateToken(dates[0] || '');
  let end = null;
  if (dates.length > 1) {
    end = /^present$/i.test(dates[1]) ? null : parseDateToken(dates[1]);
  } else if (/^present$/i.test(dates[0] || '')) {
    return { title, company: dm[1].trim(), location: dm[2].trim(), start: '', end: null, dated: false };
  }
  return { title, company: dm[1].trim(), location: dm[2].trim(), start, end, dated: !!start };
}

function parseExperience(body, s, uid) {
  let company = null;
  let role = null;
  let expectBlurb = false;

  for (const raw of body) {
    const line = raw.trimEnd();
    const h = line.match(/^### +(.+)$/);
    if (h) {
      const parsed = parseRoleHeading(h[1].trim()) || {
        title: h[1].trim(), company: '', location: '', start: '', end: null, dated: false,
      };
      const same =
        company && parsed.company && company.name.toLowerCase() === parsed.company.toLowerCase();
      if (!same) {
        company = {
          id: uid('co'),
          name: parsed.company,
          location: parsed.location,
          blurb: '',
          notes: [],
          roles: [],
        };
        s.companies.push(company);
      }
      role = {
        id: uid('ro'),
        title: parsed.title,
        start: parsed.start,
        end: parsed.end,
        promoted: false,
        bullets: [],
        skills: [],
        projects: [],
        notes: [],
        skillNotes: [],
      };
      company.roles.push(role);
      expectBlurb = true;
      continue;
    }
    if (!role) continue;
    const t = line.trim();
    if (!t) continue;
    if (isBullet(t)) {
      role.bullets.push({ id: uid('bu'), text: stripBullet(t), notes: [] });
      expectBlurb = false;
    } else if (expectBlurb && !company.blurb) {
      company.blurb = t;
      expectBlurb = false;
    }
  }
  markPromotions(s.companies);
}

/** A newer role that starts right after (or within a couple of months of) the
 *  older role's end at the same company is a promotion. */
function markPromotions(companies) {
  for (const co of companies) {
    const roles = [...co.roles].sort((a, b) => sortKey(b.start) - sortKey(a.start));
    for (let i = 0; i < roles.length - 1; i++) {
      const newer = roles[i];
      const older = roles[i + 1];
      if (!newer.start || !older.end) continue;
      const gap = sortKey(newer.start) - sortKey(older.end);
      if (gap >= -2 && gap <= 3) newer.promoted = true;
    }
  }
}

function parseSkills(body, s, uid) {
  for (const text of bullets(body)) {
    const m = text.match(/^\*\*([^*]+?)\*\*:?\s*(.*)$/);
    const category = m ? m[1].replace(/:$/, '').trim() : '';
    const rest = m ? m[2] : text;
    for (const label of rest.split(',').map((x) => x.trim()).filter(Boolean)) {
      const exists = s.skills.some((x) => x.label.toLowerCase() === label.toLowerCase());
      if (!exists) s.skills.push({ id: uid('sk'), label, category });
    }
  }
}

function parseProjects(body, s, uid) {
  for (let text of bullets(body)) {
    let link = '';
    const lm = text.match(/ — \[([^\]]+)\]\(([^)]+)\)\.?$/);
    if (lm) {
      link = lm[2].trim();
      text = text.slice(0, lm.index).trim();
    }
    const pm = text.match(/^\*\*(.+?) \((.+?)\)\*\*(?: — (.*))?$/);
    if (pm) {
      s.projects.push({
        id: uid('pj'), name: pm[1], stack: pm[2], desc: (pm[3] || '').trim(),
        link, pinned: true, notes: [],
      });
    } else {
      // Non-standard bullet (e.g. the seed template) — keep it as name + desc
      // so nothing is lost and the bold wrapper isn't duplicated.
      const plain = text.match(/^\*\*(.+?)\*\*\s*(.*)$/);
      const name = (plain ? plain[1] : text.replace(/\*\*/g, '')).trim();
      const desc = plain ? plain[2].replace(/^[—–-]\s*/, '').trim() : '';
      s.projects.push({ id: uid('pj'), name, stack: '', desc, link, pinned: true, notes: [] });
    }
  }
}

function parseEducation(body, s, uid) {
  let pending = null;
  for (const raw of body) {
    const line = raw.trim();
    if (!line) continue;

    const h = line.match(/^### +(.+)$/);
    if (h) {
      const parsed = parseRoleHeading(h[1].trim());
      if (parsed) {
        s.education.push({
          id: uid('ed'), degree: parsed.title, school: parsed.company,
          location: parsed.location, date: parsed.dated ? `${fmtDate(parsed.start)}${parsed.end ? ` ${EN_DASH} ${fmtDate(parsed.end)}` : ''}` : '',
          notes: [],
        });
      } else {
        s.education.push({ id: uid('ed'), degree: h[1].trim(), school: '', location: '', date: '', notes: [] });
      }
      pending = null;
      continue;
    }

    const bold = line.match(/^\*\*(.+)\*\*$/);
    if (bold) {
      pending = { id: uid('ed'), degree: bold[1].trim(), school: '', location: '', date: '', notes: [] };
      s.education.push(pending);
      continue;
    }

    if (pending) {
      // "School, Location — Date"
      const em = line.split(EMD);
      const left = em[0].trim();
      const date = em.length > 1 ? em.slice(1).join(EMD).trim() : '';
      const comma = left.indexOf(', ');
      if (comma > -1) {
        pending.school = left.slice(0, comma).trim();
        pending.location = left.slice(comma + 2).trim();
      } else {
        pending.school = left;
      }
      pending.date = date;
      pending = null;
    }
  }
}

function parseLanguages(body, s, uid) {
  for (const text of bullets(body)) {
    for (const part of text.split(' · ').map((x) => x.trim()).filter(Boolean)) {
      s.languages.push({ id: uid('lg'), text: part, notes: [] });
    }
  }
}

function parseEarlyCareer(body, s, uid) {
  const re = new RegExp(
    `^\\*\\*(.+?)${EMD}(.+?), (.+) \\((.*?)\\):\\*\\* (.+)$`
  );
  for (const text of bullets(body)) {
    const m = text.match(re);
    if (!m) {
      s.earlyCareer.push({
        id: uid('ec'), title: '', org: '', location: '', start: '', end: '', desc: text, notes: [],
      });
      continue;
    }
    const dates = m[4].split(DASHES).map((x) => x.trim()).filter(Boolean);
    s.earlyCareer.push({
      id: uid('ec'),
      title: m[1].trim(),
      org: m[2].trim(),
      location: m[3].trim(),
      start: parseDateToken(dates[0] || ''),
      end: dates.length > 1 ? parseDateToken(dates[1]) : '',
      desc: m[5].trim(),
      notes: [],
    });
  }
}

export function parseMarkdown(md) {
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
  const counters = new Map();
  const uid = (p) => {
    const n = (counters.get(p) || 0) + 1;
    counters.set(p, n);
    return p + n;
  };

  const structure = {
    profile: { name: '', contact: '', targetRoles: [], summary: '', competencies: [], notes: [] },
    companies: [],
    skills: [],
    projects: [],
    education: [],
    languages: [],
    earlyCareer: [],
    extraSections: [],
    notes: [],
  };

  // Header: first "# " heading, then the contact block up to the first "## ".
  let i = 0;
  while (i < lines.length && !/^# +\S/.test(lines[i])) i++;
  if (i < lines.length) {
    structure.profile.name = lines[i].replace(/^# +/, '').trim();
    i++;
  }
  const contact = [];
  while (i < lines.length && !/^## /.test(lines[i])) {
    if (lines[i].trim()) contact.push(lines[i].trim());
    i++;
  }
  structure.profile.contact = contact.join('\n');

  const sections = [];
  while (i < lines.length) {
    const m = lines[i].match(/^## +(.+)$/);
    if (!m) { i++; continue; }
    const title = m[1].trim();
    i++;
    const body = [];
    while (i < lines.length && !/^## /.test(lines[i])) {
      body.push(lines[i]);
      i++;
    }
    sections.push({ title, body });
  }

  for (const sec of sections) {
    const t = sec.title.toLowerCase();
    if (/^target roles?$/.test(t)) {
      const text = sec.body.map((l) => l.trim()).filter(Boolean).join(' ');
      structure.profile.targetRoles = text.split(' · ').map((x) => x.trim()).filter(Boolean);
    } else if (/summary/.test(t)) {
      structure.profile.summary = trimBody(sec.body);
    } else if (/core competencies/.test(t)) {
      structure.profile.competencies = bullets(sec.body).map((text) => {
        // "- **Label:** detail" | "- **Label** (detail)" | "- **Label**" | plain text
        const colon = text.match(/^\*\*(.+?):\*\*\s*(.*)$/);
        if (colon) return { label: colon[1].trim(), detail: colon[2].trim() };
        const bold = text.match(/^\*\*(.+?)\*\*\s*(.*)$/);
        if (bold) return { label: bold[1].trim(), detail: bold[2].trim() };
        return { label: text.trim(), detail: '' };
      });
    } else if (/technical skills|core skills/.test(t)) {
      parseSkills(sec.body, structure, uid);
    } else if (/^(professional )?experience$/.test(t)) {
      parseExperience(sec.body, structure, uid);
    } else if (/early career/.test(t)) {
      parseEarlyCareer(sec.body, structure, uid);
    } else if (/^(selected )?projects$/.test(t)) {
      parseProjects(sec.body, structure, uid);
    } else if (/^education$/.test(t)) {
      parseEducation(sec.body, structure, uid);
    } else if (/^languages$/.test(t)) {
      parseLanguages(sec.body, structure, uid);
    } else {
      structure.extraSections.push({ title: sec.title, body: trimBody(sec.body) });
    }
  }

  return structure;
}

// --------------------------------------------------------------- rendering ---

function sortedCompanies(s) {
  const now = new Date();
  const nowKey = now.getFullYear() * 12 + (now.getMonth() + 1);
  const recency = (co) => {
    let k = -1;
    for (const r of co.roles || []) {
      const start = sortKey(r.start);
      const end = r.end ? sortKey(r.end) : nowKey;
      k = Math.max(k, start, end);
    }
    return k;
  };
  return [...(s.companies || [])]
    .filter((co) => (co.roles || []).length)
    .sort((a, b) => recency(b) - recency(a));
}

export function sortedRoles(co) {
  return [...(co.roles || [])].sort((a, b) => sortKey(b.start) - sortKey(a.start));
}

function roleHeading(co, r) {
  const loc = co.location ? `, ${co.location}` : '';
  const head = `${r.title}${EMD}${co.name}${loc}`;
  if (!r.start) return head;
  const end = r.end ? fmtDate(r.end) : 'Present';
  return `${head} (${fmtDate(r.start)} ${EN_DASH} ${end})`;
}

function earlyCareerLine(e) {
  if (!e.title) return e.desc || '';
  const org = [e.org, e.location].filter(Boolean).join(', ');
  const dates = e.start
    ? ` (${fmtDate(e.start)}${e.end ? ` ${EN_DASH} ${fmtDate(e.end)}` : ''})`
    : '';
  const head = `${e.title}${org ? `${EMD}${org}` : ''}${dates}`;
  return `**${head}:**${e.desc ? ` ${e.desc}` : ''}`;
}

function projectLine(pj) {
  const stack = pj.stack ? ` (${pj.stack})` : '';
  const desc = pj.desc ? `${EMD}${pj.desc}` : '';
  const link = pj.link ? `${EMD}[${pj.link.replace(/^https?:\/\//, '')}](${pj.link})` : '';
  return `**${pj.name}${stack}**${desc}${link}`;
}

export function renderMarkdown(s) {
  const p = s.profile || {};
  const out = [];
  out.push(`# ${String(p.name || '').trim()}`.trimEnd() || '#');

  const contact = String(p.contact || '').trim();
  if (contact) out.push('', contact);

  const roles = (p.targetRoles || []).map((x) => String(x).trim()).filter(Boolean);
  if (roles.length) out.push('', '## Target roles', '', roles.join(' · '));

  const summary = String(p.summary || '').trim();
  if (summary) out.push('', '## Professional summary', '', summary);

  const comp = (p.competencies || [])
    .map((c) => (typeof c === 'string' ? { label: c.trim(), detail: '' } : { label: String(c?.label || '').trim(), detail: String(c?.detail || '').trim() }))
    .filter((c) => c.label || c.detail);
  if (comp.length) {
    out.push('', '## Core competencies', '');
    for (const c of comp) {
      // A parenthetical detail keeps the original "**Label** (detail)" shape.
      if (!c.detail) out.push(`- **${c.label}**`);
      else if (c.detail.startsWith('(')) out.push(`- **${c.label}** ${c.detail}`);
      else out.push(`- **${c.label}:** ${c.detail}`);
    }
  }

  const groups = new Map();
  for (const sk of s.skills || []) {
    const label = String(sk.label || '').trim();
    if (!label) continue;
    const cat = String(sk.category || '').trim() || 'General';
    if (!groups.has(cat)) groups.set(cat, []);
    const seen = groups.get(cat);
    if (!seen.some((x) => x.toLowerCase() === label.toLowerCase())) seen.push(label);
  }
  if (groups.size) {
    out.push('', '## Technical skills', '');
    for (const [cat, labels] of groups) out.push(`- **${cat}:** ${labels.join(', ')}`);
  }

  const companies = sortedCompanies(s);
  if (companies.length) {
    out.push('', '## Professional experience');
    for (const co of companies) {
      const list = sortedRoles(co);
      list.forEach((r, idx) => {
        out.push('', `### ${roleHeading(co, r)}`, '');
        if (idx === 0 && co.blurb && co.blurb.trim()) out.push(co.blurb.trim());
        for (const b of r.bullets || []) {
          const text = String(b.text || '').trim();
          if (text) out.push(`- ${text}`);
        }
      });
    }
  }

  const early = s.earlyCareer || [];
  if (early.length) {
    out.push('', '## Early career', '');
    for (const e of early) {
      const line = earlyCareerLine(e);
      if (line) out.push(`- ${line}`);
    }
  }

  const pinned = (s.projects || []).filter((x) => x.pinned);
  if (pinned.length) {
    out.push('', '## Selected projects', '');
    for (const pj of pinned) out.push(`- ${projectLine(pj)}`);
  }

  const edu = s.education || [];
  if (edu.length) {
    out.push('', '## Education');
    for (const e of edu) {
      out.push('', `**${String(e.degree || '').trim()}**`);
      const left = [e.school, e.location].map((x) => String(x || '').trim()).filter(Boolean).join(', ');
      const line = [left, String(e.date || '').trim()].filter(Boolean).join(`${EMD}`);
      if (line) out.push(line);
    }
  }

  const langs = (s.languages || []).map((l) => String(l.text || '').trim()).filter(Boolean);
  if (langs.length) out.push('', '## Languages', '', ...langs.map((l) => `- ${l}`));

  for (const x of s.extraSections || []) {
    const title = String(x.title || '').trim();
    if (!title) continue;
    out.push('', `## ${title}`);
    const body = String(x.body || '').trim();
    if (body) out.push('', body);
  }

  return `${out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

// -------------------------------------------------------------- validation ---

function isNotes(v) {
  return (
    Array.isArray(v) &&
    v.every(
      (n) =>
        n &&
        typeof n === 'object' &&
        typeof n.text === 'string' &&
        typeof n.date === 'string' &&
        n.text.length <= 20_000
    )
  );
}

const isStr = (v) => typeof v === 'string';
const isDate = (v) => v === null || typeof v === 'string';

/** Returns an error message, or null when the structure looks safe to save. */
export function validateStructure(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return 'structure must be an object';

  const profile = s.profile;
  if (!profile || typeof profile !== 'object') return 'profile is required';
  if (!isStr(profile.name)) return 'profile.name must be a string';
  if (!isStr(profile.contact)) return 'profile.contact must be a string';
  if (!isStr(profile.summary)) return 'profile.summary must be a string';
  if (!Array.isArray(profile.targetRoles) || !profile.targetRoles.every(isStr))
    return 'profile.targetRoles must be a string array';
  if (!Array.isArray(profile.competencies)) return 'profile.competencies must be an array';
  for (const c of profile.competencies) {
    if (typeof c === 'string') continue; // tolerated legacy shape
    if (!c || typeof c !== 'object' || !isStr(c.label || '') || !isStr(c.detail || ''))
      return 'profile.competencies entries must be {label, detail}';
  }
  if (profile.notes !== undefined && !isNotes(profile.notes)) return 'profile.notes is invalid';

  const arrays = ['companies', 'skills', 'projects', 'education', 'languages', 'earlyCareer', 'extraSections'];
  for (const key of arrays) {
    if (!Array.isArray(s[key])) return `${key} must be an array`;
  }
  if (!isNotes(s.notes || [])) return 'notes is invalid';

  for (const co of s.companies) {
    if (!co || typeof co !== 'object') return 'company entries must be objects';
    if (!isStr(co.name)) return 'company.name must be a string';
    if (!isStr(co.location || '')) return 'company.location must be a string';
    if (!isStr(co.blurb || '')) return 'company.blurb must be a string';
    if (co.notes !== undefined && !isNotes(co.notes)) return 'company.notes is invalid';
    if (!Array.isArray(co.roles)) return 'company.roles must be an array';
    for (const r of co.roles) {
      if (!r || typeof r !== 'object') return 'role entries must be objects';
      if (!isStr(r.title)) return 'role.title must be a string';
      if (!isDate(r.start)) return 'role.start must be a string or null';
      if (!isDate(r.end)) return 'role.end must be a string or null';
      if (r.notes !== undefined && !isNotes(r.notes)) return 'role.notes is invalid';
      if (r.skillNotes !== undefined && !isNotes(r.skillNotes)) return 'role.skillNotes is invalid';
      if (!Array.isArray(r.skills) || !r.skills.every(isStr)) return 'role.skills must be a string array';
      if (!Array.isArray(r.projects) || !r.projects.every(isStr)) return 'role.projects must be a string array';
      if (!Array.isArray(r.bullets)) return 'role.bullets must be an array';
      for (const b of r.bullets) {
        if (!b || typeof b !== 'object' || !isStr(b.text)) return 'bullet.text must be a string';
        if (b.notes !== undefined && !isNotes(b.notes)) return 'bullet.notes is invalid';
      }
    }
  }

  for (const sk of s.skills) {
    if (!sk || typeof sk !== 'object' || !isStr(sk.label)) return 'skill.label must be a string';
    if (sk.category !== undefined && !isStr(sk.category)) return 'skill.category must be a string';
  }
  for (const pj of s.projects) {
    if (!pj || typeof pj !== 'object' || !isStr(pj.name)) return 'project.name must be a string';
    if (pj.notes !== undefined && !isNotes(pj.notes)) return 'project.notes is invalid';
  }
  for (const e of s.education) {
    if (!e || typeof e !== 'object' || !isStr(e.degree)) return 'education.degree must be a string';
    if (e.notes !== undefined && !isNotes(e.notes)) return 'education.notes is invalid';
  }
  for (const l of s.languages) {
    if (!l || typeof l !== 'object' || !isStr(l.text)) return 'language.text must be a string';
    if (l.notes !== undefined && !isNotes(l.notes)) return 'language.notes is invalid';
  }
  for (const e of s.earlyCareer) {
    if (!e || typeof e !== 'object') return 'earlyCareer entries must be objects';
    if (e.notes !== undefined && !isNotes(e.notes)) return 'earlyCareer.notes is invalid';
  }
  for (const x of s.extraSections) {
    if (!x || typeof x !== 'object' || !isStr(x.title) || !isStr(x.body || ''))
      return 'extraSections entries must have title/body strings';
  }
  return null;
}
