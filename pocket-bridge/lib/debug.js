// pocket-bridge: The debugger: breakpoints, stepping and variables for the editor.
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const net = require('net');
const crypto = require('crypto');
const https = require('https');
const { spawn, execFile } = require('child_process');
const { pathToFileURL } = require('url');
const {
  HttpError, asUser, log, safePath
} = require('./core');
const Lsp = require('./lsp');
const J = require('./debug-java');

// ---------------------------------------------------------------- debugger
//
// VS Code's debuggers speak the Debug Adapter Protocol (DAP): JSON messages framed
// like LSP (Content-Length header). This file runs a debug adapter, speaks DAP to it
// and gives the app plain routes (/api/debug/*) and an event stream; the page never
// speaks DAP itself, the same as the language servers in lsp.js.
//
// Python: debugpy (`python3 -m debugpy.adapter`, stdio). It launches the program itself;
// no ptrace is needed, so it works under proot.
//
// JavaScript / TypeScript: VS Code's js-debug, its standalone DAP server
// (dapDebugServer.js) on a Unix socket in a 0700 folder (not a TCP port: other Android
// apps can reach localhost). It launches node with an inspector and, once the program
// is up, asks us (`startDebugging`) to open a second connection for that target; from
// then on stepping, stacks and variables go to that child connection, while the first
// one carries the program's output and its end. TypeScript works through source maps
// (tsc --sourceMap, or node's own type stripping).
//
// Java: Microsoft's java-debug, a bundle inside the editor's Java language server (JDT
// LS, lsp.js), which knows the project's main classes and class path. Our own small
// bundle (debug-java.js) starts one session of it on a Unix socket, since java-debug's
// own command opens a TCP port to the whole network. We do not use java-debug's launch
// either: it waits for the JVM on a port it opens on every address and never closes.
// Instead we start the JVM ourselves, as the normal user (the language server runs as
// root), waiting for a debugger on 127.0.0.1 only, and java-debug attaches to it; the
// JVM's debug port takes that one connection and closes. "Attach" from the app connects
// to a JVM that is already listening (java -agentlib:jdwp=...,server=y), here or on
// another machine.
//
// Attaching to a running process by PID would need gdb/ptrace and is not offered.
//
// The adapter and the program run as the normal user, like Claude (core.asUser). Under
// proot that changes what root-only programs do, not which files can be read.
//
// Neither adapter comes from apt (pip trips over PEP 668, js-debug is not packaged), so
// the bridge fetches them itself, pinned and sha256 checked, into ~/.pocket-debug.

const DEBUG_DIR = process.env.POCKET_DEBUG_DIR || path.join(os.homedir(), '.pocket-debug');
const PY_DIR = path.join(DEBUG_DIR, 'py');
const JS_DIR = path.join(DEBUG_DIR, 'js');
const JS_SERVER = path.join(JS_DIR, 'js-debug', 'src', 'dapDebugServer.js');
const RUN_DIR = path.join(DEBUG_DIR, 'run'); // the js-debug sockets
const JAVA_DIR = path.join(DEBUG_DIR, 'java');
const JAVA_PLUGIN = path.join(JAVA_DIR, 'com.microsoft.java.debug.plugin.jar');
const javaStartJar = () => path.join(JAVA_DIR, `pocketcode.debug-${J.START_HASH}.jar`);
const JSOCK_DIR = path.join(DEBUG_DIR, 'jsock'); // java-debug's socket: root's, 0700 (JDT LS runs as root)
const DEBUGPY = {
  version: '1.8.22',
  url: 'https://files.pythonhosted.org/packages/56/3d/c7dc9f35bc9e22cdb53679f844bee40fd5cff871862f60595869a433400d/debugpy-1.8.22-py2.py3-none-any.whl',
  sha256: 'a9e9d3550e15ca479c59333e90845029190531f0cacfedab3b815a57bd913947',
  bytes: 5374857,
};
const JSDEBUG = {
  version: '1.140.1',
  url: 'https://github.com/microsoft/vscode-js-debug/releases/download/v1.140.1/js-debug-dap-v1.140.1.tar.gz',
  sha256: 'c72fab31bcbfdce6ad1f42adfd28eff8d4681dd3b03b5e2e6f9e72e6f9927faf',
  bytes: 1249566,
};
// js-debug 1.140 cannot attach to node 26 (the program waits for a debugger that never
// comes); tried up to 22. Newer ones get a warning, not a refusal.
const NODE_TRIED_MAX = 25;

const REQUEST_MS = 20000; // one DAP request
const START_MS = 60000; // adapter start and launch (slow under proot)
const ATTACH_MS = 25000; // js-debug launched node; the program should check in by then
const JAVA_READY_MS = 5 * 60 * 1000; // JDT LS importing a project it has not seen (Maven downloads)
const JAVA_CMD_MS = 120000; // a JDT LS command (a build can take a while on a phone)
const JAVA_LOW_MEM_MB = 600; // free memory below this when starting: a warning in the output
const JAVA_REFRESH_MS = 800; // JDT LS takes in changed files this long after being told (a job)
const JAVA_FRESH_MS = 15000; // at most this long for changed files' classes to be rebuilt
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
const EXPR_MAX = 2000;
const SNAPSHOT_MAX = 8 * 1024; // the debug state attached to a chat message
const LANGS = { python: 'Python', node: 'JavaScript/TypeScript', java: 'Java' };

const cut = (s, n) => (typeof s !== 'string' ? '' : s.length > n ? s.slice(0, n) + '…' : s);

// ---- are the adapters there?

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

// node on PATH runs the program (the bridge's own node runs js-debug).
let nodeCache = null;
function checkNode() {
  if (nodeCache && Date.now() - nodeCache.at < 60000) return Promise.resolve(nodeCache.result);
  return new Promise((resolve) => {
    execFile('node', ['-v'], { timeout: 20000 }, (err, out) => {
      const node = err ? null : String(out).trim();
      let jsDebug = null;
      try { jsDebug = fs.readFileSync(path.join(JS_DIR, '.version'), 'utf8').trim(); } catch { /* not installed */ }
      if (jsDebug && !fs.existsSync(JS_SERVER)) jsDebug = null;
      const major = node ? Number((/^v(\d+)/.exec(node) || [])[1]) : 0;
      const result = { installed: Boolean(node && jsDebug), node, jsDebug };
      if (!node) result.reason = 'node 없음';
      else if (!jsDebug) result.reason = 'js-debug 없음';
      if (major > NODE_TRIED_MAX) result.warn = `node ${node}에서는 디버거가 붙지 않을 수 있습니다 (22까지 확인)`;
      nodeCache = { at: Date.now(), result };
      resolve(result);
    });
  });
}

// Java: the editor's Java language server, java-debug and our start bundle; and the JDKs.
function javaBundles() {
  return fs.existsSync(JAVA_PLUGIN) && fs.existsSync(javaStartJar()) ? [JAVA_PLUGIN, javaStartJar()] : [];
}
Lsp.setJavaBundles(javaBundles);

function checkJava() {
  const java21 = Lsp.findJava21();
  const javals = Lsp.javaInstalled();
  const jdks = J.listJdks(java21);
  const def = J.defaultJdk(jdks);
  const plugin = fs.existsSync(JAVA_PLUGIN);
  const result = {
    installed: javals && plugin && fs.existsSync(javaStartJar()), javals, plugin: plugin ? J.JAVADEBUG.plugin : null,
    jdks: jdks.map((j) => ({ version: j.version, release: j.release, java: j.java })), default: def ? def.java : (jdks[0] ? jdks[0].java : null),
  };
  if (!javals) result.reason = 'Java 코드 도우미(javals) 없음';
  else if (!plugin) result.reason = 'java-debug 없음';
  else if (!result.installed) result.reason = '시작 모듈을 다시 만들어야 함'; // a bridge update changed it; built at start
  if (!jdks.length) result.reason = 'JDK 없음';
  return Promise.resolve(result);
}

function download(url, file, maxBytes, redirects = 3) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: 30000 }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume();
        const next = new URL(res.headers.location, url);
        if (next.protocol !== 'https:') { reject(new Error('redirect away from https')); return; }
        download(next.href, file, maxBytes, redirects - 1).then(resolve, reject);
        return;
      }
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

// Fetch a pinned file, check it, unpack it with `unpack(tmp, stage)`, swap it in as `dir`.
async function fetchUnpack(what, pin, dir, unpack) {
  await fsp.mkdir(DEBUG_DIR, { recursive: true });
  const tmp = path.join(DEBUG_DIR, `${what}-${process.pid}.download`);
  const stage = dir + '.new';
  try {
    await download(pin.url, tmp, pin.bytes + 1024);
    const sum = crypto.createHash('sha256').update(await fsp.readFile(tmp)).digest('hex');
    if (sum !== pin.sha256) throw new Error('checksum mismatch');
    await fsp.rm(stage, { recursive: true, force: true });
    await fsp.mkdir(stage, { recursive: true });
    await unpack(tmp, stage);
    await fsp.rm(dir, { recursive: true, force: true });
    await fsp.rename(stage, dir);
    log('debug: installed', what, pin.version);
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    await fsp.rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}

const run = (cmd, args, opts) => new Promise((resolve, reject) => execFile(cmd, args, { cwd: DEBUG_DIR, timeout: 120000, ...opts },
  (err, _o, e) => (err ? reject(new Error(cut(String(e || err.message), 300))) : resolve())));

let installing = null; let installingLang = null;
function install(lang) {
  if (installing) return installingLang === lang ? installing : Promise.reject(new HttpError(409, '다른 디버거를 설치하는 중입니다. 끝난 뒤 다시 누르세요.'));
  installingLang = lang;
  if (current && current.state !== 'ended') return Promise.reject(new HttpError(409, '디버깅 중에는 설치할 수 없습니다'));
  installing = (async () => {
    if (lang === 'python') {
      const st = await checkPython();
      if (st.python == null || st.python === false) throw new HttpError(409, 'python3가 없습니다. 개발 도구 관리에서 Python을 먼저 설치하세요.');
      try {
        await fetchUnpack('debugpy', DEBUGPY, PY_DIR, (tmp, stage) => run('python3', ['-I', '-m', 'zipfile', '-e', tmp, stage]));
      } finally { pyCache = null; }
      return { python: await checkPython() };
    }
    if (lang === 'java') {
      if (!Lsp.javaInstalled()) throw new HttpError(409, 'Java 코드 도우미(javals)가 없습니다. 개발 도구 관리에서 먼저 추가하세요 (Java 디버거가 그 안에서 돕니다).');
      const bin = path.dirname(Lsp.findJava21());
      if (!fs.existsSync(JAVA_PLUGIN)) {
        await fetchUnpack('java-debug', J.JAVADEBUG, JAVA_DIR, async (tmp, stage) => {
          await run(path.join(bin, 'jar'), ['xf', tmp, J.JAVADEBUG.entry], { cwd: stage });
          const got = path.join(stage, J.JAVADEBUG.entry);
          const sum = crypto.createHash('sha256').update(await fsp.readFile(got)).digest('hex');
          if (sum !== J.JAVADEBUG.jarSha256) throw new Error('java-debug jar checksum mismatch');
          await fsp.rename(got, path.join(stage, path.basename(JAVA_PLUGIN)));
          await fsp.rm(path.join(stage, 'extension'), { recursive: true, force: true });
          await buildStart(stage);
        });
      } else await buildStart(JAVA_DIR);
      return { java: await checkJava() };
    }
    try {
      await fetchUnpack('js-debug', JSDEBUG, JS_DIR, async (tmp, stage) => {
        await run('tar', ['-xzf', tmp, '-C', stage, '--no-same-owner']);
        await fsp.writeFile(path.join(stage, '.version'), JSDEBUG.version + '\n');
      });
    } finally { nodeCache = null; }
    return { node: await checkNode() };
  })();
  installing.finally(() => { installing = null; }).catch(() => {});
  return installing;
}

// Compiles our start bundle (debug-java.js) into dir with the language server's JDK,
// against the language server's own jars. A few seconds; also done when a bridge update
// has changed it (the jar name carries a hash of the source).
async function buildStart(dir) {
  const bin = path.dirname(Lsp.findJava21());
  if (!fs.existsSync(path.join(bin, 'javac'))) throw new HttpError(409, `${bin}에 javac가 없습니다 (JDK가 아닌 JRE만 있음)`);
  const plugins = path.join(Lsp.LSP_DIR, 'jdtls', 'plugins');
  const names = await fsp.readdir(plugins);
  const pick = (re) => { const f = names.find((n) => re.test(n)); if (!f) throw new Error('JDT LS jar missing: ' + re); return path.join(plugins, f); };
  const cp = [pick(/^org\.eclipse\.jdt\.ls\.core_.*\.jar$/), pick(/^org\.eclipse\.equinox\.common_.*\.jar$/), pick(/^org\.eclipse\.osgi_\d.*\.jar$/)].join(':');
  const work = path.join(dir, `start-build-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  await fsp.rm(work, { recursive: true, force: true });
  try {
    const src = path.join(work, 'src', 'pocketcode', 'debug');
    const out = path.join(work, 'out');
    await fsp.mkdir(src, { recursive: true });
    await fsp.mkdir(path.join(out, 'META-INF'), { recursive: true });
    await fsp.writeFile(path.join(src, 'Start.java'), J.START_JAVA);
    await run(path.join(bin, 'javac'), ['--release', '17', '-nowarn', '-encoding', 'UTF-8', '-cp', cp, '-d', out, path.join(src, 'Start.java')], { cwd: work });
    await fsp.writeFile(path.join(out, 'META-INF', 'MANIFEST.MF'), J.START_MANIFEST);
    await fsp.writeFile(path.join(out, 'plugin.xml'), J.START_PLUGIN_XML);
    const jar = path.join(dir, path.basename(javaStartJar()));
    await run(path.join(bin, 'jar'), ['cfm', jar + '.tmp', path.join(out, 'META-INF', 'MANIFEST.MF'), '-C', out, 'plugin.xml', '-C', out, 'pocketcode'], { cwd: work });
    await fsp.rename(jar + '.tmp', jar);
    for (const f of await fsp.readdir(dir)) if (/^pocketcode\.debug-.*\.jar$/.test(f) && f !== path.basename(jar)) await fsp.rm(path.join(dir, f), { force: true });
    log('debug: built', path.basename(jar));
  } finally {
    await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

// JVM options typed as one line: "-Xmx256m -Dname='a b'" -> words (quotes group).
function splitWords(s) {
  const out = []; let cur = ''; let quote = null; let any = false;
  for (const c of s) {
    if (quote) { if (c === quote) quote = null; else cur += c; continue; }
    if (c === '"' || c === "'") { quote = c; any = true; continue; }
    if (/\s/.test(c)) { if (cur || any) out.push(cur); cur = ''; any = false; continue; }
    cur += c;
  }
  if (cur || any) out.push(cur);
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A changed source file whose class (by its package and file name, in one of the
// project's output folders) is older than it. No class found: cannot tell, not stale.
function classIsStale(src, outs) {
  // The user's own files (root reads them): no links, no fifos, only the head.
  let st; let text; let fd = null;
  try {
    fd = fs.openSync(src, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    st = fs.fstatSync(fd);
    if (!st.isFile()) return false;
    const buf = Buffer.alloc(8192);
    text = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0));
  } catch { return false; } finally { if (fd != null) fs.closeSync(fd); }
  const pkg = (/^\s*package\s+([\w.]+)\s*;/m.exec(text) || [])[1];
  const rel = path.join(...(pkg ? pkg.split('.') : []), path.basename(src, '.java') + '.class');
  for (const o of outs) {
    try { return fs.statSync(path.join(o, rel)).mtimeMs < st.mtimeMs; } catch { /* not in this one */ }
  }
  return false;
}

function memAvailableMb() {
  try { return Math.round(Number(/^MemAvailable:\s+(\d+)/m.exec(fs.readFileSync('/proc/meminfo', 'utf8'))[1]) / 1024); } catch { return null; }
}

// node for js-debug's launches: runs the real node and writes its exit code down.
const NODE_WRAPPER = [
  '#!/bin/sh',
  '# Pocket Code debugger: node with its exit code written down (js-debug does not pass it on).',
  'node "$@"',
  'c=$?',
  'if [ -n "$POCKET_DEBUG_EXIT" ]; then echo "$c" > "$POCKET_DEBUG_EXIT"; fi',
  'exit $c',
  '',
].join('\n');
async function nodeWrapper() {
  // In the bridge's own folder, not RUN_DIR (which the program's user owns): root writes it.
  const f = path.join(DEBUG_DIR, 'node-run');
  let have = null;
  try { have = await fsp.readFile(f, 'utf8'); } catch { /* not yet */ }
  if (have !== NODE_WRAPPER) {
    await fsp.writeFile(f + '.tmp', NODE_WRAPPER, { mode: 0o755 });
    await fsp.rename(f + '.tmp', f);
  }
  return f;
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

// ---- one DAP connection (the adapter's stdio, or a socket to js-debug)

class Dap {
  constructor(name, write, onMessage) {
    this.name = name; this.write = write; this.onMessage = onMessage;
    this.buf = Buffer.alloc(0); this.nextSeq = 1; this.pending = new Map(); this.open = true;
  }

  feed(d) {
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
      try {
        if (msg.type === 'response') this.onResponse(msg);
        else this.onMessage(msg, this);
      } catch (e) { log('debug: message error', e.message); }
    }
  }

  send(msg) {
    if (!this.open) return false;
    const body = Buffer.from(JSON.stringify(msg), 'utf8');
    try { return this.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body])) !== false; } catch { return false; }
  }

  request(command, args, ms = REQUEST_MS) {
    const seq = this.nextSeq++;
    return new Promise((resolve, reject) => {
      if (!this.send({ seq, type: 'request', command, arguments: args || {} })) { reject(new HttpError(409, '디버거가 끝났습니다')); return; }
      const timer = setTimeout(() => { this.pending.delete(seq); reject(new HttpError(504, `debugger did not answer ${command}`)); }, ms);
      this.pending.set(seq, { resolve, reject, timer, command });
    });
  }

  respond(req, success, message, body) {
    this.send({ seq: this.nextSeq++, type: 'response', request_seq: req.seq, command: req.command, success, ...(message ? { message } : {}), ...(body ? { body } : {}) });
  }

  onResponse(msg) {
    const p = this.pending.get(msg.request_seq);
    if (!p) return;
    this.pending.delete(msg.request_seq); clearTimeout(p.timer);
    if (msg.success) p.resolve(msg.body || {});
    else p.reject(new HttpError(400, cut((msg.body && msg.body.error && msg.body.error.format) || msg.message || `${p.command} failed`, 500)));
  }

  close() {
    this.open = false;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new HttpError(409, '디버거가 끝났습니다')); }
    this.pending.clear();
  }
}

const INIT_ARGS = {
  clientID: 'pocket-code', clientName: 'Pocket Code', locale: 'ko',
  pathFormat: 'path', linesStartAt1: true, columnsStartAt1: true,
  supportsVariableType: true, supportsRunInTerminalRequest: false,
};

// Names whose values never leave the phone in a chat message.
// Over-masking is fine (a `keyboard` shows ***); a leak is not.
const SECRET_WORDS = 'password|passwd|pwd|pass|secret|token|key|credential|auth\\w*|cookie|session|dsn';
const SECRET_NAME = new RegExp(SECRET_WORDS, 'i');
// name: value / name = value / 'name' => value (Map previews); a quoted value is masked whole.
const SECRET_IN_VALUE = new RegExp(`((?:${SECRET_WORDS})\\w*['"]?\\s*(?:=>|[:=])\\s*)(?:'[^']*'|"[^"]*"|\`[^\`]*\`|[^'",;}\\]\\s]+)`, 'gi');
const mask = (name, value) => (SECRET_NAME.test(name) ? '***' : String(value)
  .replace(SECRET_IN_VALUE, '$1***')
  .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]+/g, '$1 ***') // Authorization headers
  .replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:\/@'"]+:)[^\s@\/'"]+@/gi, '$1***@')); // user:pass@ in URLs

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
    this.root = null; // the first DAP connection
    this.ctl = null; // where commands go: the root (python) or js-debug's child connection
    this.breakpoints = new Map(); // real path -> [{ line, condition }]
    this.verified = new Map(); // real path -> [{ line, verified, message }]
    this.stop = null; // { threadId, reason, text, frames }
    this.stops = 0; // how many times it has stopped (the app's background notifications)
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
      mainClass: this.cfg.mainClass || null, attach: this.cfg.attach ? `${this.cfg.attach.host}:${this.cfg.attach.port}` : null,
      state: this.state, exitCode: this.exitCode, byUser: Boolean(this.byUser), error: this.error || null, startedAt: this.startedAt, endedAt: this.endedAt || null,
      stop: this.stop ? { reason: this.stop.reason, text: this.stop.text, threadId: this.stop.threadId, path: top ? top.path : null, line: top ? top.line : null } : null,
      stops: this.stops,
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

  output(category, text) {
    if (typeof text !== 'string' || !text) return;
    this.emit('output', { category: category === 'stderr' ? 'stderr' : category === 'stdout' ? 'stdout' : 'console', text: cut(text, 16000) });
  }

  // ---- starting the adapter

  cleanEnv(extra) {
    const env = { ...process.env, ...extra };
    for (const k of ['POCKET_PORT', 'POCKET_STATE_DIR', 'NODE_OPTIONS', 'POCKET_DEBUG_DIR']) delete env[k];
    return env;
  }

  watchProc() {
    log('debug: start', this.cfg.lang, this.cfg.program);
    this.proc.on('error', (e) => this.ended(null, e.message));
    this.proc.on('exit', (code) => this.ended(code, null));
    this.proc.stderr.on('data', (d) => { this.err = (this.err + d.toString('utf8')).slice(-2000); });
  }

  startPython() {
    const env = this.cleanEnv({ PYTHONPATH: [PY_DIR, process.env.PYTHONPATH].filter(Boolean).join(':'), PYTHONUNBUFFERED: '1' });
    // detached: its own process group, so stopping also ends the program it launched.
    this.proc = spawn('python3', ['-m', 'debugpy.adapter'], asUser({ cwd: this.cfg.cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] }));
    this.watchProc();
    this.proc.stdin.on('error', () => {});
    const stdin = this.proc.stdin;
    this.root = this.ctl = new Dap('debugpy', (b) => { if (!stdin.writable) return false; stdin.write(b); return true; }, (m, c) => this.onMessage(m, c));
    this.proc.stdout.on('data', (d) => this.root.feed(d));
  }

  async startNode() {
    await fsp.mkdir(RUN_DIR, { recursive: true, mode: 0o700 });
    await fsp.chmod(RUN_DIR, 0o700);
    const u = asUser({});
    if (u.uid != null) await fsp.chown(RUN_DIR, u.uid, u.gid).catch(() => {});
    this.sock = path.join(RUN_DIR, `dap-${this.id.slice(0, 8)}.sock`);
    // One session at a time: whatever is left there is from an earlier one (or a crash).
    for (const f of await fsp.readdir(RUN_DIR).catch(() => [])) if (/^(dap-.*\.sock|exit-.*)$/.test(f)) await fsp.rm(path.join(RUN_DIR, f), { force: true }).catch(() => {});
    this.proc = spawn(process.execPath, [JS_SERVER, this.sock], asUser({ cwd: this.cfg.cwd, env: this.cleanEnv({}), detached: true, stdio: ['ignore', 'pipe', 'pipe'] }));
    this.watchProc();
    await new Promise((resolve, reject) => {
      let said = '';
      const timer = setTimeout(() => reject(new Error('js-debug did not start')), START_MS);
      const done = (e) => { clearTimeout(timer); this.proc.stdout.removeAllListeners('data'); this.proc.removeListener('exit', onExit); e ? reject(e) : resolve(); };
      const onExit = () => done(new Error(cut(this.err.trim() || 'js-debug exited', 300)));
      this.proc.on('exit', onExit);
      this.proc.stdout.on('data', (d) => { said += d.toString('utf8'); if (/listening/i.test(said)) done(); });
    });
    this.proc.stdout.resume();
    this.root = await this.connect('js-debug');
  }

  connect(name) {
    return new Promise((resolve, reject) => {
      const s = net.connect(this.sock);
      const c = new Dap(name, (b) => (s.destroyed ? false : (s.write(b), true)), (m, conn) => this.onMessage(m, conn));
      s.on('connect', () => resolve(c));
      s.on('error', (e) => { c.close(); reject(e); });
      s.on('close', () => c.close());
      s.on('data', (d) => c.feed(d));
      c.socket = s;
    });
  }

  // Java: through the project's language server (pinned while this session lives).
  async launchJava() {
    const c = this.cfg;
    const srv = await Lsp.javaServerFor(c.program);
    this.alive(); // before the pin: ended() releases only a pin it can see
    this.lsp = srv; srv.pins++;
    if (!c.cwd) c.cwd = srv.root;
    const mem = memAvailableMb();
    if (mem != null && mem < JAVA_LOW_MEM_MB) this.output('console', `여유 메모리가 ${mem}MB입니다. Java 언어 서버(최대 1GB)와 프로그램이 함께 돌아 느리거나 멈출 수 있습니다.\n`);
    if (!srv.serviceReady) this.output('console', 'Java 언어 서버가 프로젝트를 읽는 중입니다 (처음 여는 Maven 프로젝트는 몇 분 걸릴 수 있습니다)…\n');
    if (!(await srv.waitServiceReady(JAVA_READY_MS))) {
      throw new HttpError(504, srv.state === 'exited' ? 'Java 언어 서버가 멈췄습니다' : 'Java 언어 서버가 프로젝트를 다 읽지 못했습니다 (5분)');
    }
    this.alive();
    srv.lastUsed = Date.now();
    const exec = async (command, ...args) => {
      const r = await srv.request('workspace/executeCommand', { command, arguments: args }, JAVA_CMD_MS);
      this.alive();
      return r;
    };
    let jvm = null; // { projectName, argv }
    if (!c.attach) {
      // Files saved since (by the editor, Claude or anything else): JDT LS is told, and
      // takes them in a moment later; main classes and the build need them in.
      const touched = await srv.refreshFiles();
      if (touched.length) await sleep(JAVA_REFRESH_MS);
      this.alive();
      const mains = (await exec('vscode.java.resolveMainClass', pathToFileURL(srv.root).href)) || [];
      const m = c.mainClass ? mains.find((x) => x.mainClass === c.mainClass) : mains.find((x) => x.filePath === c.program);
      if (!m) {
        throw new HttpError(409, c.mainClass ? `${c.mainClass}를 찾지 못했습니다` : mains.length ? '이 파일에는 main 메서드가 없습니다. 실행할 클래스를 고르세요.' : '이 프로젝트에서 main 메서드가 있는 클래스를 찾지 못했습니다',
          { mains: mains.slice(0, 50).map((x) => ({ mainClass: x.mainClass, projectName: x.projectName, filePath: x.filePath })) });
      }
      c.mainClass = m.mainClass;
      const [modulePaths, classPaths] = await exec('vscode.java.resolveClasspath', m.mainClass, m.projectName);
      const build = () => exec('vscode.java.buildWorkspace', JSON.stringify({ mainClass: m.mainClass, projectName: m.projectName, isFullBuild: false }));
      let built = await build();
      // Until the changed files' classes are newer than they are (the refresh may still
      // be on its way), unless the build has errors (then waiting changes nothing).
      const outs = (classPaths || []).filter((d) => d.startsWith(srv.root + '/') && !/\.jar$/i.test(d));
      for (const end = Date.now() + JAVA_FRESH_MS; built === 1 && touched.length && Date.now() < end;) {
        if (!touched.some((f) => classIsStale(f, outs))) break;
        await sleep(400);
        this.alive();
        built = await build();
      }
      if (built !== 1 && !c.force) throw new HttpError(409, '컴파일 오류가 있습니다. 편집기의 빨간 표시를 확인하세요 (오류가 있어도 시작하려면 "그래도 시작").', { buildErrors: true });
      // JDK 8 has no module path: those jars go on the class path.
      const mods = c.jdkVersion >= 9 ? modulePaths || [] : [];
      const cp = [...(classPaths || []), ...(c.jdkVersion >= 9 ? [] : modulePaths || [])];
      const argv = [...splitWords(c.vmArgs || ''), '-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:0',
        ...(mods.length ? ['--module-path', mods.join(':'), '--add-modules', 'ALL-MODULE-PATH'] : []),
        ...(cp.length ? ['-cp', cp.join(':')] : []), m.mainClass, ...c.args];
      jvm = { projectName: m.projectName, argv };
    }
    // The debugger first, so that the JVM's port (open to anything on the phone until a
    // debugger takes it) is taken the moment the JVM says it.
    await fsp.mkdir(JSOCK_DIR, { recursive: true, mode: 0o700 });
    await fsp.chmod(JSOCK_DIR, 0o700);
    for (const f of await fsp.readdir(JSOCK_DIR).catch(() => [])) await fsp.rm(path.join(JSOCK_DIR, f), { force: true }).catch(() => {});
    this.alive();
    this.sock = path.join(JSOCK_DIR, `dap-${this.id.slice(0, 8)}.sock`);
    await exec('pocket.debug.start', this.sock);
    this.root = this.ctl = await this.connect('java-debug');
    this.root.socket.on('close', () => {
      if (this.ending || this.state === 'ended') return;
      const j = this.jvm;
      this.ended(null, j && (j.exitCode != null || j.signalCode != null) ? null : 'Java 디버거 연결이 끊겼습니다');
    });
    this.caps = await this.root.request('initialize', { ...INIT_ARGS, adapterID: 'java' }, START_MS);
    this.alive();
    if (c.stopOnEntry && !c.attach) this.entryAt = `${c.mainClass}#main`; // set with the breakpoints (onInitialized)
    const host = c.attach ? c.attach.host : '127.0.0.1';
    const port = c.attach ? c.attach.port : await this.spawnJvm(c.jdk, jvm.argv);
    const started = this.root.request('attach', {
      type: 'java', request: 'attach', name: 'Pocket Code', hostName: host, port, timeout: 15000,
      ...(jvm ? { projectName: jvm.projectName } : {}),
    }, START_MS).catch((e) => {
      throw c.attach ? new HttpError(502, `이 폰에서 ${host}:${port}에 연결할 수 없습니다 (${cut(e.message, 200)})`) : e;
    });
    await Promise.all([started, this.configured]);
    if (this.state === 'starting') this.setState('running');
  }

  // The program's JVM, as the normal user, suspended until a debugger connects to it on
  // 127.0.0.1 (a port it picks and prints). Resolves to that port.
  async spawnJvm(java, argv) {
    this.alive();
    try {
      const port = await this.spawnJvmNow(java, argv);
      this.alive();
      return port;
    } catch (e) {
      // Stopped while the JVM was starting: terminate() did nothing (already ending),
      // or ran kill() before there was a process.
      if (this.jvm && this.jvm.exitCode == null && this.jvm.signalCode == null) { this.killed = false; this.kill(1000); }
      throw e;
    }
  }

  alive() {
    if (this.ending || this.state === 'ended') throw new HttpError(409, '디버깅을 끝냈습니다');
  }

  spawnJvmNow(java, argv) {
    const p = spawn(java, argv, asUser({ cwd: this.cfg.cwd, env: this.cleanEnv({}), detached: true, stdio: ['ignore', 'pipe', 'pipe'] }));
    this.proc = this.jvm = p;
    p.stdout.setEncoding('utf8'); p.stderr.setEncoding('utf8');
    p.stderr.on('data', (d) => this.output('stderr', d));
    p.on('exit', (code, signal) => {
      this.exitCode = code != null ? code : signal ? 128 + (os.constants.signals[signal] || 0) : null;
      // java-debug says 'terminated' after this; if it does not, end anyway.
      setTimeout(() => { if (this.state !== 'ended' && !this.ending) this.terminate(null); }, 5000).unref();
    });
    return new Promise((resolve, reject) => {
      let head = '';
      let over = false;
      const timer = setTimeout(() => done(new Error('JVM이 디버그 포트를 열지 않았습니다')), START_MS);
      const done = (e, port) => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        p.stdout.removeListener('data', onHead); p.removeListener('exit', onExit); p.removeListener('error', onError);
        p.on('error', () => {}); // spawn errors after this: the exit handler ends the session
        p.stdout.on('data', (d) => this.output('stdout', d));
        if (e) reject(e); else resolve(port);
      };
      const onHead = (d) => {
        head += d;
        const m = /Listening for transport dt_socket at address: (\d+)\r?\n/.exec(head);
        if (m) { done(null, Number(m[1])); const rest = head.slice(m.index + m[0].length); if (rest) this.output('stdout', rest); } else if (head.length > 65536) done(new Error('JVM did not say its debug port'));
      };
      const onExit = (code) => done(new Error(cut(this.outputTail() || `JVM exited (${code})`, 500)));
      p.stdout.on('data', onHead);
      p.on('exit', onExit);
      const onError = (e) => done(e);
      p.on('error', onError);
    });
  }

  outputTail() {
    return this.events.filter((e) => e.type === 'output' && e.data.category === 'stderr').map((e) => e.data.text).join('').trim().split('\n').slice(-3).join('\n');
  }

  // java-debug: the program is over. The JVM's own exit (our child) has the exit code.
  javaTerminated() {
    const j = this.jvm;
    if (j && j.exitCode == null && j.signalCode == null) {
      const t = setTimeout(() => this.terminate(null), 2000);
      j.once('exit', () => { clearTimeout(t); setImmediate(() => this.terminate(null)); });
    } else this.terminate(null);
  }

  request(command, args, ms) {
    const c = this.ctl || this.root;
    if (!c) return Promise.reject(new HttpError(409, '아직 시작하는 중입니다'));
    return c.request(command, args, ms);
  }

  // js-debug: the program is up and wants its own connection. Only the first target is
  // debugged (child processes are not followed).
  async attachChild(req) {
    if (this.attaching || this.child || this.ending || this.state === 'ended') { this.root.respond(req, false, 'only one target'); return; }
    this.attaching = true;
    this.root.respond(req, true);
    try {
      this.child = await this.connect('target');
      this.ctl = this.child;
      await this.child.request('initialize', { ...INIT_ARGS, adapterID: 'pwa-node', supportsStartDebuggingRequest: false });
      const a = req.arguments || {};
      await this.child.request(a.request === 'attach' ? 'attach' : 'launch', a.configuration || {}, START_MS);
    } catch (e) {
      if (this.onConfigFail) this.onConfigFail(e);
    }
  }

  // ---- messages from the adapter

  onMessage(msg, conn) {
    if (msg.type === 'request') { // reverse requests: startDebugging (js-debug); runInTerminal is not offered
      if (msg.command === 'startDebugging' && this.cfg.lang === 'node' && conn === this.root) this.attachChild(msg);
      else conn.respond(msg, false, 'not supported');
      return;
    }
    if (msg.type !== 'event') return;
    const b = msg.body || {};
    // js-debug's first connection: only output, the launch handshake and the end.
    if (this.cfg.lang === 'node' && conn === this.root) {
      if (msg.event === 'initialized') this.root.request('configurationDone', {}).catch(() => {});
      else if (msg.event === 'output' && b.category !== 'telemetry') {
        const m = /^Process exited with code (-?\d+)/m.exec(b.output || '');
        if (m) this.exitCode = Number(m[1]);
        this.output(b.category, b.output);
      } else if (msg.event === 'exited') this.exitCode = typeof b.exitCode === 'number' ? b.exitCode : this.exitCode;
      else if (msg.event === 'terminated') this.terminate(null);
      return;
    }
    switch (msg.event) {
      case 'initialized': this.onInitialized(); break;
      case 'stopped': this.onStopped(b); break;
      case 'continued':
        if (this.state !== 'ended') { this.stop = null; this.setState('running'); }
        break;
      case 'output':
        if (b.category !== 'telemetry') this.output(b.category, b.output);
        break;
      case 'breakpoint': this.onBreakpointEvent(b); break;
      case 'exited': if (typeof b.exitCode === 'number' && this.cfg.lang !== 'java') this.exitCode = b.exitCode; break; // java: our JVM child has it
      case 'terminated':
        if (this.cfg.lang === 'java') this.javaTerminated();
        else if (this.cfg.lang !== 'node') this.terminate(null); // node: the root says when it is over
        break;
      case 'process': if (Number.isInteger(b.systemProcessId) && b.systemProcessId > 1) this.programPid = b.systemProcessId; break;
      case 'thread': if (b.reason === 'started' && this.threadId == null) this.threadId = b.threadId; break;
      default: break;
    }
  }

  // ---- launch sequence: initialize → launch → (initialized) breakpoints → configurationDone

  async launch(initialBps) {
    for (const { path: p, lines } of initialBps) this.breakpoints.set(p, lines);
    this.configured = new Promise((resolve, reject) => { this.onConfigured = resolve; this.onConfigFail = reject; });
    this.configured.catch(() => {});
    if (this.cfg.lang === 'node') return this.launchNode();
    if (this.cfg.lang === 'java') return this.launchJava();
    this.startPython();
    this.caps = await this.request('initialize', { ...INIT_ARGS, adapterID: 'debugpy', supportsStartDebuggingRequest: false }, START_MS);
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

  async launchNode() {
    await this.startNode();
    this.caps = await this.root.request('initialize', { ...INIT_ARGS, adapterID: 'pwa-node', supportsStartDebuggingRequest: true }, START_MS);
    const cwd = this.cfg.cwd;
    // js-debug does not pass on the program's exit code here, so node runs under a
    // small sh wrapper that writes it down (js-debug accepts a script as the runtime).
    this.exitFile = path.join(RUN_DIR, `exit-${this.id.slice(0, 8)}`);
    const launched = this.root.request('launch', {
      name: 'Pocket Code', type: 'pwa-node', request: 'launch',
      program: this.cfg.program, args: this.cfg.args, cwd, runtimeExecutable: await nodeWrapper(),
      env: { POCKET_DEBUG_EXIT: this.exitFile },
      console: 'internalConsole', outputCapture: 'std', stopOnEntry: Boolean(this.cfg.stopOnEntry),
      // The folder js-debug scans (outFiles, ${workspaceFolder}/**/*.js) for source maps
      // before the program runs, so .ts breakpoints land; VS Code passes it the same way.
      __workspaceFolder: cwd, sourceMaps: true,
      skipFiles: ['<node_internals>/**'], autoAttachChildProcesses: false, showAsyncStacks: true,
    }, START_MS);
    let timer;
    const late = launched.then(() => new Promise((_r, reject) => {
      timer = setTimeout(async () => {
        const st = await checkNode().catch(() => ({}));
        reject(new HttpError(500, `프로그램에 디버거가 붙지 않았습니다 (node ${st.node || '?'})` + (st.warn ? ` — ${st.warn}` : '')));
      }, ATTACH_MS);
    }));
    late.catch(() => {});
    try {
      await Promise.race([Promise.all([launched, this.configured]), late]);
    } finally { clearTimeout(timer); }
    if (this.state === 'starting') this.setState('running');
  }

  async onInitialized() {
    // js-debug's target says 'initialized' again after it has attached: just confirm.
    if (this.initialized) { this.request('configurationDone', {}).catch(() => {}); return; }
    this.initialized = true;
    try {
      for (const [p, lines] of this.breakpoints) await this.sendBreakpoints(p, lines);
      // Java, stop on entry: java-debug attaches (no stopOnEntry there), so a method breakpoint on main.
      if (this.entryAt) await this.request('setFunctionBreakpoints', { breakpoints: [{ name: this.entryAt }] }).catch(() => {});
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
        if (bp.verified) it.message = null;
        this.emit('breakpoints', { path: p, items });
      }
    }
  }

  async onStopped(b) {
    if (this.entryAt && b.reason === 'function breakpoint') { // the stop on entry: once
      this.entryAt = null;
      b = { ...b, reason: 'entry', description: null, text: null };
      this.request('setFunctionBreakpoints', { breakpoints: [] }).catch(() => {});
    }
    this.threadId = b.threadId != null ? b.threadId : this.threadId;
    let frames = [];
    try { frames = await this.frames(this.threadId, 0, MAX_FRAMES); } catch (e) { log('debug: stackTrace failed', e.message); }
    if (this.state === 'ended') return;
    const REASON = { breakpoint: '중단점', step: '한 줄 실행', entry: '시작', exception: '예외', pause: '일시 정지', 'function breakpoint': '중단점', goto: '이동' };
    const what = b.text || b.description || '';
    const text = b.reason === 'exception' ? '예외' + (what && !/^Paused on exception$/i.test(what) ? ' · ' + what : '')
      : (b.reason && REASON[b.reason]) || what || b.reason || '';
    this.stop = { threadId: this.threadId, reason: b.reason || 'pause', text: cut(text, 300), frames };
    this.stops++;
    this.setState('stopped');
  }

  async frames(threadId, start, levels) {
    const r = await this.request('stackTrace', { threadId, startFrame: start, levels });
    return (r.stackFrames || []).map((f) => ({
      id: f.id, name: cut(f.name || '', 200), path: f.source && f.source.path && path.isAbsolute(f.source.path) ? f.source.path : null,
      file: f.source ? (f.source.name || (f.source.path ? path.basename(f.source.path) : '')) : '',
      line: f.line, column: f.column, hint: f.presentationHint || (f.source && f.source.presentationHint === 'deemphasize' ? 'subtle' : null),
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

  // The debug console and watch expressions. This runs code in the program, as the
  // program's own user; that is what it is for.
  async evaluate(expression, frameId, context) {
    this.needStopped(); this.touch();
    const frame = Number.isInteger(frameId) ? frameId : this.stop.frames[0] && this.stop.frames[0].id;
    const r = await this.request('evaluate', { expression, frameId: frame, context });
    return { result: cut(String(r.result == null ? '' : r.result), VALUE_MAX), type: r.type ? cut(r.type, 100) : null, ref: r.variablesReference || 0 };
  }

  // Where it stopped, the stack and the top frame's variables as text for a chat
  // message. Values of names that look like secrets are masked; the app shows the text
  // before it goes anywhere.
  async snapshot() {
    this.needStopped(); this.touch();
    const frames = this.stop.frames;
    const top = frames[0];
    const lines = [];
    lines.push(`디버거 상태 (${LANGS[this.cfg.lang]}) · ${this.cfg.attach ? `${this.cfg.attach.host}:${this.cfg.attach.port}에 연결` : this.cfg.mainClass || this.cfg.program}`);
    lines.push(`멈춘 이유: ${this.stop.text || this.stop.reason}`);
    if (top) lines.push(`위치: ${top.path || top.file}:${top.line}`);
    lines.push('', '호출 스택:');
    const own = frames.filter((f) => f.path); // not node's internals or other sources without a file
    for (const f of own.slice(0, 12)) lines.push(`  ${f.name}  (${f.path}:${f.line})`);
    if (own.length > 12) lines.push(`  … ${own.length - 12}개 더`);
    if (frames.length > own.length) lines.push(`  (내부 프레임 ${frames.length - own.length}개 생략)`);
    let masked = 0;
    if (top) {
      let scopes = [];
      try { scopes = (await this.request('scopes', { frameId: top.id })).scopes || []; } catch { /* no variables */ }
      for (const sc of scopes.filter((s) => !s.expensive && s.variablesReference).slice(0, 2)) {
        let vars = [];
        try { vars = (await this.request('variables', { variablesReference: sc.variablesReference })).variables || []; } catch { continue; }
        vars = vars.filter((v) => !/^(special|function) variables$/i.test(v.name) && v.name !== 'this' && v.name !== '__proto__');
        if (!vars.length) continue;
        lines.push('', `${sc.name}:`);
        for (const v of vars.slice(0, 60)) {
          const shown = mask(v.name, cut(String(v.value), 300));
          if (shown !== cut(String(v.value), 300)) masked++;
          lines.push(`  ${cut(v.name, 100)} = ${shown}`);
        }
        if (vars.length > 60) lines.push(`  … ${vars.length - 60}개 더`);
      }
    }
    let text = lines.join('\n');
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > SNAPSHOT_MAX) {
      let b = Buffer.from(text, 'utf8').slice(0, SNAPSHOT_MAX - 40).toString('utf8');
      b = b.replace(/�+$/, '');
      text = b.slice(0, b.lastIndexOf('\n') > 0 ? b.lastIndexOf('\n') : b.length) + '\n… (8KB에서 잘림)';
    }
    return { text, masked, truncated: bytes > SNAPSHOT_MAX };
  }

  // ---- ending

  async terminate(why) {
    if (this.state === 'ended' || this.ending) return;
    this.ending = true;
    if (why === 'stopped by user') this.byUser = true; else if (why) this.error = why;
    // js-debug: the root connection owns the launch, so it ends the program. java-debug:
    // always (it ends its session thread), but a JVM we attached to keeps running.
    const live = this.cfg.lang === 'java' || (this.proc && this.proc.exitCode == null);
    try { if (this.root && this.root.open && live) await this.root.request('disconnect', { terminateDebuggee: !this.cfg.attach }, 3000); } catch { /* going anyway */ }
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
    setTimeout(() => {
      sig('SIGKILL');
      for (const f of [this.sock, this.exitFile]) if (f) fs.rm(f, { force: true }, () => {}); // the wrapper may write it late
    }, graceMs).unref();
  }

  // Bridge shutdown: the bridge exits in a few seconds, so ask the adapter to end the
  // program without waiting for its answer, then kill what is left.
  stopNow() {
    if (this.state !== 'ended') {
      this.ending = true; this.error = 'bridge stopping';
      if (this.root) this.root.send({ seq: this.root.nextSeq++, type: 'request', command: 'disconnect', arguments: { terminateDebuggee: !this.cfg.attach } });
      this.ended(null, null);
    }
    setTimeout(() => this.kill(800), 600).unref();
  }

  ended(code, errMsg) {
    if (errMsg && !this.error) this.error = cut(errMsg, 300);
    if (this.state === 'ended') return;
    if (code != null && code !== 0 && !this.error) this.error = cut(this.err.trim().split('\n').slice(-3).join('\n') || `debugger exited (${code})`, 500);
    if (this.exitFile) {
      try {
        const c = Number(fs.readFileSync(this.exitFile, 'utf8').trim());
        if (this.exitCode == null && Number.isInteger(c)) this.exitCode = c;
      } catch { /* the program did not get to the end */ }
      fs.rm(this.exitFile, { force: true }, () => {});
    }
    for (const c of [this.root, this.child]) if (c) c.close();
    if (this.lsp) { this.lsp.pins = Math.max(0, this.lsp.pins - 1); this.lsp.lastUsed = Date.now(); this.lsp = null; }
    if (this.onConfigFail) this.onConfigFail(new HttpError(500, this.error || '디버거가 끝났습니다'));
    this.stop = null;
    this.endedAt = Date.now();
    clearTimeout(this.idleTimer);
    this.setState('ended');
    log('debug: ended', this.id, this.exitCode, this.error || '');
    setTimeout(() => {
      for (const c of [this.root, this.child]) if (c && c.socket) c.socket.destroy();
      this.kill();
    }, 1500);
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
  if (!LANGS[b.lang]) throw new HttpError(400, 'lang must be python, node or java');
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
  // Java: the project folder (found later, from the language server) unless given.
  const cwd = b.lang === 'java' && !b.cwd ? null : await safePath(b.cwd || path.dirname(program));
  if (cwd && !(await fsp.stat(cwd)).isDirectory()) throw new HttpError(400, 'cwd must be a folder');
  const args = b.args == null ? [] : b.args;
  if (!Array.isArray(args) || args.length > MAX_ARGS || args.some((a) => typeof a !== 'string' || a.length > 4096 || a.includes('\0'))) throw new HttpError(400, 'bad args');
  if (b.lang === 'python') {
    const st = await checkPython();
    if (!st.installed) throw new HttpError(409, `Python 디버거를 쓸 수 없습니다: ${st.reason}`, { missing: 'python', status: st });
  } else if (b.lang === 'node') {
    const st = await checkNode();
    if (!st.installed) throw new HttpError(409, `JavaScript 디버거를 쓸 수 없습니다: ${st.reason}`, { missing: 'node', status: st });
  }
  const java = b.lang === 'java' ? await javaConfig(b, program) : {};
  const bps = await cleanBreakpointList(b.breakpoints);
  const s = new DebugSession({ lang: b.lang, program, args, cwd, stopOnEntry: Boolean(b.stopOnEntry), ...java });
  current = s;
  try {
    await s.launch(bps);
  } catch (e) {
    s.error = s.error || cut(e.message, 500);
    await s.terminate(s.error);
    if (e.status === 409 && e.extra) throw new HttpError(409, e.message, e.extra); // a choice for the app (Java main class, build errors)
    throw new HttpError(e.status === 400 ? 400 : 500, '디버깅을 시작하지 못했습니다: ' + s.error);
  }
  return s.summary();
}

// Java's extra settings: which JDK runs the program (or a JVM to attach to), main
// class, JVM options.
async function javaConfig(b, program) {
  if (!/\.java$/i.test(program)) throw new HttpError(400, 'Java 디버깅은 .java 파일에서 시작합니다');
  let st = await checkJava();
  if (st.javals && st.plugin && !st.installed) { await buildStart(JAVA_DIR); st = await checkJava(); } // after a bridge update
  if (!st.installed) throw new HttpError(409, `Java 디버거를 쓸 수 없습니다: ${st.reason}`, { missing: 'java', status: st });
  const out = { force: Boolean(b.force) };
  if (b.attach != null) {
    const a = b.attach;
    const host = a && typeof a.host === 'string' ? a.host.trim() : '';
    const port = Number(a && a.port);
    if (!/^[A-Za-z0-9]([A-Za-z0-9.-]{0,252})$|^\[?[0-9A-Fa-f:]{2,45}\]?$/.test(host)) throw new HttpError(400, '호스트가 올바르지 않습니다');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, '포트는 1~65535입니다');
    out.attach = { host: host.replace(/^\[|\]$/g, ''), port };
    return out;
  }
  if (!st.jdks.length) throw new HttpError(409, 'JDK가 없습니다. 개발 도구 관리에서 JDK 21이나 25를 추가하세요.');
  const jdk = b.jdk ? st.jdks.find((j) => j.java === b.jdk) : st.jdks.find((j) => j.java === st.default) || st.jdks[0];
  if (!jdk) throw new HttpError(400, '그 JDK가 없습니다');
  out.jdk = jdk.java; out.jdkVersion = jdk.version;
  if (b.mainClass != null && b.mainClass !== '') {
    if (typeof b.mainClass !== 'string' || !/^[\w$]+(\.[\w$]+)*$/.test(b.mainClass) || b.mainClass.length > 300) throw new HttpError(400, 'main 클래스 이름이 올바르지 않습니다');
    out.mainClass = b.mainClass;
  }
  if (b.vmArgs != null && b.vmArgs !== '') {
    if (typeof b.vmArgs !== 'string' || b.vmArgs.length > 2000 || b.vmArgs.includes('\0')) throw new HttpError(400, 'JVM 옵션이 올바르지 않습니다');
    out.vmArgs = b.vmArgs;
  }
  return out;
}

function getSession(id) {
  if (!current || current.id !== id) throw new HttpError(404, '디버그 세션이 없습니다 (브리지가 다시 시작되었거나 끝난 지 오래되었습니다)');
  return current;
}

async function status() {
  const [python, node, java] = await Promise.all([checkPython(), checkNode(), checkJava()]);
  return { python, node, java, debugpy: DEBUGPY.version, jsDebug: JSDEBUG.version, javaDebug: J.JAVADEBUG.plugin, installing: Boolean(installing), session: current ? current.summary() : null };
}

// For the app's background notifications (/api/attention): small, polled often.
function attention() {
  if (!current || current.state === 'ended') return null;
  const top = current.stop && current.stop.frames[0];
  return {
    id: current.id, state: current.state, stops: current.stops, program: path.basename(current.cfg.program),
    text: current.stop ? current.stop.text : null, file: top ? top.file || (top.path && path.basename(top.path)) : null, line: top ? top.line : null,
  };
}

// Routes under /api/debug. The event stream is wired in server.js (it needs a ticket).
async function handle(method, parts, b) {
  if (parts.length === 2 && method === 'GET') return status();
  if (parts.length === 2 && method === 'POST') return startSession(b);
  if (parts[2] === 'install' && parts.length === 3 && method === 'POST') {
    if (!LANGS[b.lang]) throw new HttpError(400, 'lang must be python, node or java');
    return install(b.lang);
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
  if (method === 'POST' && parts[3] === 'eval' && parts.length === 4) {
    if (typeof b.expression !== 'string' || !b.expression.trim() || b.expression.length > EXPR_MAX) throw new HttpError(400, 'bad expression');
    const ctx = b.context === 'watch' ? 'watch' : 'repl';
    return s.evaluate(b.expression, b.frame == null ? null : Number(b.frame), ctx);
  }
  if (method === 'GET' && parts[3] === 'snapshot' && parts.length === 4) return s.snapshot();
  if (method === 'POST' && parts.length === 4 && ['continue', 'next', 'stepIn', 'stepOut', 'pause', 'stop'].includes(parts[3])) return s.command(parts[3]);
  throw new HttpError(404, 'not found');
}

function stopAll() { if (current) current.stopNow(); }

module.exports.DEBUGPY = DEBUGPY;
module.exports.JSDEBUG = JSDEBUG;
module.exports.attention = attention;
module.exports.checkJava = checkJava;
module.exports.checkNode = checkNode;
module.exports.checkPython = checkPython;
module.exports.getSession = getSession;
module.exports.handle = handle;
module.exports.mask = mask;
module.exports.stopAll = stopAll;
