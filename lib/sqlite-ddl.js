// Lexer-aware Postgres → SQLite migration DDL translator with fail-fast guard.
// Only rewrites outside SQL comments (--, /* */) and quoted literals ('...', "..."),
// and rejects unsupported Postgres-only DDL instead of letting SQLite silently
// accept broken types or syntax.

const UNSUPPORTED_DDL = [
  ['dollar-quoted block (DO $$ / $tag$)', /\$\$|\$[A-Za-z_][A-Za-z0-9_]*\$/],
  ['TIMESTAMPTZ / TIMESTAMP WITH TIME ZONE', /\bTIMESTAMPTZ\b|\bTIMESTAMP\s+WITH(?:OUT)?\s+TIME\s+ZONE\b/i],
  ['SERIAL / SMALLSERIAL / non-PK BIGSERIAL', /\b(?:SMALL|BIG)?SERIAL\b/i],
  ['Postgres array type ([])', /\b(?:TEXT|INTEGER|INT|BIGINT|SMALLINT|BOOLEAN|UUID|VARCHAR|NUMERIC|JSONB?)\s*\[\s*\]/i],
  ['now() function', /\bnow\s*\(\s*\)/i],
  ['Postgres type cast (::)', /::/],
  ['ALTER COLUMN', /\bALTER\s+COLUMN\b/i],
  ['DROP CONSTRAINT', /\bDROP\s+CONSTRAINT\b/i],
  ['CREATE EXTENSION / TYPE', /\bCREATE\s+(?:EXTENSION|TYPE)\b/i],
  ['GENERATED ... AS IDENTITY', /\bGENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\s+AS\s+IDENTITY\b/i],
  ['index USING method', /\bUSING\s+(?:BTREE|HASH|GIST|SPGIST|GIN|BRIN)\b/i],
  ['ILIKE operator', /\bILIKE\b/i],
];

/** Split SQL into code spans and verbatim comments/quoted literals. */
function tokenizeSql(sql) {
  const segments = [];
  let i = 0;
  let codeStart = 0;
  const n = sql.length;

  const pushCode = (end) => {
    if (end > codeStart) segments.push({ type: 'code', text: sql.slice(codeStart, end) });
  };

  while (i < n) {
    const c = sql[i];
    const next = sql[i + 1];

    // Single-line comment: -- ... \n
    if (c === '-' && next === '-') {
      pushCode(i);
      const nl = sql.indexOf('\n', i + 2);
      const end = nl === -1 ? n : nl + 1;
      segments.push({ type: 'literal', text: sql.slice(i, end) });
      i = end;
      codeStart = i;
      continue;
    }

    // Block comment: /* ... */
    if (c === '/' && next === '*') {
      pushCode(i);
      const close = sql.indexOf('*/', i + 2);
      const end = close === -1 ? n : close + 2;
      segments.push({ type: 'literal', text: sql.slice(i, end) });
      i = end;
      codeStart = i;
      continue;
    }

    // Single-quoted string or double-quoted identifier (with '' / "" escapes)
    if (c === "'" || c === '"') {
      pushCode(i);
      const quote = c;
      let j = i + 1;
      while (j < n) {
        if (sql[j] === quote) {
          if (sql[j + 1] === quote) { j += 2; continue; }
          j++;
          break;
        }
        j++;
      }
      segments.push({ type: 'literal', text: sql.slice(i, j) });
      i = j;
      codeStart = i;
      continue;
    }

    i++;
  }

  pushCode(n);
  return segments;
}

function rewriteCodeSegment(code) {
  return code
    .replace(/\bBIGSERIAL\s+PRIMARY\s+KEY\b/gi, 'INTEGER PRIMARY KEY AUTOINCREMENT')
    .replace(/\bJSONB\b/gi, 'TEXT')
    .replace(/\bBOOLEAN\s+NOT\s+NULL\s+DEFAULT\s+false\b/gi, 'INTEGER NOT NULL DEFAULT 0')
    .replace(/\bBOOLEAN\s+NOT\s+NULL\s+DEFAULT\s+true\b/gi, 'INTEGER NOT NULL DEFAULT 1')
    .replace(/\bBOOLEAN\b/gi, 'INTEGER')
    .replace(/ALTER\s+TABLE\s+(\S+)\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+/gi, 'ALTER TABLE $1 ADD COLUMN ');
}

/**
 * Translate Postgres migration DDL into SQLite-compatible DDL.
 * Comments and string/identifier literals are preserved verbatim.
 * Throws if unsupported Postgres-only DDL remains in code segments.
 */
export function toSqliteMigrationSql(sql, filename = 'migration') {
  const segments = tokenizeSql(String(sql));
  const unsupported = [];
  const translated = segments.map((seg) => {
    if (seg.type !== 'code') return seg.text;
    const out = rewriteCodeSegment(seg.text);
    for (const [label, re] of UNSUPPORTED_DDL) {
      if (re.test(out) && !unsupported.includes(label)) unsupported.push(label);
    }
    return out;
  });

  if (unsupported.length) {
    const sidecar = filename.replace(/\.sql$/i, '.sqlite.sql');
    throw new Error(
      `Unsupported Postgres DDL for SQLite in ${filename}: ${unsupported.join(', ')}. ` +
      `Add a dialect-specific sidecar (${sidecar}) or rewrite using portable SQL.`
    );
  }

  return translated.join('');
}
