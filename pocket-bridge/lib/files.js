// pocket-bridge: The file API (list, read, write, upload, search), limited to the root folders.
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const {
  CONFIG, HttpError, inRoots, readBody, safePath, sendJson
} = require('./core');
const Models = require('./models');

// ---------------------------------------------------------------- file API

async function fsList(p) {
  const real = await safePath(p);
  const st = await fsp.stat(real);
  if (!st.isDirectory()) throw new HttpError(400, 'not a directory');
  const dirents = await fsp.readdir(real, { withFileTypes: true });
  const entries = [];
  for (const d of dirents) {
    const full = path.join(real, d.name);
    let type = d.isDirectory() ? 'dir' : d.isFile() ? 'file' : d.isSymbolicLink() ? 'link' : 'other';
    let size = 0; let mtime = 0;
    try {
      const s = await fsp.stat(full); // follows links
      size = s.size; mtime = s.mtimeMs;
      if (type === 'link') type = s.isDirectory() ? 'dir-link' : 'file-link';
    } catch { /* broken link */ }
    entries.push({ name: d.name, type, size, mtime });
  }
  const isDir = (t) => t === 'dir' || t === 'dir-link';
  entries.sort((a, b) => (isDir(b.type) - isDir(a.type)) || a.name.localeCompare(b.name));
  return { path: real, parent: inRoots(path.dirname(real)) && real !== path.dirname(real) ? path.dirname(real) : null, entries };
}

// Only passive types are served with their real type. Anything that could run
// script (svg, html, ...) goes out as an opaque download.
const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8',
};

async function fsRead(res, p, raw) {
  const real = await safePath(p);
  const st = await fsp.stat(real);
  if (!st.isFile()) throw new HttpError(400, 'not a file');
  if (raw) {
    const type = MIME[path.extname(real).toLowerCase()];
    const rs = fs.createReadStream(real);
    rs.once('open', () => {
      res.writeHead(200, {
        'Content-Type': type || 'application/octet-stream',
        'Content-Length': st.size, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self'",
        ...(type ? {} : { 'Content-Disposition': 'attachment' }),
      });
      rs.pipe(res);
    });
    rs.on('error', (e) => {
      if (!res.headersSent) sendJson(res, e.code === 'ENOENT' ? 404 : e.code === 'EACCES' ? 403 : 500, { error: e.message });
      else res.destroy();
    });
    res.on('close', () => rs.destroy());
    return;
  }
  if (st.size > CONFIG.maxReadBytes) return sendJson(res, 413, { error: 'file too large for text view', size: st.size });
  const buf = await fsp.readFile(real);
  if (buf.subarray(0, 8192).includes(0)) return sendJson(res, 200, { path: real, size: st.size, mtime: st.mtimeMs, binary: true });
  // utf8:false: not valid UTF-8 (EUC-KR, say). content is then lossy, so the app must not write it back.
  sendJson(res, 200, { path: real, size: st.size, mtime: st.mtimeMs, hash: contentHash(buf), binary: false, utf8: isUtf8(buf), content: buf.toString('utf8') });
}

// Cheap "did it change?" check for files open in the editor.
async function fsStat(p) {
  const real = await safePath(p, { mustExist: false });
  let st;
  try { st = await fsp.stat(real); } catch (e) { if (e.code === 'ENOENT') return { path: real, exists: false }; throw e; }
  return { path: real, exists: true, file: st.isFile(), size: st.size, mtime: st.mtimeMs };
}

// Short content fingerprint: the editor sends it back on save, so a change that
// kept the same mtime (same-second writes, restored files) is still caught.
const UTF8 = new TextDecoder('utf-8', { fatal: true });
function isUtf8(buf) { try { UTF8.decode(buf); return true; } catch { return false; } }
function contentHash(buf) { return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32); }
// Same hash, read in pieces: a file may have grown past the read limit since.
function fileHash(real) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(real).on('error', reject).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex').slice(0, 32)));
  });
}

// What a 409 carries back: the file as it is now, so the app can show the difference.
async function conflictInfo(real, st) {
  const info = { conflict: true, mtime: st.mtimeMs, size: st.size };
  if (st.size <= CONFIG.maxReadBytes) {
    const buf = await fsp.readFile(real);
    info.hash = contentHash(buf);
    if (!buf.subarray(0, 8192).includes(0)) info.content = buf.toString('utf8');
  } else info.hash = await fileHash(real);
  return info;
}

// Write via temp file + rename. Keeps the old file's mode (e.g. +x) and never
// leaves the temp file behind. Note: rename replaces the inode, so hardlinks to
// the old file are not updated.
async function atomicWrite(real, data) {
  const tmp = path.join(path.dirname(real), `.${path.basename(real)}.pocket-${crypto.randomBytes(4).toString('hex')}`);
  let mode = null;
  try { mode = (await fsp.stat(real)).mode & 0o7777; } catch { /* new file */ }
  try {
    await fsp.writeFile(tmp, data, { flag: 'wx' });
    if (mode !== null) await fsp.chmod(tmp, mode);
    await fsp.rename(tmp, real);
  } catch (e) {
    await fsp.unlink(tmp).catch(() => {});
    throw e;
  }
}

async function fsWrite(body) {
  if (typeof body.content !== 'string') throw new HttpError(400, 'content (string) required');
  const real = await safePath(body.path, { mustExist: false });
  let st = null;
  try { st = await fsp.stat(real); } catch { /* new file */ }
  if (st && !st.isFile()) throw new HttpError(400, 'not a file');
  if (body.expectedHash != null && typeof body.expectedHash !== 'string') throw new HttpError(400, 'expectedHash must be a string');
  if (st && (body.expectedMtime != null || body.expectedHash)) {
    // With a hash the content decides (a bare touch is not a conflict); without one, the mtime.
    const changed = body.expectedHash
      ? (await fileHash(real)) !== body.expectedHash
      : Math.abs(st.mtimeMs - body.expectedMtime) > 1;
    if (changed) throw new HttpError(409, 'file changed on disk since it was read', await conflictInfo(real, st));
    // The app read it as UTF-8, which loses the bytes of EUC-KR and the like: writing it back would break the file.
    if (body.expectedHash && st.size <= CONFIG.maxReadBytes && !isUtf8(await fsp.readFile(real))) {
      throw new HttpError(422, 'file is not UTF-8 (EUC-KR?); saving from here would break its text', { notUtf8: true });
    }
  }
  if (!st && body.expectedHash) throw new HttpError(409, 'file was deleted since it was read', { conflict: true, deleted: true });
  if (!st && body.createOnly === false) throw new HttpError(404, 'file does not exist');
  if (st && body.createOnly === true) throw new HttpError(409, 'file exists', await conflictInfo(real, st));
  await atomicWrite(real, body.content);
  const after = await fsp.stat(real);
  return { path: real, size: after.size, mtime: after.mtimeMs, hash: contentHash(Buffer.from(body.content, 'utf8')) };
}

async function fsUpload(req, p, overwrite) {
  const real = await safePath(p, { mustExist: false });
  if (!overwrite) {
    try { await fsp.access(real); throw new HttpError(409, 'file exists'); } catch (e) { if (e instanceof HttpError) throw e; }
  }
  const buf = await readBody(req, CONFIG.maxUploadBytes);
  await atomicWrite(real, buf);
  return { path: real, size: buf.length };
}

async function fsMkdir(p) {
  const real = await safePath(p, { mustExist: false });
  await fsp.mkdir(real);
  return { path: real };
}

// mode: name (file names), content (matching lines), files (files that match, for replace).
// opt: { caseSensitive, word, regex, globs: ['*.java', ...], perFile }. A regex goes to
// ripgrep's own engine, which runs in linear time.
function fsSearch(rootPath, q, mode, limit, opt = {}) {
  return new Promise((resolve, reject) => {
    if (typeof q !== 'string' || !q) return reject(new HttpError(400, 'q required'));
    if (q.length > 1000) return reject(new HttpError(400, 'q too long'));
    const globs = (opt.globs || []).flatMap((g) => ['-g', g]);
    const match = ['-e', q];
    // Version-control folders go last: a later -g wins in ripgrep, so a user's * cannot bring them back.
    const vcs = ['-g', '!.git', '-g', '!.svn', '-g', '!.hg'];
    const flags = [...(opt.regex ? [] : ['-F']), opt.caseSensitive ? '-s' : '-i', ...(opt.word ? ['-w'] : []), '--hidden', ...globs, ...vcs];
    const args = mode === 'name' ? ['--files', '--hidden', ...globs, ...vcs, rootPath]
      : mode === 'files' ? ['-l', ...flags, '--max-filesize', String(CONFIG.maxReadBytes), ...match, '--', rootPath]
        : ['-n', ...flags, '--max-columns', '300', '--max-count', String(opt.perFile || 20), ...match, '--', rootPath];
    execFile('rg', args, { maxBuffer: 32 * 1024 * 1024, timeout: 30000 }, (err, stdout, stderr) => {
      if (err && err.code === 2 && !stdout && /regex|parse error/i.test(stderr || '')) return reject(new HttpError(400, 'bad regex: ' + Models.redactText(String(stderr).trim().split('\n').slice(-3).join(' ')).slice(0, 300)));
      if (err && err.code !== 1 && !stdout) return reject(new HttpError(500, 'rg failed: ' + err.message));
      if (mode === 'files') {
        const files = stdout.split('\n').filter(Boolean);
        return resolve({ mode, total: files.length, results: files.slice(0, limit).map((f) => ({ path: f })) });
      }
      const lines = stdout.split('\n').filter(Boolean);
      if (mode === 'name') {
        const ql = q.toLowerCase();
        const hits = lines.filter((f) => path.basename(f).toLowerCase().includes(ql));
        return resolve({ mode, total: hits.length, results: hits.slice(0, limit).map((f) => ({ path: f })) });
      }
      const results = [];
      for (const l of lines) {
        const m = /^(.*?):(\d+):(.*)$/.exec(l);
        if (m) results.push({ path: m[1], line: Number(m[2]), text: m[3] });
        if (results.length >= limit) break;
      }
      resolve({ mode, total: lines.length, results });
    });
  });
}

module.exports.atomicWrite = atomicWrite;
module.exports.fsList = fsList;
module.exports.fsMkdir = fsMkdir;
module.exports.fsRead = fsRead;
module.exports.fsSearch = fsSearch;
module.exports.fsStat = fsStat;
module.exports.fsUpload = fsUpload;
module.exports.fsWrite = fsWrite;
