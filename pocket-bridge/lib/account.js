// pocket-bridge: The Claude account: log in and out from the app.
'use strict';

const os = require('os');
const { spawn, execFile } = require('child_process');
const {
  CONFIG, HttpError, log
} = require('./core');
const Models = require('./models');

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
        : { loggedIn: null, error: err ? Models.redactText(err.message) : 'unreadable answer' };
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
  return hit ? Models.redactText(hit).slice(0, 300) : null;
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
          l.message = Models.redactText(lines.slice(-2).join(' ')).slice(0, 300);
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
    l.message = e.code === 'ENOENT' ? "'script' is missing: install util-linux (apt install bsdutils)" : Models.redactText(e.message);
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

module.exports.authStatus = authStatus;
module.exports.loginPublic = loginPublic;
module.exports.sendLoginCode = sendLoginCode;
module.exports.shq = shq;
module.exports.startLogin = startLogin;
module.exports.stopLogin = stopLogin;
