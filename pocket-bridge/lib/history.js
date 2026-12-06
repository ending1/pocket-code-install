// pocket-bridge: Past conversations on disk: the list, search, and the transcript of a session.
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const readline = require('readline');
const {
  HttpError, convNames
} = require('./core');
const Changes = require('./changes');
const Server = require('../server');

// ---------------------------------------------------------------- history (past sessions on disk)

async function listHistory(cwd, limit) {
  const dir = path.join(os.homedir(), '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  let names;
  try { names = await fsp.readdir(dir); } catch { return []; }
  const items = [];
  for (const n of names) {
    if (!n.endsWith('.jsonl')) continue;
    const full = path.join(dir, n);
    const st = await fsp.stat(full);
    items.push({ id: n.slice(0, -6), mtime: st.mtimeMs, size: st.size, full });
  }
  items.sort((a, b) => b.mtime - a.mtime);
  const out = items.slice(0, limit);
  for (const it of out) {
    it.preview = await firstUserText(it.full);
    it.name = convNames.get(it.id) || null;
    it.live = Server.sessions.has(it.id) && Server.sessions.get(it.id).status !== 'exited';
    delete it.full;
  }
  return out;
}

async function firstUserText(file) {
  let fh;
  try {
    fh = await fsp.open(file, 'r');
    const buf = Buffer.alloc(64 * 1024);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    for (const line of buf.slice(0, bytesRead).toString('utf8').split('\n')) {
      try {
        const m = JSON.parse(line);
        if (m.type !== 'user' || !m.message) continue;
        const c = m.message.content;
        const t = typeof c === 'string' ? c : (Array.isArray(c) ? (c.find((x) => x.type === 'text') || {}).text : '');
        if (t) return t.slice(0, 200);
      } catch {
        // A first message with photos is one line far longer than this read; its text
        // comes after the image data, so show a marker instead of nothing.
        if (line.startsWith('{') && /"type":"user"/.test(line) && /"type":"image"/.test(line)) return '[사진]';
      }
    }
  } catch { /* unreadable */ } finally { if (fh) await fh.close(); }
  return '';
}

// ---------------------------------------------------------------- search past conversations

// Looks through the CLI's transcripts, newest first, for what the user wrote, Claude's
// answers, and the commands and files of tool calls (not tool output, which is mostly
// file contents). A time and file budget keeps a phone from stalling; the answer says
// when it stopped early. cwd null = every folder.
const SEARCH_MAX_FILES = 400;
const SEARCH_BUDGET_MS = 8000;
const SEARCH_MAX_LINE = 2 * 1024 * 1024; // longer lines are photos (base64)

function searchableText(m) {
  if (!m || !m.message || m.isMeta || m.isSidechain) return '';
  const c = m.message.content;
  if (m.type === 'user') {
    const t = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x) => x.type === 'text').map((x) => x.text).join('\n') : '';
    return INTERNAL_USER_TEXT.test(t) ? '' : t;
  }
  if (m.type === 'assistant' && Array.isArray(c)) {
    return c.map((x) => (x.type === 'text' ? x.text
      : x.type === 'tool_use' && x.input ? [x.input.command, x.input.file_path, x.input.pattern, x.input.description, x.input.url].filter((v) => typeof v === 'string').join(' ')
        : '')).join('\n');
  }
  return '';
}

function snippetAt(text, idx, len) {
  const from = Math.max(0, idx - 40);
  const to = Math.min(text.length, idx + len + 60);
  return (from > 0 ? '…' : '') + text.slice(from, to).replace(/\s+/g, ' ') + (to < text.length ? '…' : '');
}

async function searchFile(file, needle, deadline) {
  let hits = 0; let snippet = null; let role = null; let cwd = null; let cutShort = false;
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (Date.now() > deadline) { cutShort = true; break; }
      if (!cwd && line.length < SEARCH_MAX_LINE) { const mc = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(line); if (mc) { try { cwd = JSON.parse('"' + mc[1] + '"'); } catch { /* odd */ } } }
      if (line.length > SEARCH_MAX_LINE || !line.toLowerCase().includes(needle)) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      const text = searchableText(m);
      const i = text.toLowerCase().indexOf(needle);
      if (i < 0) continue;
      hits++;
      if (!snippet) { snippet = snippetAt(text, i, needle.length); role = m.type; }
    }
  } finally { rl.close(); }
  return { hits, snippet, role, cwd, cutShort };
}

async function searchHistory(q, cwd, limit) {
  const needle = String(q || '').trim().toLowerCase();
  if (needle.length < 2) throw new HttpError(400, 'search needs at least 2 characters');
  if (needle.length > 200) throw new HttpError(400, 'search text is too long');
  const started = Date.now();
  let dirs;
  try { dirs = cwd ? [cwd.replace(/[^A-Za-z0-9]/g, '-')] : await fsp.readdir(PROJECTS_DIR); } catch { dirs = []; }
  const files = [];
  for (const d of dirs) {
    let names; try { names = await fsp.readdir(path.join(PROJECTS_DIR, d)); } catch { continue; }
    for (const n of names) {
      if (!n.endsWith('.jsonl') || !Changes.UUID_RE.test(n.slice(0, -6))) continue;
      const full = path.join(PROJECTS_DIR, d, n);
      try { const st = await fsp.stat(full); if (st.isFile()) files.push({ id: n.slice(0, -6), full, mtime: st.mtimeMs }); } catch { /* gone */ }
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const results = []; let scanned = 0; let partial = false;
  for (const f of files) {
    if (results.length >= limit) { partial = 'limit'; break; }
    if (scanned >= SEARCH_MAX_FILES || Date.now() - started > SEARCH_BUDGET_MS) { partial = 'budget'; break; }
    scanned++;
    const name = convNames.get(f.id) || null;
    const nameHit = name && name.toLowerCase().includes(needle);
    let r;
    try { r = await searchFile(f.full, needle, started + SEARCH_BUDGET_MS); } catch { continue; }
    if (r.cutShort) partial = 'budget';
    if (!r.hits && !nameHit) continue;
    results.push({
      id: f.id, mtime: f.mtime, cwd: r.cwd, name, preview: await firstUserText(f.full),
      snippet: r.snippet || name, role: r.role || 'name', hits: r.hits,
      live: Server.sessions.has(f.id) && Server.sessions.get(f.id).status !== 'exited',
    });
  }
  return { q: needle, scanned, total: files.length, partial, ms: Date.now() - started, results };
}

// ---------------------------------------------------------------- transcript (earlier turns of a session)

const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
const MAX_RESULT_CHARS = 20000;

async function findTranscript(id) {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  let dirs;
  try { dirs = await fsp.readdir(PROJECTS_DIR); } catch { return null; }
  for (const d of dirs) {
    const f = path.join(PROJECTS_DIR, d, id + '.jsonl');
    try { await fsp.access(f); return f; } catch { /* not here */ }
  }
  return null;
}

function blockText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => (b.type === 'text' ? b.text : b.type === 'image' ? '[이미지]' : '[' + b.type + ']')).join('\n');
}

const INTERNAL_USER_TEXT = /^\s*(<(command-|local-command|system-reminder|bash-|task-notification)|\[Pocket Code 앱 알림\])/;

// Turns the CLI's JSONL log into the items the UI draws: user text, assistant
// text, tool calls and their results. Everything else in the log is internal.
async function readTranscript(id, limit = 600) {
  const file = await findTranscript(id);
  if (!file) return { found: false, total: 0, items: [] };
  const st = await fsp.stat(file);
  let text;
  if (st.size > MAX_TRANSCRIPT_BYTES) {
    const fh = await fsp.open(file, 'r');
    try {
      const buf = Buffer.alloc(MAX_TRANSCRIPT_BYTES);
      await fh.read(buf, 0, buf.length, st.size - buf.length);
      text = buf.toString('utf8');
      text = text.slice(text.indexOf('\n') + 1); // drop the cut first line
    } finally { await fh.close(); }
  } else {
    text = await fsp.readFile(file, 'utf8');
  }
  const items = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    if ((m.type !== 'user' && m.type !== 'assistant') || m.isSidechain || m.isMeta || m.isApiErrorMessage || !m.message) continue;
    if (m.message.model === '<synthetic>') continue; // filler the CLI writes itself, e.g. "No response requested."
    const ts = Date.parse(m.timestamp) || 0;
    const c = m.message.content;
    if (m.type === 'user') {
      if (typeof c === 'string') { if (c.trim() && !INTERNAL_USER_TEXT.test(c)) items.push({ t: 'user', text: c, ts, id: m.uuid }); continue; }
      if (!Array.isArray(c)) continue;
      const userText = [];
      for (const b of c) {
        if (b.type === 'tool_result') {
          let r = blockText(b.content);
          if (r.length > MAX_RESULT_CHARS) r = r.slice(0, MAX_RESULT_CHARS) + '\n…(생략)';
          items.push({ t: 'tool_result', toolUseId: b.tool_use_id, isError: Boolean(b.is_error), text: r, ts });
        } else if (b.type === 'text' && b.text.trim() && !INTERNAL_USER_TEXT.test(b.text)) userText.push(b.text);
        else if (b.type === 'image') userText.push('[이미지]');
      }
      if (userText.length) items.push({ t: 'user', text: userText.join('\n'), ts, id: m.uuid });
    } else if (Array.isArray(c)) {
      for (const b of c) {
        if (b.type === 'text' && b.text.trim()) items.push({ t: 'text', text: b.text, ts });
        else if (b.type === 'tool_use') items.push({ t: 'tool_use', id: b.id, name: b.name, input: b.input, ts });
      }
    }
  }
  return { found: true, total: items.length, items: items.slice(-limit) };
}

module.exports.findTranscript = findTranscript;
module.exports.listHistory = listHistory;
module.exports.readTranscript = readTranscript;
module.exports.searchHistory = searchHistory;
