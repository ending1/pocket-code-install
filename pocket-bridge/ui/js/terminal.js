// Pocket Code web UI: Hooks the Android app calls, and the terminal.
// One of several classic scripts (ui/js/, order in index.html) sharing one global scope.
'use strict';

// ------------------------------------------------------------------ native hooks

// Called by the Android app after it uploaded shared files to the bridge.
window.pocketOnShared = function (payload) {
  if (payload.failed && payload.failed.length) toast('공유 실패: ' + payload.failed.join(', '));
  const parts = [];
  if (payload.text) parts.push(payload.text);
  for (const p of payload.paths || []) parts.push(p);
  if (parts.length) insertText(parts.join('\n') + (payload.paths?.length ? '\n위 파일을 확인해 주세요.' : ''));
};

// Called by the Android app on the back button. Return true when handled.
// ------------------------------------------------------------------ terminal
// Shells on the bridge (/api/term), shown with xterm.js (ui/term.js, loaded on first
// use). Each terminal keeps streaming while the view is hidden. Output comes as byte
// chunks with their offset, so a reconnect asks only for what it has not seen. Typing
// goes straight into xterm; the line below it is for Korean and other IME input,
// which xterm handles poorly on phone keyboards.

const TERM_FONTS = [11, 12, 13, 14, 16, 18];
const termState = { list: [], active: null, ctrl: false, fontSize: Number(load('pocketTermFont')) || 13, loading: null };

function termShown() { return !$('#term-view').classList.contains('hidden'); }
function termActive() { return termState.list.find((t) => t.id === termState.active) || null; }

function loadTerm() {
  if (window.PocketTerm) return Promise.resolve(window.PocketTerm);
  if (!termState.loading) {
    termState.loading = new Promise((resolve, reject) => {
      if (!$('link[href="/ui/xterm.css"]')) document.head.append(h('link', { rel: 'stylesheet', href: '/ui/xterm.css' }));
      const s = document.createElement('script'); s.src = '/ui/term.js';
      s.onload = () => (window.PocketTerm ? resolve(window.PocketTerm) : reject(new Error('no PocketTerm')));
      s.onerror = () => { s.remove(); reject(new Error('term.js')); };
      document.head.append(s);
    }).catch((e) => { termState.loading = null; throw e; });
  }
  return termState.loading;
}

async function openTermView(cwd) {
  if (termState.opening) return; // a double tap must not make two terminals
  termState.opening = true;
  try { await openTermViewInner(cwd); } finally { termState.opening = false; }
}
async function openTermViewInner(cwd) {
  $('#term-view').classList.remove('hidden');
  closeSheet();
  let T;
  try { T = await loadTerm(); } catch { toast('터미널 화면을 불러오지 못했습니다'); closeTermView(); return; }
  await syncTerms(T);
  if (cwd || !termState.list.some((t) => !t.gone)) await newTerm(cwd || currentCwd());
  else activateTerm(termActive() || termState.list[termState.list.length - 1]);
}

function closeTermView() {
  $('#term-view').classList.add('hidden');
  for (const t of termState.list) stopTermStream(t);
  const ae = document.activeElement; if (ae && $('#term-view').contains(ae)) ae.blur();
}

// Match the local tabs with the bridge's list: attach to terminals made elsewhere (or
// before a page reload); mark the ones the bridge no longer has (it restarted).
async function syncTerms(T) {
  let r;
  try { r = await api('GET', '/api/term'); } catch (e) { toast('터미널 목록: ' + e.message); return; }
  const known = new Set(r.terminals.map((x) => x.id));
  for (const t of termState.list) if (!known.has(t.id) && !t.gone) markTermGone(t, TERM_GONE);
  for (const x of r.terminals) if (!termState.list.some((t) => t.id === x.id)) attachTerm(T, x);
  // A hidden terminal has no stream: its tab learns of the exit here (the screen line when shown).
  for (const x of r.terminals) { const t = termState.list.find((y) => y.id === x.id); if (t && x.exited) t.pendingExit = true; }
  renderTermTabs();
}

function makeXterm(T) {
  const pane = h('div', { class: 'term-pane' });
  $('#term-host').append(pane);
  const term = new T.Terminal({
    fontFamily: 'ui-monospace, "JetBrains Mono", "D2Coding", "Noto Sans Mono CJK KR", monospace',
    fontSize: termState.fontSize, cursorBlink: true, scrollback: 5000, allowProposedApi: false,
    theme: { background: '#1a1918', foreground: '#ecebe6', cursor: '#34d399', selectionBackground: '#34d39955' },
  });
  const fit = new T.FitAddon();
  term.loadAddon(fit);
  term.open(pane);
  return { pane, term, fit };
}

function attachTerm(T, info) {
  const { pane, term, fit } = makeXterm(T);
  const t = { id: info.id, no: info.no, cwd: info.cwd, exited: info.exited, gone: false, pane, term, fit,
    received: 0, es: null, queue: '', sending: false, cols: info.cols, rows: info.rows, resizeTimer: null };
  term.onData((d) => termSend(t, d));
  termState.list.push(t);
  pane.hidden = true;
  return t;
}

async function newTerm(cwd) {
  let T;
  try { T = await loadTerm(); } catch { toast('터미널 화면을 불러오지 못했습니다'); return; }
  // Size the shell to the screen from the start: measure with a throwaway xterm.
  const probe = makeXterm(T);
  const dims = probe.fit.proposeDimensions() || { cols: 80, rows: 24 };
  probe.term.dispose(); probe.pane.remove();
  const cols = Math.min(Math.max(dims.cols || 80, 20), 500); const rows = Math.min(Math.max(dims.rows || 24, 5), 300);
  let info;
  try { info = await api('POST', '/api/term', { cwd, cols, rows }); }
  catch (e) { toast(e.status === 429 ? '터미널은 4개까지 열 수 있습니다. 하나를 닫아 주세요' : '터미널을 열지 못했습니다: ' + e.message); renderTermTabs(); return; }
  const t = attachTerm(T, info);
  activateTerm(t);
}

function activateTerm(t) {
  if (!t) { renderTermTabs(); return; }
  termState.active = t.id;
  for (const x of termState.list) { x.pane.hidden = x !== t; if (x !== t) stopTermStream(x); }
  openTermStream(t);
  renderTermTabs();
  requestAnimationFrame(() => { fitTerm(t); if (!isTouch()) t.term.focus(); });
}

const isTouch = () => window.matchMedia('(pointer: coarse)').matches;

function fitTerm(t) {
  if (!t || t.pane.hidden || !termShown()) return;
  try { t.fit.fit(); } catch { return; }
  const { cols, rows } = t.term;
  if (t.gone || t.exited || (cols === t.cols && rows === t.rows)) return;
  t.cols = cols; t.rows = rows;
  clearTimeout(t.resizeTimer);
  t.resizeTimer = setTimeout(() => api('POST', `/api/term/${t.id}/resize`, { cols, rows }).catch(() => {
    t.cols = 0; t.resizeTimer = setTimeout(() => fitTerm(t), 2000); // not applied: send it again
  }), 150);
}

// Only the terminal on screen streams: the page has few connections to the bridge
// (HTTP/1.1, 6 per host) and keystrokes need one. The others catch up from their
// byte offset when shown again.
const TERM_GONE = '브리지에 이 터미널이 없습니다 (브리지가 재시작되었거나 다른 화면에서 닫았습니다)';
const termWanted = (t) => !t.gone && termState.list.includes(t) && termShown() && termState.active === t.id;
function stopTermStream(t) {
  clearTimeout(t.retry);
  if (t.es) { t.es.close(); t.es = null; }
}
async function openTermStream(t) {
  if (!termWanted(t) || t.es || t.connecting) return;
  t.connecting = true;
  let ticket;
  try { ticket = (await api('POST', `/api/term/${t.id}/ticket`)).ticket; }
  catch (e) {
    t.connecting = false;
    if (e.status === 404) { markTermGone(t, TERM_GONE); return; }
    t.retry = setTimeout(() => openTermStream(t), 3000);
    return;
  }
  t.connecting = false;
  if (!termWanted(t) || t.es) return;
  const es = new EventSource(`/api/term/${t.id}/stream?${q({ since: t.received, ticket })}`);
  es.onmessage = (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.reset) { t.term.reset(); t.received = m.o; return; }
    if (m.d != null) {
      let bytes = Uint8Array.from(atob(m.d), (c) => c.charCodeAt(0));
      const end = m.o + bytes.length;
      if (end <= t.received) return;
      if (m.o < t.received) bytes = bytes.subarray(t.received - m.o);
      t.term.write(bytes);
      t.received = end;
      return;
    }
    if ('exit' in m) {
      if (!t.exited) t.term.write(`\r\n\x1b[2m[종료됨${m.exit != null ? ' · 코드 ' + m.exit : ''}]\x1b[0m\r\n`);
      t.exited = true; es.close(); t.es = null; renderTermTabs();
    }
  };
  es.onerror = () => {
    es.close();
    if (t.es !== es) return;
    t.es = null; state.verifiedAt = 0;
    if (!t.exited) t.retry = setTimeout(() => openTermStream(t), 2000);
  };
  t.es = es;
}

function markTermGone(t, why) {
  t.gone = true; t.exited = true;
  if (t.es) { t.es.close(); t.es = null; }
  clearTimeout(t.retry);
  t.term.write(`\r\n\x1b[2m[${why}]\x1b[0m\r\n`);
  renderTermTabs();
}

// Keystrokes go out in order: one request at a time, with what piled up meanwhile.
function termSend(t, data) {
  if (!t || t.gone || t.exited) return;
  if (termState.ctrl && data.length === 1) { data = ctrlChar(data); setTermCtrl(false); }
  t.queue += data;
  if (!t.sending) termFlush(t);
}
async function termFlush(t) {
  t.sending = true;
  while (t.queue) {
    let n = Math.min(t.queue.length, 16000);
    if (n < t.queue.length && /[\uD800-\uDBFF]/.test(t.queue[n - 1])) n--; // keep a surrogate pair together
    const data = t.queue.slice(0, n); t.queue = t.queue.slice(n);
    try { await api('POST', `/api/term/${t.id}/input`, { data }); }
    catch (e) { if (e.status === 404 || e.status === 409) { t.queue = ''; if (e.status === 404) markTermGone(t, '터미널이 닫혔습니다'); } else toast('입력 전송 실패: ' + e.message); break; }
  }
  t.sending = false;
}

function ctrlChar(ch) {
  const c = ch.toUpperCase().charCodeAt(0);
  if (c >= 64 && c <= 95) return String.fromCharCode(c - 64); // @ A-Z [ \ ] ^ _
  if (ch === '?') return '\x7f';
  return ch;
}
function setTermCtrl(on) { termState.ctrl = on; const b = $('#term-keys [data-k="ctrl"]'); if (b) b.classList.toggle('on', on); }

function renderTermTabs() {
  const bar = $('#term-tabs');
  bar.replaceChildren(...termState.list.map((t) => h('div', {
    class: 'tab' + (t.id === termState.active ? ' on' : '') + (t.exited || t.pendingExit ? ' exited' : ''), role: 'tab',
    title: t.cwd, onclick: () => activateTerm(t),
  }, h('span', { class: 'tab-name' }, `${t.no} ${baseName(t.cwd) || '/'}`),
  h('button', { class: 'tab-x', title: '터미널 닫기', onclick: (e) => { e.stopPropagation(); closeTerm(t); } }, '✕'))));
  const on = bar.querySelector('.tab.on'); if (on) on.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (!termState.list.length) $('#term-host').replaceChildren(h('div', { class: 'term-msg' }, '＋ 를 눌러 터미널을 여세요.'));
  else { const m = $('#term-host .term-msg'); if (m) m.remove(); }
}

async function closeTerm(t) {
  if (!t.exited && !confirm(`터미널 ${t.no}을(를) 닫을까요? 그 안에서 실행 중인 명령도 끝납니다.`)) return;
  if (!t.gone) { try { await api('DELETE', `/api/term/${t.id}`); } catch (e) { if (e.status !== 404) { toast(e.message); return; } } }
  if (t.es) t.es.close();
  clearTimeout(t.retry);
  t.term.dispose(); t.pane.remove();
  const i = termState.list.indexOf(t);
  termState.list.splice(i, 1);
  if (termState.active === t.id) activateTerm(termState.list[Math.min(i, termState.list.length - 1)] || null);
  else renderTermTabs();
}

// Extra keys a phone keyboard lacks. pointerdown is cancelled so the keyboard stays open.
const TERM_KEYS = [
  ['Esc', '\x1b'], ['Tab', '\t'], ['Ctrl', 'ctrl'], ['^C', '\x03'],
  ['↑', 'up'], ['↓', 'down'], ['←', 'left'], ['→', 'right'],
  ['Home', 'home'], ['End', 'end'], ['PgUp', '\x1b[5~'], ['PgDn', '\x1b[6~'],
  ['^D', '\x04'], ['^Z', '\x1a'], ['^L', '\x0c'], ['^R', '\x12'],
  ['|', '|'], ['~', '~'], ['/', '/'], ['-', '-'], ['복사', 'copy'],
];
function termKey(k) {
  const t = termActive();
  if (k === 'ctrl') { setTermCtrl(!termState.ctrl); return; }
  if (k === 'copy') { termCopy(t); return; }
  if (!t) return;
  const app = t.term.modes && t.term.modes.applicationCursorKeysMode;
  const arrows = { up: 'A', down: 'B', right: 'C', left: 'D', home: 'H', end: 'F' };
  if (arrows[k]) { termSend(t, (app ? '\x1bO' : '\x1b[') + arrows[k]); return; }
  termSend(t, k);
}
function termCopy(t) {
  if (!t) return;
  let text = t.term.getSelection();
  if (!text) { // nothing selected (hard on a touch screen): the lines on screen
    const b = t.term.buffer.active; const lines = [];
    for (let i = b.viewportY; i < b.viewportY + t.term.rows; i++) { const l = b.getLine(i); if (l) lines.push(l.translateToString(true)); }
    text = lines.join('\n').replace(/\n+$/, '');
  }
  if (!text) { toast('복사할 글자가 없습니다'); return; }
  (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject(new Error('no clipboard')))
    .then(() => toast(t.term.hasSelection() ? '선택한 글자를 복사했습니다' : '화면의 글자를 복사했습니다'))
    .catch(() => toast('복사하지 못했습니다'));
}
$('#term-keys').append(...TERM_KEYS.map(([label, k]) => h('button', {
  'data-k': k, onpointerdown: (e) => e.preventDefault(), onclick: () => termKey(k),
}, label)));

function termSendLine() {
  const i = $('#term-input'); const t = termActive();
  if (!t) return;
  if (termState.ctrl && i.value.length === 1) termSend(t, i.value); // Ctrl + one key typed in the line
  else { setTermCtrl(false); termSend(t, i.value + '\r'); }
  i.value = '';
}
$('#term-input').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
  e.preventDefault(); termSendLine();
});
$('#btn-term-send').addEventListener('pointerdown', (e) => e.preventDefault());
$('#btn-term-send').onclick = termSendLine;
$('#btn-term').onclick = () => { closeOverlays(); openTermView(); };
$('#btn-here-term').onclick = () => { if (!closeViewer()) return; const p = state.filesPath; closeOverlays(); openTermView(p); };
$('#btn-term-close').onclick = closeTermView;
$('#btn-term-new').onclick = () => newTerm((termActive() && termActive().cwd) || currentCwd());
$('#btn-term-font').onclick = () => {
  const i = TERM_FONTS.indexOf(termState.fontSize);
  termState.fontSize = TERM_FONTS[(i + 1) % TERM_FONTS.length];
  store('pocketTermFont', String(termState.fontSize));
  for (const t of termState.list) t.term.options.fontSize = termState.fontSize;
  fitTerm(termActive());
  toast('글자 크기 ' + termState.fontSize);
};
new ResizeObserver(() => fitTerm(termActive())).observe($('#term-host'));

window.pocketBack = function () {
  if (sheetKind) { closeSheet(); return true; }
  if (termShown()) { closeTermView(); return true; }
  if (sqlShown()) { closeDbView(); return true; }
  if (viewerShown()) { const t = activeTab(); if (t && t.showingDiff) toggleDiff(t); else closeViewer(); return true; }
  if (!isWide() && document.body.classList.contains('files-open')) { openFiles(false); return true; }
  if (!isWide() && document.body.classList.contains('drawer-open')) { openDrawer(false); return true; }
  return false;
};
