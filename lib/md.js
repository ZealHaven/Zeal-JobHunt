// Minimal Markdown → HTML converter used for PDF export (headless Chrome).
// Supports what the generators emit: headings, nested lists, quotes, hr,
// bold/italic/code/links and paragraphs (wrapped lines are joined).

const esc = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function inline(s) {
  return esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2">$1</a>');
}

export function mdToHtml(src) {
  const out = [];
  const stack = []; // open lists: { type: 'ul'|'ol', indent }
  let para = [];

  const flushPara = () => {
    if (para.length) {
      out.push(`<p>${inline(para.join(' '))}</p>`);
      para = [];
    }
  };
  const closeTo = (indent) => {
    while (stack.length && stack[stack.length - 1].indent >= indent) {
      out.push(`</${stack.pop().type}>`);
    }
  };

  for (const raw of String(src || '').split('\n')) {
    const line = raw.replace(/\s+$/, '');
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    const li = line.match(/^(\s*)[-*+]\s+(.*)$/);
    const oli = line.match(/^(\s*)\d+[.)]\s+(.*)$/);
    const item = li || oli;

    if (h) {
      flushPara();
      closeTo(0);
      const lvl = Math.min(h[1].length, 4);
      out.push(`<h${lvl}>${inline(h[2])}</h${lvl}>`);
    } else if (/^\s*(---|\*\*\*|___)\s*$/.test(line)) {
      flushPara();
      closeTo(0);
      out.push('<hr/>');
    } else if (/^\s*>\s?/.test(line)) {
      flushPara();
      closeTo(0);
      out.push(`<blockquote>${inline(line.replace(/^\s*>\s?/, ''))}</blockquote>`);
    } else if (item) {
      flushPara();
      const indent = (item[1] || '').replace(/\t/g, '  ').length;
      const type = li ? 'ul' : 'ol';
      // Close deeper lists, or a same-level list of the other type.
      while (
        stack.length &&
        (stack[stack.length - 1].indent > indent ||
          (stack[stack.length - 1].indent === indent && stack[stack.length - 1].type !== type))
      ) {
        out.push(`</${stack.pop().type}>`);
      }
      if (!stack.length || stack[stack.length - 1].indent < indent) {
        stack.push({ type, indent });
        out.push(`<${type}>`);
      }
      out.push(`<li>${inline(item[2])}</li>`);
    } else if (!line.trim()) {
      flushPara();
      closeTo(0);
    } else {
      para.push(line);
    }
  }
  flushPara();
  closeTo(0);
  return out.join('\n');
}
