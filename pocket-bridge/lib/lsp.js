// pocket-bridge: Language servers for the editor: completion, explanations and error marks.
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const {
  CONFIG, HttpError, ROOTS, inRoots, log, safePath
} = require('./core');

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

// Extra JDT LS bundles: the Java debugger's (debug.js sets this). A server started
// before they were there is restarted when debugging starts (javaServerFor).
let javaBundles = () => [];
function setJavaBundles(fn) { javaBundles = fn; }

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
        // A writable OSGi area of its own (the shared config_linux stays read-only): without it
        // every server writes into jdtls/configuration, and the debugger's bundles installed
        // there by one server break in another.
        '-jar', jdtlsLauncher(), '-configuration', data + '-config', '-data', data]];
    },
    // Gradle import would download Gradle itself on the phone; Maven projects work.
    init: (srv) => ({ ...(srv.bundles.length ? { bundles: srv.bundles } : {}), settings: { java: { import: { gradle: { enabled: false } }, maven: { downloadSources: false }, autobuild: { enabled: true } } } }),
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
    this.bundles = lang === 'java' ? javaBundles() : [];
    this.pins = 0; // a debug session uses this server: not stopped for idleness or for another one
    this.serviceReady = false; this.readyWaiters = new Set(); // JDT LS: project import finished
    this.startedAt = Date.now();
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
      initializationOptions: this.def.init ? this.def.init(this) : undefined,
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
    if (m.method === 'language/status' && m.params && m.params.type === 'ServiceReady') {
      this.serviceReady = true;
      for (const w of this.readyWaiters) w();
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
    for (const w of this.readyWaiters) w();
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

  // Files changed on disk (saved by the editor, edited by Claude, svn update) are not
  // seen by JDT LS on its own: tell it (workspace/didChangeWatchedFiles) before a build.
  // The first time every source file is named (unchanged ones cost nothing), then only
  // what changed since. JDT LS takes them in a while later (a job): returns the .java
  // files that really changed, so the caller can wait for their classes.
  async refreshFiles() {
    if (!this.root) return [];
    const now = new Map();
    const SKIP = /^(\.|node_modules$|target$|build$|bin$|out$)/;
    const walk = async (dir, depth) => {
      if (depth > 25 || now.size >= 20000) return;
      let ents = [];
      try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
      // One folder's files at once (a phone's storage is slow one by one).
      const files = ents.filter((e) => e.isFile() && (/\.java$/.test(e.name) || e.name === 'pom.xml')).slice(0, 20000 - now.size).map((e) => path.join(dir, e.name));
      for (let i = 0; i < files.length; i += 64) {
        const part = files.slice(i, i + 64);
        const st = await Promise.all(part.map((f) => fs.promises.stat(f).catch(() => null)));
        part.forEach((f, k) => { if (st[k]) now.set(f, st[k].mtimeMs); });
      }
      for (const e of ents) {
        if (now.size >= 20000) return;
        if (e.isDirectory() && !SKIP.test(e.name)) await walk(path.join(dir, e.name), depth + 1);
      }
    };
    await walk(this.root, 0);
    const before = this.fileStamps;
    const changes = []; const touched = [];
    const uri = (f) => require('url').pathToFileURL(f).href;
    for (const [f, t] of now) {
      if (before && before.has(f) && before.get(f) === t) continue;
      changes.push({ uri: uri(f), type: before && !before.has(f) ? 1 : 2 });
      if (/\.java$/.test(f) && (before || t > this.startedAt)) touched.push(f);
    }
    if (before) for (const f of before.keys()) if (!now.has(f)) changes.push({ uri: uri(f), type: 3 });
    this.fileStamps = now;
    if (changes.length) this.notify('workspace/didChangeWatchedFiles', { changes });
    return touched;
  }

  // JDT LS answers 'initialize' before it has imported the project; its commands
  // (main classes, class path) need the import done. true when it is.
  waitServiceReady(ms) {
    if (this.serviceReady || this.state === 'exited') return Promise.resolve(this.serviceReady);
    return new Promise((resolve) => {
      const done = () => { clearTimeout(t); this.readyWaiters.delete(done); resolve(this.serviceReady); };
      const t = setTimeout(done, ms);
      this.readyWaiters.add(done);
    });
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
  for (const s of [...lspServers.values()]) if (!s.pins && now - s.lastUsed > LSP_IDLE_MS) { log('lsp: idle, stopping', s.lang); s.stop(); }
}, 60000).unref();

// The server for a file (started if needed). null when that language has no server here.
async function lspFor(p, { start = true, force = false } = {}) {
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
    // A server a debug session uses is never stopped for another.
    const all = [...lspServers.values()];
    const victims = lang === 'java' ? all.filter((s) => s.lang === 'java') : [];
    const rest = all.filter((s) => !victims.includes(s) && !s.pins)
      .sort((x, y) => (x.lang === 'java') - (y.lang === 'java') || x.lastUsed - y.lastUsed);
    const room = LSP_MAX - all.filter((s) => s.pins && !victims.includes(s)).length;
    while (rest.length && rest.length >= room) victims.push(rest.shift()); // what stays leaves room for the new one
    // force: the user asked for this one (debugging), so a recently used one makes way.
    if (victims.some((s) => s.pins || (!force && s.lang === 'java' && now - s.lastUsed < LSP_BUSY_MS))) return { file, lang, srv: null, busy: true };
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
  if (name === 'stopall') { // 상태 점검: free memory (not a server being debugged with)
    const all = [...lspServers.values()].filter((s) => !s.pins);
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

// The Java server of a file's project, for the debugger: started if needed, restarted
// if it was started before the debugger's bundles were installed. Not yet ready.
async function javaServerFor(file) {
  if (!LSP_LANGS.java.installed()) throw new HttpError(409, 'Java 언어 서버가 없습니다. 개발 도구 관리에서 Java 코드 도우미(javals)를 먼저 설치하세요.', { missing: 'javals' });
  const root = await lspRootFor('java', file);
  if (!root) throw new HttpError(400, 'Java 프로젝트 폴더를 찾지 못했습니다 (홈 폴더 바로 아래 파일은 프로젝트 폴더에 넣으세요)');
  const key = 'java\0' + root;
  const want = javaBundles();
  let srv = lspServers.get(key);
  if (srv && want.some((b) => !srv.bundles.includes(b))) {
    if (srv.pins) throw new HttpError(409, '이 프로젝트의 Java 언어 서버를 다른 디버그 세션이 쓰고 있습니다');
    log('lsp: restarting for the debugger', root);
    const old = srv.proc;
    srv.stop();
    // The new one uses the same -data folder (workspace lock): wait for the old one to go.
    if (old && old.exitCode == null && old.signalCode == null) {
      await new Promise((resolve) => { old.once('exit', resolve); setTimeout(resolve, 6000).unref(); });
    }
  }
  const r = await lspFor(file, { force: true });
  if (r.busy) throw new HttpError(409, '다른 프로젝트를 디버깅하고 있습니다. 그 디버깅을 끝낸 뒤 시작하세요.');
  if (!r.srv) throw new HttpError(409, 'Java 언어 서버를 시작하지 못했습니다');
  return r.srv;
}

module.exports.LSP_DIR = LSP_DIR;
module.exports.findJava21 = findJava21;
module.exports.javaInstalled = () => LSP_LANGS.java.installed();
module.exports.handleLsp = handleLsp;
module.exports.javaServerFor = javaServerFor;
module.exports.setJavaBundles = setJavaBundles;
module.exports.lspServers = lspServers;
