// Pocket bridge: add-on file converters ("추가 모듈").
//
// A module is a .js file the user puts in <state>/ext/ (POCKET_EXT_DIR). The bridge loads
// them at start and never downloads or updates them: formats that cannot ship with the
// public bridge (a company's own document formats) live there. A module exports
//   { name, version, converters: [{ id, label,
//       detect(head: Buffer, file) -> null | { label, ext? },     head: the first 64 KB
//       async convert(file, { maxBytes }) -> { data: Buffer, ext, label?, steps?: [string] } }] }
// The app asks /api/ext/detect when it opens a file; /api/ext/convert writes the result
// next to the inbox (<inbox>/converted/) so the phone's own apps can open it.
// A module runs inside the bridge with its rights: only put in files you trust.
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { CONFIG, HttpError, log, safePath } = require('./core');

const EXT_DIR = process.env.POCKET_EXT_DIR || path.join(CONFIG.stateDir, 'ext');
const OUT_DIR = path.join(CONFIG.inbox, 'converted');
const HEAD_BYTES = 64 * 1024;
const MAX_IN = 200 * 1024 * 1024;
const MAX_OUT = 100 * 1024 * 1024; // a phone: input and output are both in memory
const KEEP_MS = 7 * 24 * 3600 * 1000;

let mods = null; const errors = [];
function load() {
  if (mods) return mods;
  mods = [];
  let files = [];
  try { files = fs.readdirSync(EXT_DIR).filter((f) => /\.js$/.test(f)).sort(); } catch { return mods; }
  for (const f of files) {
    try {
      const m = require(path.join(EXT_DIR, f));
      const convs = Array.isArray(m && m.converters) ? m.converters.filter((c) => c && typeof c.id === 'string' && typeof c.detect === 'function' && typeof c.convert === 'function') : [];
      if (!convs.length) throw new Error('no converters');
      mods.push({ file: f, name: String(m.name || f).slice(0, 80), version: String(m.version || '').slice(0, 40), converters: convs });
      log('ext: loaded', f, m.version || '');
    } catch (e) { errors.push({ file: f, error: String(e.message || e).slice(0, 300) }); log('ext: failed to load', f, String(e.message || e).slice(0, 200)); }
  }
  return mods;
}

function list() {
  return {
    dir: EXT_DIR,
    modules: load().map((m) => ({ file: m.file, name: m.name, version: m.version, converters: m.converters.map((c) => ({ id: c.id, label: String(c.label || c.id) })) })),
    errors,
  };
}

async function readHead(file) {
  const fh = await fsp.open(file, 'r');
  try { const b = Buffer.alloc(HEAD_BYTES); const { bytesRead } = await fh.read(b, 0, HEAD_BYTES, 0); return b.subarray(0, bytesRead); } finally { await fh.close(); }
}

async function find(p) {
  const real = await safePath(String(p || ''));
  const st = await fsp.stat(real);
  if (!st.isFile()) throw new HttpError(400, 'not a file');
  if (!load().length) return { real, st, hit: null };
  const head = await readHead(real);
  for (const m of mods) {
    for (const c of m.converters) {
      let r = null;
      try { r = await c.detect(head, real); } catch (e) { log('ext: detect failed', m.file, c.id, String(e.message || e).slice(0, 200)); }
      if (r) return { real, st, hit: { m, c, r } };
    }
  }
  return { real, st, hit: null };
}

async function detect(b) {
  const { hit, st } = await find(b.path);
  if (!hit) return { match: null };
  return { match: { module: hit.m.name, id: hit.c.id, label: String(hit.r.label || hit.c.label || hit.c.id).slice(0, 200), size: st.size } };
}

async function convert(b) {
  const { real, st, hit } = await find(b.path);
  if (!hit) throw new HttpError(415, '이 파일을 다룰 추가 모듈이 없습니다');
  if (st.size > MAX_IN) throw new HttpError(413, `파일이 너무 큽니다 (${Math.round(MAX_IN / 1048576)}MB 초과)`);
  let r;
  try { r = await hit.c.convert(real, { maxBytes: MAX_OUT }); } catch (e) { throw new HttpError(422, '변환하지 못했습니다: ' + String(e.message || e).slice(0, 300)); }
  if (!r || !Buffer.isBuffer(r.data)) throw new HttpError(422, '변환 결과가 없습니다');
  const ext = String(r.ext || 'bin').replace(/[^\w]/g, '').slice(0, 10) || 'bin';
  await fsp.mkdir(OUT_DIR, { recursive: true });
  await sweep();
  let base = path.basename(real).replace(/\.[^.]*$/, '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_') || 'file';
  while (Buffer.byteLength(base) > 150) base = base.slice(0, -1); // names are limited in bytes (255), Korean is 3 each
  let out = null;
  for (let n = 0; n < 50 && !out; n++) {
    const cand = path.join(OUT_DIR, `${base}${n ? '-' + n : ''}.${ext}`);
    try { await fsp.writeFile(cand, r.data, { flag: 'wx' }); out = cand; } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  if (!out) throw new HttpError(409, '같은 이름의 변환 파일이 너무 많습니다');
  return { path: out, bytes: r.data.length, label: String(r.label || hit.r.label || '').slice(0, 200), steps: Array.isArray(r.steps) ? r.steps.map(String).slice(0, 10) : [] };
}

// Converted copies are kept for a week. Not through links: converted/ pointing elsewhere is left alone.
async function sweep() {
  try {
    if ((await fsp.lstat(OUT_DIR)).isSymbolicLink()) return;
    for (const f of await fsp.readdir(OUT_DIR)) {
      const p = path.join(OUT_DIR, f);
      const st = await fsp.lstat(p).catch(() => null);
      if (st && st.isFile() && Date.now() - st.mtimeMs > KEEP_MS) await fsp.rm(p, { force: true });
    }
  } catch { /* none yet */ }
}

async function handle(method, parts, b) {
  const op = parts[2];
  if (method === 'GET' && !op) return list();
  if (method === 'POST' && op === 'detect') return detect(b);
  if (method === 'POST' && op === 'convert') return convert(b);
  throw new HttpError(404, 'not found');
}

module.exports = { handle, list, load, EXT_DIR, OUT_DIR };
