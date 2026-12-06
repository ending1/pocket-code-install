#!/usr/bin/env node
// pocket-bridge: localhost bridge between an Android app and the Claude Code CLI
// running inside Termux / proot Ubuntu.
//
// - Keeps one long-lived `claude -p` process per chat session (bidirectional
//   stream-json), so only the first message pays the start-up cost.
// - Streams every CLI event to the app over Server-Sent Events.
// - Routes permission prompts (control_request can_use_tool) to the app and
//   writes the app's allow/deny answer back to the CLI.
// - Exposes a small file API limited to configured root folders.
//
// No external dependencies: Node >= 18 built-ins only.
'use strict';

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const readline = require('readline');

const VERSION = '0.17.0';
// The updater runs a downloaded server with --self-check: load everything, start nothing.
const SELF_CHECK = process.argv[2] === '--self-check';

const CONFIG = {
  host: process.env.POCKET_HOST || '127.0.0.1',
  port: Number(process.env.POCKET_PORT) || 8765,
  // Home is /root inside proot on the phone; in a WSL dev setup it is the user's home.
  roots: (process.env.POCKET_ROOTS || os.homedir() + ':/sdcard').split(':').filter(Boolean),
  defaultCwd: process.env.POCKET_CWD || os.homedir(),
  claudeBin: process.env.POCKET_CLAUDE || 'claude',
  permissionMode: process.env.POCKET_PERMISSION_MODE || 'manual',
  idleMinutes: Number(process.env.POCKET_IDLE_MIN) || 30,
  stateDir: process.env.POCKET_STATE_DIR || path.join(os.homedir(), '.pocket-bridge'),
  maxReadBytes: 2 * 1024 * 1024,
  maxJsonBytes: 4 * 1024 * 1024,
  maxMessageBytes: 32 * 1024 * 1024, // a message with photos (base64)
  maxUploadBytes: 25 * 1024 * 1024,
  // Shared files and chat attachments land here (the Android app uses /root/pocket-inbox).
  inbox: process.env.POCKET_INBOX || path.join(os.homedir(), 'pocket-inbox'),
  maxEvents: 3000,
  maxEventBytes: 8 * 1024 * 1024, // replay buffer per session
  maxClientBacklog: 4 * 1024 * 1024, // drop an SSE client that falls this far behind
  maxLiveSessions: Number(process.env.POCKET_MAX_SESSIONS) || 4,
  // Sessions open when the bridge stopped are resumed when it starts again (POCKET_RESTORE=0: off).
  restore: process.env.POCKET_RESTORE !== '0',
  // On the phone the bridge runs as root inside proot. Claude itself runs as the normal user
  // (uid 1000) unless a session asks for root (POCKET_RUN_AS=root makes root the default).
  runAs: process.env.POCKET_RUN_AS === 'root' ? 'root' : 'user',
};

// ---------------------------------------------------------------- who Claude runs as
//
// Claude refuses its "skip all permission checks" mode as root (process.getuid() === 0). In
// proot every file shows as owned by whoever asks, so the normal user still reads and writes
// everything (git, ssh keys, /root) and only root-only programs (dpkg, apt) refuse. proot also
// keeps a process from becoming root again. So this changes Claude's checks, not file access:
// Android's app sandbox stays the real boundary. Checked on the emulator 2026-12-06.
function inProot() {
  if (process.env.POCKET_IN_PROOT === '1') return true;
  try {
    const tp = Number((/TracerPid:\s*(\d+)/.exec(fs.readFileSync('/proc/self/status', 'utf8')) || [])[1]);
    if (!tp) return false;
    let comm = ''; let exe = '';
    try { comm = fs.readFileSync(`/proc/${tp}/comm`, 'utf8').trim(); } catch { /* hidden */ }
    try { exe = fs.readlinkSync(`/proc/${tp}/exe`); } catch { /* hidden */ }
    // Termux runs proot through Android's linker.
    return /^(proot|linker64|linker)$/.test(comm) || /(\/proot|\/linker64)$/.test(exe);
  } catch { return false; }
}
const CLAUDE_USER = (() => {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0 || !inProot()) return null;
  const uid = Number(process.env.POCKET_CLAUDE_UID) || 1000;
  try {
    const line = fs.readFileSync('/etc/passwd', 'utf8').split('\n').find((l) => l.split(':')[2] === String(uid));
    if (!line) return null; // no such account: keep root rather than run without a name
    const f = line.split(':');
    return { uid, gid: Number(f[3]) || uid, name: f[0] };
  } catch { return null; }
})();
const BRIDGE_IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;
const USER_NOTE = '이 세션의 Claude는 일반 사용자 계정으로 실행됩니다. 파일은 그대로 읽고 쓸 수 있지만 apt, dpkg 같은 root 전용 명령은 실패합니다. 그런 명령이 꼭 필요하면 직접 실행하지 말고, 사용자에게 Pocket Code 앱의 터미널(>_)에서 실행해 달라고 정확한 명령을 알려 주세요.';

const PERMISSION_MODES = new Set(['acceptEdits', 'auto', 'bypassPermissions', 'manual', 'dontAsk', 'plan']);
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._\-[\]]{0,63}$/;
const CONTROL_TIMEOUT_MS = 20000;
// The CLI reports the manual mode by its internal name "default".
const normMode = (m) => (m === 'default' ? 'manual' : m);

function log(...a) { console.log(new Date().toISOString(), ...a); }

// ---------------------------------------------------------------- auth token

fs.mkdirSync(CONFIG.stateDir, { recursive: true, mode: 0o700 });
const TOKEN_FILE = path.join(CONFIG.stateDir, 'token');

// Names the user gave conversations (id -> name), kept apart from the CLI's own files.
const NAMES_FILE = path.join(CONFIG.stateDir, 'names.json');
const convNames = new Map();
try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(NAMES_FILE, 'utf8')))) if (typeof v === 'string') convNames.set(k, v); } catch { /* none yet */ }
function saveNames() {
  const tmp = NAMES_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(convNames), null, 1), { mode: 0o600 });
  fs.renameSync(tmp, NAMES_FILE);
}
function cleanName(v) {
  if (v == null) return '';
  if (typeof v !== 'string') throw new HttpError(400, 'name must be a string');
  const n = v.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (n.length > 100) throw new HttpError(400, 'name is too long (100 characters at most)');
  return n;
}
let TOKEN;
try {
  TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
} catch {
  TOKEN = '';
}
if (!/^[0-9a-f]{48}$/.test(TOKEN)) {
  TOKEN = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(TOKEN_FILE, TOKEN + '\n', { mode: 0o600 });
}
const TOKEN_BUF = Buffer.from(TOKEN);

// The token travels only in the Authorization header. EventSource cannot set
// headers, so the SSE route takes a one-time ticket instead (see /ticket):
// the long-lived token never appears in a URL.
function authorized(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return false;
  const b = Buffer.from(h.slice(7).trim());
  return b.length === TOKEN_BUF.length && crypto.timingSafeEqual(b, TOKEN_BUF);
}

const TICKET_TTL_MS = 30 * 1000;
const tickets = new Map(); // ticket -> { sessionId, expires }

function issueTicket(sessionId) {
  const now = Date.now();
  for (const [t, v] of tickets) if (v.expires < now) tickets.delete(t);
  const t = crypto.randomBytes(24).toString('hex');
  tickets.set(t, { sessionId, expires: now + TICKET_TTL_MS });
  return t;
}

function useTicket(t, sessionId) {
  const v = typeof t === 'string' && tickets.get(t);
  if (!v) return false;
  tickets.delete(t); // single use
  return v.sessionId === sessionId && v.expires >= Date.now();
}

// Lets a client check that the server on this port knows the token BEFORE the
// client sends it (another app could have bound the port while we were down).
function serverProof(nonce) {
  return crypto.createHmac('sha256', TOKEN).update('pocket-bridge-proof:' + nonce).digest('hex');
}

// ---------------------------------------------------------------- roots / paths

let ROOTS = []; // real paths of existing roots

async function initRoots() {
  const out = [];
  for (const r of CONFIG.roots) {
    try {
      const real = await fsp.realpath(r);
      if ((await fsp.stat(real)).isDirectory()) { await fsp.readdir(real); out.push(real); }
    } catch { /* missing or unreadable root: skip */ }
  }
  ROOTS = [...new Set(out)];
}

function inRoots(real) {
  return ROOTS.some((r) => real === r || real.startsWith(r === '/' ? '/' : r + '/'));
}

class HttpError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}

// Resolve a client path to a real path inside a root. For paths that do not
// exist yet (writes), the parent directory must exist and be inside a root.
async function safePath(p, { mustExist = true } = {}) {
  if (typeof p !== 'string' || !p.trim()) throw new HttpError(400, 'path required');
  if (p.includes('\0')) throw new HttpError(400, 'bad path');
  const abs = path.resolve(CONFIG.defaultCwd, p);
  let real;
  try {
    real = await fsp.realpath(abs);
  } catch (e) {
    if (e.code !== 'ENOENT' || mustExist) throw new HttpError(404, 'not found: ' + abs);
    let parent;
    try { parent = await fsp.realpath(path.dirname(abs)); } catch { throw new HttpError(404, 'parent not found: ' + path.dirname(abs)); }
    real = path.join(parent, path.basename(abs));
  }
  if (!inRoots(real)) throw new HttpError(403, 'outside allowed roots: ' + real);
  return real;
}

// ---------------------------------------------------------------- http helpers

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Photos attached to a chat message: [{ mediaType, data (base64) }]. The type must
// match the bytes, or the API rejects the whole turn.
const IMAGE_MAX_COUNT = 8;
const IMAGE_MAX_B64 = 5 * 1024 * 1024; // the API's per-image limit
const IMAGE_MAX_TOTAL_B64 = 20 * 1024 * 1024; // per message; keeps memory use sane on a phone
const IMAGE_MAGIC = {
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': (b) => b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/gif': (b) => b.slice(0, 4).toString('latin1') === 'GIF8',
  'image/webp': (b) => b.slice(0, 4).toString('latin1') === 'RIFF' && b.slice(8, 12).toString('latin1') === 'WEBP',
};
function checkImages(images) {
  if (images == null) return [];
  if (!Array.isArray(images)) throw new HttpError(400, 'images must be an array');
  if (images.length > IMAGE_MAX_COUNT) throw new HttpError(400, `at most ${IMAGE_MAX_COUNT} images`);
  const total = images.reduce((n, img) => n + (img && typeof img.data === 'string' ? img.data.length : 0), 0);
  if (total > IMAGE_MAX_TOTAL_B64) throw new HttpError(413, 'images too large in total');
  return images.map((img, n) => {
    const mediaType = img && img.mediaType;
    const data = img && img.data;
    if (!IMAGE_MAGIC[mediaType]) throw new HttpError(400, `image ${n + 1}: unsupported type`);
    if (typeof data !== 'string' || !data.length || data.length > IMAGE_MAX_B64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
      throw new HttpError(data && data.length > IMAGE_MAX_B64 ? 413 : 400, `image ${n + 1}: bad or too large data`);
    }
    if (!IMAGE_MAGIC[mediaType](Buffer.from(data.slice(0, 24), 'base64'))) throw new HttpError(400, `image ${n + 1}: data is not ${mediaType}`);
    return { mediaType, data };
  });
}

async function readJson(req, limit = CONFIG.maxJsonBytes) {
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { throw new HttpError(400, 'invalid JSON'); }
}

// ---------------------------------------------------------------- sessions

const sessions = new Map(); // id -> Session

class Session {
  constructor({ cwd, resume, model, effort, permissionMode, previous, runAs }) {
    this.id = resume || crypto.randomUUID();
    // 'user' or 'root' (only means something on the phone, where the bridge is root).
    this.runAs = CLAUDE_USER ? (runAs === 'root' || runAs === 'user' ? runAs : CONFIG.runAs) : (BRIDGE_IS_ROOT ? 'root' : 'user');
    this.cwd = cwd;
    this.resumed = Boolean(resume);
    this.model = model || null; // what was asked for (an alias such as "opus" or a full name)
    this.effort = effort || null;
    this.applied = {}; // what the CLI says it runs with: { model, effort } (from get_settings)
    this.title = null; // first user message, shown in the session list
    this.permissionMode = permissionMode || CONFIG.permissionMode;
    // Claude refuses to skip all permission checks as root.
    if (this.runsAsRoot() && this.permissionMode === 'bypassPermissions') this.rootBypass = true;
    this.status = 'starting'; // starting | idle | busy | exited
    this.createdAt = Date.now();
    this.lastActivity = Date.now();
    this.events = [];
    this.eventBytes = 0;
    // A resumed session continues the event numbering of the exited one it
    // replaces and keeps its SSE clients, so their Last-Event-ID stays valid.
    this.seq = previous ? previous.seq : 0;
    this.clients = previous ? previous.clients : new Set();
    this.pending = new Map(); // request_id -> permission request
    this.ownRequests = new Map(); // request_id -> callback
    this.reqCounter = 0;
    this.info = {}; // from system/init
    this.exitCode = null;
    this.prompts = []; // { id, text, ts }: messages sent here; files can go back to before each
    // Finished turns and how the last one ended (app notifications); a resume continues them.
    this.turns = previous ? previous.turns : 0;
    this.lastResult = previous ? previous.lastResult : null;
    this.rewinding = false; // files are being put back: no new message meanwhile
    this.changesSince = null; // the message the last change list counts from
    this.busySince = null;
    this.lastChanges = null; // Set of paths from the last change list (what the file routes accept)
    // Told to Claude with the next message after files were put back (kept across a resume).
    this.rewindNote = previous ? previous.rewindNote : null;
  }

  // After files were put back from the app, Claude's picture of them is out of date.
  noteRewind(what) {
    this.rewindNote = (this.rewindNote ? this.rewindNote + '; ' : '') + what;
  }

  start() {
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--permission-mode', this.permissionMode,
      '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio'];
    if (this.resumed) args.push('--resume', this.id); else args.push('--session-id', this.id);
    if (this.model) args.push('--model', this.model);
    if (this.effort) args.push('--effort', this.effort);
    const asUser = Boolean(CLAUDE_USER) && this.runAs === 'user';
    // Not root: "skip all permission checks" can be chosen later in the session too.
    if (asUser || !BRIDGE_IS_ROOT) args.push('--allow-dangerously-skip-permissions');
    if (asUser) args.push('--append-system-prompt', USER_NOTE);

    // File checkpoints: lets the app list Claude's changes and put files back (rewind_files).
    const env = { ...process.env, DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: 'true' };
    const opts = { cwd: this.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] };
    if (asUser) {
      // HOME stays /root: the same Claude login, settings, history and project files.
      Object.assign(opts, { uid: CLAUDE_USER.uid, gid: CLAUDE_USER.gid });
      Object.assign(env, { USER: CLAUDE_USER.name, LOGNAME: CLAUDE_USER.name });
    }
    this.proc = spawn(CONFIG.claudeBin, args, opts);
    this.proc.on('error', (e) => this.push({ kind: 'bridge_error', message: 'spawn failed: ' + e.message }));
    readline.createInterface({ input: this.proc.stdout }).on('line', (l) => this.onLine(l));
    this.proc.stderr.on('data', (d) => this.push({ kind: 'stderr', text: d.toString('utf8').slice(0, 4000) }));
    this.proc.on('exit', (code, signal) => {
      this.status = 'exited';
      this.exitCode = code;
      // Android killing all of Termux kills the CLI a moment before the bridge: keep such a
      // session in live.json for a few seconds, so it is restored if the bridge dies too.
      if (signal && !this.closing && !shuttingDown) { this.killedAt = Date.now(); setTimeout(saveLive, LIVE_KEEP_KILLED_MS + 100).unref(); }
      saveLive();
      for (const [rid] of this.pending) this.push({ kind: 'permission_resolved', requestId: rid, behavior: 'dropped' });
      this.pending.clear();
      // Our own control requests will never be answered now.
      const own = [...this.ownRequests.values()];
      this.ownRequests.clear();
      for (const cb of own) { try { cb({ subtype: 'error', error: 'session exited' }); } catch { /* ignore */ } }
      // When the bridge itself stops, say whether the session comes back on its own.
      const restarting = shuttingDown && CONFIG.restore && !this.closing && !this.fresh();
      this.push(restarting ? { kind: 'exited', code, signal, restarting: true } : { kind: 'exited', code, signal });
      log('session', this.id, 'exited', code, signal);
    });
    this.proc.stdin.on('error', () => { /* process gone; exit handler reports it */ });

    this.control({ subtype: 'initialize' }, (resp) => {
      if (this.status === 'exited') return;
      if (this.status === 'starting') this.status = 'idle';
      saveLive();
      const r = resp.response || {};
      if (Array.isArray(r.models)) saveModels(r.models);
      if (r.current_permission_mode) this.permissionMode = normMode(r.current_permission_mode);
      this.push({ kind: 'ready', ok: resp.subtype === 'success' });
      this.refreshSettings().catch(() => { /* the app then shows the asked-for model only */ });
    });
  }

  alive() { return this.status !== 'exited' && this.proc && !this.proc.stdin.destroyed; }

  // Nothing said in it yet (a new session): there is no transcript to resume.
  fresh() { return !this.resumed && this.prompts.length === 0; }

  write(obj) {
    if (!this.alive()) throw new HttpError(409, 'session has exited');
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
  }

  // For writes made from inside the stdout handler: never throw there, an
  // uncaught throw in an event handler would kill the whole bridge.
  tryWrite(obj) {
    if (!this.alive()) return false;
    try { this.proc.stdin.write(JSON.stringify(obj) + '\n'); return true; } catch { return false; }
  }

  control(request, cb) {
    const rid = 'bridge-' + (++this.reqCounter);
    if (cb) this.ownRequests.set(rid, cb);
    try { this.write({ type: 'control_request', request_id: rid, request }); } catch (e) { this.ownRequests.delete(rid); throw e; }
    return rid;
  }

  // Control request that resolves with the CLI's answer, or fails with an HttpError.
  controlP(request, ms = CONTROL_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      let rid = null;
      const t = setTimeout(() => { this.ownRequests.delete(rid); reject(new HttpError(504, 'Claude did not answer ' + request.subtype)); }, ms);
      try {
        rid = this.control(request, (resp) => {
          clearTimeout(t);
          if (resp.subtype === 'success') resolve(resp.response || {});
          else reject(new HttpError(resp.error === 'session exited' ? 409 : 400, resp.error || request.subtype + ' failed'));
        });
      } catch (e) { clearTimeout(t); reject(e); }
    });
  }

  async refreshSettings() {
    const r = await this.controlP({ subtype: 'get_settings' });
    const a = r.applied || {};
    this.applied = { model: a.model || null, effort: a.effort || null };
    this.pushSettings();
  }

  pushSettings() {
    this.push({ kind: 'settings', model: this.model, resolvedModel: this.applied.model || this.info.model || null,
      effort: this.applied.effort || null, permissionMode: this.permissionMode });
  }

  // Change model / effort / permission mode of the running CLI (the next turn uses them).
  async applySettings(b) {
    if (!b || typeof b !== 'object') throw new HttpError(400, 'JSON object required');
    try {
      await this.applySettingsInner(b);
    } finally {
      // Report what the CLI really runs with, also when a step failed part way.
      this.lastActivity = Date.now();
      await this.refreshSettings().catch(() => {});
    }
    return this.summary();
  }

  // The CLI runs as root: as root on a PC/WSL bridge, or a phone session that asked for root.
  runsAsRoot() { return CLAUDE_USER ? this.runAs === 'root' : BRIDGE_IS_ROOT; }

  async applySettingsInner(b) {
    if (b.permissionMode != null) {
      if (!PERMISSION_MODES.has(b.permissionMode)) throw new HttpError(400, 'bad permissionMode');
      if (b.permissionMode === 'bypassPermissions' && this.runsAsRoot()) throw new HttpError(400, 'skipping all permission checks needs the normal user, not root');
      const r = await this.controlP({ subtype: 'set_permission_mode', mode: b.permissionMode });
      this.permissionMode = normMode(r.mode || b.permissionMode);
    }
    if (b.model != null) {
      if (!MODEL_RE.test(b.model)) throw new HttpError(400, 'bad model');
      await this.controlP({ subtype: 'set_model', model: b.model });
      this.model = b.model;
    }
    if (b.effort != null) {
      if (!EFFORTS.has(b.effort)) throw new HttpError(400, 'bad effort');
      await this.controlP({ subtype: 'apply_flag_settings', settings: { effortLevel: b.effort } });
      this.effort = b.effort;
    }
  }

  // Reconnect, or turn on/off, one MCP server. The CLI keeps on/off per working folder
  // (~/.claude.json), so later sessions there see it too. Answers the new list, or
  // servers:null when the action worked but reading the list again did not.
  async mcpAction(b) {
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw new HttpError(400, 'body must be an object');
    if (!MCP_ACTIONS.has(b.action)) throw new HttpError(400, 'action must be reconnect, enable or disable');
    if (typeof b.name !== 'string' || !b.name || b.name.length > 200) throw new HttpError(400, 'name required');
    if (!this.alive()) throw new HttpError(409, 'session is not running');
    if (b.action === 'reconnect') await this.controlP({ subtype: 'mcp_reconnect', serverName: b.name }, MCP_RECONNECT_TIMEOUT_MS);
    else await this.controlP({ subtype: 'mcp_toggle', serverName: b.name, enabled: b.action === 'enable' });
    try { return await mcpStatusOf(this); } catch { return { at: Date.now(), sessionId: this.id, servers: null, stale: false }; }
  }

  push(ev) {
    const e = { seq: ++this.seq, ts: Date.now(), ...ev };
    const frame = `id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`;
    this.events.push({ seq: e.seq, frame });
    this.eventBytes += frame.length;
    while (this.events.length > 1 && (this.events.length > CONFIG.maxEvents || this.eventBytes > CONFIG.maxEventBytes)) {
      this.eventBytes -= this.events.shift().frame.length;
    }
    for (const c of this.clients) {
      // A stalled client would buffer without limit; drop it, it can reconnect with ?since=.
      if (c.writableLength > CONFIG.maxClientBacklog) { this.clients.delete(c); c.destroy(); continue; }
      c.write(frame);
    }
  }

  onLine(line) {
    this.lastActivity = Date.now();
    let m;
    try { m = JSON.parse(line); } catch { this.push({ kind: 'raw', text: line.slice(0, 4000) }); return; }

    if (m.type === 'control_request') {
      const r = m.request || {};
      if (r.subtype === 'can_use_tool') {
        const p = {
          requestId: m.request_id, toolName: r.tool_name, input: r.input,
          suggestions: r.permission_suggestions, toolUseId: r.tool_use_id, ts: Date.now(),
        };
        this.pending.set(m.request_id, p);
        this.push({ kind: 'permission_request', ...p });
      } else {
        // Hooks, MCP-over-control etc. are not supported: answer so the CLI does not hang.
        this.tryWrite({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: 'not supported by pocket-bridge: ' + r.subtype } });
        this.push({ kind: 'bridge_warning', message: 'unsupported control request: ' + r.subtype });
      }
      return;
    }

    if (m.type === 'control_response') {
      const resp = m.response || {};
      const cb = this.ownRequests.get(resp.request_id);
      if (cb) {
        this.ownRequests.delete(resp.request_id);
        try { cb(resp); } catch (e) { this.push({ kind: 'bridge_error', message: e.message }); }
      }
      return; // initialize response is large and not useful to the app
    }

    if (m.type === 'control_cancel_request') {
      if (this.pending.delete(m.request_id)) this.push({ kind: 'permission_resolved', requestId: m.request_id, behavior: 'cancelled' });
      return;
    }

    if (m.type === 'system' && m.subtype === 'init') {
      this.info = { claudeSessionId: m.session_id, model: m.model, cwd: m.cwd, permissionMode: m.permissionMode, tools: m.tools };
      if (Array.isArray(m.slash_commands)) saveCommands(m.slash_commands);
    }
    if (m.type === 'system' && typeof m.permissionMode === 'string' && normMode(m.permissionMode) !== this.permissionMode) {
      this.permissionMode = normMode(m.permissionMode); // changed by the CLI itself, e.g. on leaving plan mode
      this.pushSettings();
    }
    if (m.type === 'result') {
      this.status = 'idle';
      this.turns++;
      this.lastResult = { n: this.turns, ok: m.subtype === 'success' && !m.is_error, subtype: m.subtype || null,
        text: typeof m.result === 'string' ? m.result.slice(0, 400) : '', ms: m.duration_ms || null, ts: Date.now() };
      saveLive();
    }
    this.push({ kind: 'claude', data: m });
  }

  sendUser(text, images, attachId) {
    if (text == null) text = '';
    if (typeof text !== 'string') throw new HttpError(400, 'text must be a string');
    const imgs = checkImages(images);
    if (!text.trim() && !imgs.length) throw new HttpError(400, 'text required');
    if (this.rewinding) throw new HttpError(409, 'files are being put back; send again in a moment', { busy: true });
    // Images first, then the request: that is the order the API docs recommend.
    // Files were put back from the app since the last message: say so first.
    const note = this.rewindNote ? `[Pocket Code 앱 알림] 사용자가 앱에서 파일을 되돌렸습니다: ${this.rewindNote}. 이 파일들은 지금 디스크에 있는 내용이 기준이니, 필요하면 다시 읽고 진행하세요.` : null;
    const content = imgs.length || note
      ? [...imgs.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mediaType, data: i.data } })),
        ...(note ? [{ type: 'text', text: note }] : []),
        ...(text.trim() ? [{ type: 'text', text }] : [])]
      : text;
    // Our own id for the message: the CLI keeps it, and file checkpoints are taken per message.
    const id = crypto.randomUUID();
    this.write({ type: 'user', uuid: id, message: { role: 'user', content } });
    this.rewindNote = null;
    this.prompts.push({ id, text: text.trim() ? text.slice(0, 200) : `사진 ${imgs.length}장`, ts: Date.now() });
    if (this.prompts.length > 2000) this.prompts.splice(0, this.prompts.length - 2000);
    this.busySince = Date.now();
    if (!this.title) this.title = text.trim() ? text.slice(0, 120) : `사진 ${imgs.length}장`;
    this.status = 'busy';
    this.lastActivity = Date.now();
    saveLive();
    const ev = { kind: 'user_sent', text, id };
    if (imgs.length) ev.images = imgs.length;
    if (typeof attachId === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(attachId)) ev.attachId = attachId;
    this.push(ev);
  }

  answer(requestId, { behavior, message, updatedInput, always }) {
    const p = this.pending.get(requestId);
    if (!p) throw new HttpError(404, 'no pending permission request ' + requestId);
    let response;
    if (behavior === 'allow') {
      response = { behavior: 'allow', updatedInput: updatedInput || p.input };
      if (always != null) response.updatedPermissions = alwaysRules(p, always);
    }
    else if (behavior === 'deny') response = { behavior: 'deny', message: message || 'Denied by user in app' };
    else throw new HttpError(400, 'behavior must be allow or deny');
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
    this.pending.delete(requestId);
    this.lastActivity = Date.now();
    this.push(response.updatedPermissions ? { kind: 'permission_resolved', requestId, behavior, always: always.scope } : { kind: 'permission_resolved', requestId, behavior });
  }

  // Stop = stop everything: interrupt the turn, then end commands it left running
  // (the CLI does not kill a running Bash command on interrupt; checked 2026-12-02).
  interrupt() {
    this.control({ subtype: 'interrupt' });
    this.push({ kind: 'interrupt_sent' });
    setTimeout(() => {
      const n = killProcs(this);
      if (n) this.push({ kind: 'procs_killed', count: n, reason: 'interrupt' });
    }, 2000);
  }

  close() {
    if (!shuttingDown) { this.closing = true; saveLive(); }
    if (this.status === 'exited' || !this.proc) return;
    try { this.proc.stdin.end(); } catch { /* ignore */ }
    const p = this.proc;
    setTimeout(() => { if (p.exitCode === null && p.signalCode === null) p.kill('SIGTERM'); }, 3000);
  }

  summary() {
    return {
      id: this.id, cwd: this.cwd, status: this.status, resumed: this.resumed, title: convNames.get(this.id) || this.title, named: convNames.has(this.id),
      permissionMode: this.permissionMode, model: this.model, resolvedModel: this.applied.model || this.info.model || null,
      effort: this.applied.effort || this.effort, runAs: this.runAs,
      createdAt: this.createdAt, lastActivity: this.lastActivity, lastSeq: this.seq,
      pendingPermissions: [...this.pending.values()], exitCode: this.exitCode, clients: this.clients.size,
    };
  }
}

// "Allow from now on" on an approval: one of the CLI's own suggestions for that request,
// kept for this session only, or for the folder (the CLI writes .claude/settings.local.json).
// Only what the CLI suggested is accepted; the page picks it by its index.
const ALWAYS_TYPES = new Set(['addRules', 'setMode', 'addDirectories']);
function alwaysRules(p, always) {
  if (!always || typeof always !== 'object') throw new HttpError(400, 'always must be an object');
  const scope = always.scope;
  if (scope !== 'session' && scope !== 'folder') throw new HttpError(400, 'always.scope must be session or folder');
  const list = Array.isArray(p.suggestions) ? p.suggestions : [];
  const s = list[always.index];
  if (!Number.isInteger(always.index) || !s || !ALWAYS_TYPES.has(s.type)) throw new HttpError(400, 'no such suggestion');
  // A mode or an extra folder only ever lasts for the session; rules may be kept for the folder.
  if (scope === 'folder' && s.type !== 'addRules') throw new HttpError(400, 'only rules can be kept for the folder');
  return [{ ...s, destination: scope === 'folder' ? 'localSettings' : 'session' }];
}

// ---------------------------------------------------------------- child processes

// Processes started by a session's claude process (Bash commands, background
// tasks). Read from /proc so it works inside proot without ps.
function descendants(rootPid) {
  const children = new Map(); // ppid -> [pid]
  const info = new Map();
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      const cmd = fs.readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' ');
      const pid = Number(name);
      info.set(pid, cmd);
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(pid);
    } catch { /* process ended while scanning */ }
  }
  const out = [];
  const walk = (pid) => { for (const c of children.get(pid) || []) { out.push({ pid: c, cmd: info.get(c) || '' }); walk(c); } };
  walk(rootPid);
  return out;
}

// Commands only: hide the shell wrappers Claude uses to launch them.
function sessionProcs(s) {
  if (!s.proc || s.status === 'exited') return [];
  return descendants(s.proc.pid).filter((p) => p.cmd && !/^(\/bin\/)?(ba)?sh -c source .*shell-snapshots/.test(p.cmd));
}

function killProcs(s) {
  if (!s.proc || s.status === 'exited') return 0;
  const pids = descendants(s.proc.pid).map((p) => p.pid);
  for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
  setTimeout(() => { for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } }, 2000);
  return pids.length;
}

function getSession(id) {
  const s = sessions.get(id);
  // Not back yet after a restart: the app waits and asks again instead of giving up.
  if (!s && restorePending.has(id)) throw new HttpError(503, 'session is being restored', { restoring: true });
  if (!s) throw new HttpError(404, 'no such session');
  return s;
}

// ---------------------------------------------------------------- restore after a restart

// Sessions open right now, on disk, so a bridge that is restarted (an update, or Android
// killing Termux) resumes them. Written on every status change, so it is current also
// when the bridge dies without a chance to save. Sessions closed on purpose are left out.
const LIVE_FILE = path.join(CONFIG.stateDir, 'live.json');
const RESTORE_MAX_AGE_MS = 24 * 3600 * 1000;
let shuttingDown = false;
let liveTimer = null;
const LIVE_KEEP_KILLED_MS = 5000;
const restorePending = new Map(); // id -> live.json entry, still to be resumed after a restart
function liveEntries() {
  const keep = (s) => !s.closing && !s.fresh() && (s.status !== 'exited' || (s.killedAt && Date.now() - s.killedAt < LIVE_KEEP_KILLED_MS));
  // Not restored yet: kept as they were, so a bridge dying again during the restore loses none.
  const waiting = [...restorePending.values()].filter((e) => !sessions.has(e.id));
  return waiting.concat([...sessions.values()].filter(keep).map((s) => ({
    id: s.id, cwd: s.cwd, model: s.model, effort: s.effort, permissionMode: s.permissionMode, runAs: s.runAs,
    title: s.title, seq: s.seq, turns: s.turns, lastResult: s.lastResult, rewindNote: s.rewindNote,
    busy: s.status === 'busy', pending: s.pending.size, ts: Date.now(),
  })));
}
function saveLiveNow() {
  if (liveTimer) { clearTimeout(liveTimer); liveTimer = null; }
  try {
    const tmp = LIVE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(liveEntries()), { mode: 0o600 });
    fs.renameSync(tmp, LIVE_FILE);
  } catch (e) { log('live.json:', e.message); }
}
function saveLive() {
  if (shuttingDown || liveTimer) return;
  liveTimer = setTimeout(saveLiveNow, 300);
}

async function restoreSessions() {
  let list = [];
  try { list = JSON.parse(fs.readFileSync(LIVE_FILE, 'utf8')); } catch { return; }
  if (!Array.isArray(list)) return;
  list = list.filter((e) => e && typeof e.id === 'string' && UUID_RE.test(e.id));
  for (const e of list) restorePending.set(e.id, e);
  for (const e of list) {
    try {
      if (sessions.has(e.id)) continue;
      if (!(Date.now() - Number(e.ts) < RESTORE_MAX_AGE_MS)) continue;
      if ([...sessions.values()].filter((x) => x.status !== 'exited').length >= CONFIG.maxLiveSessions) break;
      const cwd = await safePath(e.cwd);
      if (!(await fsp.stat(cwd)).isDirectory()) continue;
      if (!(await findTranscript(e.id))) continue; // nothing was said in it yet
      const s = new Session({
        cwd, resume: e.id,
        model: MODEL_RE.test(e.model || '') ? e.model : null,
        effort: EFFORTS.has(e.effort) ? e.effort : null,
        permissionMode: PERMISSION_MODES.has(e.permissionMode) ? e.permissionMode : null,
        runAs: e.runAs,
      });
      if (s.rootBypass) s.permissionMode = 'manual';
      // Numbering goes on past what the app saw, so its Last-Event-ID stays usable.
      s.seq = (Number(e.seq) || 0) + 1000;
      s.turns = Number(e.turns) || 0; // the app counts finished turns for notifications
      s.lastResult = e.lastResult && typeof e.lastResult === 'object' ? e.lastResult : null;
      s.rewindNote = typeof e.rewindNote === 'string' ? e.rewindNote : null;
      s.history = await readTranscript(e.id).catch(() => ({ found: false, total: 0, items: [] }));
      const first = s.history.items.find((it) => it.t === 'user');
      s.title = (typeof e.title === 'string' && e.title) || (first ? first.text.slice(0, 120) : null);
      if (sessions.has(s.id)) continue; // opened from the app meanwhile
      sessions.set(s.id, s);
      s.start();
      s.push({ kind: 'restored', interrupted: Boolean(e.busy), droppedApprovals: Number(e.pending) || 0 });
      log('session', s.id, 'restored after a restart in', cwd);
      // One at a time: several CLIs starting at once are heavy on a phone.
      await new Promise((r) => setTimeout(r, 1500));
    } catch (err) { log('restore', e && e.id, err.message); }
    finally { restorePending.delete(e.id); }
  }
  restorePending.clear();
  saveLive();
}

// Close idle sessions that nobody watches; they can be resumed later.
setInterval(() => {
  const limit = CONFIG.idleMinutes * 60 * 1000;
  for (const [id, s] of sessions) {
    if (s.status === 'exited' && Date.now() - s.lastActivity > limit) { sessions.delete(id); continue; }
    if (s.status === 'idle' && s.clients.size === 0 && s.pending.size === 0 && Date.now() - s.lastActivity > limit) {
      log('closing idle session', id);
      s.close();
    }
  }
}, 60 * 1000).unref();

// ---------------------------------------------------------------- slash commands

// The CLI lists its slash commands (its own, skills, the user's) when a turn starts.
// Kept on disk so the app can offer them before the first message of a new session.
const COMMANDS_FILE = path.join(CONFIG.stateDir, 'commands.json');
let COMMANDS = [];
try { COMMANDS = JSON.parse(fs.readFileSync(COMMANDS_FILE, 'utf8')); if (!Array.isArray(COMMANDS)) COMMANDS = []; } catch { COMMANDS = []; }
function saveCommands(list) {
  const clean = [...new Set(list.filter((c) => typeof c === 'string' && /^[A-Za-z0-9][A-Za-z0-9:._-]{0,80}$/.test(c)))].slice(0, 500);
  if (JSON.stringify(clean) === JSON.stringify(COMMANDS)) return;
  COMMANDS = clean;
  try { fs.writeFileSync(COMMANDS_FILE, JSON.stringify(COMMANDS), { mode: 0o600 }); } catch (e) { log('commands.json:', e.message); }
}

// ---------------------------------------------------------------- models and usage

// The model list comes from the CLI's initialize answer. It is kept on disk so the
// app can show it before any session runs.
const MODELS_FILE = path.join(CONFIG.stateDir, 'models.json');
let MODELS = [];
try { MODELS = JSON.parse(fs.readFileSync(MODELS_FILE, 'utf8')); if (!Array.isArray(MODELS)) MODELS = []; } catch { MODELS = []; }

function saveModels(list) {
  MODELS = list.filter((m) => m && typeof m.value === 'string').map((m) => ({
    value: m.value, resolvedModel: m.resolvedModel || m.value, displayName: m.displayName || m.value,
    description: m.description || '', overflow: Boolean(m.overflow), supportsEffort: Boolean(m.supportsEffort),
    supportedEffortLevels: Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels : [],
  }));
  fs.writeFile(MODELS_FILE, JSON.stringify(MODELS), { mode: 0o600 }, () => {});
}

// Plan limits (5-hour window, weekly). Needs a running CLI; the last answer is kept.
let USAGE = null; // { at, data }

function slimUsage(r) {
  const rl = r.rate_limits || {};
  const limits = Array.isArray(rl.limits) ? rl.limits.map((l) => ({
    kind: l.kind, group: l.group, percent: l.percent_precise ?? l.percent ?? 0,
    severity: l.severity || null, resetsAt: l.resets_at || null, active: Boolean(l.is_active),
  })) : [];
  if (!limits.length) { // older answer shape
    if (rl.five_hour) limits.push({ kind: 'session', group: 'session', percent: rl.five_hour.utilization ?? 0, resetsAt: rl.five_hour.resets_at || null });
    if (rl.seven_day) limits.push({ kind: 'weekly_all', group: 'weekly', percent: rl.seven_day.utilization ?? 0, resetsAt: rl.seven_day.resets_at || null });
  }
  return { plan: r.subscription_type || null, available: r.rate_limits_available !== false, limits,
    sessionCostUsd: r.session ? r.session.total_cost_usd : null };
}

async function readUsage(preferId) {
  const live = [...sessions.values()].filter((s) => s.alive() && s.status !== 'starting');
  const s = (preferId && live.find((x) => x.id === preferId)) || live[0];
  if (!s) return USAGE ? { ...USAGE, stale: true } : { at: null, data: null, stale: true };
  const r = await s.controlP({ subtype: 'get_usage', detached: true, skip_behaviors: true });
  USAGE = { at: Date.now(), data: slimUsage(r) };
  return { ...USAGE, stale: false };
}

// Connected services: the MCP servers a session sees (claude.ai connectors and the
// user's own). Read from a running CLI; the last answer is kept like USAGE.
let MCP = null; // { at, sessionId, servers }
const MCP_ACTIONS = new Set(['reconnect', 'enable', 'disable']);
const MCP_RECONNECT_TIMEOUT_MS = 60000;

// Only the host: a URL may carry a key in its user part, query or even its path
// (some MCP services put the secret in the path).
function urlHost(u) {
  if (typeof u !== 'string' || !u) return null;
  try { return new URL(u).host || null; } catch { return null; }
}

// Error texts can quote the URL or command line: keep hosts, mask anything key-like.
function redactText(t) {
  return String(t)
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"<>]+/gi, (m) => { const hst = urlHost(m); return hst ? '<' + hst + '>' : '<url>'; })
    .replace(/\b(bearer|basic|token)\s+[^\s'",]+/gi, '$1 ***')
    .replace(/\b([\w-]*(?:key|token|secret|password|passwd|pwd|auth)[\w-]*)\s*[=:]\s*[^\s'",&]+/gi, '$1=***')
    .replace(/[A-Za-z0-9_+/=-]{24,}/g, '***')
    .slice(0, 300);
}

// Commands, args, env, headers and full URLs of the user's own servers can hold secrets: never sent.
function slimMcp(list) {
  return (Array.isArray(list) ? list : []).filter((s) => s && typeof s.name === 'string').map((s) => {
    const cfg = s.config || {};
    return {
      name: s.name,
      status: typeof s.status === 'string' ? s.status : 'unknown',
      source: s.source || s.scope || null,
      transport: s.transport || cfg.type || 'stdio',
      host: urlHost(cfg.url),
      title: (s.serverInfo && typeof s.serverInfo.name === 'string') ? s.serverInfo.name : null,
      tools: Array.isArray(s.tools) ? s.tools.map((t) => t && t.name).filter((n) => typeof n === 'string') : [],
      error: s.error ? redactText(s.error) : null,
    };
  });
}

async function mcpStatusOf(s) {
  const r = await s.controlP({ subtype: 'mcp_status' });
  MCP = { at: Date.now(), sessionId: s.id, servers: slimMcp(r.mcpServers) };
  return { ...MCP, stale: false };
}

async function readMcp(preferId) {
  const live = [...sessions.values()].filter((s) => s.alive() && s.status !== 'starting');
  const s = (preferId && live.find((x) => x.id === preferId)) || live[0];
  if (!s) return MCP ? { ...MCP, stale: true } : { at: null, sessionId: null, servers: [], stale: true };
  return mcpStatusOf(s);
}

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
    it.live = sessions.has(it.id) && sessions.get(it.id).status !== 'exited';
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
      if (!n.endsWith('.jsonl') || !UUID_RE.test(n.slice(0, -6))) continue;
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
      live: sessions.has(f.id) && sessions.get(f.id).status !== 'exited',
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
      if (err && err.code === 2 && !stdout && /regex|parse error/i.test(stderr || '')) return reject(new HttpError(400, 'bad regex: ' + redactText(String(stderr).trim().split('\n').slice(-3).join(' ')).slice(0, 300)));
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

// ---------------------------------------------------------------- Claude account (log in from the app)
//
// `claude auth login` is an interactive terminal program: it prints a sign-in URL,
// then waits for the code that the browser shows after sign-in (or for the
// browser to call it back on localhost). It prints nothing without a terminal,
// so it runs under `script` (util-linux), which gives it a pseudo-terminal.
// The app opens the URL in the phone's browser and sends the code back here.
// Only the URL and short status lines leave the bridge. The code is written to
// the CLI and never logged or echoed back.

const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const LOGIN_URL_WAIT_MS = 30000;
const LOGIN_FLAGS = { claudeai: '--claudeai', console: '--console' };
const AUTH_CACHE_MS = 10000;
let LOGIN = null; // { proc, method, state, url, message, startedAt, out, codes, mark, timer }
let AUTH = null; // { at, data }

const shq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
// Terminal output -> plain text: drop OSC (hyperlinks, titles) and CSI sequences.
const plainText = (s) => s.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\x5c)/g, '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b[()][A-Z0-9]/g, '');

// One `claude auth status` at a time: the app polls every 2 s and the CLI can take
// longer than that to start on a phone. Failures are kept for a short while too.
let AUTH_PENDING = null;
function authStatus(fresh) {
  if (!fresh && AUTH && Date.now() - AUTH.at < (AUTH.data.loggedIn === null ? 3000 : AUTH_CACHE_MS)) return Promise.resolve(AUTH.data);
  if (AUTH_PENDING) return AUTH_PENDING;
  AUTH_PENDING = new Promise((resolve) => {
    execFile(CONFIG.claudeBin, ['auth', 'status'], { timeout: 30000, env: { ...process.env, DISABLE_AUTOUPDATER: '1' } }, (err, stdout) => {
      let j = null;
      try { j = JSON.parse(stdout); } catch { /* not JSON */ }
      const data = j && typeof j.loggedIn === 'boolean'
        ? { loggedIn: j.loggedIn, authMethod: j.authMethod || null, subscriptionType: j.subscriptionType || null, email: j.email || null, orgName: j.orgName || null }
        : { loggedIn: null, error: err ? redactText(err.message) : 'unreadable answer' };
      AUTH = { at: Date.now(), data };
      AUTH_PENDING = null;
      resolve(data);
    });
  });
  return AUTH_PENDING;
}

function loginPublic() {
  if (!LOGIN) return { state: 'idle' };
  const { method, state, url, message, startedAt } = LOGIN;
  return { state, method, url: state === 'waiting' ? url : null, message, startedAt };
}

// The CLI echoes what was typed: take every code sent in this sign-in out of its screen text.
function maskCodes(l, t) {
  for (const c of l.codes) t = t.split(c).join('…');
  return t;
}

// A short reason from the CLI's screen.
function loginReason(l) {
  const lines = maskCodes(l, plainText(l.out)).split(/\r?\n|\r/).map((x) => x.trim()).filter(Boolean);
  const hit = [...lines].reverse().find((x) => /couldn.t|error|fail|invalid|expired|denied|not accepted/i.test(x));
  return hit ? redactText(hit).slice(0, 300) : null;
}

function killLogin(proc, sig) {
  try { process.kill(-proc.pid, sig); } catch { try { proc.kill(sig); } catch { /* gone */ } }
}

function stopLogin(state) {
  const l = LOGIN;
  if (!l || !l.proc) return;
  clearTimeout(l.timer);
  l.state = state;
  const proc = l.proc;
  killLogin(proc, 'SIGTERM');
  setTimeout(() => { if (l.proc === proc) killLogin(proc, 'SIGKILL'); }, 3000).unref();
}

function armLoginTimer(l, ms) {
  clearTimeout(l.timer);
  l.timer = setTimeout(() => { if (l.proc) { stopLogin('timeout'); l.message = 'no code within 10 minutes'; } }, ms);
}

function startLogin(method) {
  if (method != null && !LOGIN_FLAGS[method]) throw new HttpError(400, 'method must be claudeai or console');
  method = method || 'claudeai';
  if (LOGIN && LOGIN.proc) stopLogin('cancelled'); // a new sign-in makes the old URL useless
  const cmd = `${shq(CONFIG.claudeBin)} auth login ${LOGIN_FLAGS[method]}`;
  const proc = spawn('script', ['-qfc', cmd, '/dev/null'], {
    cwd: os.homedir(), detached: true, stdio: ['pipe', 'pipe', 'pipe'],
    // BROWSER: there is no browser inside proot; the app opens the URL instead.
    // SHELL: `script -c` runs the command with $SHELL, which may be Termux's or a non-POSIX one.
    env: { ...process.env, SHELL: '/bin/sh', BROWSER: '/bin/true', DISABLE_AUTOUPDATER: '1', TERM: 'xterm-256color', COLUMNS: '400' },
  });
  const l = { proc, method, state: 'starting', url: null, message: null, startedAt: Date.now(), out: '', codes: [], mark: null, timer: null };
  LOGIN = l;
  const waiters = [];
  const settle = () => { while (waiters.length) waiters.shift()(); };
  const onData = (d) => {
    if (l.out.length < 65536) l.out += d.toString('utf8');
    if (!l.url) {
      const m = plainText(l.out).match(/https:\/\/[^\s"'<>\x07\x1b]+\/oauth\/authorize[^\s"'<>\x07\x1b]*/);
      if (m) { l.url = m[0]; if (l.state === 'starting') l.state = 'waiting'; settle(); }
    }
    // A code the CLI cannot use (cut short, say) brings the prompt back with a reason:
    // show it and wait again. A bare redrawn prompt (the input cleared) is not that.
    if (l.state === 'checking' && l.mark != null) {
      const fresh = maskCodes(l, plainText(l.out.slice(l.mark)));
      if (/Paste code[^\n]*>\s*$/.test(fresh)) {
        const lines = fresh.split(/\r?\n|\r/).map((x) => x.trim()).filter((x) => x && x !== '…' && !/^Paste code/.test(x) && !/^Signing in/.test(x));
        if (lines.length) {
          l.message = redactText(lines.slice(-2).join(' ')).slice(0, 300);
          l.state = 'waiting'; l.mark = null;
        }
      }
    }
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  proc.stdin.on('error', () => {});
  proc.on('error', (e) => {
    l.state = 'failed';
    l.message = e.code === 'ENOENT' ? "'script' is missing: install util-linux (apt install bsdutils)" : redactText(e.message);
    l.proc = null; settle();
  });
  proc.on('exit', async () => {
    clearTimeout(l.timer);
    l.proc = null;
    if (l.state === 'cancelled' || l.state === 'timeout') { settle(); return; }
    l.state = 'checking';
    const st = await authStatus(true);
    if (LOGIN !== l) return;
    if (st.loggedIn) { l.state = 'done'; l.message = null; log('claude login done', st.authMethod || ''); }
    else { l.state = 'failed'; l.message = loginReason(l) || 'sign-in did not finish'; log('claude login failed'); }
    l.out = ''; l.codes = [];
    settle();
  });
  armLoginTimer(l, LOGIN_TIMEOUT_MS);
  log('claude login started', method);
  return new Promise((resolve) => {
    const t = setTimeout(resolve, LOGIN_URL_WAIT_MS);
    waiters.push(() => { clearTimeout(t); resolve(); });
  }).then(loginPublic);
}

function sendLoginCode(code) {
  if (typeof code !== 'string') throw new HttpError(400, 'code (string) required');
  code = code.trim();
  if (!code || code.length > 2000 || /[\x00-\x1f\x7f]/.test(code)) throw new HttpError(400, 'bad code');
  const l = LOGIN;
  if (!l || !l.proc || l.state !== 'waiting') throw new HttpError(409, 'no sign-in is waiting for a code; start again');
  l.codes.push(code); l.state = 'checking'; l.message = null; l.mark = l.out.length;
  armLoginTimer(l, 2 * 60 * 1000); // checking a code must not hit the 10-minute limit halfway
  // Enter as its own keystroke: sent together, a terminal UI may take it as part of a paste.
  const proc = l.proc;
  proc.stdin.write(code);
  setTimeout(() => { if (l.proc === proc) proc.stdin.write('\r'); }, 100);
  return loginPublic();
}

// ---------------------------------------------------------------- terminals
//
// A shell the user types into directly (the app's 터미널 tab), for ssh and the
// like. Node has no pseudo-terminal of its own, so the shell runs under `script`
// (util-linux), the same as the sign-in above. The shell writes its tty path to a
// file at start; resizing runs `stty -F <tty>` on it, which also sends SIGWINCH.
// Output is kept in a byte ring per terminal so a reloaded page can redraw it.
// The token already allows writing any file in the roots (a ~/.bashrc, say), so a
// shell gives a token holder nothing new.

const TERM_MAX = 4;
const TERM_RING_BYTES = 512 * 1024;
const TERM_FLUSH_MS = 12;
const TERM_MAX_INPUT = 64 * 1024;
const terms = new Map(); // id -> Term
let termNo = 0;

class Term {
  constructor({ cwd, cols, rows }) {
    this.id = crypto.randomUUID();
    this.no = ++termNo;
    this.cwd = cwd; this.cols = cols; this.rows = rows;
    this.chunks = []; this.ringBytes = 0;
    this.start = 0; // byte offset of chunks[0]
    this.total = 0; // bytes produced so far
    this.pending = []; this.flushTimer = null;
    this.clients = new Set();
    this.tty = null; this.exited = false; this.exitCode = null;
    this.startedAt = Date.now(); this.lastActivity = Date.now();
  }

  summary() {
    return { id: this.id, no: this.no, cwd: this.cwd, cols: this.cols, rows: this.rows, exited: this.exited, exitCode: this.exitCode,
      startedAt: this.startedAt, lastActivity: this.lastActivity, bytes: this.total };
  }

  spawn() {
    const ttyFile = path.join(CONFIG.stateDir, `term-${this.id}.tty`);
    this.ttyFile = ttyFile;
    // The tty path is written after the first stty, so a resize the bridge applies once it
    // sees the file cannot be undone by the start-up size. SHELL=/bin/sh is only for
    // `script -c`; the user's shell gets its own path back.
    const inner = `stty cols ${this.cols} rows ${this.rows}; tty > ${shq(ttyFile)}; `
      + 'if command -v bash >/dev/null 2>&1; then SHELL=$(command -v bash); export SHELL; exec bash -l; else exec sh -l; fi';
    // No COLORTERM=truecolor: xterm.js draws 24-bit colours with style attributes, which the
    // page's CSP blocks; programs then use the 256-colour palette, which works.
    // No COLUMNS/LINES: they would pin full-screen programs to the starting size.
    const env = { ...process.env, SHELL: '/bin/sh', TERM: 'xterm-256color' };
    for (const k of ['POCKET_PORT', 'POCKET_STATE_DIR', 'COLORTERM', 'COLUMNS', 'LINES']) delete env[k];
    const proc = spawn('script', ['-qefc', inner, '/dev/null'], { cwd: this.cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'], env });
    this.proc = proc;
    const onData = (d) => { this.lastActivity = Date.now(); this.pending.push(d); if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), TERM_FLUSH_MS); };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.stdin.on('error', () => {});
    proc.on('error', (e) => {
      const msg = e.code === 'ENOENT' ? "'script' is missing: install util-linux (apt install bsdutils)" : e.message;
      this.pending.push(Buffer.from(`\r\n[pocket-bridge] ${msg}\r\n`)); this.flush(); this.finish(null);
    });
    // 'close', not 'exit': the last output may still be unread when the process exits.
    proc.on('close', (code, sig) => { this.flush(); this.finish(code != null ? code : sig); });
    // The tty file appears once the shell is about to start (slow under proot); poll for it.
    let tries = 0;
    const look = () => {
      fs.readFile(ttyFile, 'utf8', (err, s) => {
        const t = !err && s.trim();
        if (t && /^\/dev\/(pts\/\d+|tty\w*)$/.test(t)) {
          this.tty = t; fs.unlink(ttyFile, () => {});
          if (this.wantSize) this.applySize(); // a resize that came before the tty was known
          return;
        }
        if (this.exited) { fs.unlink(ttyFile, () => {}); return; }
        if (++tries < 300) setTimeout(look, 100);
        else { fs.unlink(ttyFile, () => {}); log('terminal', this.no, 'tty not found within 30 s: resizing is off'); }
      });
    };
    setTimeout(look, 50);
  }

  flush() {
    clearTimeout(this.flushTimer); this.flushTimer = null;
    if (!this.pending.length) return;
    const buf = Buffer.concat(this.pending); this.pending = [];
    this.append(buf);
  }

  append(buf) {
    const o = this.total;
    this.chunks.push(buf); this.ringBytes += buf.length; this.total += buf.length;
    while (this.ringBytes > TERM_RING_BYTES && this.chunks.length > 1) {
      const c = this.chunks.shift(); this.ringBytes -= c.length; this.start += c.length;
    }
    this.send({ o, d: buf.toString('base64') });
  }

  send(msg) {
    const frame = `data: ${JSON.stringify(msg)}\n\n`;
    for (const c of this.clients) {
      // A stalled client would buffer without limit; drop it, it reconnects with ?since=.
      if (c.writableLength > CONFIG.maxClientBacklog) { this.clients.delete(c); c.destroy(); continue; }
      c.write(frame);
    }
  }

  // Everything after byte offset `since` that is still in the ring. If part of it was
  // already dropped, the client starts over from the oldest byte kept.
  replay(res, since) {
    if (!(since >= 0) || since > this.total) since = 0;
    if (since < this.start) { res.write(`data: ${JSON.stringify({ reset: true, o: this.start })}\n\n`); since = this.start; }
    let o = this.start;
    const parts = [];
    for (const c of this.chunks) {
      const end = o + c.length;
      if (end > since) parts.push(since > o ? c.subarray(since - o) : c);
      o = end;
    }
    if (parts.length) res.write(`data: ${JSON.stringify({ o: since, d: Buffer.concat(parts).toString('base64') })}\n\n`);
    if (this.exited) res.write(`data: ${JSON.stringify({ exit: this.exitCode })}\n\n`);
  }

  input(data) {
    if (typeof data !== 'string' || !data.length) throw new HttpError(400, 'data (string) required');
    if (Buffer.byteLength(data) > TERM_MAX_INPUT) throw new HttpError(413, 'input too large');
    if (this.exited || !this.proc) throw new HttpError(409, 'terminal has exited');
    this.lastActivity = Date.now();
    this.proc.stdin.write(data);
  }

  resize(cols, rows) {
    cols = Number(cols); rows = Number(rows);
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || cols > 500 || rows < 2 || rows > 300) throw new HttpError(400, 'cols 2-500 and rows 2-300 required');
    this.cols = cols; this.rows = rows; this.wantSize = true;
    if (this.tty && !this.exited) this.applySize();
    return this.summary();
  }

  applySize() {
    this.wantSize = false;
    execFile('stty', ['-F', this.tty, 'cols', String(this.cols), 'rows', String(this.rows)], { timeout: 5000 }, (err) => {
      if (err && !this.exited) log('terminal', this.no, 'resize failed:', err.message.split('\n')[0]);
    });
  }

  finish(code) {
    if (this.exited) return;
    this.exited = true; this.exitCode = code; this.proc = null;
    if (this.ttyFile) fs.unlink(this.ttyFile, () => {});
    this.send({ exit: code });
    log('terminal', this.no, 'exited', code);
  }

  kill() {
    const proc = this.proc;
    if (!proc) return;
    const k = (sig) => { try { process.kill(-proc.pid, sig); } catch { try { proc.kill(sig); } catch { /* gone */ } } };
    k('SIGHUP');
    setTimeout(() => { if (this.proc === proc) k('SIGKILL'); }, 2000).unref();
  }

  close() {
    this.kill();
    for (const c of this.clients) c.end();
    this.clients.clear();
    terms.delete(this.id);
  }
}

function getTerm(id) {
  const t = terms.get(id);
  if (!t) throw new HttpError(404, 'no such terminal');
  return t;
}

async function createTerm(b) {
  const cwd = await safePath(b.cwd || CONFIG.defaultCwd);
  if (!(await fsp.stat(cwd)).isDirectory()) throw new HttpError(400, 'cwd is not a directory');
  const cols = b.cols == null ? 80 : Number(b.cols);
  const rows = b.rows == null ? 24 : Number(b.rows);
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || cols > 500 || rows < 2 || rows > 300) throw new HttpError(400, 'cols 2-500 and rows 2-300 required');
  const live = [...terms.values()].filter((t) => !t.exited).length;
  if (live >= TERM_MAX) throw new HttpError(429, `too many terminals (max ${TERM_MAX}); close one first`);
  // Exited terminals stay listed (their last screen can still be read) until closed; keep a few.
  const dead = [...terms.values()].filter((x) => x.exited);
  while (dead.length > 8) dead.shift().close();
  const t = new Term({ cwd, cols, rows });
  terms.set(t.id, t);
  t.spawn();
  log('terminal', t.no, 'started in', cwd);
  return t;
}

// ---------------------------------------------------------------- claude version (best effort)

let CLAUDE_VERSION = null;
if (!SELF_CHECK) execFile(CONFIG.claudeBin, ['--version'], { timeout: 60000 }, (err, out) => { if (!err) CLAUDE_VERSION = out.trim(); });

// ---------------------------------------------------------------- web UI (static, no secrets)

const UI_DIR = path.join(__dirname, 'ui');
const UI_TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
const UI_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

async function serveUi(res, rel) {
  const file = path.resolve(UI_DIR, rel);
  const type = UI_TYPES[path.extname(file).toLowerCase()];
  if (!file.startsWith(UI_DIR + path.sep) || !type) return sendJson(res, 404, { error: 'not found' });
  let buf;
  try { buf = await fsp.readFile(file); } catch { return sendJson(res, 404, { error: 'not found' }); }
  let csp = UI_CSP;
  if (type.startsWith('text/html')) {
    // The editor (CodeMirror) adds its styles in <style> elements; a fresh nonce per
    // page load lets exactly those through without allowing inline styles in general.
    const nonce = crypto.randomBytes(16).toString('base64');
    buf = Buffer.from(buf.toString('utf8').replace('%STYLE_NONCE%', nonce));
    csp = csp.replace("style-src 'self'", `style-src 'self' 'nonce-${nonce}'`);
  }
  res.writeHead(200, {
    'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-cache',
    'Content-Security-Policy': csp, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  });
  res.end(buf);
}

// ---------------------------------------------------------------- attention (app notifications)
// The app polls this while it is in the background, and tells the user when Claude
// waits for an approval or has finished. Small on purpose: it runs every few seconds.

const INTERACTIVE_TOOLS = new Set(['AskUserQuestion']); // need a choice, not just allow/deny

// What the approval is about, for a notification. `full`: the summary is all of the
// request worth seeing (a short command or a path), so allowing from the notification
// is allowing what was shown; otherwise the app must be opened to see it.
function permSummary(p) {
  const i = p.input && typeof p.input === 'object' ? p.input : {};
  const s = String(i.command || i.file_path || i.notebook_path || i.url || i.query || i.pattern || i.description || i.prompt || JSON.stringify(i) || '');
  const shown = ['Bash', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Read', 'Glob', 'Grep'].includes(p.toolName);
  return { text: s.slice(0, 300), full: shown && s.length <= 300 };
}

function attention() {
  return {
    at: Date.now(), version: VERSION,
    sessions: [...sessions.values()].map((s) => ({
      id: s.id, title: convNames.get(s.id) || s.title, cwd: s.cwd, status: s.status, busySince: s.status === 'busy' ? s.busySince : null,
      turns: s.turns, lastResult: s.lastResult, lastActivity: s.lastActivity, exitCode: s.exitCode,
      pending: [...s.pending.values()].map((p) => ({
        requestId: p.requestId, toolName: p.toolName, summary: permSummary(p).text, full: permSummary(p).full,
        description: p.input && typeof p.input.description === 'string' ? p.input.description.slice(0, 200) : null,
        interactive: INTERACTIVE_TOOLS.has(p.toolName), ts: p.ts,
      })),
    })),
  };
}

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
    if (buf) await atomicWrite(real, buf);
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

// ---------------------------------------------------------------- doctor (상태 점검)
// One look at everything that tends to break on site: network, clock, Claude login,
// plan limits, disk, memory, sessions, version. Each check: ok | warn | fail | info,
// plus an optional fix the app offers as a button.

const STARTED_AT = Date.now();

function timed(p, ms, what) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(what + ' timed out')), ms); })]).finally(() => clearTimeout(t));
}

async function netCheck() {
  const t0 = Date.now();
  try {
    const r = await fetch('https://api.anthropic.com/', { method: 'HEAD', signal: AbortSignal.timeout(10000) });
    return { ok: true, ms: Date.now() - t0, date: r.headers.get('date') };
  } catch (e) {
    return { ok: false, code: (e.cause && e.cause.code) || e.name, message: (e.cause && e.cause.message) || e.message };
  }
}

function onPath(cmd) {
  for (const d of (process.env.PATH || '').split(':')) {
    if (!d) continue;
    try { fs.accessSync(path.join(d, cmd), fs.constants.X_OK); return true; } catch { /* next */ }
  }
  return false;
}

function memAvailable() {
  try {
    const m = /MemAvailable:\s+(\d+)\s*kB/.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
    return m ? Number(m[1]) * 1024 : null;
  } catch { return null; }
}

const fmtBytes = (n) => (n >= 1073741824 ? (n / 1073741824).toFixed(1) + ' GB' : Math.round(n / 1048576) + ' MB');
function fmtDuration(ms) {
  const m = Math.floor(ms / 60000);
  return m < 60 ? `${m}분` : m < 1440 ? `${Math.floor(m / 60)}시간 ${m % 60}분` : `${Math.floor(m / 1440)}일 ${Math.floor((m % 1440) / 60)}시간`;
}

async function doctor() {
  const checks = [];
  const add = (id, label, status, detail, fix) => checks.push({ id, label, status, detail: detail || '', fix: fix || null });
  const [net, auth, upd, usage] = await Promise.allSettled([
    netCheck(),
    timed(authStatus(true), 35000, 'claude auth status'),
    timed(updateCheck(), 15000, 'update check'),
    timed(readUsage(), 15000, 'usage'),
  ]);

  add('bridge', '브리지', 'ok', `${VERSION} · 켜진 지 ${fmtDuration(Date.now() - STARTED_AT)} · Node ${process.version}`);

  const n = net.value;
  if (n && n.ok) add('net', '인터넷 (Claude 서버)', n.ms > 3000 ? 'warn' : 'ok', n.ms > 3000 ? `응답이 느립니다 (${n.ms} ms)` : `응답 ${n.ms} ms`);
  else {
    const c = String((n && n.code) || '');
    const why = /ENOTFOUND|EAI_AGAIN/.test(c) ? '주소를 찾지 못했습니다. 와이파이·모바일 데이터·VPN을 확인하세요.'
      : /ETIMEDOUT|Timeout|ABORT/i.test(c) ? '응답이 없습니다. 망이 막혀 있거나 매우 느립니다.'
        : /CERT|SSL|TLS/i.test(c) ? '보안 연결에 실패했습니다. 휴대폰 시계나 회사 프록시를 확인하세요.'
          : '연결하지 못했습니다.';
    add('net', '인터넷 (Claude 서버)', 'fail', `${why} (${c || (n && n.message) || 'error'})`);
  }

  if (n && n.ok && n.date) {
    const skew = Math.round((Date.now() - Date.parse(n.date)) / 1000);
    if (Number.isFinite(skew) && Math.abs(skew) > 300) add('clock', '휴대폰 시계', 'warn', `서버보다 ${Math.round(Math.abs(skew) / 60)}분 ${skew > 0 ? '빠릅니다' : '느립니다'}. 로그인과 연결이 실패할 수 있습니다. 설정 > 날짜 및 시간에서 자동 설정을 켜세요.`);
    else add('clock', '휴대폰 시계', 'ok', '서버 시간과 맞습니다');
  }

  if (CLAUDE_VERSION) add('cli', 'Claude Code', 'ok', CLAUDE_VERSION);
  else add('cli', 'Claude Code', 'fail', 'claude 명령을 실행하지 못했습니다. 설치 명령을 다시 실행하세요.');
  if (CLAUDE_USER) add('runas', 'Claude 실행 계정', 'ok', `새 세션 기본: ${CONFIG.runAs === 'root' ? 'root' : '일반 사용자 ' + CLAUDE_USER.name + ' (uid ' + CLAUDE_USER.uid + ')'} · 권한 모드 시트에서 세션마다 고를 수 있습니다`);
  else if (BRIDGE_IS_ROOT) add('runas', 'Claude 실행 계정', 'warn', 'root로 실행됩니다 (uid 1000 계정이 없거나 proot가 아님). 모든 권한 허용 모드는 쓸 수 없습니다.');

  const a = auth.value;
  if (a && a.loggedIn === true) add('auth', 'Claude 로그인', 'ok', [a.subscriptionType ? a.subscriptionType + ' 플랜' : null, a.authMethod].filter(Boolean).join(' · ') || '로그인됨');
  else if (a && a.loggedIn === false) add('auth', 'Claude 로그인', 'fail', '로그인되어 있지 않습니다.', 'login');
  else add('auth', 'Claude 로그인', 'warn', '확인하지 못했습니다: ' + ((a && a.error) || (auth.reason && auth.reason.message) || ''), 'login');

  const u = usage.value && usage.value.data;
  if (u && Array.isArray(u.limits) && u.limits.length) {
    const top = u.limits.reduce((x, y) => ((y.percent || 0) > (x.percent || 0) ? y : x));
    const pct = Math.round(top.percent || 0);
    const when = top.resetsAt ? ` · ${new Date(top.resetsAt).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })} 초기화` : '';
    const name = top.group === 'weekly' ? '주간' : top.group === 'session' ? '5시간' : String(top.kind || '').replace(/_/g, ' ');
    add('usage', '사용 한도', pct >= 100 ? 'fail' : pct >= 80 ? 'warn' : 'ok', `${name} 한도 ${pct}% 사용${when}${usage.value.stale ? ' (지난번 확인 값)' : ''}`, pct >= 80 ? 'usage' : null);
  } else add('usage', '사용 한도', 'info', '실행 중인 대화가 있어야 확인할 수 있습니다');

  try {
    const st = await fsp.statfs(os.homedir());
    const free = st.bavail * st.bsize; const total = st.blocks * st.bsize;
    add('disk', '저장 공간', free < 512 * 1048576 ? 'fail' : free < 2 * 1073741824 ? 'warn' : 'ok',
      `${fmtBytes(free)} 남음 (전체 ${fmtBytes(total)})${free < 2 * 1073741824 ? '. 빌드·설치가 실패할 수 있습니다. 큰 파일이나 ~/.m2, ~/.npm 캐시를 정리하세요.' : ''}`);
  } catch (e) { add('disk', '저장 공간', 'info', '확인하지 못했습니다: ' + e.message); }

  const mem = memAvailable();
  const lspN = lspServers.size;
  if (mem != null) {
    const low = mem < 400 * 1048576;
    add('memory', '메모리', low ? 'warn' : 'ok',
      `${fmtBytes(mem)} 여유${lspN ? ` · 언어 서버 ${lspN}개 실행 중` : ''}${low ? '. 부족하면 Android가 Termux를 종료할 수 있습니다.' : ''}`,
      low && lspN ? 'lsp-stop' : null);
  }

  const live = [...sessions.values()].filter((x) => x.status !== 'exited');
  const stuck = live.filter((x) => x.status === 'busy' && !x.pending.size && Date.now() - x.lastActivity > 20 * 60 * 1000);
  const waiting = live.filter((x) => x.pending.size);
  add('sessions', '대화', stuck.length ? 'warn' : 'ok',
    `실행 중 ${live.length}개 / 최대 ${CONFIG.maxLiveSessions}개` + (waiting.length ? ` · 승인 대기 ${waiting.length}개` : '')
    + (stuck.length ? ` · 20분 넘게 출력이 없는 대화 ${stuck.length}개 (중지 후 다시 요청해 보세요)` : ''), stuck.length || waiting.length ? 'sessions' : null);

  const up = upd.value;
  if (up && up.bridge) add('update', '업데이트', up.bridge.newer ? 'warn' : 'ok', up.bridge.newer ? `새 브리지 ${up.bridge.latest}가 있습니다` : `브리지 ${up.bridge.current} 최신`, up.bridge.newer ? 'update' : null);
  else add('update', '업데이트', 'info', '확인하지 못했습니다' + (upd.reason ? ': ' + upd.reason.message : ''));

  try { await fsp.mkdir(CONFIG.inbox, { recursive: true }); await fsp.access(CONFIG.inbox, fs.constants.W_OK); add('inbox', '받은 파일 폴더', 'ok', CONFIG.inbox); }
  catch (e) { add('inbox', '받은 파일 폴더', 'warn', `${CONFIG.inbox}: ${e.code || e.message}`); }

  const sd = ROOTS.includes('/sdcard') || ROOTS.some((r) => r.startsWith('/storage/'));
  add('sdcard', '휴대폰 저장소 (/sdcard)', sd ? 'ok' : 'info', sd ? '파일 탭에서 열 수 있습니다' : '연결되어 있지 않습니다 (파일 탭에서 사진·다운로드 폴더를 볼 수 없음)');

  const tools = ['git', 'svn', 'java', 'mvn', 'python3', 'ssh'];
  const have = tools.filter(onPath);
  add('tools', '개발 도구', 'info', `있음: ${have.join(', ') || '없음'}${have.length < tools.length ? ` · 없음: ${tools.filter((t) => !have.includes(t)).join(', ')}` : ''}`, 'tools');

  return { at: Date.now(), checks };
}

// ---------------------------------------------------------------- router

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean); // e.g. ['api','sessions',id,'events']
  const method = req.method;

  if (method === 'GET' && url.pathname === '/api/health') {
    const out = { ok: true, name: 'pocket-bridge', version: VERSION };
    const nonce = url.searchParams.get('nonce');
    if (nonce && /^[A-Za-z0-9_-]{16,128}$/.test(nonce)) out.proof = serverProof(nonce);
    return sendJson(res, 200, out);
  }
  if (method === 'GET' && (url.pathname === '/' || parts[0] === 'ui')) return serveUi(res, url.pathname === '/' ? 'index.html' : parts.slice(1).join('/'));
  if (parts[0] !== 'api') return sendJson(res, 404, { error: 'not found' });
  const isEvents = method === 'GET' && parts[1] === 'sessions' && parts[3] === 'events' && parts.length === 4;
  const isTermStream = method === 'GET' && parts[1] === 'term' && parts[3] === 'stream' && parts.length === 4;
  const ok = isEvents && !req.headers.authorization ? useTicket(url.searchParams.get('ticket'), parts[2])
    : isTermStream && !req.headers.authorization ? useTicket(url.searchParams.get('ticket'), 'term:' + parts[2])
      : authorized(req);
  if (!ok) return sendJson(res, 401, { error: 'unauthorized' });

  // --- info
  if (method === 'GET' && url.pathname === '/api/info') {
    return sendJson(res, 200, {
      version: VERSION, claude: CLAUDE_VERSION, roots: ROOTS, defaultCwd: CONFIG.defaultCwd, inbox: CONFIG.inbox,
      permissionMode: CONFIG.permissionMode, idleMinutes: CONFIG.idleMinutes, node: process.version,
      // choice: the phone, where a session may run as the normal user or as root.
      runAs: { choice: Boolean(CLAUDE_USER), user: CLAUDE_USER ? CLAUDE_USER.name : null, default: CLAUDE_USER ? CONFIG.runAs : (BRIDGE_IS_ROOT ? 'root' : 'user') },
    });
  }

  // --- update (version.json of the install repo)
  if (method === 'GET' && url.pathname === '/api/update') return sendJson(res, 200, await updateCheck());

  // --- app notifications (polled while the app is in the background) and the 상태 점검 sheet
  if (method === 'GET' && url.pathname === '/api/attention') return sendJson(res, 200, attention());
  if (method === 'GET' && url.pathname === '/api/doctor') return sendJson(res, 200, await doctor());
  if (method === 'POST' && url.pathname === '/api/update/bridge') return sendJson(res, 200, await updateBridge(Boolean((await readJson(req)).force)));

  // --- language servers (completion, hover, errors in the editor)
  if (parts[1] === 'lsp' && parts.length === 3) return sendJson(res, 200, await handleLsp(method, parts[2], method === 'POST' ? await readJson(req) : {}));

  // --- shutdown (pocket-bridge stop, for a bridge its pgrep cannot see: one started
  // through adb run-as lives in another security context than the Termux app)
  if (method === 'POST' && url.pathname === '/api/shutdown') {
    sendJson(res, 202, { ok: true });
    log('shutdown requested over the API');
    setImmediate(shutdown);
    return;
  }

  // --- sessions
  if (parts[1] === 'sessions') {
    if (parts.length === 2 && method === 'GET') return sendJson(res, 200, { sessions: [...sessions.values()].map((s) => s.summary()) });

    if (parts.length === 2 && method === 'POST') {
      const b = await readJson(req);
      const cwd = await safePath(b.cwd || CONFIG.defaultCwd);
      if (!(await fsp.stat(cwd)).isDirectory()) throw new HttpError(400, 'cwd is not a directory');
      if (b.permissionMode && !PERMISSION_MODES.has(b.permissionMode)) throw new HttpError(400, 'bad permissionMode');
      if (b.resume != null && !/^[0-9a-f-]{36}$/.test(b.resume)) throw new HttpError(400, 'resume must be a session id');
      if (b.model != null && !MODEL_RE.test(b.model)) throw new HttpError(400, 'bad model');
      if (b.effort != null && !EFFORTS.has(b.effort)) throw new HttpError(400, 'bad effort');
      if (b.runAs != null && b.runAs !== 'user' && b.runAs !== 'root') throw new HttpError(400, 'runAs must be user or root');
      if (b.resume && restorePending.has(b.resume)) throw new HttpError(503, 'this session is being restored after a restart', { restoring: true });
      const existing = b.resume && sessions.get(b.resume);
      if (existing && existing.status !== 'exited') return sendJson(res, 200, existing.summary());
      const live = [...sessions.values()].filter((x) => x.status !== 'exited').length;
      if (live >= CONFIG.maxLiveSessions) throw new HttpError(429, `too many live sessions (max ${CONFIG.maxLiveSessions}); close one first`);
      const s = new Session({ cwd, resume: b.resume, model: b.model, effort: b.effort, permissionMode: b.permissionMode, previous: existing || null, runAs: b.runAs || (existing && existing.runAs) });
      if (s.rootBypass) throw new HttpError(400, 'skipping all permission checks needs the normal user, not root');
      // Snapshot the earlier turns before the CLI starts appending new ones, so
      // history and live events never overlap.
      if (b.resume) {
        s.history = await readTranscript(b.resume).catch((e) => ({ found: false, total: 0, items: [], error: e.message }));
        const first = s.history.items.find((it) => it.t === 'user');
        if (first) s.title = first.text.slice(0, 120);
      }
      const raced = sessions.get(s.id); // the same session opened meanwhile (two taps)
      if (raced && raced.status !== 'exited') return sendJson(res, 200, raced.summary());
      sessions.set(s.id, s);
      s.start();
      saveLive();
      log('session', s.id, s.resumed ? 'resumed' : 'started', 'in', cwd);
      return sendJson(res, 201, s.summary());
    }

    const s = getSession(parts[2]);
    if (parts.length === 3 && method === 'GET') return sendJson(res, 200, s.summary());
    if (parts.length === 3 && method === 'DELETE') { s.close(); return sendJson(res, 200, { ok: true }); }

    if (parts[3] === 'events' && method === 'GET') {
      const since = Number(url.searchParams.get('since') || req.headers['last-event-id'] || 0);
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write('retry: 2000\n\n');
      for (const e of s.events) if (e.seq > since) res.write(e.frame);
      s.clients.add(res);
      const hb = setInterval(() => res.write(': ping\n\n'), 15000);
      req.on('close', () => { clearInterval(hb); s.clients.delete(res); });
      return;
    }
    if (parts[3] === 'ticket' && method === 'POST') return sendJson(res, 201, { ticket: issueTicket(s.id), ttlMs: TICKET_TTL_MS });
    if (parts[3] === 'history' && method === 'GET') return sendJson(res, 200, s.history || { found: false, total: 0, items: [] });
    if (parts[3] === 'settings' && parts.length === 4 && method === 'POST') return sendJson(res, 200, await s.applySettings(await readJson(req)));
    if (parts[3] === 'mcp' && parts.length === 4 && method === 'POST') return sendJson(res, 200, await s.mcpAction(await readJson(req)));
    if (parts[3] === 'messages' && method === 'POST') {
      const b = await readJson(req, CONFIG.maxMessageBytes);
      s.sendUser(b.text, b.images, b.attachId);
      return sendJson(res, 202, { ok: true, seq: s.seq });
    }
    if (parts[3] === 'permissions' && parts[4] && method === 'POST') { s.answer(parts[4], await readJson(req)); return sendJson(res, 200, { ok: true }); }
    if (parts[3] === 'interrupt' && method === 'POST') { s.interrupt(); return sendJson(res, 202, { ok: true }); }
    if (parts[3] === 'changes' && parts.length === 4 && method === 'GET') return sendJson(res, 200, await sessionChanges(s));
    if (parts[3] === 'changes' && parts[4] === 'file' && parts.length === 5 && method === 'GET') return sendJson(res, 200, await changeFile(s, url.searchParams.get('path')));
    if (parts[3] === 'changes' && parts[4] === 'revert' && parts.length === 5 && method === 'POST') return sendJson(res, 200, await revertFile(s, (await readJson(req)).path));
    if (parts[3] === 'rewind' && parts.length === 4 && method === 'POST') { const b = await readJson(req); return sendJson(res, 200, await rewindTo(s, b.id, Boolean(b.dryRun))); }
    if (parts[3] === 'procs' && parts.length === 4 && method === 'GET') return sendJson(res, 200, { procs: sessionProcs(s) });
    if (parts[3] === 'procs' && parts[4] === 'kill' && method === 'POST') {
      const n = killProcs(s);
      if (n) s.push({ kind: 'procs_killed', count: n, reason: 'user' });
      return sendJson(res, 200, { killed: n });
    }
    return sendJson(res, 404, { error: 'not found' });
  }

  // --- terminals
  if (parts[1] === 'term') {
    if (parts.length === 2 && method === 'GET') return sendJson(res, 200, { terminals: [...terms.values()].map((t) => t.summary()), max: TERM_MAX });
    if (parts.length === 2 && method === 'POST') return sendJson(res, 201, (await createTerm(await readJson(req))).summary());
    const t = getTerm(parts[2]);
    if (parts.length === 3 && method === 'GET') return sendJson(res, 200, t.summary());
    if (parts.length === 3 && method === 'DELETE') { t.close(); return sendJson(res, 200, { ok: true }); }
    if (parts[3] === 'ticket' && parts.length === 4 && method === 'POST') return sendJson(res, 201, { ticket: issueTicket('term:' + t.id), ttlMs: TICKET_TTL_MS });
    if (parts[3] === 'stream' && parts.length === 4 && method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write('retry: 2000\n\n');
      t.flush();
      t.replay(res, Number(url.searchParams.get('since') || 0));
      t.clients.add(res);
      const hb = setInterval(() => res.write(': ping\n\n'), 15000);
      req.on('close', () => { clearInterval(hb); t.clients.delete(res); });
      return;
    }
    if (parts[3] === 'input' && parts.length === 4 && method === 'POST') { t.input((await readJson(req)).data); return sendJson(res, 200, { ok: true }); }
    if (parts[3] === 'resize' && parts.length === 4 && method === 'POST') { const b = await readJson(req); return sendJson(res, 200, t.resize(b.cols, b.rows)); }
    return sendJson(res, 404, { error: 'not found' });
  }

  // --- models and plan usage
  if (method === 'GET' && url.pathname === '/api/models') return sendJson(res, 200, { models: MODELS });
  if (method === 'GET' && url.pathname === '/api/commands') return sendJson(res, 200, { commands: COMMANDS });
  if (method === 'GET' && url.pathname === '/api/usage') return sendJson(res, 200, await readUsage(url.searchParams.get('session')));
  if (method === 'GET' && url.pathname === '/api/mcp') return sendJson(res, 200, await readMcp(url.searchParams.get('session')));

  // --- Claude account
  if (parts[1] === 'auth') {
    if (parts.length === 2 && method === 'GET') {
      const fresh = url.searchParams.get('fresh') === '1';
      return sendJson(res, 200, { ...(await authStatus(fresh)), login: loginPublic() });
    }
    if (parts[2] === 'login' && parts.length === 3 && method === 'POST') return sendJson(res, 200, await startLogin((await readJson(req)).method));
    if (parts[2] === 'code' && parts.length === 3 && method === 'POST') return sendJson(res, 200, sendLoginCode((await readJson(req)).code));
    if (parts[2] === 'cancel' && parts.length === 3 && method === 'POST') { stopLogin('cancelled'); return sendJson(res, 200, loginPublic()); }
    return sendJson(res, 404, { error: 'not found' });
  }

  // --- read-only transcript of any past session (view without resuming)
  if (method === 'GET' && parts[1] === 'transcript' && parts.length === 3) {
    return sendJson(res, 200, await readTranscript(parts[2]));
  }

  // --- history
  if (method === 'GET' && url.pathname === '/api/history/search') {
    const cwdParam = url.searchParams.get('cwd');
    const cwd = cwdParam ? await safePath(cwdParam) : null;
    return sendJson(res, 200, await searchHistory(url.searchParams.get('q'), cwd, Math.min(Number(url.searchParams.get('limit')) || 30, 100)));
  }

  if (method === 'GET' && url.pathname === '/api/history') {
    const cwd = await safePath(url.searchParams.get('cwd') || CONFIG.defaultCwd);
    return sendJson(res, 200, { cwd, sessions: await listHistory(cwd, Math.min(Number(url.searchParams.get('limit')) || 50, 200)) });
  }

  // A past conversation taken off the list: its transcript (and the CLI's folder of the same
  // name, if any) goes to the bridge trash, kept 30 days. Never one that is running.
  if (method === 'DELETE' && parts[1] === 'history' && parts.length === 3) {
    const id = parts[2];
    if (!UUID_RE.test(id)) throw new HttpError(400, 'bad id');
    const live = sessions.get(id) || [...sessions.values()].find((x) => x.info && x.info.claudeSessionId === id);
    if (live && live.status !== 'exited') throw new HttpError(409, 'session is running; end it first', { live: true });
    const f = await findTranscript(id);
    if (!f) throw new HttpError(404, 'no such conversation');
    const trash = await toTrash(f);
    const side = f.slice(0, -6);
    try { if ((await fsp.lstat(side)).isDirectory()) await toTrash(side); } catch { /* none */ }
    if (convNames.delete(id)) saveNames();
    return sendJson(res, 200, { ok: true, trash });
  }

  // Rename a conversation (running or past); an empty name gives back the default title.
  if (method === 'PUT' && parts[1] === 'names' && parts.length === 3) {
    const id = parts[2];
    if (!UUID_RE.test(id)) throw new HttpError(400, 'bad id');
    const name = cleanName((await readJson(req)).name);
    const live = sessions.get(id);
    if (!live && !(await findTranscript(id))) throw new HttpError(404, 'no such conversation');
    if (name) convNames.set(id, name); else convNames.delete(id);
    saveNames();
    if (live) live.push({ kind: 'renamed', name: name || null, title: name || live.title });
    return sendJson(res, 200, { ok: true, name: name || null });
  }

  // --- files
  if (parts[1] === 'fs') {
    const p = url.searchParams.get('path');
    switch (`${method} ${parts[2] || ''}`) {
      case 'GET roots': return sendJson(res, 200, { roots: ROOTS });
      case 'GET list': return sendJson(res, 200, await fsList(p || CONFIG.defaultCwd));
      case 'GET read': return fsRead(res, p, url.searchParams.get('raw') === '1');
      case 'GET stat': return sendJson(res, 200, await fsStat(p));
      case 'PUT write': return sendJson(res, 200, await fsWrite(await readJson(req)));
      case 'POST upload': return sendJson(res, 201, await fsUpload(req, p, url.searchParams.get('overwrite') === '1'));
      case 'POST mkdir': return sendJson(res, 201, await fsMkdir((await readJson(req)).path));
      case 'GET search': {
        const root = await safePath(p || CONFIG.defaultCwd);
        const sp = url.searchParams;
        const mode = ['name', 'files'].includes(sp.get('mode')) ? sp.get('mode') : 'content';
        const globs = (sp.get('glob') || '').split(',').map((g) => g.trim()).filter(Boolean);
        if (globs.length > 20 || globs.some((g) => g.length > 200 || /[\x00-\x1f]/.test(g))) throw new HttpError(400, 'bad glob');
        const opt = { caseSensitive: sp.get('case') === '1', word: sp.get('word') === '1', regex: sp.get('regex') === '1', globs,
          perFile: Math.min(Math.max(Number(sp.get('perFile')) || 20, 1), 1000) };
        return sendJson(res, 200, await fsSearch(root, sp.get('q'), mode, Math.min(Number(sp.get('limit')) || 200, 1000), opt));
      }
      default: return sendJson(res, 404, { error: 'not found' });
    }
  }

  return sendJson(res, 404, { error: 'not found' });
}

// ---------------------------------------------------------------- start

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    const status = e instanceof HttpError ? e.status : (e.code === 'ENOENT' ? 404 : e.code === 'EACCES' ? 403 : e.code === 'EEXIST' ? 409 : 500);
    if (status === 500) log('error', req.method, req.url.split('?')[0], e.stack || e);
    if (!res.headersSent) sendJson(res, status, { ...(e.extra || {}), error: e.message });
    else res.end();
  });
});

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

const UPDATE_DEFAULT_BASE = 'https://raw.githubusercontent.com/jeyunoh/pocket-code-install/main';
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
    bridge: { current: VERSION, latest: m.bridge, newer: versionNewer(m.bridge, VERSION) },
    app: app ? { versionCode: Number(app.versionCode) || 0, versionName: String(app.versionName || ''),
      url: `${updateBase()}/${String(app.file || 'PocketCode.apk').replace(/^\/+/, '')}`, sha256: String(app.sha256 || '') } : null,
  };
}

function updateTarget(name) {
  if (name === 'pocket-bridge.sh') return fs.existsSync(TERMUX_BIN) ? path.join(TERMUX_BIN, 'pocket-bridge') : null;
  return path.join(__dirname, name);
}

async function updateBridge(force) {
  if (updating) throw new HttpError(409, 'an update is already running');
  updating = true;
  const stage = path.join(CONFIG.stateDir, 'update-stage');
  try {
    const m = await fetchManifest();
    if (!force && !versionNewer(m.bridge, VERSION)) return { ok: true, updated: false, version: VERSION };
    if (versionNewer(VERSION, m.bridge)) throw new HttpError(409, `the update source has an older bridge (${m.bridge}); not going back from ${VERSION}`);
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

// ---------------------------------------------------------------- language servers
// Code completion, explanations (hover) and error marks in the editor come from the
// same language servers VS Code uses, run here and spoken to over stdio (LSP):
// pyright (Python), typescript-language-server (JavaScript/TypeScript) and, if the
// user chose it at install, Eclipse JDT LS (Java). install.sh puts them in ~/.pocket-lsp.
// The editor asks through plain routes (/api/lsp/*); it never talks LSP itself.

const LSP_DIR = process.env.POCKET_LSP_DIR || path.join(os.homedir(), '.pocket-lsp');
const LSP_IDLE_MS = 10 * 60 * 1000; // a server nobody asked for this long is stopped (memory)
const LSP_MAX = 3;
const LSP_BUSY_MS = 90 * 1000;
const lspFile = (...p) => path.join(LSP_DIR, 'node_modules', ...p); // run with this node

let javaForLsp = null; // cached once found (Java may be installed while the bridge runs)
function findJava21() {
  if (javaForLsp) return javaForLsp;
  const cands = [];
  if (process.env.POCKET_LSP_JAVA) cands.push(process.env.POCKET_LSP_JAVA);
  try {
    for (const d of fs.readdirSync('/usr/lib/jvm').sort().reverse()) {
      const m = /^(?:java-|jdk-?|temurin-)?(\d+)/.exec(d);
      if (m && Number(m[1]) >= 21) cands.push(path.join('/usr/lib/jvm', d, 'bin', 'java'));
    }
  } catch { /* no system JDKs */ }
  javaForLsp = cands.find((c) => { try { fs.accessSync(c, fs.constants.X_OK); return true; } catch { return false; } }) || null;
  return javaForLsp;
}

function jdtlsLauncher() {
  try {
    const f = fs.readdirSync(path.join(LSP_DIR, 'jdtls', 'plugins')).find((x) => /^org\.eclipse\.equinox\.launcher_.*\.jar$/.test(x));
    return f ? path.join(LSP_DIR, 'jdtls', 'plugins', f) : null;
  } catch { return null; }
}

const LSP_LANGS = {
  python: {
    name: 'Python', ext: /\.pyi?$/i,
    markers: ['pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt', 'Pipfile', '.git'],
    installed: () => fs.existsSync(lspFile('pyright', 'langserver.index.js')),
    command: () => [process.execPath, [lspFile('pyright', 'langserver.index.js'), '--stdio']],
    languageId: () => 'python',
  },
  typescript: {
    name: 'JavaScript/TypeScript', ext: /\.(m?[jt]sx?|c[jt]s)$/i,
    markers: ['tsconfig.json', 'jsconfig.json', 'package.json', '.git'],
    installed: () => fs.existsSync(lspFile('typescript-language-server', 'lib', 'cli.mjs')) && fs.existsSync(lspFile('typescript', 'lib', 'tsserver.js')),
    command: () => [process.execPath, [lspFile('typescript-language-server', 'lib', 'cli.mjs'), '--stdio']],
    init: () => ({ tsserver: { path: lspFile('typescript', 'lib') }, maxTsServerMemory: 1024 }),
    languageId: (p) => (/\.[cm]?tsx$/i.test(p) ? 'typescriptreact' : /\.[cm]?ts$/i.test(p) ? 'typescript' : /\.jsx$/i.test(p) ? 'javascriptreact' : 'javascript'),
  },
  java: {
    name: 'Java', ext: /\.java$/i, slow: true,
    markers: ['pom.xml', 'build.gradle', 'build.gradle.kts', '.project', '.git'],
    installed: () => Boolean(jdtlsLauncher() && findJava21()),
    command: (root) => {
      const base = path.join(LSP_DIR, 'jdtls');
      const data = path.join(CONFIG.stateDir, 'jdtls', crypto.createHash('sha1').update(root || '-').digest('hex').slice(0, 16));
      return [findJava21(), [
        '-Declipse.application=org.eclipse.jdt.ls.core.id1', '-Dosgi.bundles.defaultStartLevel=4',
        '-Declipse.product=org.eclipse.jdt.ls.core.product', '-Dosgi.checkConfiguration=true',
        '-Dosgi.sharedConfiguration.area=' + path.join(base, process.arch === 'arm64' ? 'config_linux_arm' : 'config_linux'),
        '-Dosgi.sharedConfiguration.area.readOnly=true', '-Dosgi.configuration.cascaded=true',
        '-Djdk.xml.maxGeneralEntitySizeLimit=0', '-Djdk.xml.totalEntitySizeLimit=0',
        '-Xms64m', '-Xmx' + (process.env.POCKET_LSP_JAVA_MEM || '1g'), '-XX:+UseSerialGC',
        '--add-modules=ALL-SYSTEM', '--add-opens', 'java.base/java.util=ALL-UNNAMED', '--add-opens', 'java.base/java.lang=ALL-UNNAMED',
        '-jar', jdtlsLauncher(), '-data', data]];
    },
    // Gradle import would download Gradle itself on the phone; Maven projects work.
    init: () => ({ settings: { java: { import: { gradle: { enabled: false } }, maven: { downloadSources: false }, autobuild: { enabled: true } } } }),
    languageId: () => 'java',
  },
};

function lspLangFor(p) {
  for (const [id, l] of Object.entries(LSP_LANGS)) if (l.ext.test(p)) return id;
  return null;
}

// Project folder of a file: the nearest folder up with a marker file, not above a root.
// A file with no project around it gets its own folder, except right in a root
// itself (home, /sdcard): the server would index everything under it, so it gets
// no folder and looks at the open files only.
async function lspRootFor(lang, file) {
  const l = LSP_LANGS[lang];
  let dir = path.dirname(file);
  for (;;) {
    for (const m of l.markers) if (fs.existsSync(path.join(dir, m))) return dir;
    if (ROOTS.includes(dir)) break;
    const up = path.dirname(dir);
    if (up === dir || !inRoots(up)) break;
    dir = up;
  }
  const own = path.dirname(file);
  return ROOTS.includes(own) ? null : own;
}

const LSP_KIND_TYPES = { 2: 'method', 3: 'function', 4: 'function', 5: 'property', 6: 'variable', 7: 'class', 8: 'interface', 9: 'namespace',
  10: 'property', 12: 'constant', 13: 'enum', 14: 'keyword', 20: 'constant', 21: 'constant', 22: 'class', 25: 'type' };

const lspDocText = (d) => (d == null ? '' : typeof d === 'string' ? d : typeof d.value === 'string' ? d.value : '');
function lspHoverText(c) {
  if (c == null) return '';
  if (Array.isArray(c)) return c.map(lspHoverText).filter(Boolean).join('\n\n');
  if (typeof c === 'string') return c;
  if (c.language) return '```' + c.language + '\n' + c.value + '\n```'; // old MarkedString
  return lspDocText(c);
}

const lspServers = new Map(); // lang + '\0' + root -> LspServer
const lspFailed = new Map(); // key -> { at, msg }: a server that died is not restarted for a minute

class LspServer {
  constructor(lang, root) {
    this.lang = lang; this.root = root; this.key = lang + '\0' + root;
    this.def = LSP_LANGS[lang];
    this.state = 'starting'; // starting | ready | exited
    this.nextId = 1; this.pending = new Map();
    this.docs = new Map(); // uri -> { version, text }
    this.diags = new Map(); // uri -> { items, at }
    this.diagWaiters = new Set();
    this.lastUsed = Date.now();
    this.lastCompletion = null; // { token, uri, items }
    this.caps = {};
    this.err = '';
    this.buf = Buffer.alloc(0);
    this.chunks = []; this.chunkBytes = 0; this.want = 0; // bytes still missing for the message being read
  }

  start() {
    const [cmd, args] = this.def.command(this.root);
    log('lsp: start', this.lang, this.root || '(no folder)');
    this.proc = spawn(cmd, args, { cwd: this.root || os.homedir(), stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, NODE_OPTIONS: '' } });
    this.proc.on('error', (e) => { this.err = e.message; this.exited(); });
    this.proc.on('exit', (code) => { log('lsp: exited', this.lang, code); this.exited(); });
    this.proc.stdin.on('error', () => {});
    this.proc.stderr.on('data', (d) => { this.err = (this.err + d.toString('utf8')).slice(-2000); });
    this.proc.stdout.on('data', (d) => this.onData(d));
    const rootUri = this.root ? require('url').pathToFileURL(this.root).href : null;
    this.ready = this.request('initialize', {
      processId: process.pid, rootUri, rootPath: this.root,
      workspaceFolders: this.root ? [{ uri: rootUri, name: path.basename(this.root) }] : [],
      initializationOptions: this.def.init ? this.def.init() : undefined,
      capabilities: {
        general: { positionEncodings: ['utf-16'] },
        workspace: { configuration: true, workspaceFolders: true },
        window: { workDoneProgress: false },
        textDocument: {
          synchronization: { didSave: false, dynamicRegistration: false },
          completion: { contextSupport: true, completionItem: { snippetSupport: false, documentationFormat: ['markdown', 'plaintext'],
            resolveSupport: { properties: ['documentation', 'detail', 'additionalTextEdits'] }, insertReplaceSupport: false, labelDetailsSupport: true } },
          hover: { contentFormat: ['markdown', 'plaintext'] },
          signatureHelp: { signatureInformation: { documentationFormat: ['markdown', 'plaintext'], parameterInformation: { labelOffsetSupport: true } } },
          publishDiagnostics: { relatedInformation: false, versionSupport: true },
        },
      },
    }, this.def.slow ? 180000 : 60000).then((r) => {
      this.caps = (r && r.capabilities) || {};
      this.notify('initialized', {});
      if (this.state === 'starting') this.state = 'ready';
      log('lsp: ready', this.lang, this.root || '(no folder)');
    });
    this.ready.catch((e) => {
      log('lsp: initialize failed', this.lang, e.message);
      lspFailed.set(this.key, { at: Date.now(), msg: e.message });
      this.stop();
    });
  }

  onData(d) {
    this.chunks.push(d); this.chunkBytes += d.length;
    if (this.chunkBytes < this.want) return; // a big answer (a long completion list) still arriving
    this.buf = Buffer.concat([this.buf, ...this.chunks]);
    this.chunks = []; this.chunkBytes = 0; this.want = 0;
    for (;;) {
      const sep = this.buf.indexOf('\r\n\r\n');
      if (sep < 0) return;
      const m = /Content-Length:\s*(\d+)/i.exec(this.buf.slice(0, sep).toString('ascii'));
      if (!m) { this.buf = this.buf.slice(sep + 4); continue; }
      const len = Number(m[1]);
      if (this.buf.length < sep + 4 + len) { this.want = sep + 4 + len - this.buf.length; return; }
      const body = this.buf.slice(sep + 4, sep + 4 + len).toString('utf8');
      this.buf = this.buf.slice(sep + 4 + len);
      let msg;
      try { msg = JSON.parse(body); } catch { continue; }
      try { this.onMessage(msg); } catch (e) { log('lsp: message error', e.message); }
    }
  }

  send(obj) {
    if (!this.proc || this.state === 'exited' || this.proc.stdin.destroyed) return false;
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...obj }), 'utf8');
    this.proc.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.proc.stdin.write(body);
    return true;
  }

  request(method, params, ms = 15000) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const t = setTimeout(() => {
        this.pending.delete(id);
        this.send({ method: '$/cancelRequest', params: { id } });
        reject(new HttpError(504, `${this.def.name} language server did not answer ${method}`));
      }, ms);
      this.pending.set(id, { resolve, reject, t });
      if (!this.send({ id, method, params })) { clearTimeout(t); this.pending.delete(id); reject(new HttpError(503, 'language server stopped')); }
    });
  }

  notify(method, params) { this.send({ method, params }); }

  onMessage(m) {
    if (m.id != null && !m.method) { // answer to our request
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id); clearTimeout(p.t);
      if (m.error) p.reject(new HttpError(502, `${this.def.name}: ${m.error.message || 'error'}`)); else p.resolve(m.result);
      return;
    }
    if (m.id != null) { // the server asks us; answer so it does not wait
      let result = null;
      if (m.method === 'workspace/configuration') result = ((m.params && m.params.items) || []).map(() => null);
      else if (m.method === 'workspace/applyEdit') result = { applied: false, failureReason: 'not supported here' };
      else if (m.method === 'workspace/workspaceFolders') result = this.root ? [{ uri: require('url').pathToFileURL(this.root).href, name: path.basename(this.root) }] : [];
      this.send({ id: m.id, result });
      return;
    }
    if (m.method === 'textDocument/publishDiagnostics' && m.params) {
      // Marks computed for an older text would land on the wrong places: drop them.
      const doc = this.docs.get(m.params.uri);
      if (doc && Number.isInteger(m.params.version) && m.params.version < doc.version) return;
      this.diags.set(m.params.uri, { items: m.params.diagnostics || [], at: Date.now() });
      for (const w of this.diagWaiters) w(m.params.uri);
    }
  }

  exited() {
    if (this.state === 'exited') return;
    if (!this.stopping) {
      const msg = this.err.split('\n').map((l) => l.trim()).filter(Boolean).pop() || 'exited';
      lspFailed.set(this.key, { at: Date.now(), msg });
    }
    this.state = 'exited';
    for (const p of this.pending.values()) { clearTimeout(p.t); p.reject(new HttpError(503, `${this.def.name} language server stopped`)); }
    this.pending.clear();
    if (lspServers.get(this.key) === this) lspServers.delete(this.key);
  }

  stop(graceMs = 4000) {
    if (this.state === 'exited') return;
    this.stopping = true;
    const proc = this.proc;
    this.send({ id: this.nextId++, method: 'shutdown', params: null });
    this.send({ method: 'exit', params: null });
    this.exited();
    try { proc.stdin.end(); } catch { /* gone */ }
    const t = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* gone */ } }, graceMs);
    proc.once('exit', () => clearTimeout(t));
  }

  // Sends the editor's text (whole document; files here are small). Returns the uri.
  sync(file, text) {
    const uri = require('url').pathToFileURL(file).href;
    const d = this.docs.get(uri);
    if (typeof text !== 'string') {
      if (d) return uri;
      throw new HttpError(400, 'text required');
    }
    if (!d) {
      this.docs.set(uri, { version: 1, text });
      this.notify('textDocument/didOpen', { textDocument: { uri, languageId: this.def.languageId(file), version: 1, text } });
    } else if (d.text !== text) {
      d.version++; d.text = text;
      this.diags.delete(uri);
      this.notify('textDocument/didChange', { textDocument: { uri, version: d.version }, contentChanges: [{ text }] });
    }
    return uri;
  }

  close(file) {
    const uri = require('url').pathToFileURL(file).href;
    if (!this.docs.delete(uri)) return;
    this.diags.delete(uri);
    this.notify('textDocument/didClose', { textDocument: { uri } });
  }

  waitDiagnostics(uri, ms) {
    if (this.diags.has(uri)) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => { clearTimeout(t); this.diagWaiters.delete(w); resolve(); };
      const w = (u) => { if (u === uri) done(); };
      const t = setTimeout(done, ms);
      this.diagWaiters.add(w);
    });
  }
}

setInterval(() => {
  const now = Date.now();
  for (const s of [...lspServers.values()]) if (now - s.lastUsed > LSP_IDLE_MS) { log('lsp: idle, stopping', s.lang); s.stop(); }
}, 60000).unref();

// The server for a file (started if needed). null when that language has no server here.
async function lspFor(p, { start = true } = {}) {
  const file = await safePath(p);
  const lang = lspLangFor(file);
  if (!lang || !LSP_LANGS[lang].installed()) return { file, lang, srv: null };
  const root = await lspRootFor(lang, file);
  const key = lang + '\0' + root;
  let srv = lspServers.get(key);
  const failed = lspFailed.get(key);
  if (!srv && start && failed && Date.now() - failed.at < 60000) {
    throw new HttpError(503, `${LSP_LANGS[lang].name} language server stopped: ${failed.msg}`);
  }
  if (!srv && start) {
    // Memory on a phone: one Java server at a time, at most LSP_MAX in all; Python/JS
    // servers (they start in a second) go first. A Java server used in the last
    // LSP_BUSY_MS is not stopped for another project: two open projects would keep
    // killing each other's slow start. The newcomer waits instead ("busy").
    const now = Date.now();
    const all = [...lspServers.values()];
    const victims = lang === 'java' ? all.filter((s) => s.lang === 'java') : [];
    const rest = all.filter((s) => !victims.includes(s))
      .sort((x, y) => (x.lang === 'java') - (y.lang === 'java') || x.lastUsed - y.lastUsed);
    while (rest.length >= LSP_MAX) victims.push(rest.shift()); // what stays leaves room for the new one
    if (victims.some((s) => s.lang === 'java' && now - s.lastUsed < LSP_BUSY_MS)) return { file, lang, srv: null, busy: true };
    lspFailed.delete(key);
    for (const s of victims) s.stop();
    srv = new LspServer(lang, root);
    lspServers.set(key, srv);
    srv.start();
  }
  if (srv) srv.lastUsed = Date.now();
  return { file, lang, srv };
}

// Waits a little for a starting server; false if it is not ready yet.
async function lspReady(srv, ms) {
  if (srv.state === 'ready') return true;
  if (srv.state === 'exited') throw new HttpError(503, `${srv.def.name} language server stopped: ${srv.err.split('\n').filter(Boolean).pop() || 'unknown error'}`);
  let t;
  await Promise.race([srv.ready.catch(() => {}), new Promise((r) => { t = setTimeout(r, ms); })]);
  clearTimeout(t);
  return srv.state === 'ready';
}

function lspPos(b) {
  const line = Number(b.line); const character = Number(b.character);
  if (!Number.isInteger(line) || line < 0 || !Number.isInteger(character) || character < 0) throw new HttpError(400, 'line and character required');
  return { line, character };
}

function lspStatus() {
  return {
    dir: LSP_DIR,
    languages: Object.entries(LSP_LANGS).map(([id, l]) => ({
      id, name: l.name, installed: l.installed(),
      running: [...lspServers.values()].filter((s) => s.lang === id).map((s) => ({ root: s.root, state: s.state })),
    })),
  };
}

async function handleLsp(method, name, b) {
  if (method === 'GET' && name === 'status') return lspStatus();
  if (method !== 'POST') throw new HttpError(404, 'not found');
  if (name === 'stopall') { // 상태 점검: free memory
    const all = [...lspServers.values()];
    for (const s of all) s.stop();
    return { stopped: all.length };
  }
  if (name === 'close') {
    const file = await safePath(b.path).catch(() => null);
    if (file) for (const s of lspServers.values()) s.close(file);
    return { ok: true };
  }
  const { file, lang, srv, busy } = await lspFor(b.path);
  if (busy) return { available: true, lang, name: LSP_LANGS[lang].name, state: 'busy' };
  if (!srv) return { available: false, lang };
  const base = { available: true, lang, name: srv.def.name, state: srv.state };
  const waitMs = Math.min(Math.max(Number(b.wait) || 0, 0), 10000);
  if (!(await lspReady(srv, waitMs))) return { ...base, state: srv.state };
  const uri = srv.sync(file, b.text);
  const textDocument = { uri };
  base.state = srv.state;

  if (name === 'sync') return base;

  if (name === 'complete') {
    const ctx = b.trigger ? { triggerKind: 2, triggerCharacter: String(b.trigger).slice(0, 2) } : { triggerKind: 1 };
    const r = await srv.request('textDocument/completion', { textDocument, position: lspPos(b), context: ctx }, srv.def.slow ? 30000 : 10000);
    const raw = Array.isArray(r) ? r : (r && r.items) || [];
    const sorted = raw.map((it, i) => ({ it, i })).sort((x, y) => String(x.it.sortText || x.it.label).localeCompare(String(y.it.sortText || y.it.label)) || x.i - y.i).slice(0, 300);
    const token = crypto.randomBytes(6).toString('hex');
    srv.lastCompletion = { token, uri, items: sorted.map((s) => s.it) };
    return {
      ...base, token, incomplete: Boolean(r && r.isIncomplete),
      items: sorted.map(({ it }) => {
        const te = it.textEdit && (it.textEdit.range || it.textEdit.replace);
        return {
          label: String(it.label), type: LSP_KIND_TYPES[it.kind] || 'text',
          detail: String(it.detail || (it.labelDetails && (it.labelDetails.detail || it.labelDetails.description)) || '').slice(0, 200),
          filter: it.filterText || undefined,
          insert: it.textEdit ? it.textEdit.newText : (it.insertText || String(it.label)),
          range: te ? { from: te.start, to: te.end } : undefined,
          extra: Array.isArray(it.additionalTextEdits) && it.additionalTextEdits.length ? it.additionalTextEdits : undefined,
          doc: lspDocText(it.documentation).slice(0, 4000) || undefined,
        };
      }),
    };
  }

  if (name === 'resolve') {
    const lc = srv.lastCompletion;
    const i = Number(b.index);
    if (!lc || lc.token !== b.token || !Number.isInteger(i) || !lc.items[i]) return { ...base, gone: true };
    let it = lc.items[i];
    if (srv.caps.completionProvider && srv.caps.completionProvider.resolveProvider) {
      it = (await srv.request('completionItem/resolve', it, srv.def.slow ? 15000 : 8000).catch(() => null)) || it;
      lc.items[i] = it;
    }
    return { ...base, detail: String(it.detail || ''), doc: lspDocText(it.documentation).slice(0, 8000),
      extra: Array.isArray(it.additionalTextEdits) ? it.additionalTextEdits : [] };
  }

  if (name === 'hover') {
    const r = await srv.request('textDocument/hover', { textDocument, position: lspPos(b) }, srv.def.slow ? 20000 : 8000);
    return { ...base, text: lspHoverText(r && r.contents).slice(0, 12000) };
  }

  if (name === 'signature') {
    const r = await srv.request('textDocument/signatureHelp', { textDocument, position: lspPos(b) }, srv.def.slow ? 20000 : 8000);
    const sigs = (r && r.signatures) || [];
    const s = sigs[r && r.activeSignature != null ? r.activeSignature : 0] || sigs[0];
    return { ...base, label: s ? String(s.label) : '', doc: s ? lspDocText(s.documentation).slice(0, 4000) : '' };
  }

  if (name === 'diagnostics') {
    await srv.waitDiagnostics(uri, srv.def.slow ? 4000 : 2500);
    const d = srv.diags.get(uri);
    return {
      ...base, pending: !d,
      items: (d ? d.items : []).slice(0, 500).map((x) => ({
        from: x.range.start, to: x.range.end, message: String(x.message || '').slice(0, 2000),
        severity: x.severity === 1 ? 'error' : x.severity === 2 ? 'warning' : x.severity === 4 ? 'hint' : 'info',
        source: x.source ? String(x.source) : undefined,
      })),
    };
  }
  throw new HttpError(404, 'not found');
}

function shutdown() {
  if (shuttingDown) return;
  log('shutting down');
  saveLiveNow(); // before the closes below, which must not empty it
  shuttingDown = true;
  for (const s of sessions.values()) s.close();
  for (const t of [...terms.values()]) t.close();
  // Before the exit below: a JDT LS left running would hold its workspace lock (and 1GB).
  for (const l of [...lspServers.values()]) l.stop(1500);
  stopLogin('cancelled');
  server.close();
  setTimeout(() => process.exit(0), 3500).unref();
}
// The updater runs the downloaded server this way: everything loaded, nothing started.
if (SELF_CHECK) { console.log(`self-check ok ${VERSION}`); process.exit(0); }

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

initRoots().then(() => {
  if (!ROOTS.length) { log('no usable roots in', CONFIG.roots.join(':')); process.exit(1); }
  try { fs.mkdirSync(CONFIG.inbox, { recursive: true }); } catch (e) { log('inbox:', e.message); }
  server.listen(CONFIG.port, CONFIG.host, () => {
    log(`pocket-bridge ${VERSION} listening on http://${CONFIG.host}:${CONFIG.port}`);
    log('roots:', ROOTS.join(', '), '| token file:', TOKEN_FILE);
    if (CONFIG.restore) restoreSessions().catch((e) => log('restore:', e.message));
  });
});
