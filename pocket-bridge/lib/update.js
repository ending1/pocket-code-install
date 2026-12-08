// pocket-bridge: Self update from the install repo.
'use strict';

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const {
  CONFIG, HttpError, log
} = require('./core');
const Server = require('../server');

// ---------------------------------------------------------------- self update
// The install repo carries a manifest: the bridge version, every bridge file with its
// sha256, and the APK. "Update" downloads the listed files, checks each hash, checks
// that the new server starts up to the point of listening (all its files load), then
// puts them in place. The new code runs after a restart, which the app (or
// `pocket-bridge update`) does through Termux.
//
// Two manifests: bridge.json (format 2: any file list, in its own folder) is read first.
// version.json with the bridge/ folder is the old one; bridges up to 0.16 read only that
// and accept only single files, so it stays at the last single-file release, from which
// a phone takes the next step through bridge.json.

const UPDATE_DEFAULT_BASE = 'https://raw.githubusercontent.com/ending1/pocket-code-install/main';
const TERMUX_BIN = '/data/data/com.termux/files/usr/bin'; // bound into proot at the same path
// Allowed manifest entries, so a manifest can never name a path outside the bridge:
// a few top-level files, and lib/ and ui/ up to three folders deep (no name starts with a dot).
const UPDATE_FILE_RE = /^(server\.js|ctl\.js|pocket-bridge\.sh|(lib|ui)(\/[a-z0-9][a-z0-9._-]*){1,3})$/;
const UPDATE_DIR_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
let updating = false;

// The file hashes come from the same server as the files, so the connection itself
// must be trusted: https, or plain http only to this device (a local test server).
const UPDATE_BASE_RE = /^(https:\/\/[^\s/]+|http:\/\/(127\.0\.0\.1|localhost)(:\d+)?)(\/[^\s]*)?$/;
function updateBase() {
  const pick = (b) => (b && UPDATE_BASE_RE.test(b.trim()) ? b.trim().replace(/\/+$/, '') : null);
  const env = process.env.POCKET_UPDATE_BASE;
  if (env) return pick(env) || UPDATE_DEFAULT_BASE;
  try { // written by install.sh when it ran from another address
    const b = pick(fs.readFileSync(path.join(CONFIG.stateDir, 'update-base'), 'utf8'));
    if (b) return b;
  } catch { /* default */ }
  return UPDATE_DEFAULT_BASE;
}

function versionNewer(a, b) { // a > b, both like 0.13.1
  const pa = String(a).split('.').map(Number); const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0; const y = pb[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

async function fetchUpdate(rel, asText) {
  let r;
  try {
    r = await fetch(`${updateBase()}/${rel}?t=${Date.now()}`, { signal: AbortSignal.timeout(30000), headers: { 'Cache-Control': 'no-cache' } });
  } catch (e) {
    throw new HttpError(502, `${rel}: cannot download (${e.cause?.code || e.name || e.message}); check the internet connection`);
  }
  if (!r.ok) throw new HttpError(502, `${rel}: HTTP ${r.status}`);
  return asText ? r.text() : Buffer.from(await r.arrayBuffer());
}

// -> manifest with .name (which file it came from) and .dir (the folder its files are in)
async function fetchManifest() {
  let name = 'bridge.json';
  let text = await fetchUpdate(name, true).catch((e) => {
    if (/: HTTP 404$/.test(e.message)) return null; // an install repo from before bridge.json
    throw e;
  });
  if (text === null) { name = 'version.json'; text = await fetchUpdate(name, true); }
  let m;
  try { m = JSON.parse(text); } catch (e) { throw new HttpError(502, `${name}: ${e.message}`); }
  if (!m || typeof m.bridge !== 'string' || !/^\d+(\.\d+){1,3}$/.test(m.bridge) || !m.files || typeof m.files !== 'object') {
    throw new HttpError(502, `${name}: unexpected content`);
  }
  const dir = name === 'version.json' ? 'bridge' : m.dir;
  if (typeof dir !== 'string' || !UPDATE_DIR_RE.test(dir)) throw new HttpError(502, `${name}: bad folder`);
  return { ...m, name, dir };
}

// The staged server loads all its files and stops before listening (a lib/ file missing
// from the manifest, or one that throws when loaded, shows here instead of after the restart).
function selfCheck(stage) {
  const env = { ...process.env, POCKET_STATE_DIR: path.join(stage, '.self-check'), POCKET_RESTORE: '0' };
  return new Promise((resolve, reject) => execFile(process.execPath, [path.join(stage, 'server.js'), '--self-check'],
    { timeout: 60000, env, cwd: stage }, (err, out, se) => {
      if (!err && /^self-check ok /m.test(out)) return resolve();
      const lines = String(se || '').split('\n');
      const why = lines.find((l) => /^\w*Error\b/.test(l)) || lines.find((l) => /Error|Cannot/.test(l)) || String(se || out || '').trim().split('\n').pop() || (err && err.message);
      reject(new HttpError(502, 'the new bridge does not start: ' + String(why).slice(0, 300)));
    }));
}

async function updateCheck() {
  const m = await fetchManifest();
  const app = m.app && typeof m.app === 'object' ? m.app : null;
  return {
    base: updateBase(),
    bridge: { current: Server.VERSION, latest: m.bridge, newer: versionNewer(m.bridge, Server.VERSION) },
    app: app ? { versionCode: Number(app.versionCode) || 0, versionName: String(app.versionName || ''),
      url: `${updateBase()}/${String(app.file || 'PocketCode.apk').replace(/^\/+/, '')}`, sha256: String(app.sha256 || '') } : null,
  };
}

function updateTarget(name) {
  if (name === 'pocket-bridge.sh') return fs.existsSync(TERMUX_BIN) ? path.join(TERMUX_BIN, 'pocket-bridge') : null;
  return path.join(__dirname, '..', name); // this file is in lib/
}

async function updateBridge(force) {
  if (updating) throw new HttpError(409, 'an update is already running');
  updating = true;
  const stage = path.join(CONFIG.stateDir, 'update-stage');
  try {
    const m = await fetchManifest();
    if (!force && !versionNewer(m.bridge, Server.VERSION)) return { ok: true, updated: false, version: Server.VERSION };
    if (versionNewer(Server.VERSION, m.bridge)) throw new HttpError(409, `the update source has an older bridge (${m.bridge}); not going back from ${Server.VERSION}`);
    const names = Object.keys(m.files);
    if (!names.includes('server.js')) throw new HttpError(502, `${m.name} lists no server.js`);
    if (names.length > 300) throw new HttpError(502, `${m.name}: too many files`);
    for (const n of names) {
      if (!UPDATE_FILE_RE.test(n) || !/^[0-9a-f]{64}$/.test(String(m.files[n]))) throw new HttpError(502, `${m.name}: bad entry ${n}`);
    }
    // 1. download everything into a staging folder, checking each hash
    await fsp.rm(stage, { recursive: true, force: true });
    for (const n of names) {
      const buf = await fetchUpdate(`${m.dir}/${n}`);
      const got = crypto.createHash('sha256').update(buf).digest('hex');
      if (got !== m.files[n]) throw new HttpError(502, `${n}: checksum mismatch (download damaged or the repo changed meanwhile; try again)`);
      await fsp.mkdir(path.dirname(path.join(stage, n)), { recursive: true });
      await fsp.writeFile(path.join(stage, n), buf);
    }
    // 2. the new JavaScript must parse, and the new server must load
    for (const n of names.filter((x) => /\.js$/.test(x) && !x.startsWith('ui/'))) {
      await new Promise((resolve, reject) => execFile(process.execPath, ['--check', path.join(stage, n)], { timeout: 60000 },
        (err, _o, se) => (err ? reject(new HttpError(502, `${n} does not parse: ${String(se).split('\n').find((l) => l.trim()) || err.message}`)) : resolve())));
    }
    await selfCheck(stage);
    // 3. copy each file next to its target (nothing changes yet if this fails, e.g. disk full)
    const items = [];
    try {
      for (const n of names) {
        const dest = updateTarget(n);
        if (!dest) continue; // no Termux here (a PC test setup): leave the launcher alone
        await fsp.mkdir(path.dirname(dest), { recursive: true });
        const it = { n, dest, tmp: dest + '.update-tmp', bak: dest + '.update-bak', had: fs.existsSync(dest), moved: false };
        items.push(it);
        await fsp.copyFile(path.join(stage, n), it.tmp);
        if (n === 'pocket-bridge.sh') await fsp.chmod(it.tmp, 0o755);
        if (it.had) await fsp.copyFile(dest, it.bak);
      }
      // 4. rename them over the targets; on any failure put the old files back
      for (const it of items) { await fsp.rename(it.tmp, it.dest); it.moved = true; }
    } catch (e) {
      for (const it of items) {
        if (it.moved) {
          await (it.had ? fsp.rename(it.bak, it.dest) : fsp.rm(it.dest, { force: true })).catch((e2) => log('update: restore failed', it.dest, e2.message));
        }
      }
      throw new HttpError(500, 'install failed, old files kept: ' + e.message);
    } finally {
      for (const it of items) {
        await fsp.rm(it.tmp, { force: true }).catch(() => {});
        await fsp.rm(it.bak, { force: true }).catch(() => {});
      }
    }
    const done = items.map((it) => it.n);
    log('update: installed bridge', m.bridge, 'files:', done.join(' '));
    return { ok: true, updated: true, version: m.bridge, files: done, restartNeeded: true };
  } finally {
    await fsp.rm(stage, { recursive: true, force: true }).catch(() => {});
    updating = false;
  }
}

module.exports.updateBridge = updateBridge;
module.exports.updateCheck = updateCheck;
module.exports.updateBase = updateBase;
