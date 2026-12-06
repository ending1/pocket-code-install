// Pocket Code web UI: Start-up state, preferences and small helpers (load first).
// One of several classic scripts (ui/js/, order in index.html) sharing one global scope.
'use strict';
// Pocket Code web UI. Served by pocket-bridge from the same origin; works in the
// Android WebView (token comes from window.PocketNative) and in a phone browser
// (token pasted once, kept in localStorage).

const NATIVE = window.PocketNative || null;
const $ = (s, el = document) => el.querySelector(s);
// The tools screen exists only in the app (newer APKs); a browser or an older app hides the button.
if (NATIVE && NATIVE.openTools) {
  const b = $('#btn-tools');
  b.hidden = false; b.onclick = () => NATIVE.openTools();
}

const state = {
  token: null, info: null,
  sessionId: null, es: null, status: null,
  toolCards: new Map(), permCards: new Map(), subSteps: new Map(), todos: null, seenUuids: new Set(),
  filesPath: null,
  models: [], usage: null,
  cur: null, // settings of the open session: { model, resolvedModel, effort, permissionMode }
  sessionCwd: null, newCwd: null,
};

// Model / effort / permission mode for new sessions; also updated when changed in a session.
const prefs = (() => { try { return JSON.parse(load('pocketPrefs')) || {}; } catch { return {}; } })();
if (!prefs.mode) prefs.mode = load('pocketMode') || 'manual';
if (prefs.mode === 'bypassPermissions') prefs.mode = 'manual';
function savePrefs() { store('pocketPrefs', JSON.stringify(prefs)); }

// Keep the screen on while Claude works or waits for an approval, so a request is
// not missed with the screen off. The app sets the window flag; a browser uses the
// Screen Wake Lock API when it has one.
const nativeKeepOn = Boolean(NATIVE && NATIVE.keepScreenOn);
const keepOn = { supported: nativeKeepOn || Boolean(navigator.wakeLock), enabled: load('pocketKeepOn') !== '0', active: false, lock: null };
function updateKeepOn() {
  const want = keepOn.enabled && state.status === 'busy';
  if (want === keepOn.active) return;
  keepOn.active = want;
  if (nativeKeepOn) { NATIVE.keepScreenOn(want); return; }
  if (!navigator.wakeLock) return;
  if (want) {
    navigator.wakeLock.request('screen').then((l) => { if (keepOn.active) keepOn.lock = l; else l.release().catch(() => {}); })
      .catch(() => { keepOn.active = false; });
  } else if (keepOn.lock) { keepOn.lock.release().catch(() => {}); keepOn.lock = null; }
}
function renderKeepOn() {
  $('#btn-keepon').hidden = !keepOn.supported;
  $('#keepon-switch').classList.toggle('on', keepOn.enabled);
}

// ------------------------------------------------------------------ utils

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k instanceof Node ? k : String(k));
  return el;
}

function store(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* private mode */ } }
function load(k) { try { return localStorage.getItem(k); } catch { return null; } }

let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), 3500);
}

// In the app, re-check (at most every 5 s, and always after a network error) that
// the server on the port still proves it knows the token, before sending it again.
// Another app could take the port if the bridge dies while this page is open.
const VERIFY_EVERY_MS = 5000;
state.verifiedAt = Date.now(); // the app verified right before loading this page
function verified() {
  if (!NATIVE) return true;
  if (Date.now() - state.verifiedAt < VERIFY_EVERY_MS) return true;
  if (NATIVE.verify()) { state.verifiedAt = Date.now(); return true; }
  return false;
}

async function api(method, p, body, { raw = false } = {}) {
  if (!verified()) throw Object.assign(new Error('브리지를 확인할 수 없습니다 (중지되었거나 다른 프로그램이 포트를 사용 중)'), { status: 0 });
  const headers = { Authorization: 'Bearer ' + state.token };
  let payload;
  if (body instanceof Blob || body instanceof ArrayBuffer) payload = body;
  else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  let r;
  try { r = await fetch(p, { method, headers, body: payload }); }
  catch (e) { state.verifiedAt = 0; throw e; }
  if (raw) { if (!r.ok) throw Object.assign(new Error('HTTP ' + r.status), { status: r.status }); return r; }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || 'HTTP ' + r.status), { status: r.status, body: j });
  return j;
}
const q = (o) => Object.entries(o).map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');

function fmtSize(n) { return n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB'; }
const pad2 = (x) => String(x).padStart(2, '0');
function fmtTime(ms) { const d = new Date(ms); return `${d.getMonth() + 1}/${d.getDate()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`; }
function fmtClock(d) { const hr = d.getHours(); return `${hr < 12 ? '오전' : '오후'} ${hr % 12 || 12}:${pad2(d.getMinutes())}`; }
function fmtAgo(ms) {
  const m = Math.floor((Date.now() - ms) / 60000);
  if (m < 1) return '방금'; if (m < 60) return m + '분 전'; if (m < 1440) return Math.floor(m / 60) + '시간 전';
  return fmtTime(ms);
}
const baseName = (p) => (p || '').replace(/\/+$/, '').split('/').pop() || p;

// Very small markdown: fenced code, inline code, bold, headings. Everything is escaped
// because nodes are built with textContent.
const SQL_LANGS = /^(sql|plsql|pgsql|postgres|postgresql|mysql|mariadb|oracle|sqlite|tibero)$/;
function renderMarkdown(text) {
  const frag = document.createDocumentFragment();
  const parts = text.split(/```/);
  parts.forEach((part, i) => {
    if (i % 2 === 1) {
      const nl = part.indexOf('\n');
      const code = (nl >= 0 ? part.slice(nl + 1) : part).replace(/\n$/, '');
      const lang = nl >= 0 ? part.slice(0, nl).trim().toLowerCase() : '';
      const pre = h('pre', null, h('code', null, code));
      // SQL from Claude goes to the query editor, never straight to the database.
      if (SQL_LANGS.test(lang) && code.trim() && typeof sqlFromChat === 'function') {
        frag.append(h('div', { class: 'code-wrap' }, pre, h('div', { class: 'code-acts' }, h('button', { class: 'btn small', onclick: () => sqlFromChat(code) }, '쿼리 편집기로'))));
      } else frag.append(pre);
      return;
    }
    for (const para of part.split(/\n{2,}/)) {
      if (!para.trim()) continue;
      const p = h('p');
      const lines = para.replace(/^\n+|\n+$/g, '');
      lines.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/).forEach((tok) => {
        if (/^`[^`]+`$/.test(tok)) p.append(h('code', null, tok.slice(1, -1)));
        else if (/^\*\*[^*]+\*\*$/.test(tok)) p.append(h('b', null, tok.slice(2, -2)));
        else p.append(tok.replace(/^#{1,6} /gm, ''));
      });
      frag.append(p);
    }
  });
  return frag;
}
