// pocket-bridge: Files Claude changed in a session (from the CLI's checkpoints) and putting them back.
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const {
  CONFIG, HttpError, log, safePath
} = require('./core');
const Files = require('./files');

// ---------------------------------------------------------------- changes (file checkpoints)
// Claude Code keeps a copy of every file before its Edit/Write tools change it
// (~/.claude/file-history/<session>/<sha256(path)[0:16]>@v<n>; v1 = before the first
// change in the session; no v1 = the file did not exist). The CLI's rewind_files
// control request puts files back as they were before a given user message, and with
// dry_run lists what would change. Checked on CLI 2.1.334 (2026-12-05), also after --resume.
// Changes made by shell commands (Bash) are not tracked by the CLI, so not here either.

const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CHANGE_MAX_BYTES = 1024 * 1024;
const REWIND_TIMEOUT_MS = 60000;

function needAlive(s) { if (!s.alive() || s.status === 'starting') throw new HttpError(409, 'session is not running', { notRunning: true }); }
function needIdle(s) {
  needAlive(s);
  if (s.status === 'busy' || s.pending.size || s.rewinding) throw new HttpError(409, 'Claude is working; try again when the turn has ended', { busy: true });
}

// User messages files can go back to, oldest first: earlier turns (resumed sessions) and ours.
function promptIds(s) {
  const out = [];
  const seen = new Set();
  const add = (id, text, ts) => { if (id && UUID_RE.test(id) && !seen.has(id)) { seen.add(id); out.push({ id, text: String(text || '').slice(0, 120), ts: ts || 0 }); } };
  for (const it of (s.history && s.history.items) || []) if (it.t === 'user') add(it.id, it.text, it.ts);
  for (const p of s.prompts) add(p.id, p.text, p.ts);
  return out;
}

function historyDir(s) { return path.join(CLAUDE_DIR, 'file-history', (s.info && s.info.claudeSessionId) || s.id); }
function backupFile(s, file, v = 1) {
  return path.join(historyDir(s), crypto.createHash('sha256').update(file).digest('hex').slice(0, 16) + '@v' + v);
}

const isFile = (p) => fsp.stat(p).then((x) => x.isFile()).catch(() => false);

// Was `file` made in this session (so putting it back means taking it away)? A missing
// backup alone is not proof: the CLI also cleans old backups up. So: true only when the
// CLI clearly keeps backups for this session and the file is not older than the session;
// null = cannot tell (then the app offers no per-file revert for it).
async function createdHere(s, file, sinceTs) {
  if (await isFile(backupFile(s, file))) return false;
  if (!(await fsp.stat(historyDir(s)).then((x) => x.isDirectory()).catch(() => false))) return null;
  const st = await fsp.lstat(file).catch(() => null);
  if (st && st.birthtimeMs > 0 && sinceTs && st.birthtimeMs < sinceTs - 2000) return null;
  return true;
}

// Files taken away by a revert go here, never straight to nothing (kept 30 days).
const TRASH_DIR = path.join(CONFIG.stateDir, 'trash');
async function toTrash(real) {
  const dir = path.join(TRASH_DIR, new Date().toISOString().replace(/[:.]/g, '-'));
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const dest = path.join(dir, real.replace(/^\/+/, '').replace(/\//g, '__'));
  try { await fsp.rename(real, dest); } catch (e) {
    if (e.code === 'EXDEV') { await fsp.copyFile(real, dest); await fsp.rm(real); } else if (e.code !== 'ENOENT') throw e;
  }
  return dest;
}
setTimeout(async () => {
  try {
    for (const d of await fsp.readdir(TRASH_DIR)) {
      const p = path.join(TRASH_DIR, d);
      if (Date.now() - (await fsp.stat(p)).mtimeMs > 30 * 86400000) await fsp.rm(p, { recursive: true, force: true });
    }
  } catch { /* no trash yet */ }
}, 60000).unref();

// Every file changed since the first message this session knows, with what can be done about it.
async function sessionChanges(s) {
  needAlive(s);
  const ids = promptIds(s);
  // The first few earlier messages, then the first one sent here: messages from before
  // checkpoints were on have none, and the CLI says so (canRewind false).
  const tries = ids.slice(0, 6);
  const own = s.prompts[0] && ids.find((p) => p.id === s.prompts[0].id);
  if (own && !tries.includes(own)) tries.push(own);
  let r = null; let since = null;
  for (const p of tries) {
    const x = await s.controlP({ subtype: 'rewind_files', user_message_id: p.id, dry_run: true }, REWIND_TIMEOUT_MS);
    if (x.canRewind) { r = x; since = p; break; }
    if (!r) r = x;
  }
  if (!since) { s.lastChanges = new Set(); return { since: null, files: [], insertions: 0, deletions: 0, note: ids.length ? (r && r.error) || null : null }; }
  const files = [];
  for (const f of (r.filesChanged || []).slice(0, 500)) {
    if (typeof f !== 'string' || !path.isAbsolute(f)) continue;
    const created = await createdHere(s, f, since.ts);
    const now = await isFile(f);
    let canRevert = created !== null;
    try { await safePath(f, { mustExist: false }); } catch { canRevert = false; } // writes stay inside the roots
    files.push({ path: f, status: created === null ? 'unknown' : created ? 'created' : !now ? 'deleted' : 'modified', canRevert });
  }
  s.lastChanges = new Set(files.map((f) => f.path));
  s.changesSince = since;
  return { since: { id: since.id, text: since.text }, files, insertions: r.insertions || 0, deletions: r.deletions || 0 };
}

async function readSmall(p) {
  let buf;
  try { buf = await fsp.readFile(p); } catch (e) { if (e.code === 'ENOENT') return { text: null }; throw e; }
  if (buf.length > CHANGE_MAX_BYTES) return { text: null, tooBig: true, size: buf.length };
  if (buf.includes(0)) return { text: null, binary: true, size: buf.length };
  return { text: buf.toString('utf8'), size: buf.length };
}

// Before (session start) and now, for one file of the last change list.
async function changeFile(s, file) {
  if (typeof file !== 'string' || !s.lastChanges || !s.lastChanges.has(file)) throw new HttpError(404, 'not in the change list; reload it');
  // Same rule as the file API: contents only from inside the roots.
  try { await safePath(file, { mustExist: false }); } catch { return { path: file, before: null, after: null, outside: true }; }
  const before = await readSmall(backupFile(s, file));
  const after = await readSmall(file);
  const created = await createdHere(s, file, s.changesSince && s.changesSince.ts);
  return { path: file, before: before.text, after: after.text, created: created === true, unknown: created === null,
    tooBig: Boolean(before.tooBig || after.tooBig), binary: Boolean(before.binary || after.binary) };
}

// One file back to how it was when the session started. A file made in this session is
// moved to the bridge's trash folder (not deleted), and only when that is certain.
async function revertFile(s, file) {
  needIdle(s);
  if (typeof file !== 'string' || !s.lastChanges || !s.lastChanges.has(file)) throw new HttpError(404, 'not in the change list; reload it');
  const st = await fsp.lstat(file).catch(() => null);
  if (st && st.isSymbolicLink()) throw new HttpError(409, 'the path is a symbolic link now; not touching it');
  const real = await safePath(file, { mustExist: false });
  s.rewinding = true;
  try {
    let buf = null;
    try { buf = await fsp.readFile(backupFile(s, file)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    let trashed = null;
    if (buf) await Files.atomicWrite(real, buf);
    else {
      if ((await createdHere(s, file, s.changesSince && s.changesSince.ts)) !== true) throw new HttpError(409, 'no copy from before this session; cannot tell what it was', { unknown: true });
      trashed = await toTrash(real);
    }
    s.lastChanges.delete(file);
    s.noteRewind(`${file} → 세션 시작 전 상태${buf ? '' : ' (이 세션에서 만든 파일이라 치움)'}`);
    s.push({ kind: 'file_reverted', path: file, removed: !buf, trash: trashed });
    log('session', s.id, 'reverted', file, trashed ? '-> ' + trashed : '');
    return { ok: true, path: file, removed: !buf, trash: trashed };
  } finally { s.rewinding = false; }
}

// Every tracked file back to how it was just before user message `id`.
async function rewindTo(s, id, dryRun) {
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw new HttpError(400, 'id must be a message id');
  if (dryRun) needAlive(s); else needIdle(s);
  const dry = await s.controlP({ subtype: 'rewind_files', user_message_id: id, dry_run: true }, REWIND_TIMEOUT_MS);
  if (!dry.canRewind) throw new HttpError(409, dry.error || 'no checkpoint for this message', { canRewind: false });
  if (dryRun) return dry;
  needIdle(s); // a message may have gone out while the preview ran
  s.rewinding = true;
  let r;
  try { r = await s.controlP({ subtype: 'rewind_files', user_message_id: id }, REWIND_TIMEOUT_MS); } finally { s.rewinding = false; }
  if (!r.canRewind) throw new HttpError(409, r.error || 'rewind failed', { canRewind: false });
  const files = dry.filesChanged || [];
  const p = promptIds(s).find((x) => x.id === id);
  if (files.length) s.noteRewind(`"${p ? p.text.slice(0, 60) : id}" 요청 직전 상태로 파일 ${files.length}개 (${files.slice(0, 10).join(', ')}${files.length > 10 ? ' …' : ''})`);
  s.lastChanges = null;
  s.push({ kind: 'files_rewound', to: id, files: files.slice(0, 200), insertions: dry.insertions || 0, deletions: dry.deletions || 0 });
  log('session', s.id, 'rewound files to', id, files.length);
  return { ok: true, files, insertions: dry.insertions || 0, deletions: dry.deletions || 0 };
}

module.exports.UUID_RE = UUID_RE;
module.exports.changeFile = changeFile;
module.exports.revertFile = revertFile;
module.exports.rewindTo = rewindTo;
module.exports.sessionChanges = sessionChanges;
module.exports.toTrash = toTrash;
