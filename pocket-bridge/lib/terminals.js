// pocket-bridge: Terminals (a shell per tab) for the app.
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const {
  CONFIG, HttpError, log, safePath
} = require('./core');
const Account = require('./account');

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
    const inner = `stty cols ${this.cols} rows ${this.rows}; tty > ${Account.shq(ttyFile)}; `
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

module.exports.TERM_MAX = TERM_MAX;
module.exports.createTerm = createTerm;
module.exports.getTerm = getTerm;
module.exports.terms = terms;
