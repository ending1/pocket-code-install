// Pocket Code web UI: File viewer and editor tabs, language servers, code navigation, find and replace.
// One of several classic scripts (ui/js/, order in index.html) sharing one global scope.
'use strict';

// ------------------------------------------------------------------ file viewer and editor (tabs)
// Every opened file is a tab. Text files open in CodeMirror (ui/cm.js, loaded on first use),
// read-only until 편집. Tabs stay when the viewer is hidden; only closing a tab drops it.
// Saving sends the content hash it was based on; if the file changed meanwhile (Claude
// edited it), the bridge answers 409 with the file as it is now and the tab shows the
// difference. Open tabs are re-checked when shown and after Claude's Edit/Write on them.

const MAX_TABS = 12;
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write']);
state.tabs = []; state.activeTab = null;
let tabSeq = 0;

let cmLoading = null;
function loadCM() {
  if (window.PocketCM) return Promise.resolve(window.PocketCM);
  if (!cmLoading) {
    cmLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script'); s.src = '/ui/cm.js';
      s.onload = () => (window.PocketCM ? resolve(window.PocketCM) : reject(new Error('no PocketCM')));
      s.onerror = () => { s.remove(); reject(new Error('cm.js')); };
      document.head.append(s);
    }).catch((e) => { cmLoading = null; throw e; });
  }
  return cmLoading;
}

// Plain textarea stand-in with the editor's interface, used if cm.js cannot load.
function plainEditor({ parent, doc, readOnly, onChange }) {
  const ta = h('textarea', { class: 'plain-ed', spellcheck: 'false', autocapitalize: 'off' });
  ta.value = doc; ta.readOnly = readOnly; ta.addEventListener('input', () => onChange && onChange());
  parent.append(ta);
  return {
    getText: () => ta.value, setText(t) { ta.value = t; },
    setReadOnly(b) { ta.readOnly = b; if (!b) ta.focus(); }, setWrap(b) { ta.style.whiteSpace = b ? 'pre-wrap' : 'pre'; },
    toggleSearch() { toast('이 화면에서는 찾기를 쓸 수 없습니다'); }, gotoLine() {},
    undo() { document.execCommand('undo'); }, redo() { document.execCommand('redo'); },
    canUndo: () => true, canRedo: () => true, scrollPos: () => null, restorePos() {}, destroy() { ta.remove(); },
  };
}

const wrapPref = () => load('pocketEditorWrap') === '1';
const completePref = () => load('pocketEditorComplete') !== '0';

// ---- language servers (the bridge runs them): completion, explanations, error marks.
// They start only when a file is edited (or ⓘ is tapped): Java's takes memory and time.
const lspPref = () => load('pocketEditorLsp') !== '0';
const LSP_FILE_RE = /\.(pyi?|m?[jt]sx?|c[jt]s|java)$/i;
const lspLangOf = (p) => (/\.java$/i.test(p) ? 'java' : /\.pyi?$/i.test(p) ? 'python' : 'typescript');
const lspMissing = new Set(); // languages this bridge has no server for (until the page reloads)
const lspUsable = (t) => Boolean(t && t.path && t.ed && t.ed.relint && LSP_FILE_RE.test(t.path) && lspPref() && !t.legacy && !lspMissing.has(lspLangOf(t.path)));

function lspNote(t, r) {
  if (!r || r.available === false) return;
  if (r.state === 'busy') {
    if (t.lspBusyNote) return;
    t.lspBusyNote = true;
    setNote(t, { kind: 'info', lsp: true, text: `${r.name} 언어 서버가 다른 프로젝트에서 사용 중입니다 (메모리 때문에 하나씩). 그 파일을 1~2분 쓰지 않으면 이 프로젝트로 넘어옵니다. 그동안은 단어 자동 완성만 됩니다.` });
    return;
  }
  if (r.state === 'starting') {
    if (t.lspStartNote) return;
    t.lspStartNote = true;
    setNote(t, { kind: 'info', lsp: true, text: `${r.name} 언어 서버를 시작하는 중입니다${r.lang === 'java' ? ' (휴대폰에서는 처음에 1~3분 걸릴 수 있습니다)' : ''}. 그동안은 단어 자동 완성만 됩니다.` });
  } else if (r.state === 'ready') { t.lspBusyNote = false; if (t.note && t.note.lsp) setNote(t, null); }
}
function lspFail(t, e) {
  if (e.status !== 503 || t.lspFailShown) return; // a server that stopped (a slow answer is just skipped)
  t.lspFailShown = true;
  setNote(t, { kind: 'warn', lsp: true, text: e.message + ' — 단어 자동 완성으로 계속합니다.' });
}
function relintLater(t, ms) {
  if (t.relintTimer) return;
  t.relintTimer = setTimeout(() => { t.relintTimer = null; if (t.ed && t.lspOn && state.tabs.includes(t)) t.ed.relint(); }, ms);
}

function makeLsp(t) {
  const post = async (name, extra) => {
    if (!t.ed) return null;
    const r = await api('POST', '/api/lsp/' + name, { path: t.path, text: t.ed.getText(), ...extra });
    if (r.available === false) { lspMissing.add(lspLangOf(t.path)); renderBar(); return null; }
    lspNote(t, r);
    return r;
  };
  const guard = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { lspFail(t, e); throw e; } };
  return {
    active: () => Boolean(t.lspOn && lspUsable(t)),
    complete: guard(async (p) => { const r = await post('complete', p); if (!r) return null; return r.state === 'ready' ? r : { items: [], starting: true }; }),
    resolve: async (token, index) => { const r = await post('resolve', { token, index }).catch(() => null); return r && !r.gone ? r : null; },
    hover: guard(async (p) => { const r = await post('hover', p); return r && r.state === 'ready' ? (r.text || '') : null; }),
    diagnostics: guard(async () => {
      const r = await post('diagnostics', {});
      if (!r) return null;
      if (r.state !== 'ready') { relintLater(t, r.state === 'busy' ? 30000 : 3000); return null; }
      if (r.pending) relintLater(t, 4000); // the server is still checking (Java builds the project first)
      return r.items;
    }),
  };
}

// Turns the language server on for a tab (it starts on the bridge if needed).
function lspStart(t) {
  if (!lspUsable(t)) return false;
  if (t.lspOn) return true;
  t.lspOn = true;
  api('POST', '/api/lsp/sync', { path: t.path, text: t.ed.getText() }).then((r) => {
    if (r.available === false) { lspMissing.add(lspLangOf(t.path)); renderBar(); return; }
    lspNote(t, r);
    t.ed.relint();
  }).catch((e) => lspFail(t, e));
  return true;
}

function lspStop(t) {
  clearTimeout(t.relintTimer); t.relintTimer = null;
  if (t.lspOn && t.path) api('POST', '/api/lsp/close', { path: t.path }).catch(() => {});
  t.lspOn = false;
}

let lspInfoState = null;
async function lspInfo(t, anchor) {
  if (t.showingDiff) toggleDiff(t);
  lspStart(t);
  const pos = t.ed.lspCursor();
  const s = { word: t.ed.wordAt ? t.ed.wordAt() : '', diags: t.ed.diagnosticsHere(), loading: true, text: '', note: '' };
  lspInfoState = s;
  openSheet('lspinfo', anchor);
  try {
    const r = await api('POST', '/api/lsp/hover', { path: t.path, text: t.ed.getText(), ...pos, wait: 8000 });
    if (r.available === false) { lspMissing.add(lspLangOf(t.path)); renderBar(); s.note = '이 언어의 언어 서버가 설치되어 있지 않습니다.'; }
    else if (r.state === 'busy') { lspNote(t, r); s.note = `${r.name} 언어 서버가 다른 프로젝트에서 사용 중입니다.`; }
    else if (r.state !== 'ready') { lspNote(t, r); s.note = `${r.name} 언어 서버를 시작하는 중입니다. 잠시 후 다시 눌러 주세요.`; }
    else { lspNote(t, r); s.text = r.text || ''; }
  } catch (e) { s.note = '설명을 가져오지 못했습니다: ' + e.message; }
  s.loading = false;
  if (sheetKind === 'lspinfo' && lspInfoState === s) renderSheet();
}

function lspInfoSheet() {
  const s = lspInfoState || {};
  const out = [h('div', { class: 'sheet-title' }, '설명', s.word ? h('span', { class: 'muted' }, `‘${s.word}’`) : null)];
  const label = { error: '오류', warning: '경고' };
  for (const d of s.diags || []) out.push(h('div', { class: 'lsp-diag ' + d.severity }, (label[d.severity] || '알림') + ': ' + d.message));
  if (s.loading) out.push(h('div', { class: 'sheet-note' }, '불러오는 중…'));
  else if (s.text && window.PocketCM && window.PocketCM.docNode) { const n = window.PocketCM.docNode(s.text); n.className = 'lsp-doc'; out.push(n); }
  else if (s.note) out.push(h('div', { class: 'sheet-note' }, s.note));
  else if (!(s.diags || []).length) out.push(h('div', { class: 'sheet-note' }, '커서 위치에 설명할 것이 없습니다. 이름 위에 커서를 두고 눌러 보세요.'));
  return out;
}

let lspStatus = null; // GET /api/lsp/status, fetched when the editor menu opens
function lspStatusText() {
  if (!lspStatus) return '자동 완성·설명·오류 표시';
  if (lspStatus.error) return '이 브리지에는 없습니다 (업데이트 필요)';
  const on = lspStatus.languages.filter((l) => l.installed).map((l) => l.name);
  const off = lspStatus.languages.filter((l) => !l.installed).map((l) => l.name);
  return (on.length ? on.join(' · ') : '설치된 언어 서버 없음') + (off.length ? ` · 없음: ${off.join(', ')} (왼쪽 메뉴 > 개발 도구 관리에서 설치)` : '');
}
const FILE_KINDS = new Set(['loading', 'text', 'doc', 'media', 'other', 'error']); // tabs that show one file
const tabFor = (p) => state.tabs.find((t) => FILE_KINDS.has(t.kind) && (t.path === p || t.asked === p));
const activeTab = () => state.tabs.find((t) => t.id === state.activeTab) || null;
const viewerShown = () => !$('#viewer').classList.contains('hidden');

function showViewer() { $('#viewer').classList.remove('hidden'); renderTabs(); }

function closeViewer() { // hides the viewer; tabs and unsaved edits stay
  pauseMedia(activeTab());
  $('#viewer').classList.add('hidden');
  renderTabsButton();
  return true;
}

function pauseMedia(tab) { if (tab && tab.el) for (const m of tab.el.querySelectorAll('video, audio')) m.pause(); }

function renderTabsButton() {
  const b = $('#btn-tabs');
  b.classList.toggle('hidden', !state.tabs.length);
  const dirty = state.tabs.filter((t) => t.dirty).length;
  b.textContent = `열린 파일 ${state.tabs.length}` + (dirty ? ` · 저장 안 됨 ${dirty}` : '');
}

function renderTabs() {
  const bar = $('#tab-bar');
  bar.replaceChildren(...state.tabs.map((t) => {
    const b = h('div', { class: 'tab' + (t.id === state.activeTab ? ' on' : '') + (t.dirty ? ' dirty' : ''), role: 'tab', title: t.path },
      h('span', { class: 'tab-name' }, t.label),
      h('button', { class: 'tab-x', title: '탭 닫기', onclick: (e) => { e.stopPropagation(); closeTab(t); } }, t.dirty ? '●' : '×'));
    b.addEventListener('click', () => activateTab(t));
    return b;
  }));
  const on = bar.querySelector('.tab.on'); if (on) on.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  renderTabsButton();
  renderBar();
}

// Toolbar and note line for the active tab.
function renderBar() {
  const t = activeTab();
  const fileTab = t && FILE_KINDS.has(t.kind);
  $('#viewer-title').textContent = t ? '‎' + (fileTab ? t.path : t.title) : ''; // LRM: the leading / stays in front under rtl
  $('#btn-attach').classList.toggle('hidden', !fileTab);
  $('#btn-open').classList.toggle('hidden', !fileTab);
  $('#btn-open').textContent = NATIVE ? '앱으로 열기' : '내려받기';
  const text = t && t.kind === 'text' && t.ed;
  $('#ed-bar').classList.toggle('hidden', !text);
  if (text) {
    $('#btn-edit').textContent = t.editing ? '보기' : '편집';
    $('#btn-save').disabled = !t.dirty;
    for (const id of ['#btn-undo', '#btn-redo']) $(id).classList.toggle('hidden', !t.editing);
    $('#btn-undo').disabled = !t.ed.canUndo(); $('#btn-redo').disabled = !t.ed.canRedo();
    $('#btn-diff').disabled = !(t.dirty || t.prev != null || t.showingDiff);
    $('#btn-info').classList.toggle('hidden', !lspUsable(t));
    $('#btn-diff').textContent = t.showingDiff ? '비교 닫기' : '비교';
    $('#btn-diff').classList.toggle('primary', Boolean(t.showingDiff));
  }
  $('#btn-sqlrun').classList.toggle('hidden', !(text && /\.sql$/i.test(t.path)));
  const note = $('#ed-note');
  if (t && t.note) {
    note.className = 'ed-note ' + (t.note.kind || '');
    note.replaceChildren(h('span', null, t.note.text), ...(t.note.actions || []).map(([label, fn, primary]) =>
      h('button', { class: 'btn small' + (primary ? ' primary' : ''), onclick: fn }, label)));
  } else { note.className = 'hidden'; note.replaceChildren(); }
}

function setNote(t, note) { t.note = note; if (t.id === state.activeTab) renderBar(); }

function activateTab(t) {
  const prev = activeTab();
  if (prev && prev !== t) { pauseMedia(prev); prev.el.classList.add('hidden'); }
  state.activeTab = t.id;
  t.el.classList.remove('hidden');
  t.usedAt = Date.now();
  renderTabs();
  if (t.kind === 'text' || t.kind === 'doc') checkTab(t);
}

function newTab(p, kind, label) {
  // Make room: drop the least recently used tab that has nothing unsaved.
  if (state.tabs.length >= MAX_TABS) {
    const victim = state.tabs.filter((x) => !x.dirty && !(x.undo && x.undo.length) && !x.applying && x.id !== state.activeTab).sort((a, b) => a.usedAt - b.usedAt)[0];
    if (victim) closeTab(victim, true);
  }
  const t = { id: ++tabSeq, path: p, asked: p, kind, label: label || baseName(p), el: h('div', { class: 'tab-pane hidden' }),
    ed: null, diff: null, content: null, hash: null, mtime: 0, dirty: false, editing: false, wrap: wrapPref(),
    prev: null, disk: null, note: null, showingDiff: false, usedAt: Date.now(), seq: 0, blobUrl: null };
  state.tabs.push(t);
  $('#viewer-body').append(t.el);
  return t;
}

function closeTab(t, quiet) {
  if (!quiet && t.dirty && !confirm(`${t.label}: 저장하지 않은 편집을 버릴까요?`)) return false;
  t.seq++; // an answer still on the way is dropped
  lspStop(t);
  pauseMedia(t);
  if (t.ed) t.ed.destroy(); if (t.diff) t.diff.destroy();
  if (t.blobUrl) URL.revokeObjectURL(t.blobUrl);
  t.el.remove();
  const i = state.tabs.indexOf(t); state.tabs.splice(i, 1);
  if (state.activeTab === t.id) {
    state.activeTab = null;
    const next = state.tabs[i] || state.tabs[i - 1];
    if (next) activateTab(next); else closeViewer();
  }
  renderTabs();
  return true;
}

// line/col: put the cursor there once the text is shown (search hits, definitions).
async function openFile(p, size, line, col) {
  const existing = tabFor(p);
  if (existing) {
    showViewer(); activateTab(existing);
    if (line) { if (existing.ed) { if (existing.showingDiff) toggleDiff(existing); existing.ed.jumpTo(line, col); } else existing.goto = [line, col]; }
    return;
  }
  const t = newTab(p, 'loading');
  if (line) t.goto = [line, col];
  t.el.append(h('div', { class: 'note' }, '불러오는 중…'));
  showViewer(); activateTab(t);
  await loadTab(t, size);
}

async function loadTab(t, size) {
  const my = ++t.seq; const stale = () => my !== t.seq;
  const p = t.path;
  const show = (...nodes) => { t.el.replaceChildren(...nodes); };
  const sizeText = size != null ? ` (${fmtSize(size)})` : '';
  try {
    // An add-on module that knows this file (formats that do not ship with the bridge).
    if (state.info && state.info.ext && !t.skipExt && !extOutputs.has(p)) {
      const d = await api('POST', '/api/ext/detect', { path: p }).catch(() => null);
      if (stale()) return;
      if (d && d.match) { t.kind = 'other'; show(extNote(d.match, p, () => { t.skipExt = true; loadTab(t, size); })); return; }
    }
    if (DOC_TEXT.test(p)) { await showDocText(t, p, sizeText, show, stale); return; }
    if (OTHER_APP.test(p)) { t.kind = 'other'; show(otherAppNote('여기서는 볼 수 없는 형식입니다' + sizeText, p)); return; }
    const media = IMG.test(p) ? 'img' : VIDEO.test(p) ? 'video' : AUDIO.test(p) ? 'audio' : null;
    if (media) {
      t.kind = 'media';
      const big = () => show(otherAppNote('파일이 커서 휴대폰 앱으로 여는 것이 좋습니다' + sizeText, p));
      if (size > MAX_MEDIA_BYTES) { big(); return; }
      const blob = await fetchRaw(p, MAX_MEDIA_BYTES); // size may be unknown (search results, reopen)
      if (stale()) return;
      if (!blob) { big(); return; }
      const typed = /\.svg$/i.test(p) ? new Blob([blob], { type: 'image/svg+xml' }) : blob; // the bridge sends svg as a plain download
      t.blobUrl = URL.createObjectURL(typed);
      const el = media === 'img' ? h('img', { src: t.blobUrl, alt: p }) : h(media, { src: t.blobUrl, controls: true, playsinline: true, preload: 'metadata' });
      el.addEventListener('error', () => { if (!stale()) show(otherAppNote('이 형식은 여기서 재생/표시하지 못했습니다', p)); });
      show(el);
      return;
    }
    const f = await api('GET', '/api/fs/read?' + q({ path: p }));
    if (stale()) return;
    if (f.binary) { t.kind = 'other'; show(otherAppNote(`바이너리 파일 (${fmtSize(f.size)})`, p)); return; }
    let CM = null;
    try { CM = await loadCM(); } catch { toast('편집기를 불러오지 못해 간단한 화면으로 엽니다'); }
    if (stale()) return;
    // Not UTF-8 (old Korean projects: EUC-KR): show it right, but read only; saving would break it.
    let text = f.content; t.legacy = null;
    if (f.utf8 === false) {
      try { const b = await fetchRaw(p, 4 * 1024 * 1024); if (b) { text = new TextDecoder('euc-kr').decode(await b.arrayBuffer()); t.legacy = 'EUC-KR'; } } catch { /* keep the lossy text */ }
      if (!t.legacy) t.legacy = 'UTF-8 아님';
      if (stale()) return;
    }
    t.kind = 'text'; t.path = f.path; t.content = text; t.hash = f.hash; t.mtime = f.mtime;
    const host = h('div', { class: 'ed-host' });
    show(host);
    const make = CM ? CM.createEditor : plainEditor;
    t.ed = make({ parent: host, doc: text, path: f.path, readOnly: true, wrap: t.wrap, complete: completePref(), onChange: () => onEdited(t),
      lsp: CM && LSP_FILE_RE.test(f.path) ? makeLsp(t) : null, ...(CM ? debugEditorOpts(t, f.path) : {}) });
    debugTabReady(t);
    if (t.goto && t.ed.jumpTo) { const [ln, col] = t.goto; requestAnimationFrame(() => t.ed.jumpTo(ln, col)); }
    t.goto = null;
    if (t.legacy) setNote(t, { kind: 'info', text: `${t.legacy} 파일입니다. 저장하면 글자가 깨질 수 있어 여기서는 읽기만 됩니다.` });
    if (t.id === state.activeTab) renderTabs();
  } catch (e) {
    if (stale()) return;
    t.kind = 'error';
    show(e.status === 413 ? otherAppNote('파일이 너무 커서 여기서는 표시할 수 없습니다 (2MB 초과)' + sizeText, p)
      : h('div', { class: 'note' }, '읽기 실패: ' + e.message));
    renderBar();
  }
}

// Hangul documents: the bridge pulls out the text; shown read only (search works), the phone's app for the real look.
async function showDocText(t, p, sizeText, show, stale, reloaded = false) {
  if (t.ed) { t.ed.destroy(); t.ed = null; }
  let d;
  try { d = await api('GET', '/api/fs/doctext?' + q({ path: p })); } catch (e) {
    if (stale()) return;
    t.kind = 'other'; setNote(t, null);
    show(otherAppNote(`${e.message}${sizeText}`, p));
    return;
  }
  if (stale()) return;
  let CM = null;
  try { CM = await loadCM(); } catch { /* the plain view */ }
  if (stale()) return;
  t.kind = 'doc'; t.path = d.path; t.mtime = d.mtime || 0; t.size = d.size;
  const host = h('div', { class: 'ed-host' });
  show(host);
  const text = d.text || '(글자가 없는 문서입니다)';
  t.ed = (CM ? CM.createEditor : plainEditor)({ parent: host, doc: text, path: 'document.txt', readOnly: true, wrap: true, complete: false });
  const actions = [];
  if (t.ed.toggleSearch) actions.push(['찾기', () => t.ed.toggleSearch()]);
  actions.push(['입력창에 넣기', () => { insertText('\n' + text.slice(0, 20000) + '\n'); toast(text.length > 20000 ? '앞부분 2만 자를 입력창에 넣었습니다' : '글자를 입력창에 넣었습니다'); }]);
  // (앱으로 열기 is already in the bar above)
  setNote(t, { kind: 'info', text: `${d.format} 글자만 · 서식·그림 없음 · 표 칸은 |${d.truncated ? ' · 앞부분만' : ''}${reloaded ? ' · 파일이 바뀌어 새로 읽음' : ''}`, actions });
  if (t.id === state.activeTab) renderTabs();
}

function onEdited(t) {
  const dirty = t.ed.getText() !== t.content;
  if (dirty !== t.dirty) { t.dirty = dirty; renderTabs(); } else if (t.id === state.activeTab) renderBar();
}

function toggleEdit() {
  const t = activeTab(); if (!t || !t.ed) return;
  if (t.legacy && !t.editing) { toast(`${t.legacy} 파일은 여기서 편집할 수 없습니다 (UTF-8만)`); return; }
  if (t.showingDiff) toggleDiff(t);
  t.editing = !t.editing;
  t.ed.setReadOnly(!t.editing);
  if (t.editing) lspStart(t);
  if (t.editing && t.ed.view) t.ed.view.focus();
  renderBar();
}

// Puts disk content into the editor (not dirty), keeping the place on screen.
function takeDisk(t, d) {
  const pos = t.ed.scrollPos();
  t.content = d.content; t.hash = d.hash; t.mtime = d.mtime;
  t.ed.setText(d.content); t.dirty = false; t.disk = null;
  t.ed.restorePos(pos);
  renderTabs();
}

async function saveTab(t, baseHash) {
  if (!t || !t.ed || t.saving) return;
  const text = t.ed.getText();
  t.saving = true;
  try {
    const body = { path: t.path, content: text };
    if (baseHash === 'create') body.createOnly = true;
    else if (baseHash !== null) body.expectedHash = baseHash || t.hash;
    const r = await api('PUT', '/api/fs/write', body);
    t.content = text; t.hash = r.hash; t.mtime = r.mtime; t.disk = null;
    t.dirty = t.ed.getText() !== t.content; // typed more while saving?
    setNote(t, null);
    if (t.showingDiff) toggleDiff(t);
    renderTabs(); toast('저장됨');
  } catch (e) {
    if (e.status === 409 && e.body && e.body.conflict) return showConflict(t, e.body);
    if (e.body && e.body.notUtf8) { toast('UTF-8이 아닌 파일(EUC-KR 등)이라 저장하지 않았습니다'); return; }
    toast('저장 실패: ' + e.message);
  } finally { t.saving = false; }
}

function showConflict(t, c) {
  if (c.deleted) {
    setNote(t, { kind: 'warn', text: '그 사이 파일이 지워졌습니다.', actions: [['다시 만들기', () => saveTab(t, 'create'), true]] });
    return;
  }
  t.disk = c.content != null ? { content: c.content, hash: c.hash, mtime: c.mtime } : null;
  const actions = [];
  if (t.disk) actions.push(['차이 보기', () => showDiff(t, t.disk.content, t.ed.getText(), '디스크(지금) → 내 편집')]);
  actions.push(['내 것으로 저장', () => saveTab(t, c.hash || null), true]);
  if (t.disk) actions.push(['디스크 것 불러오기', () => { if (confirm('내 편집을 버리고 디스크의 내용을 불러올까요?')) { takeDisk(t, t.disk); setNote(t, null); } }]);
  setNote(t, { kind: 'warn', text: '저장 안 됨: 그 사이 파일이 바뀌었습니다 (Claude 또는 다른 곳).', actions });
}

// Re-reads a text tab if the file changed on disk since it was loaded or saved.
// A document shown as text: read it again when the file changed (Claude or another app wrote it).
async function checkDoc(t) {
  t.checking = true;
  try {
    const s = await api('GET', '/api/fs/stat?' + q({ path: t.path }));
    if (!s.exists) { setNote(t, { kind: 'warn', text: '파일이 지워졌습니다. 보이는 글자는 지워지기 전 것입니다.' }); return; }
    if (Math.abs(s.mtime - t.mtime) <= 1 && s.size === t.size) return;
    const my = ++t.seq; const stale = () => my !== t.seq;
    await showDocText(t, t.path, '', (...nodes) => { t.el.replaceChildren(...nodes); }, stale, true);
  } catch { /* offline or gone: try again next time */ } finally { t.checking = false; }
}

async function checkTab(t) {
  if (t && t.kind === 'doc' && t.ed && !t.checking) return checkDoc(t);
  if (!t || t.kind !== 'text' || !t.ed || t.checking) return;
  t.checking = true;
  try {
    const s = await api('GET', '/api/fs/stat?' + q({ path: t.path }));
    if (!s.exists) { setNote(t, { kind: 'warn', text: '파일이 지워졌습니다.' + (t.dirty ? ' 저장하면 다시 만듭니다.' : '') }); return; }
    if (Math.abs(s.mtime - t.mtime) <= 1) return;
    const f = await api('GET', '/api/fs/read?' + q({ path: t.path }));
    if (f.binary || f.content == null) return;
    if (f.hash === t.hash) { t.mtime = f.mtime; return; }
    if (!t.dirty && (t.legacy || f.utf8 === false)) { // decoded another way: load it again from scratch
      t.ed.destroy(); t.ed = null; t.editing = false;
      await loadTab(t);
      return;
    }
    if (!t.dirty) {
      t.prev = t.content;
      takeDisk(t, f);
      setNote(t, { kind: 'info', text: '파일이 바뀌어 새로 불러왔습니다.', actions: [['변경 보기', () => showDiff(t, t.prev, t.content, '이전 → 지금'), true], ['확인', () => setNote(t, null)]] });
    } else {
      t.disk = { content: f.content, hash: f.hash, mtime: f.mtime };
      setNote(t, { kind: 'warn', text: '디스크의 파일이 바뀌었습니다. 내 편집은 아직 저장 전입니다.', actions: [
        ['차이 보기', () => showDiff(t, t.disk.content, t.ed.getText(), '디스크(지금) → 내 편집')],
        ['디스크 것 불러오기', () => { if (confirm('내 편집을 버리고 디스크의 내용을 불러올까요?')) { takeDisk(t, t.disk); setNote(t, null); } }]] });
    }
  } catch { /* offline or gone: try again next time */ } finally { t.checking = false; }
}

// Diff inside a text tab (replaces the editor until closed).
function showDiff(t, original, modified, title) {
  if (t.diff) { t.diff.destroy(); t.diff = null; }
  const host = h('div', { class: 'ed-host diff-host' });
  const head = h('div', { class: 'diff-title' }, title + (original === modified ? ' · 차이 없음' : ''));
  const wrapEl = h('div', { class: 'diff-wrap' }, head, host);
  t.el.firstChild.classList.add('hidden');
  t.el.append(wrapEl);
  t.diff = makeDiff(host, original, modified, t.path);
  const destroy = t.diff.destroy;
  t.diff.destroy = () => { destroy(); wrapEl.remove(); };
  t.showingDiff = true;
  renderBar();
}

function toggleDiff(t) {
  if (!t) return;
  if (t.showingDiff) {
    if (t.diff) { t.diff.destroy(); t.diff = null; }
    t.showingDiff = false; t.el.firstChild.classList.remove('hidden'); renderBar(); return;
  }
  if (t.dirty) showDiff(t, t.content, t.ed.getText(), '저장된 내용 → 내 편집');
  else if (t.prev != null) showDiff(t, t.prev, t.content, '이전 → 지금');
  else toast('비교할 변경이 없습니다');
}

function makeDiff(parent, original, modified, p) {
  if (window.PocketCM) return window.PocketCM.createDiff({ parent, original, modified, path: p, wrap: wrapPref() });
  parent.append(diffView(original, modified)); // fallback: plain -/+ lines
  return { destroy() {} };
}

// ---- Claude's edits, from the chat

// The file before one Edit/MultiEdit, rebuilt from the file now by undoing that edit.
// null when that is not certain (the new text is not there exactly once, replace_all, ...).
function undoEdits(now, edits) {
  let s = now;
  for (const e of [...edits].reverse()) {
    if (e.replace_all || typeof e.new_string !== 'string' || typeof e.old_string !== 'string' || !e.new_string) return null;
    const i = s.indexOf(e.new_string);
    if (i < 0 || s.indexOf(e.new_string, i + 1) >= 0) return null;
    s = s.slice(0, i) + e.old_string + s.slice(i + e.new_string.length);
  }
  return s;
}

async function showToolChange(card) {
  const name = card.dataset.name; const input = card.toolInput;
  const p = input && input.file_path; if (!p) return;
  const key = 'change:' + card.dataset.id;
  const old = state.tabs.find((x) => x.changeKey === key);
  if (old) { showViewer(); activateTab(old); return; }
  const t = newTab(p, 'diff', '변경 ' + baseName(p));
  t.changeKey = key;
  t.el.append(h('div', { class: 'note' }, '불러오는 중…'));
  openFiles(true); showViewer(); activateTab(t);
  try { await loadCM(); } catch { /* plain fallback */ }
  const edits = name === 'MultiEdit' ? (input.edits || []) : name === 'Edit' ? [input] : null;
  let original; let modified; let title;
  if (edits) {
    // The file right after the edit (live sessions), else as it is now: later edits may
    // have moved things, so that one is only a guess and says so.
    let now = card.after != null ? card.after : null; const guess = now == null;
    if (guess) try { const f = await api('GET', '/api/fs/read?' + q({ path: p })); if (!f.binary) now = f.content; } catch { /* gone */ }
    const before = now != null ? undoEdits(now, edits) : null;
    if (before != null) { original = before; modified = now; title = `Claude의 수정${guess ? ' (지금 파일로 추정)' : ''} · ${p}`; }
    else {
      original = edits.map((e) => e.old_string || '').join('\n…\n');
      modified = edits.map((e) => e.new_string || '').join('\n…\n');
      title = `Claude의 수정 (바뀐 부분만) · ${p}`;
    }
  } else { // Write: the whole new text; the old one is known only if the file was open here
    const open = tabFor(p);
    original = open && open.prev != null && open.content === input.content ? open.prev : '';
    modified = String(input.content || '');
    title = original ? `Claude가 다시 쓴 파일 · ${p}` : `Claude가 쓴 내용 · ${p}`;
  }
  t.title = title;
  t.el.replaceChildren();
  const host = h('div', { class: 'ed-host' }); t.el.append(host);
  t.diff = makeDiff(host, original, modified, p);
  renderBar();
}

// Shown once the tool has succeeded (afterToolEdit).
function toolActions(name, input, getCard) {
  if (!EDIT_TOOLS.has(name) || !input || !input.file_path) return null;
  const stop = (fn) => (e) => { e.stopPropagation(); fn(); };
  return h('div', { class: 'tool-actions hidden' },
    h('button', { class: 'btn small', onclick: stop(() => showToolChange(getCard())) }, '변경 보기'),
    h('button', { class: 'btn small', onclick: stop(() => { openFiles(true); openFile(input.file_path); }) }, '파일 열기'));
}

// After Claude's Edit/Write succeeded: show the buttons, and in a live session keep the
// file as it is now (for 변경 보기) and refresh it if it is open here.
function afterToolEdit(card, ts) {
  const name = card.dataset.name; const input = card.toolInput;
  if (!EDIT_TOOLS.has(name) || !input || !input.file_path) return;
  const acts = $('.tool-actions', card); if (acts) acts.classList.remove('hidden');
  if (ts && Date.now() - ts > 15000) return; // from history: the file has moved on since
  if (name !== 'Write') api('GET', '/api/fs/read?' + q({ path: input.file_path })).then((f) => { if (!f.binary) card.after = f.content; }).catch(() => {});
  const t = tabFor(input.file_path);
  if (t) setTimeout(() => checkTab(t), 300);
}


// ---- code navigation: symbols in the file, definitions, uses (no language server:
// the parse tree for this file, ripgrep plus declaration patterns for the project)

const KIND_KO = { class: '클래스', interface: '인터페이스', enum: '열거형', record: '레코드', method: '메서드', constructor: '생성자',
  field: '필드', function: '함수', variable: '변수', heading: '제목', table: '테이블', view: '뷰', procedure: '프로시저',
  trigger: '트리거', index: '인덱스', 'unique index': '인덱스', package: '패키지', 'package body': '패키지 본문', sequence: '시퀀스', type: '타입', object: '객체' };
const KIND_MARK = { class: 'C', interface: 'I', enum: 'E', record: 'R', method: 'm', constructor: 'c', field: 'f', function: 'ƒ', variable: 'v', heading: '#' };
let outlineFilter = '';

function outlineSheet() {
  const t = activeTab();
  if (!t || !t.ed || !t.ed.outline) return [h('div', { class: 'sheet-note' }, '열린 코드 파일이 없습니다')];
  const all = t.ed.outline();
  const cur = t.ed.cursorLine();
  const here = all.filter((o) => o.line <= cur).pop();
  const f = outlineFilter.toLowerCase();
  const list = f ? all.filter((o) => o.name.toLowerCase().includes(f)) : all;
  const input = h('input', { type: 'search', class: 'sheet-input', placeholder: '이름으로 거르기', value: outlineFilter });
  const body = h('div', { class: 'sym-list' });
  const draw = (items) => body.replaceChildren(...(items.length ? items.slice(0, 500).map((o) =>
    h('button', { class: 'sym-row' + (o === here ? ' sel' : ''), style: `padding-left:${10 + Math.min(o.depth, 6) * 14}px`,
      onclick: () => { closeSheet(); t.ed.jumpTo(o.line); t.ed.view && t.ed.view.focus(); } },
    h('span', { class: 'sym-kind k-' + o.kind.replace(/\s+/g, '-'), title: KIND_KO[o.kind] || o.kind }, KIND_MARK[o.kind] || o.kind.slice(0, 1)),
    h('span', { class: 'sym-name' }, o.name), h('span', { class: 'sym-line' }, String(o.line))))
    : [h('div', { class: 'sheet-note' }, all.length ? '맞는 이름이 없습니다' : '이 파일에서 찾은 기호가 없습니다')]));
  input.addEventListener('input', () => {
    outlineFilter = input.value;
    const g = outlineFilter.toLowerCase();
    draw(g ? all.filter((o) => o.name.toLowerCase().includes(g)) : all);
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { const b = body.querySelector('.sym-row'); if (b) b.click(); } });
  draw(list);
  if (isWide()) setTimeout(() => input.focus(), 0);
  setTimeout(() => { const s = body.querySelector('.sym-row.sel'); if (s) s.scrollIntoView({ block: 'center' }); }, 0);
  return [h('div', { class: 'sheet-title' }, '기호', h('span', { class: 'muted' }, `${all.length}개 · ${baseName(t.path)}`)), input, body];
}

function edMoreSheet() {
  const t = activeTab();
  if (!t || !t.ed) return [h('div', { class: 'sheet-note' }, '열린 코드 파일이 없습니다')];
  const word = t.ed.wordAt ? t.ed.wordAt() : '';
  const row = (main, sub, fn, key, on) => h('button', { class: 'opt-row', onclick: fn },
    h('span', { class: 'check' }, on ? '✓' : ''), h('div', { class: 'grow' }, h('div', { class: 'main' }, main), sub ? h('div', { class: 'sub' }, sub) : null),
    key ? h('span', { class: 'key' }, key) : null);
  const nav = t.ed.jumpTo != null;
  if (t.ed.relint && !lspStatus) {
    lspStatus = { loading: true, languages: [] };
    api('GET', '/api/lsp/status').then((r) => { lspStatus = r; }, () => { lspStatus = { error: true, languages: [] }; })
      .then(() => { if (sheetKind === 'edmore') renderSheet(); });
  }
  const wordSub = word ? `‘${word}’` : '커서를 이름 위에 두세요';
  return [
    h('div', { class: 'sheet-title' }, '편집기'),
    nav ? row('정의로 이동', wordSub, () => { closeSheet(); goToDefinition(t); }, 'F12') : null,
    nav ? row('사용처 찾기', wordSub, () => { closeSheet(); findUses(t); }, 'Shift+F12') : null,
    nav ? row('프로젝트에서 찾아 바꾸기', word ? `‘${word}’로 시작` : '여러 파일을 한꺼번에', () => { closeSheet(); replaceFromEditor(t); }, 'Ctrl+Shift+H') : null,
    t.ed.setExecLine && debuggable(t.path) ? row('디버그 실행', dbgLive() ? '디버깅 중 · 끝내고 새로 시작' : 'Python · 줄 번호를 누르면 중단점', () => { closeSheet(); openDebugStart(t); }) : null,
    row('줄 이동', null, () => { closeSheet(); if (t.showingDiff) toggleDiff(t); t.ed.gotoLine(); }, 'Ctrl+Alt+G'),
    h('div', { class: 'sheet-sep' }),
    row('자동 줄바꿈', null, () => { t.wrap = !t.wrap; t.ed.setWrap(t.wrap); store('pocketEditorWrap', t.wrap ? '1' : '0'); renderSheet(); }, null, t.wrap),
    t.ed.setComplete ? row('자동 완성', '입력하면 목록 (언어 서버가 없으면 파일 안의 단어)', () => {
      const on = !completePref(); store('pocketEditorComplete', on ? '1' : '0');
      for (const x of state.tabs) if (x.ed && x.ed.setComplete) x.ed.setComplete(on);
      renderSheet();
    }, null, completePref()) : null,
    t.ed.relint ? row('언어 서버', lspStatusText(), () => {
      const on = !lspPref(); store('pocketEditorLsp', on ? '1' : '0');
      for (const x of state.tabs) { if (on && x.editing) lspStart(x); if (!on) lspStop(x); if (x.ed && x.ed.relint) x.ed.relint(); }
      renderSheet(); renderBar();
    }, null, lspPref()) : null,
  ].filter(Boolean);
}

// Where to look for definitions: the nearest folder above the file with a project
// marker, else the session's folder if the file is in it, else the file's folder.
const PROJECT_MARKS = new Set(['.git', '.svn', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'package.json', 'pyproject.toml', 'go.mod', '.project']);
const projectRoots = new Map();
async function projectRootOf(file) {
  const dir = file.replace(/\/[^/]*$/, '') || '/';
  if (projectRoots.has(dir)) return projectRoots.get(dir);
  const top = state.info && rootOf(file);
  let d = dir; let found = null;
  for (let i = 0; i < 12 && d; i++) {
    try {
      const r = await api('GET', '/api/fs/list?' + q({ path: d }));
      if ((r.entries || []).some((e) => PROJECT_MARKS.has(e.name))) { found = d; break; }
    } catch { break; }
    if (d === top || d === '/') break;
    d = d.replace(/\/[^/]*$/, '') || '/';
  }
  const cwd = state.sessionCwd;
  const root = found || (cwd && file.startsWith(cwd + '/') ? cwd : dir);
  projectRoots.set(dir, root);
  return root;
}

// Which files can hold the definition of a name used in this file.
function globsFor(p) {
  if (/\.java$/i.test(p)) return '*.java';
  if (/\.(jsp|jspf|tag)$/i.test(p)) return '*.java,*.jsp,*.jspf,*.tag,*.js';
  if (/\.(m?js|cjs|jsx|tsx?)$/i.test(p)) return '*.js,*.mjs,*.cjs,*.jsx,*.ts,*.tsx';
  if (/\.py$/i.test(p)) return '*.py';
  if (/\.(html?|xhtml)$/i.test(p)) return '*.js,*.html,*.htm';
  if (/\.sql$/i.test(p)) return '*.sql';
  if (/\.(xml|properties)$/i.test(p)) return '*.java,*.xml,*.properties';
  return '';
}

let hits = null; // { title, note, items: [{ path, line, col, text }], more? }
function hitsSheet() {
  if (!hits) return [];
  const out = [h('div', { class: 'sheet-title' }, hits.title, h('span', { class: 'muted' }, hits.items.length + '곳'))];
  if (hits.note) out.push(h('div', { class: 'sheet-note' }, hits.note));
  const list = h('div', { class: 'sym-list' });
  let lastPath = null;
  for (const x of hits.items.slice(0, 300)) {
    if (x.path !== lastPath) { lastPath = x.path; list.append(h('div', { class: 'hit-file' }, shortPath(x.path))); }
    list.append(h('button', { class: 'sym-row', onclick: () => { closeSheet(); openFile(x.path, null, x.line, x.col); } },
      h('span', { class: 'sym-line' }, String(x.line)), h('span', { class: 'hit-text' }, x.text)));
  }
  out.push(list);
  if (hits.more) out.push(h('button', { class: 'opt-row', onclick: hits.more.fn }, h('span', { class: 'check' }, ''), h('div', { class: 'grow main' }, hits.more.label)));
  return out;
}
function shortPath(p) {
  const r = (state.filesPath && rootOf(p)) || '';
  return r && p.startsWith(r + '/') ? p.slice(r.length + 1) : p;
}

// ripgrep hits for a whole word, case as typed, in the project of file p.
async function projectHits(p, name, perFile) {
  const root = await projectRootOf(p);
  const r = await api('GET', '/api/fs/search?' + q({ path: root, q: name, mode: 'content', word: 1, case: 1, glob: globsFor(p), perFile: perFile || 50, limit: 1000 }));
  return { root, results: r.results.map((x) => ({ ...x, col: Math.max(0, x.text.indexOf(name)), text: x.text.trim().slice(0, 200) })), total: r.total };
}

let navBusy = false;
async function goToDefinition(t) {
  if (!t || !t.ed || !t.ed.wordAt || navBusy) return;
  const name = t.ed.wordAt();
  if (!name || !/^[\p{L}_$][\p{L}\p{N}_$.-]*$/u.test(name)) { toast('이름 위에 커서를 두고 다시 누르세요'); return; }
  const cur = t.ed.cursorLine();
  const local = t.ed.declsIn(name).map((d) => ({ path: t.path, line: d.line, col: d.col, text: d.text }));
  const elsewhere = local.filter((d) => d.line !== cur);
  if (local.length === 1 && elsewhere.length === 1) { t.ed.jumpTo(elsewhere[0].line, elsewhere[0].col); return; }
  navBusy = true; toast(`‘${name}’ 정의를 찾는 중…`);
  try {
    const { results } = await projectHits(t.path, name, 50);
    const isDecl = (pp) => (window.PocketCM ? window.PocketCM.declPatterns(name, pp) : () => false);
    const tests = new Map();
    const decls = results.filter((x) => x.path !== t.path && (tests.get(x.path) || tests.set(x.path, isDecl(x.path)).get(x.path))(x.text));
    // A Java type: prefer the file named after it, and there the type line over constructors.
    let own = decls.filter((x) => baseName(x.path).replace(/\.\w+$/, '') === name);
    const typeLine = new RegExp(`\\b(class|interface|enum|record|@interface)\\s+${name.replace(/[$.]/g, '\\$&')}(?![\\w$])`);
    if (own.length > 1 && own.some((x) => typeLine.test(x.text))) own = own.filter((x) => typeLine.test(x.text));
    const all = [...local, ...(own.length ? own : decls)];
    const choices = all.filter((d) => !(d.path === t.path && d.line === cur));
    if (choices.length === 1) { const d = choices[0]; if (d.path === t.path) t.ed.jumpTo(d.line, d.col); else openFile(d.path, null, d.line, d.col); return; }
    if (!choices.length) {
      hits = { title: `‘${name}’ 사용처`, note: all.length ? '지금 줄이 선언입니다. 사용처를 보여 줍니다.' : '선언을 찾지 못해 사용처를 보여 줍니다.', items: results };
    } else hits = { title: `‘${name}’ 정의 후보`, items: choices, more: { label: '사용처 모두 보기', fn: () => { closeSheet(); findUses(t, name); } } };
    openSheet('hits', $('#btn-more'));
  } catch (e) { toast('정의 찾기 실패: ' + e.message); } finally { navBusy = false; }
}

async function findUses(t, name) {
  if (!t || !t.ed || navBusy) return;
  name = name || t.ed.wordAt();
  if (!name) { toast('이름 위에 커서를 두고 다시 누르세요'); return; }
  navBusy = true; toast(`‘${name}’ 사용처를 찾는 중…`);
  try {
    const { results, total, root } = await projectHits(t.path, name, 100);
    hits = { title: `‘${name}’ 사용처`, note: `${shortPath(root) || root}${total > results.length ? ` · 앞 ${results.length}곳만` : ''}`, items: results };
    openSheet('hits', $('#btn-more'));
  } catch (e) { toast('사용처 찾기 실패: ' + e.message); } finally { navBusy = false; }
}

// ---- find and replace across files (a tab of its own)

async function replaceFromEditor(t) {
  const word = t && t.ed && t.ed.wordAt ? t.ed.wordAt() : '';
  const dir = t && FILE_KINDS.has(t.kind) ? await projectRootOf(t.path) : state.filesPath;
  openReplace({ dir, q: word, word: Boolean(word), caseSensitive: Boolean(word), glob: t ? globsFor(t.path) : '' });
}

function openReplace(init) {
  if (!init.dir) { toast('먼저 파일 목록에서 폴더를 여세요'); return; }
  let t = state.tabs.find((x) => x.kind === 'tool' && x.tool === 'replace');
  if (!t) { t = newTab(init.dir, 'tool', '찾아 바꾸기'); t.tool = 'replace'; t.rp = null; buildReplace(t); }
  const f = t.form;
  if (!t.applying) dropPreview(t, '');
  f.dir = init.dir; f.dirLabel.textContent = init.dir;
  if (init.q) f.find.value = init.q;
  if (init.word != null) f.word.checked = init.word;
  if (init.caseSensitive != null) f.caseS.checked = init.caseSensitive;
  if (init.glob != null) f.glob.value = init.glob;
  t.title = '찾아 바꾸기 · ' + init.dir;
  openFiles(true); showViewer(); activateTab(t);
  if (!f.find.value) f.find.focus();
}

function buildReplace(t) {
  const chk = (label) => { const c = h('input', { type: 'checkbox' }); return [c, h('label', { class: 'rp-opt' }, c, label)]; };
  const [caseS, caseL] = chk('대소문자'); const [word, wordL] = chk('단어 단위'); const [regex, regexL] = chk('정규식');
  const find = h('input', { type: 'search', class: 'rp-input', placeholder: '찾을 내용', autocapitalize: 'off', spellcheck: 'false' });
  const repl = h('input', { type: 'text', class: 'rp-input', placeholder: '바꿀 내용 (비우면 지움)', autocapitalize: 'off', spellcheck: 'false' });
  const glob = h('input', { type: 'text', class: 'rp-input', placeholder: '파일 (예: *.java,*.jsp) 비우면 전부', autocapitalize: 'off', spellcheck: 'false' });
  const dirLabel = h('span', { class: 'rp-dir' });
  const status = h('div', { class: 'rp-status' });
  const list = h('div', { class: 'rp-list' });
  const previewBtn = h('button', { class: 'btn small primary', onclick: () => replacePreview(t) }, '미리 보기');
  regexL.title = '브라우저(JavaScript) 정규식, 한 줄 안에서만 맞춥니다';
  const applyBtn = h('button', { class: 'btn small', disabled: true, onclick: () => replaceApply(t) }, '바꾸기');
  const undoBtn = h('button', { class: 'btn small hidden', onclick: () => replaceUndo(t) }, '방금 바꾼 것 되돌리기');
  for (const el of [find, repl, glob]) el.addEventListener('keydown', (e) => { if (e.key === 'Enter') replacePreview(t); });
  for (const el of [find, repl, glob, caseS, word, regex]) el.addEventListener('input', () => { if (t.rp && !t.rp.applied) dropPreview(t, '조건이 바뀌었습니다. 미리 보기를 다시 하세요.'); });
  t.form = { find, repl, glob, caseS, word, regex, dirLabel, status, list, applyBtn, previewBtn, undoBtn, dir: t.path };
  t.el.append(h('div', { class: 'rp' },
    h('div', { class: 'rp-row' }, h('span', { class: 'muted' }, '폴더'), dirLabel),
    find, repl,
    h('div', { class: 'rp-row' }, caseL, wordL, regexL),
    glob,
    h('div', { class: 'rp-row' }, previewBtn, applyBtn, undoBtn),
    status, list));
}

function dropPreview(t, why) {
  if (t.rp && !t.rp.applied) t.rp = null;
  t.form.list.replaceChildren(); t.form.status.textContent = why;
  renderReplaceButton(t);
}

// $&, $1, $<name>, $$ in a regex replacement for one match; $` and $' stop at the line.
function expandReplacement(tpl, match, groups, offset, line, named) {
  return tpl.replace(/\$(\$|&|`|'|<([^>]*)>|(\d\d?))/g, (all, k, name, num) => {
    if (k === '$') return '$';
    if (k === '&') return match;
    if (k === '`') return line.slice(0, offset);
    if (k === "'") return line.slice(offset + match.length);
    if (name != null) return named ? (named[name] ?? '') : all;
    let i = Number(num);
    if (num.length === 2 && i > groups.length) { i = Number(num[0]); return i >= 1 && i <= groups.length ? (groups[i - 1] ?? '') + num[1] : all; }
    return i >= 1 && i <= groups.length ? (groups[i - 1] ?? '') : all;
  });
}

// The matcher both the preview and the write use. Word = no letter/digit/_ on either side (Unicode aware).
function replaceMatcher(f) {
  const src = f.regex.checked ? f.find.value : f.find.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const body = f.word.checked ? `(?<![\\p{L}\\p{N}_])(?:${src})(?![\\p{L}\\p{N}_])` : src;
  return new RegExp(body, 'gu' + (f.caseS.checked ? '' : 'i'));
}

async function replacePreview(t) {
  const f = t.form;
  if (!f.find.value) { f.find.focus(); return; }
  let re;
  try { re = replaceMatcher(f); } catch (e) { f.status.textContent = '정규식 오류: ' + e.message; return; }
  if (t.applying) return;
  const literal = !f.regex.checked; const with_ = f.repl.value;
  // One line at a time (\r kept aside), like ripgrep: a match never runs across lines.
  let empty = false;
  const replaceText = (text) => {
    let count = 0;
    const out = text.split('\n').map((full) => {
      const cr = full.endsWith('\r'); const line = cr ? full.slice(0, -1) : full;
      const next = line.replace(re, (...a) => {
        count++; if (a[0] === '') empty = true;
        if (literal) return with_;
        const named = typeof a[a.length - 1] === 'object' ? a[a.length - 1] : undefined;
        const n = named ? a.length - 3 : a.length - 2; // match, p1..pn, offset, string[, groups]
        return expandReplacement(with_, a[0], a.slice(1, n), a[n], line, named);
      });
      return cr ? next + '\r' : next;
    });
    return { after: out.join('\n'), count };
  };
  const my = t.rp = { files: [], applied: false };
  f.applyBtn.disabled = true; f.list.replaceChildren(); f.status.textContent = '찾는 중…';
  let found;
  try {
    found = await api('GET', '/api/fs/search?' + q({ path: f.dir, q: f.find.value, mode: 'files', regex: f.regex.checked ? 1 : '',
      case: f.caseS.checked ? 1 : '', word: f.word.checked ? 1 : '', glob: f.glob.value.trim(), limit: 300 }));
  } catch (e) { if (t.rp === my) f.status.textContent = '찾기 실패: ' + e.message; return; }
  if (t.rp !== my) return;
  let files = 0; let places = 0; let skipped = 0; let legacy = 0;
  const queue = [...found.results];
  const one = async () => {
    for (let x = queue.shift(); x; x = queue.shift()) {
      let r;
      try { r = await api('GET', '/api/fs/read?' + q({ path: x.path })); } catch { skipped++; continue; }
      if (t.rp !== my) return;
      // Not UTF-8 (EUC-KR): the text we got is lossy and writing it would break the file.
      if (r.binary || r.utf8 === false || /\/\.(git|svn|hg)\//.test(r.path)) { skipped++; legacy += r.utf8 === false ? 1 : 0; continue; }
      const { after, count } = replaceText(r.content);
      if (empty) { my.bad = true; return; }
      if (!count || after === r.content) continue; // ripgrep and the browser can differ on a regex: the browser decides
      const open = tabFor(r.path);
      const item = { path: r.path, hash: r.hash, before: r.content, after, count, checked: !(open && open.dirty), dirtyTab: Boolean(open && open.dirty) };
      my.files.push(item); files++; places += count;
      f.list.append(replaceItem(t, item));
      f.status.textContent = `${files}개 파일 · ${places}곳`;
    }
  };
  await Promise.all([one(), one(), one(), one()]);
  if (t.rp !== my) return;
  if (my.bad) { dropPreview(t, '빈 문자열에 맞는 곳이 있는 식은 쓸 수 없습니다 (예: \\b, a*)'); return; }
  const cut = found.total > found.results.length ? ` (앞 ${found.results.length}개 파일만 봤습니다)` : '';
  const skip = skipped ? ` · 건너뜀 ${skipped}개${legacy ? ` (UTF-8 아닌 파일 ${legacy}개)` : ''}` : '';
  f.status.textContent = (files ? `${files}개 파일 · ${places}곳` : '바꿀 곳이 없습니다') + cut + skip;
  renderReplaceButton(t);
}

function replaceItem(t, item) {
  const box = h('input', { type: 'checkbox' }); box.checked = item.checked; box.disabled = item.dirtyTab;
  box.addEventListener('change', () => { item.checked = box.checked; renderReplaceButton(t); });
  // Lines stay lines (no match crosses one, the replacement has no line break), so line i before is line i after.
  const was = item.before.split('\n'); const now = item.after.split('\n');
  const samples = []; let changedLines = 0;
  for (let i = 0; i < was.length; i++) {
    if (was[i] === now[i]) continue;
    changedLines++;
    if (samples.length < 4) samples.push(h('div', { class: 'rp-sample' }, h('span', { class: 'sym-line' }, String(i + 1)),
      h('div', { class: 'grow' }, h('div', { class: 'diff-del' }, was[i].trim().slice(0, 200)), h('div', { class: 'diff-add' }, now[i].trim().slice(0, 200)))));
  }
  return h('div', { class: 'rp-file' },
    h('div', { class: 'rp-file-head' }, h('label', { class: 'rp-opt grow' }, box, h('span', { class: 'rp-path' }, shortPath(item.path))),
      h('span', { class: 'muted' }, item.count + '곳'),
      h('button', { class: 'btn small', onclick: () => {
        const d = newTab(item.path, 'diff', '바꿈 ' + baseName(item.path)); d.title = `바꾼 뒤 · ${item.path}`;
        const host = h('div', { class: 'ed-host' }); d.el.append(host); d.diff = makeDiff(host, item.before, item.after, item.path); activateTab(d);
      } }, '비교')),
    item.dirtyTab ? h('div', { class: 'sheet-note err' }, '열린 탭에 저장 안 된 편집이 있어 건너뜁니다') : null,
    ...samples, changedLines > samples.length ? h('div', { class: 'sheet-note' }, `…외 ${changedLines - samples.length}줄`) : null);
}

function renderReplaceButton(t) {
  const sel = t.rp ? t.rp.files.filter((x) => x.checked) : [];
  const n = sel.reduce((a, x) => a + x.count, 0);
  t.form.applyBtn.disabled = !sel.length || t.rp.applied || Boolean(t.applying);
  t.form.previewBtn.disabled = Boolean(t.applying);
  t.form.applyBtn.textContent = sel.length ? `${sel.length}개 파일 ${n}곳 바꾸기` : '바꾸기';
  t.form.applyBtn.classList.toggle('primary', Boolean(sel.length));
}

async function replaceApply(t) {
  const rp = t.rp; if (!rp || rp.applied) return;
  const sel = rp.files.filter((x) => x.checked && !x.dirtyTab);
  const n = sel.reduce((a, x) => a + x.count, 0);
  if (!sel.length || !confirm(`${sel.length}개 파일에서 ${n}곳을 바꿀까요?`)) return;
  rp.applied = true; t.applying = true; renderReplaceButton(t);
  const done = []; const changed = []; const failed = [];
  t.undo = done; // kept even when a new preview replaces rp
  for (const x of sel) {
    const open = tabFor(x.path);
    if (open && open.dirty) { failed.push(x.path + ' (저장 안 된 편집)'); continue; }
    try {
      const r = await api('PUT', '/api/fs/write', { path: x.path, content: x.after, expectedHash: x.hash });
      x.newHash = r.hash; done.push(x);
      if (open) checkTab(open);
    } catch (e) { (e.status === 409 ? changed : failed).push(x.path + (e.status === 409 ? '' : ` (${e.message})`)); }
  }
  t.applying = false; renderReplaceButton(t);
  t.form.status.textContent = `${done.length}개 파일을 바꿨습니다` + (changed.length ? ` · 그 사이 바뀌어 건너뜀 ${changed.length}개` : '') + (failed.length ? ` · 실패 ${failed.length}개` : '');
  if (changed.length || failed.length) t.form.status.append(h('div', { class: 'sheet-note err' }, [...changed, ...failed].map(shortPath).join('\n')));
  t.form.undoBtn.classList.toggle('hidden', !done.length);
  toast(`${done.length}개 파일을 바꿨습니다`);
}

async function replaceUndo(t) {
  const done = t.undo; if (!done || !done.length || t.applying) return;
  if (!confirm(`방금 바꾼 ${done.length}개 파일을 되돌릴까요? 그 뒤에 다시 바뀐 파일은 건너뜁니다.`)) return;
  let ok = 0; const skipped = [];
  for (const x of done) {
    try { await api('PUT', '/api/fs/write', { path: x.path, content: x.before, expectedHash: x.newHash }); ok++; const open = tabFor(x.path); if (open) checkTab(open); } catch { skipped.push(x.path); }
  }
  t.undo = null;
  t.form.undoBtn.classList.add('hidden');
  t.form.status.textContent = `${ok}개 파일을 되돌렸습니다` + (skipped.length ? ` · 그 뒤에 바뀌어 건너뜀 ${skipped.length}개` : '');
}

async function search() {
  const qs = $('#search-q').value.trim(); if (!qs) return openDir(state.filesPath);
  const mode = $('#search-mode').value;
  try {
    const r = await api('GET', '/api/fs/search?' + q({ path: state.filesPath, q: qs, mode, limit: 200 }));
    $('#file-list').replaceChildren(h('div', { class: 'sys' }, `${r.total}건${r.total > r.results.length ? ' (앞 ' + r.results.length + '건 표시)' : ''}`),
      ...r.results.map((x) => h('div', { class: 'entry', onclick: () => openFile(x.path, null, x.line) },
        h('span', { class: 'icon' }, '📄'),
        h('div', { class: 'name' }, x.path.slice(state.filesPath.length + 1) + (x.line ? ':' + x.line : ''),
          x.text ? h('div', { class: 'hit-text' }, x.text.trim()) : null))));
  } catch (e) { toast('검색 실패: ' + e.message); }
}

async function uploadFiles(files) {
  for (const f of files) {
    try {
      await api('POST', '/api/fs/upload?' + q({ path: state.filesPath + '/' + f.name }), f);
      toast('업로드: ' + f.name);
    } catch (e) { toast(f.name + ': ' + (e.status === 409 ? '같은 이름의 파일이 있습니다' : e.message)); }
  }
  openDir(state.filesPath);
}
