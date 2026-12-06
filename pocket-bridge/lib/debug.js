// pocket-bridge: The debugger: breakpoints, stepping and variables for the editor.
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const https = require('https');
const { spawn, execFile } = require('child_process');
const {
  HttpError, asUser, log, safePath
} = require('./core');

// ---------------------------------------------------------------- debugger
//
// VS Code's debuggers speak the Debug Adapter Protocol (DAP): JSON messages framed
// like LSP (Content-Length header). This file runs a debug adapter, speaks DAP to it
// and gives the app plain routes (/api/debug/*) and an event stream; the page never
// speaks DAP itself, the same as the language servers in lsp.js.
//
// Python only for now: debugpy (`python3 -m debugpy.adapter`, stdio). It launches the
// program itself; no ptrace is needed, so it works under proot. Attaching to a running
// process by PID would need gdb/ptrace and is not offered.
//
// The adapter and the program run as the normal user, like Claude (core.asUser). Under
// proot that changes what root-only programs do, not which files can be read.
//
// debugpy is not on PyPI's apt side and pip trips over PEP 668, so the bridge fetches
// the pure-Python wheel itself (pinned, sha256 checked) into ~/.pocket-debug/py.

const DEBUG_DIR = process.env.POCKET_DEBUG_DIR || path.join(os.homedir(), '.pocket-debug');
const PY_DIR = path.join(DEBUG_DIR, 'py');
const DEBUGPY = {
  version: '1.8.22',
  url: 'https://files.pythonhosted.org/packages/56/3d/c7dc9f35bc9e22cdb53679f844bee40fd5cff871862f60595869a433400d/debugpy-1.8.22-py2.py3-none-any.whl',
  sha256: 'a9e9d3550e15ca479c59333e90845029190531f0cacfedab3b815a57bd913947',
  bytes: 5374857,
};

const REQUEST_MS = 20000; // one DAP request
const START_MS = 60000; // adapter start and launch (slow under proot)
const IDLE_STOPPED_MS = 30 * 60 * 1000; // stopped this long with nobody touching it: end
const KEEP_ENDED_MS = 15 * 60 * 1000; // an ended session stays readable this long
const OUTPUT_KEEP_BYTES = 256 * 1024;
const EVENTS_KEEP = 2000;
const MAX_FRAMES = 30;
const MAX_VARS = 200;
const VALUE_MAX = 2000;
const MAX_BP_FILES = 100;
const MAX_BP_LINES = 200;
const MAX_ARGS = 50;

const cut = (s, n) => (typeof s !== 'string' ? '' : s.length > n ? s.slice(0, n) + '…' : s);

// ---- is debugpy there?

let pyCache = null; // { at, result }
function checkPython() {
  if (pyCache && Date.now() - pyCache.at < 60000) return Promise.resolve(pyCache.result);
  return new Promise((resolve) => {
    const env = { ...process.env, PYTHONPATH: [PY_DIR, process.env.PYTHONPATH].filter(Boolean).join(':') };
    execFile('python3', ['-c', 'import sys, debugpy; print(sys.version.split()[0], debugpy.__version__)'], { env, timeout: 20000 }, (err, out, errOut) => {
      let result;
      if (!err) {
        const [py, dbg] = String(out).trim().split(/\s+/);
        result = { installed: true, python: py, debugpy: dbg };
      } else if (err.code === 'ENOENT') result = { installed: false, python: null, reason: 'python3 없음' };
      else if (/No module named .?debugpy/.test(String(errOut))) result = { installed: false, python: true, reason: 'debugpy 없음' };
      else result = { installed: false, python: true, reason: cut(String(errOut || err.message).trim().split('\n').pop(), 200) };
      pyCache = { at: Date.now(), result };
      resolve(result);
    });
  });
}

function download(url, file, maxBytes) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: 30000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`HTTP ${res.statusCode}`)); return; }
      const out = fs.createWriteStream(file, { mode: 0o644 });
      let n = 0;
      res.on('data', (d) => { n += d.length; if (n > maxBytes) { out.destroy(); req.destroy(new Error('too large')); } });
      res.pipe(out);
      out.on('finish', () => resolve(n));
      out.on('error', reject);
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
  });
}

let installing = null;
function installPython() {
  if (installing) return installing;
  if (current && current.state !== 'ended') return Promise.reject(new HttpError(409, '디버깅 중에는 설치할 수 없습니다'));
  installing = (async () => {
    const st = await checkPython();
    if (st.python == null || st.python === false) throw new HttpError(409, 'python3가 없습니다. 개발 도구 관리에서 Python을 먼저 설치하세요.');
    await fsp.mkdir(DEBUG_DIR, { recursive: true });
    const tmp = path.join(DEBUG_DIR, `debugpy-${process.pid}.whl`);
    const stage = PY_DIR + '.new';
    try {
      await download(DEBUGPY.url, tmp, DEBUGPY.bytes + 1024);
      const sum = crypto.createHash('sha256').update(await fsp.readFile(tmp)).digest('hex');
      if (sum !== DEBUGPY.sha256) throw new Error('checksum mismatch');
      await fsp.rm(stage, { recursive: true, force: true });
      await new Promise((resolve, reject) => execFile('python3', ['-I', '-m', 'zipfile', '-e', tmp, stage], { cwd: DEBUG_DIR, timeout: 120000 },
        (err, _o, e) => (err ? reject(new Error(cut(String(e || err.message), 300))) : resolve())));
      await fsp.rm(PY_DIR, { recursive: true, force: true });
      await fsp.rename(stage, PY_DIR);
      log('debug: installed debugpy', DEBUGPY.version);
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      await fsp.rm(stage, { recursive: true, force: true }).catch(() => {});
      pyCache = null;
    }
    return checkPython();
  })();
  installing.finally(() => { installing = null; }).catch(() => {});
  return installing;
}

// Child processes of a pid, all levels (from /proc; proot shows its own processes there).
function descendants(root) {
  const kids = new Map();
  let names = [];
  try { names = fs.readdirSync('/proc'); } catch { return []; }
  for (const n of names) {
    if (!/^\d+$/.test(n)) continue;
    try {
      const st = fs.readFileSync('/proc/' + n + '/stat', 'utf8');
      const ppid = Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[1]);
      if (!kids.has(ppid)) kids.set(ppid, []);
      kids.get(ppid).push(Number(n));
    } catch { /* gone */ }
  }
  const out = []; const todo = [root];
  while (todo.length && out.length < 500) for (const k of kids.get(todo.pop()) || []) { out.push(k); todo.push(k); }
  return out;
}

// ---- one debug session

let seqNo = 0;
let current = null; // the one DebugSession (running or recently ended)

class DebugSession {
  constructor(cfg) {
    this.id = crypto.randomUUID();
    this.cfg = cfg; // { lang, program, args, cwd, stopOnEntry }
    this.state = 'starting'; // starting | running | stopped | ended
    this.events = []; this.outputBytes = 0;
    this.clients = new Set();
    this.nextSeq = 1; this.pending = new Map();
    this.buf = Buffer.alloc(0);
    this.breakpoints = new Map(); // real path -> [{ line, condition }]
    this.verified = new Map(); // real path -> [{ line, verified, message }]
    this.stop = null; // { threadId, reason, text, frames }
    this.threadId = null;
    this.exitCode = null; this.error = '';
    this.err = '';
    this.startedAt = Date.now(); this.touchedAt = Date.now(); this.endedAt = 0;
    this.idleTimer = null;
  }

  summary() {
    const top = this.stop && this.stop.frames[0];
    return {
      id: this.id, lang: this.cfg.lang, program: this.cfg.program, args: this.cfg.args, cwd: this.cfg.cwd,
      state: this.state, exitCode: this.exitCode, byUser: Boolean(this.byUser), error: this.error || null, startedAt: this.startedAt, endedAt: this.endedAt || null,
      stop: this.stop ? { reason: this.stop.reason, text: this.stop.text, threadId: this.stop.threadId, path: top ? top.path : null, line: top ? top.line : null } : null,
      breakpoints: [...this.verified.entries()].map(([p, items]) => ({ path: p, items })),
      lastSeq: this.events.length ? this.events[this.events.length - 1].seq : 0,
    };
  }

  // ---- events to the app (SSE)

  emit(type, data) {
    const ev = { seq: ++seqNo, type, data };
    this.events.push(ev);
    if (type === 'output') this.outputBytes += data.text.length;
    while (this.events.length > EVENTS_KEEP || (this.outputBytes > OUTPUT_KEEP_BYTES && this.events.length > 1)) {
      const old = this.events.shift();
      if (old.type === 'output') this.outputBytes -= old.data.text.length;
    }
    const line = `id: ${ev.seq}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this.clients) res.write(line);
  }

  replay(res, since) {
    for (const ev of this.events) if (ev.seq > since) res.write(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev.data)}\n\n`);
  }

  setState(s) {
    this.state = s;
    this.emit('state', this.summary());
    this.armIdle();
  }

  // Stopped and untouched for IDLE_STOPPED_MS: end (the program would wait forever).
  armIdle() {
    clearTimeout(this.idleTimer);
    if (this.state === 'stopped') this.idleTimer = setTimeout(() => { log('debug: idle, ending', this.id); this.terminate('idle'); }, IDLE_STOPPED_MS);
  }

  // ---- DAP transport

  start() {
    const env = { ...process.env, PYTHONPATH: [PY_DIR, process.env.PYTHONPATH].filter(Boolean).join(':'), PYTHONUNBUFFERED: '1' };
    for (const k of ['POCKET_PORT', 'POCKET_STATE_DIR', 'NODE_OPTIONS']) delete env[k];
    // detached: its own process group, so stopping also ends the program it launched.
    this.proc = spawn('python3', ['-m', 'debugpy.adapter'], asUser({ cwd: this.cfg.cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] }));
    log('debug: start', this.cfg.lang, this.cfg.program);
    this.proc.on('error', (e) => this.ended(null, e.message));
    this.proc.on('exit', (code) => this.ended(code, null));
    this.proc.stdin.on('error', () => {});
    this.proc.stderr.on('data', (d) => { this.err = (this.err + d.toString('utf8')).slice(-2000); });
    this.proc.stdout.on('data', (d) => this.onData(d));
  }

  onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      const sep = this.buf.indexOf('\r\n\r\n');
      if (sep < 0) return;
      const m = /Content-Length:\s*(\d+)/i.exec(this.buf.slice(0, sep).toString('ascii'));
      if (!m) { this.buf = this.buf.slice(sep + 4); continue; }
      const len = Number(m[1]);
      if (this.buf.length < sep + 4 + len) return;
      const body = this.buf.slice(sep + 4, sep + 4 + len).toString('utf8');
      this.buf = this.buf.slice(sep + 4 + len);
      let msg;
      try { msg = JSON.parse(body); } catch { continue; }
      try { this.onMessage(msg); } catch (e) { log('debug: message error', e.message); }
    }
  }

  send(msg) {
    if (!this.proc || this.proc.exitCode != null || !this.proc.stdin.writable) return false;
    const body = Buffer.from(JSON.stringify(msg), 'utf8');
    this.proc.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.proc.stdin.write(body);
    return true;
  }

  request(command, args, ms = REQUEST_MS) {
    const seq = this.nextSeq++;
    return new Promise((resolve, reject) => {
      if (!this.send({ seq, type: 'request', command, arguments: args || {} })) { reject(new HttpError(409, '디버거가 끝났습니다')); return; }
      const timer = setTimeout(() => { this.pending.delete(seq); reject(new HttpError(504, `debugger did not answer ${command}`)); }, ms);
      this.pending.set(seq, { resolve, reject, timer, command });
    });
  }

  onMessage(msg) {
    if (msg.type === 'response') {
      const p = this.pending.get(msg.request_seq);
      if (!p) return;
      this.pending.delete(msg.request_seq); clearTimeout(p.timer);
      if (msg.success) p.resolve(msg.body || {});
      else p.reject(new HttpError(400, cut((msg.body && msg.body.error && msg.body.error.format) || msg.message || `${p.command} failed`, 500)));
      return;
    }
    if (msg.type === 'request') { // reverse requests (runInTerminal, startDebugging): not offered
      this.send({ seq: this.nextSeq++, type: 'response', request_seq: msg.seq, command: msg.command, success: false, message: 'not supported' });
      return;
    }
    if (msg.type !== 'event') return;
    const b = msg.body || {};
    switch (msg.event) {
      case 'initialized': this.onInitialized(); break;
      case 'stopped': this.onStopped(b); break;
      case 'continued':
        if (this.state !== 'ended') { this.stop = null; this.setState('running'); }
        break;
      case 'output':
        if (b.category === 'telemetry' || typeof b.output !== 'string') break;
        this.emit('output', { category: b.category === 'stderr' ? 'stderr' : b.category === 'stdout' ? 'stdout' : 'console', text: cut(b.output, 16000) });
        break;
      case 'breakpoint': this.onBreakpointEvent(b); break;
      case 'exited': this.exitCode = typeof b.exitCode === 'number' ? b.exitCode : null; break;
      case 'terminated': this.terminate(null); break;
      case 'process': if (Number.isInteger(b.systemProcessId) && b.systemProcessId > 1) this.programPid = b.systemProcessId; break;
      case 'thread': if (b.reason === 'started' && this.threadId == null) this.threadId = b.threadId; break;
      default: break;
    }
  }

  // ---- launch sequence: initialize → launch → (initialized) breakpoints → configurationDone

  async launch(initialBps) {
    for (const { path: p, lines } of initialBps) this.breakpoints.set(p, lines);
    this.start();
    this.caps = await this.request('initialize', {
      clientID: 'pocket-code', clientName: 'Pocket Code', adapterID: 'debugpy', locale: 'ko',
      pathFormat: 'path', linesStartAt1: true, columnsStartAt1: true,
      supportsVariableType: true, supportsRunInTerminalRequest: false, supportsStartDebuggingRequest: false,
    }, START_MS);
    this.configured = new Promise((resolve, reject) => { this.onConfigured = resolve; this.onConfigFail = reject; });
    // debugpy answers launch only after configurationDone, so do not wait for it first.
    const launched = this.request('launch', {
      name: 'Pocket Code', type: 'python', request: 'launch',
      program: this.cfg.program, args: this.cfg.args, cwd: this.cfg.cwd,
      console: 'internalConsole', redirectOutput: true, justMyCode: true, subProcess: false,
      stopOnEntry: Boolean(this.cfg.stopOnEntry), showReturnValue: true, python: ['python3'],
    }, START_MS);
    await Promise.all([launched, this.configured]);
    if (this.state === 'starting') this.setState('running');
  }

  async onInitialized() {
    this.initialized = true;
    try {
      for (const [p, lines] of this.breakpoints) await this.sendBreakpoints(p, lines);
      await this.request('setExceptionBreakpoints', { filters: ['uncaught'] });
      await this.request('configurationDone', {});
      this.onConfigured();
    } catch (e) { this.onConfigFail(e); }
  }

  async sendBreakpoints(p, lines) {
    const r = await this.request('setBreakpoints', {
      source: { path: p, name: path.basename(p) },
      breakpoints: lines.map((l) => (l.condition ? { line: l.line, condition: l.condition } : { line: l.line })),
      lines: lines.map((l) => l.line), sourceModified: false,
    });
    const items = (r.breakpoints || []).map((bp, i) => ({ id: bp.id, line: bp.line || lines[i].line, asked: lines[i] && lines[i].line, verified: Boolean(bp.verified), message: bp.message ? cut(bp.message, 300) : null }));
    if (items.length) this.verified.set(p, items); else this.verified.delete(p);
    return items;
  }

  onBreakpointEvent(b) {
    const bp = b.breakpoint || {};
    for (const [p, items] of this.verified) {
      const it = items.find((x) => x.id != null && x.id === bp.id);
      if (it) {
        if (bp.line) it.line = bp.line;
        if (bp.verified != null) it.verified = Boolean(bp.verified);
        this.emit('breakpoints', { path: p, items });
      }
    }
  }

  async onStopped(b) {
    this.threadId = b.threadId != null ? b.threadId : this.threadId;
    let frames = [];
    try { frames = await this.frames(this.threadId, 0, MAX_FRAMES); } catch (e) { log('debug: stackTrace failed', e.message); }
    if (this.state === 'ended') return;
    const REASON = { breakpoint: '중단점', step: '한 줄 실행', entry: '시작', exception: '예외', pause: '일시 정지', 'function breakpoint': '중단점', goto: '이동' };
    const what = b.text || b.description || '';
    const text = b.reason === 'exception' ? '예외' + (what ? ' · ' + what : '') : what || REASON[b.reason] || b.reason || '';
    this.stop = { threadId: this.threadId, reason: b.reason || 'pause', text: cut(text, 300), frames };
    this.setState('stopped');
  }

  async frames(threadId, start, levels) {
    const r = await this.request('stackTrace', { threadId, startFrame: start, levels });
    return (r.stackFrames || []).map((f) => ({
      id: f.id, name: cut(f.name || '', 200), path: f.source && f.source.path ? f.source.path : null,
      file: f.source ? (f.source.name || (f.source.path ? path.basename(f.source.path) : '')) : '',
      line: f.line, column: f.column, hint: f.presentationHint || null,
    }));
  }

  // ---- commands from the app

  touch() {
    this.touchedAt = Date.now();
    this.armIdle(); // no event: the page asks for stack and variables after each stop event
  }

  needLive() { if (this.state === 'ended' || this.state === 'starting') throw new HttpError(409, this.state === 'ended' ? '디버깅이 끝났습니다' : '아직 시작하는 중입니다'); }
  needStopped() { this.needLive(); if (this.state !== 'stopped' || !this.stop) throw new HttpError(409, '프로그램이 멈춰 있을 때만 됩니다'); }

  async command(cmd) {
    if (cmd === 'stop') { await this.terminate('stopped by user'); return this.summary(); }
    this.needLive();
    this.touchedAt = Date.now();
    if (cmd === 'pause') {
      if (this.state !== 'running') throw new HttpError(409, '실행 중이 아닙니다');
      let tid = this.threadId;
      if (tid == null) { const r = await this.request('threads', {}); tid = r.threads && r.threads[0] ? r.threads[0].id : null; }
      if (tid == null) throw new HttpError(409, 'no thread');
      await this.request('pause', { threadId: tid });
      return this.summary();
    }
    this.needStopped();
    const threadId = this.stop.threadId;
    const DAP = { continue: 'continue', next: 'next', stepIn: 'stepIn', stepOut: 'stepOut' };
    if (!DAP[cmd]) throw new HttpError(404, 'unknown command');
    const was = this.stop;
    this.stop = null;
    this.setState('running');
    try { await this.request(DAP[cmd], { threadId }); } catch (e) {
      if (this.state === 'ended') return this.summary();
      if (this.state === 'running' && !this.stop) { this.stop = was; this.setState('stopped'); } // it did not move
      throw e;
    }
    return this.summary();
  }

  async setBreakpoints(p, lines) {
    this.touchedAt = Date.now();
    if (lines.length) this.breakpoints.set(p, lines); else this.breakpoints.delete(p);
    if (this.state === 'ended') return { path: p, items: [] };
    // Before 'initialized' the launch sequence sends the stored list; after it, send now.
    if (this.state === 'starting' && !this.initialized) return { path: p, items: [], pending: true };
    const items = await this.sendBreakpoints(p, lines);
    return { path: p, items };
  }

  async stack(start) {
    this.needStopped(); this.touch();
    if (!start) return { frames: this.stop.frames, threadId: this.stop.threadId };
    return { frames: await this.frames(this.stop.threadId, start, MAX_FRAMES), threadId: this.stop.threadId };
  }

  async scopes(frameId) {
    this.needStopped(); this.touch();
    const r = await this.request('scopes', { frameId });
    return { scopes: (r.scopes || []).map((s) => ({ name: s.name, ref: s.variablesReference, expensive: Boolean(s.expensive) })) };
  }

  async variables(ref) {
    this.needStopped(); this.touch();
    const r = await this.request('variables', { variablesReference: ref });
    const all = r.variables || [];
    return {
      vars: all.slice(0, MAX_VARS).map((v) => ({ name: cut(v.name, 200), value: cut(v.value, VALUE_MAX), type: v.type ? cut(v.type, 100) : null, ref: v.variablesReference || 0 })),
      more: Math.max(0, all.length - MAX_VARS),
    };
  }

  // ---- ending

  async terminate(why) {
    if (this.state === 'ended' || this.ending) return;
    this.ending = true;
    if (why === 'stopped by user') this.byUser = true; else if (why) this.error = why;
    try { if (this.proc && this.proc.exitCode == null) await this.request('disconnect', { terminateDebuggee: true }, 3000); } catch { /* going anyway */ }
    setTimeout(() => this.kill(), 1500);
    this.ended(null, null);
  }

  // The adapter's process group and everything under it, plus the program itself:
  // debugpy starts the program in its own group, and it may outlive the adapter.
  kill(graceMs = 3000) {
    if (!this.proc || !this.proc.pid || this.killed) return;
    this.killed = true;
    const pgid = this.proc.pid;
    const pids = new Set(descendants(pgid));
    if (this.programPid) for (const p of [this.programPid, ...descendants(this.programPid)]) pids.add(p);
    const sig = (name) => {
      try { process.kill(-pgid, name); } catch { /* gone */ }
      for (const p of pids) { try { process.kill(p, name); } catch { /* gone */ } }
    };
    sig('SIGTERM');
    setTimeout(() => sig('SIGKILL'), graceMs).unref();
  }

  // Bridge shutdown: the bridge exits in a few seconds, so ask debugpy to end the
  // program without waiting for its answer, then kill what is left.
  stopNow() {
    if (this.state !== 'ended') {
      this.ending = true; this.error = 'bridge stopping';
      this.send({ seq: this.nextSeq++, type: 'request', command: 'disconnect', arguments: { terminateDebuggee: true } });
      this.ended(null, null);
    }
    setTimeout(() => this.kill(800), 600).unref();
  }

  ended(code, errMsg) {
    if (errMsg && !this.error) this.error = cut(errMsg, 300);
    if (this.state === 'ended') return;
    if (code != null && code !== 0 && !this.error) this.error = cut(this.err.trim().split('\n').slice(-3).join('\n') || `debugger exited (${code})`, 500);
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new HttpError(409, '디버거가 끝났습니다')); }
    this.pending.clear();
    if (this.onConfigFail) this.onConfigFail(new HttpError(500, this.error || '디버거가 끝났습니다'));
    this.stop = null;
    this.endedAt = Date.now();
    clearTimeout(this.idleTimer);
    this.setState('ended');
    log('debug: ended', this.id, this.exitCode, this.error || '');
    setTimeout(() => this.kill(), 1500);
    setTimeout(() => { for (const res of this.clients) res.end(); this.clients.clear(); }, 1000).unref();
    setTimeout(() => { if (current === this) current = null; }, KEEP_ENDED_MS).unref();
  }
}

// ---- checks on what the app sends

async function cleanBreakpointList(list) {
  if (!Array.isArray(list)) return [];
  if (list.length > MAX_BP_FILES) throw new HttpError(400, 'too many files with breakpoints');
  const out = [];
  for (const f of list) {
    const p = await safePath(f && f.path).catch(() => null);
    if (!p) continue; // a file that has gone away keeps no breakpoints
    out.push({ path: p, lines: cleanLines(f.lines) });
  }
  return out;
}

function cleanLines(lines) {
  if (!Array.isArray(lines)) throw new HttpError(400, 'lines must be a list');
  if (lines.length > MAX_BP_LINES) throw new HttpError(400, 'too many breakpoints in one file');
  const seen = new Set(); const out = [];
  for (const l of lines) {
    const line = Number(typeof l === 'object' && l ? l.line : l);
    if (!Number.isInteger(line) || line < 1 || line > 10000000) throw new HttpError(400, 'bad line');
    if (seen.has(line)) continue;
    seen.add(line);
    const cond = l && typeof l === 'object' && typeof l.condition === 'string' && l.condition.trim() ? l.condition.trim().slice(0, 500) : null;
    out.push(cond ? { line, condition: cond } : { line });
  }
  return out.sort((a, b) => a.line - b.line);
}

let startLock = false;
async function startSession(b) {
  if (b.lang !== 'python') throw new HttpError(400, '지금은 Python만 디버깅할 수 있습니다');
  if (startLock) throw new HttpError(409, '디버거를 시작하는 중입니다');
  startLock = true;
  try { return await startLocked(b); } finally { startLock = false; }
}
async function startLocked(b) {
  if (current && current.state !== 'ended') {
    if (!b.replace) throw new HttpError(409, '이미 디버깅 중입니다', { busy: current.summary() });
    await current.terminate('replaced');
  }
  const program = await safePath(b.program);
  if (!(await fsp.stat(program)).isFile()) throw new HttpError(400, 'program must be a file');
  const cwd = await safePath(b.cwd || path.dirname(program));
  if (!(await fsp.stat(cwd)).isDirectory()) throw new HttpError(400, 'cwd must be a folder');
  const args = b.args == null ? [] : b.args;
  if (!Array.isArray(args) || args.length > MAX_ARGS || args.some((a) => typeof a !== 'string' || a.length > 4096 || a.includes('\0'))) throw new HttpError(400, 'bad args');
  const st = await checkPython();
  if (!st.installed) throw new HttpError(409, `Python 디버거를 쓸 수 없습니다: ${st.reason}`, { missing: 'python', status: st });
  const bps = await cleanBreakpointList(b.breakpoints);
  const s = new DebugSession({ lang: 'python', program, args, cwd, stopOnEntry: Boolean(b.stopOnEntry) });
  current = s;
  try {
    await s.launch(bps);
  } catch (e) {
    s.error = s.error || cut(e.message, 500);
    await s.terminate(s.error);
    throw new HttpError(e.status === 400 ? 400 : 500, '디버깅을 시작하지 못했습니다: ' + s.error);
  }
  return s.summary();
}

function getSession(id) {
  if (!current || current.id !== id) throw new HttpError(404, '디버그 세션이 없습니다 (브리지가 다시 시작되었거나 끝난 지 오래되었습니다)');
  return current;
}

async function status() {
  return { python: await checkPython(), debugpy: DEBUGPY.version, installing: Boolean(installing), session: current ? current.summary() : null };
}

// Routes under /api/debug. The event stream is wired in server.js (it needs a ticket).
async function handle(method, parts, b) {
  if (parts.length === 2 && method === 'GET') return status();
  if (parts.length === 2 && method === 'POST') return startSession(b);
  if (parts[2] === 'install' && parts.length === 3 && method === 'POST') {
    if (b.lang !== 'python') throw new HttpError(400, 'lang must be python');
    return { python: await installPython() };
  }
  const s = getSession(parts[2]);
  if (parts.length === 3 && method === 'GET') return s.summary();
  if (parts.length === 3 && method === 'DELETE') { await s.terminate('stopped by user'); return s.summary(); }
  if (method === 'POST' && parts[3] === 'breakpoints' && parts.length === 4) {
    const p = await safePath(b.path);
    return s.setBreakpoints(p, cleanLines(b.lines));
  }
  if (method === 'GET' && parts[3] === 'stack' && parts.length === 4) return s.stack(Math.max(0, Number(b.start) || 0));
  if (method === 'GET' && parts[3] === 'scopes' && parts.length === 4) return s.scopes(Number(b.frame));
  if (method === 'GET' && parts[3] === 'vars' && parts.length === 4) {
    const ref = Number(b.ref);
    if (!Number.isInteger(ref) || ref <= 0) throw new HttpError(400, 'bad ref');
    return s.variables(ref);
  }
  if (method === 'POST' && parts.length === 4 && ['continue', 'next', 'stepIn', 'stepOut', 'pause', 'stop'].includes(parts[3])) return s.command(parts[3]);
  throw new HttpError(404, 'not found');
}

function stopAll() { if (current) current.stopNow(); }

module.exports.DEBUGPY = DEBUGPY;
module.exports.checkPython = checkPython;
module.exports.getSession = getSession;
module.exports.handle = handle;
module.exports.stopAll = stopAll;
