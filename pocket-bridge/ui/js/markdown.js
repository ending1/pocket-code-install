// Pocket Code web UI: markdown for Claude's answers (a GitHub-flavoured subset).
// parseMarkdown(text) -> block tree (pure, no DOM; node tests require this file).
// renderMarkdown(text) -> DocumentFragment. Nodes are built with h()/text nodes,
// never innerHTML, so nothing in the text can become markup.
//
// Blocks: fenced code (``` or ~~~, an unclosed fence runs to the end while streaming),
// headings, rules, quotes, lists (nested by indent, task boxes), tables, paragraphs.
// Inline: code, bold, italic, strike, [links](http...), bare http(s) URLs, line breaks.

const MD_FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
const MD_HEADING = /^ {0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/;
const MD_RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const MD_QUOTE = /^ {0,3}> ?/;
const MD_ITEM = /^( {0,12})([-*+]|\d{1,9}[.)])(?:[ \t]+(.*))?$/;
const MD_TABLE_SEP = /^ {0,3}\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

function mdSplitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '', tick = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && s[i + 1] === '|') { cur += '|'; i++; continue; }
    if (ch === '`') tick ^= 1;
    if (ch === '|' && !tick) { cells.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function mdIsTableStart(lines, i) {
  if (i + 1 >= lines.length || !lines[i].includes('|')) return false;
  if (!MD_TABLE_SEP.test(lines[i + 1]) || !lines[i + 1].includes('-')) return false;
  const head = mdSplitRow(lines[i]), sep = mdSplitRow(lines[i + 1]);
  return head.length === sep.length && (head.length > 1 || lines[i + 1].includes('|'));
}

function mdStartsBlock(lines, i) {
  const l = lines[i];
  return MD_FENCE.test(l) || MD_HEADING.test(l) || MD_RULE.test(l) || MD_QUOTE.test(l) ||
    (MD_ITEM.test(l) && MD_ITEM.exec(l)[3] != null) || mdIsTableStart(lines, i);
}

const mdIndent = (l) => l.match(/^[ \t]*/)[0].replace(/\t/g, '    ').length;
function mdDedent(l, n) {
  let i = 0, w = 0;
  while (i < l.length && w < n && (l[i] === ' ' || l[i] === '\t')) { w += l[i] === '\t' ? 4 : 1; i++; }
  return l.slice(i);
}

function parseBlocks(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    let m;
    if ((m = MD_FENCE.exec(line))) {
      const fence = m[1], body = [];
      i++;
      while (i < lines.length && !(lines[i].trim().startsWith(fence[0].repeat(fence.length)) && /^\s*[`~]+\s*$/.test(lines[i]))) body.push(lines[i++]);
      i++; // closing fence (or past the end)
      out.push({ t: 'code', lang: m[2].toLowerCase(), text: body.join('\n') });
      continue;
    }
    if ((m = MD_HEADING.exec(line))) { out.push({ t: 'h', level: m[1].length, inl: parseInline(m[2] || '') }); i++; continue; }
    if (MD_RULE.test(line)) { out.push({ t: 'hr' }); i++; continue; }
    if (MD_QUOTE.test(line)) {
      const body = [];
      while (i < lines.length && lines[i].trim() && MD_QUOTE.test(lines[i])) body.push(lines[i++].replace(MD_QUOTE, ''));
      out.push({ t: 'quote', kids: parseBlocks(body) });
      continue;
    }
    if (mdIsTableStart(lines, i)) {
      const head = mdSplitRow(lines[i]);
      const align = mdSplitRow(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : ''));
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|') && !MD_FENCE.test(lines[i])) {
        const cells = mdSplitRow(lines[i++]);
        while (cells.length < head.length) cells.push('');
        rows.push(cells.slice(0, head.length).map(parseInline));
      }
      out.push({ t: 'table', align, head: head.map(parseInline), rows });
      continue;
    }
    if ((m = MD_ITEM.exec(line)) && m[3] != null) {
      const base = mdIndent(line);
      const ordered = /\d/.test(m[2]);
      const list = { t: 'list', ordered, start: ordered ? parseInt(m[2], 10) : 1, items: [] };
      while (i < lines.length) {
        const im = MD_ITEM.exec(lines[i]);
        if (!im || im[3] == null || mdIndent(lines[i]) !== base || /\d/.test(im[2]) !== ordered) break;
        const contentIndent = base + im[2].length + 1;
        const body = [im[3]];
        i++;
        while (i < lines.length) {
          const l = lines[i];
          if (!l.trim()) {
            // a blank line ends the item unless the next line is indented into it
            let j = i + 1;
            while (j < lines.length && !lines[j].trim()) j++;
            if (j < lines.length && mdIndent(lines[j]) > base) { while (i < j) { body.push(''); i++; } continue; }
            break;
          }
          if (mdIndent(l) > base) { body.push(mdDedent(l, contentIndent)); i++; continue; }
          if (MD_ITEM.test(l) || mdStartsBlock(lines, i)) break;
          body.push(l.trim()); i++; // lazy continuation of the item's paragraph
        }
        let task = null;
        const tm = /^\[([ xX])\][ \t]+/.exec(body[0]);
        if (tm) { task = tm[1] !== ' '; body[0] = body[0].slice(tm[0].length); }
        list.items.push({ task, kids: parseBlocks(body) });
        while (i < lines.length && !lines[i].trim()) {
          let j = i + 1;
          while (j < lines.length && !lines[j].trim()) j++;
          const nm = j < lines.length && MD_ITEM.exec(lines[j]);
          if (nm && mdIndent(lines[j]) === base) i = j; else break;
        }
      }
      out.push(list);
      continue;
    }
    const para = [line.trim()];
    i++;
    while (i < lines.length && lines[i].trim() && !mdStartsBlock(lines, i)) para.push(lines[i++].trim());
    out.push({ t: 'p', inl: parseInline(para.join('\n')) });
  }
  return out;
}

function parseMarkdown(text) {
  return parseBlocks(String(text || '').replace(/\r\n?/g, '\n').split('\n'));
}

// ---- inline
const MD_URL = /^https?:\/\/[^\s<>]*[^\s<>.,;:!?)\]'"’”]/;
function mdSafeUrl(u) { return /^https?:\/\//i.test(u) ? u : null; }

function parseInline(s) {
  const out = [];
  let buf = '';
  const flush = () => { if (buf) { out.push(buf); buf = ''; } };
  let i = 0;
  while (i < s.length) {
    const ch = s[i], rest = s.slice(i);
    let m;
    if (ch === '\\' && i + 1 < s.length && /[\\`*_{}\[\]()#+\-.!|~>]/.test(s[i + 1])) { buf += s[i + 1]; i += 2; continue; }
    if (ch === '\n') { flush(); out.push({ t: 'br' }); i++; continue; }
    if (ch === '`' && (m = /^(`+)([^]*?[^`])\1(?!`)/.exec(rest))) {
      flush(); out.push({ t: 'code', text: m[2].replace(/\n/g, ' ').replace(/^ (.*) $/, '$1') }); i += m[0].length; continue;
    }
    if (ch === '[' && (m = /^\[([^\]\n]+)\]\(\s*<?([^\s()<>]+)>?(?:\s+"[^"]*")?\s*\)/.exec(rest))) {
      const href = mdSafeUrl(m[2]);
      flush();
      if (href) out.push({ t: 'a', href, kids: parseInline(m[1]) });
      else out.push(...parseInline(m[1]));
      i += m[0].length; continue;
    }
    if ((ch === 'h' || ch === 'H') && (i === 0 || /[\s(（<]/.test(s[i - 1])) && (m = MD_URL.exec(rest))) {
      flush(); out.push({ t: 'a', href: m[0], kids: [m[0]] }); i += m[0].length; continue;
    }
    if ((ch === '*' || ch === '_' || ch === '~') && (m = mdEmphasis(s, i))) {
      flush(); out.push({ t: m.t, kids: parseInline(m.inner) }); i = m.end; continue;
    }
    buf += ch; i++;
  }
  flush();
  return out;
}

// **bold**, __bold__, *italic*, _italic_, ~~strike~~ starting at i, or null.
function mdEmphasis(s, i) {
  const two = s.slice(i, i + 2);
  const kinds = two === '**' || two === '__' ? [[two, 'b']] : two === '~~' ? [['~~', 's']] : [];
  if (s[i] === '*' || s[i] === '_') kinds.push([s[i], 'i']);
  for (const [mark, t] of kinds) {
    const from = i + mark.length;
    if (from >= s.length || /\s/.test(s[from])) continue;
    // _ inside a word (snake_case) is not emphasis
    if (mark[0] === '_' && i > 0 && /[\p{L}\p{N}]/u.test(s[i - 1])) continue;
    let j = from;
    while ((j = s.indexOf(mark, j + 1)) !== -1) {
      if (s[j - 1] === '\\' || /\s/.test(s[j - 1])) continue;
      if (mark.length === 1 && s[j + 1] === mark) { j++; continue; } // part of ** inside *...*
      if (mark[0] === '_' && j + mark.length < s.length && /[\p{L}\p{N}]/u.test(s[j + mark.length])) continue;
      const inner = s.slice(from, j);
      if (!inner || inner.includes('\n\n')) break;
      return { t, inner, end: j + mark.length };
    }
  }
  return null;
}

// ---- DOM (browser only)
const SQL_LANGS = /^(sql|plsql|pgsql|postgres|postgresql|mysql|mariadb|oracle|sqlite|tibero)$/;

function mdInlineNodes(list) {
  return list.map((n) => {
    if (typeof n === 'string') return document.createTextNode(n);
    if (n.t === 'br') return h('br');
    if (n.t === 'code') return h('code', null, n.text);
    if (n.t === 'a') return h('a', { href: n.href, target: '_blank', rel: 'noopener noreferrer' }, ...mdInlineNodes(n.kids));
    return h(n.t === 'b' ? 'strong' : n.t === 'i' ? 'em' : 'del', null, ...mdInlineNodes(n.kids));
  });
}

function mdBlockNodes(blocks, tight) {
  const out = [];
  for (const b of blocks) {
    if (b.t === 'p') { if (tight) out.push(...mdInlineNodes(b.inl)); else out.push(h('p', null, ...mdInlineNodes(b.inl))); }
    else if (b.t === 'h') out.push(h('div', { class: 'md-h md-h' + b.level }, ...mdInlineNodes(b.inl)));
    else if (b.t === 'hr') out.push(h('hr', { class: 'md-hr' }));
    else if (b.t === 'quote') out.push(h('blockquote', { class: 'md-quote' }, ...mdBlockNodes(b.kids)));
    else if (b.t === 'code') {
      const pre = h('pre', null, h('code', null, b.text));
      // SQL from Claude goes to the query editor, never straight to the database.
      if (SQL_LANGS.test(b.lang) && b.text.trim() && typeof sqlFromChat === 'function') {
        const code = b.text;
        out.push(h('div', { class: 'code-wrap' }, pre, h('div', { class: 'code-acts' }, h('button', { class: 'btn small', onclick: () => sqlFromChat(code) }, '쿼리 편집기로'))));
      } else out.push(pre);
    } else if (b.t === 'list') {
      const attrs = { class: 'md-list' };
      if (b.ordered && b.start !== 1) attrs.start = String(b.start);
      out.push(h(b.ordered ? 'ol' : 'ul', attrs, ...b.items.map((it) => {
        const oneLine = it.kids.length <= 1 || (it.kids[0].t === 'p' && it.kids.slice(1).every((k) => k.t === 'list'));
        const kids = mdBlockNodes(it.kids, oneLine);
        if (it.task != null) {
          return h('li', { class: 'md-task' }, h('span', { class: 'md-box' + (it.task ? ' on' : '') }, it.task ? '✓' : ''), ...kids);
        }
        return h('li', null, ...kids);
      })));
    } else if (b.t === 'table') {
      const cell = (tag, inl, k) => h(tag, b.align[k] ? { class: 'md-' + b.align[k] } : null, ...mdInlineNodes(inl));
      out.push(h('div', { class: 'md-table-wrap' }, h('table', { class: 'md-table' },
        h('thead', null, h('tr', null, ...b.head.map((c, k) => cell('th', c, k)))),
        h('tbody', null, ...b.rows.map((r) => h('tr', null, ...r.map((c, k) => cell('td', c, k))))))));
    }
  }
  return out;
}

function renderMarkdown(text) {
  const frag = document.createDocumentFragment();
  frag.append(...mdBlockNodes(parseMarkdown(text)));
  return frag;
}

if (typeof module !== 'undefined' && module.exports) module.exports = { parseMarkdown, parseInline };
