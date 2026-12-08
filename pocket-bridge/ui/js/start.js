// Pocket Code web UI: Start-up, slash commands and button wiring (load last).
// One of several classic scripts (ui/js/, order in index.html) sharing one global scope.
'use strict';

// ------------------------------------------------------------------ start

async function start() {
  state.token = NATIVE ? NATIVE.getToken() : load('pocketToken');
  if (!state.token) return askToken();
  try { state.info = await api('GET', '/api/info'); }
  catch (e) {
    if (e.status === 401) { store('pocketToken', null); return askToken('토큰이 맞지 않습니다'); }
    setHeader('브리지 연결 실패', e.message); return;
  }
  $('#root-select').replaceChildren(...state.info.roots.map((r) => h('option', { value: r }, r)));
  loadModels();
  fetchUsage();
  resumeDebug();
  // A quiet look for a newer version at most twice a day; the drawer row shows "새 버전".
  if (Date.now() - Number(load('pocketUpdateAt') || 0) > 12 * 3600 * 1000) setTimeout(() => checkUpdate(true), 8000);
  // Not signed in yet (a fresh install): show the sign-in sheet first.
  fetchAuth().then(() => { if (state.auth && state.auth.loggedIn === false && !sheetKind) openAccount(); });
  if (state.pendingOpen) { const id = state.pendingOpen; state.pendingOpen = null; connect(id); return; } // a tapped notification
  const last = load('pocketSession');
  if (last) {
    const s = await api('GET', '/api/sessions/' + last).catch((e) => (e.status === 503 ? { restoring: true } : null));
    if (s && (s.restoring || s.status !== 'exited')) { connect(last); return; }
  }
  startNew(state.info.defaultCwd);
  if (isWide()) { if (paneOpen('right')) openDir(currentCwd()); if (paneOpen('left')) refreshSessions(); }
}

function askToken(msg) {
  if (NATIVE) { setHeader('앱에서 토큰을 받지 못했습니다', ''); return; }
  $('#token-dlg').classList.remove('hidden');
  if (msg) toast(msg);
}

// Usage numbers go stale; refresh now and then while the app is on screen.
setInterval(() => { if (!document.hidden && state.sessionId && state.status !== 'exited') fetchUsage(); }, 120000);
document.addEventListener('visibilitychange', () => {
  // A browser drops its wake lock when the page is hidden: ask again on return.
  if (!nativeKeepOn && !document.hidden) { keepOn.active = false; keepOn.lock = null; updateKeepOn(); }
  if (!document.hidden && state.info) fetchUsage();
  // Back from the browser after signing in: look at once.
  if (!document.hidden && state.auth && (LOGIN_ACTIVE.has(state.auth.login.state) || sheetKind === 'account')) fetchAuth(true);
  // Back from Android settings (notifications, battery): show the new state.
  if (!document.hidden) window.pocketHealthChanged();
  if (!document.hidden) checkBridgeVersion();
});

// The bridge came back as another version while this page stayed open (updated from the
// shell, or restarted on its own): these scripts are the old ones. Reload at once when
// nothing would be lost; else say so once, with a button, and look again next time.
function pageHasWork() {
  return Boolean(($('#input').value || '').trim() || attach.items.length || attach.busy
    || state.tabs.some((t) => t.dirty) || sheetKind || sq.running);
}
async function checkBridgeVersion() {
  if (!state.info || !state.info.version || state.versionChecking) return;
  state.versionChecking = true;
  try {
    const r = await fetch('/api/health', { cache: 'no-store' });
    const v = r.ok ? (await r.json()).version : null;
    if (!v || v === state.info.version) return;
    if (!pageHasWork()) { sqlSaveText(); location.reload(); return; }
    if (state.versionNoted === v) return;
    state.versionNoted = v;
    const msg = `브리지가 ${v}(으)로 바뀌었습니다. 화면을 새로 불러와야 새 기능이 보입니다`;
    const reload = () => { sqlSaveText(); location.reload(); };
    if (state.sessionId) {
      log().append(h('div', { class: 'sys' }, msg + ' ', h('button', { class: 'btn small', onclick: reload }, '새로 불러오기')));
      scrollDown(true);
    } else toast(msg + ' (입력 중인 글을 비우거나 앱으로 돌아오면 다시 확인합니다)');
  } catch { /* not answering: the stream's reconnect looks again */ } finally { state.versionChecking = false; }
}
$('#btn-keepon').onclick = () => {
  keepOn.enabled = !keepOn.enabled;
  store('pocketKeepOn', keepOn.enabled ? '1' : '0');
  renderKeepOn(); updateKeepOn();
  toast(keepOn.enabled ? 'Claude가 작업하는 동안 화면을 켜 둡니다' : '화면 켜두기를 껐습니다');
};

$('#btn-token').onclick = () => { store('pocketToken', $('#token-input').value.trim()); $('#token-dlg').classList.add('hidden'); start(); };
$('#btn-send').onclick = send;
$('#btn-add').onclick = (e) => openSheet('attach', e.currentTarget);
for (const id of ['#att-camera', '#att-photo', '#att-file']) {
  $(id).onchange = (e) => { addAttachments(e.target.files); e.target.value = ''; };
}
// Paste a screenshot, or drop files on the message box (DeX, a PC browser).
$('#input').addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) { e.preventDefault(); addAttachments(files); }
});
$('#composer').addEventListener('dragover', (e) => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); });
$('#composer').addEventListener('drop', (e) => {
  if (!e.dataTransfer?.files?.length) return;
  e.preventDefault(); addAttachments(e.dataTransfer.files);
});
$('#input').addEventListener('input', autosize);

// Voice input (app only): Android's speech recognizer fills the message box; nothing
// is sent until the user taps send, so a misheard word can be fixed first.
const voice = { on: false, base: '', ok: false };
try { voice.ok = Boolean(NATIVE && NATIVE.voiceAvailable && NATIVE.voiceAvailable()); } catch { voice.ok = false; }
$('#btn-mic').classList.toggle('hidden', !voice.ok);
function voiceJoin(t) {
  const b = voice.base;
  if (!t) return b;
  return !b ? t : /\n$/.test(b) ? b + t : b.replace(/\s*$/, ' ') + t;
}
function voiceUi(on) {
  voice.on = on;
  clearTimeout(voice.guard);
  // Never stuck on "listening": a recognizer that goes quiet is dropped after a minute.
  if (on) voice.guard = setTimeout(() => { if (voice.on) { voiceEnd(true); toast('음성 인식이 응답하지 않아 멈췄습니다.'); } }, 60000);
  $('#btn-mic').classList.toggle('on', on);
  if (on) {
    $('#input').placeholder = '듣는 중… 말을 마치면 잠시 멈추세요';
    $('#input').classList.remove('suggesting'); $('#btn-suggest').classList.add('hidden');
  } else renderSuggestion();
}
function voiceEnd(cancel) {
  if (cancel) { NATIVE.voiceCancel(); voiceUi(false); return; }
  NATIVE.voiceStop();
  // The final text normally follows within a second or two; the app gives up after 5 s.
  clearTimeout(voice.guard);
  voice.guard = setTimeout(() => { if (voice.on) voiceEnd(true); }, 8000);
}
$('#btn-mic').onclick = () => {
  if (voice.on) { voiceEnd(false); return; }
  voice.base = $('#input').value;
  voiceUi(true);
  NATIVE.voiceStart();
};
window.pocketOnVoice = function (r) {
  const input = $('#input');
  // Only a tap turns listening on: a late message after cancel or reload must not.
  if (r.state === 'listening' || r.state === 'processing' || !voice.on) return;
  if (r.state === 'partial') { input.value = voiceJoin(r.text); autosize(); return; }
  if (r.state === 'final') {
    // An empty final after partial text keeps what was shown.
    if (r.text) { input.value = voiceJoin(r.text); autosize(); }
    voiceUi(false);
    if (input.value === voice.base) toast('알아듣지 못했습니다. 다시 말해 주세요.');
    return;
  }
  // error / end: keep what was typed before, drop half-heard words
  input.value = voice.base; autosize();
  voiceUi(false);
  if (r.message) toast(r.message);
};
// ------------------------------------------------------------------ slash commands

// "/" at the start of the box offers the CLI's commands. The usual ones come first, in
// words; commands that only make sense in the terminal (or have a button here) are left out.
const SLASH_KO = {
  compact: '대화 압축 (긴 대화를 요약해 이어가기)', context: '지금 대화가 쓰는 토큰 보기', usage: '요금제 사용량',
  clear: '대화 내용 비우고 새로 시작', init: '이 폴더용 CLAUDE.md 만들기', recap: '지금까지 한 일 요약',
  'code-review': '바뀐 코드 검토', 'security-review': '보안 검토', review: '코드 검토', simplify: '바뀐 코드 정리',
  debug: '문제 원인 찾기', verify: '바뀐 것이 실제로 되는지 확인', batch: '여러 작업 한꺼번에', loop: '정해진 간격으로 반복',
  insights: '사용 기록 분석', goal: '목표 정하고 끝까지 진행',
};
const SLASH_FIRST = ['compact', 'context', 'usage', 'clear', 'recap', 'init', 'code-review', 'review', 'security-review', 'simplify', 'debug', 'verify'];
const SLASH_HIDE = new Set(['color', 'config', 'focus', 'heapdump', 'fast', 'effort', 'model', 'output-style', 'agents', 'mcp',
  'reload-plugins', 'reload-skills', 'import', 'design-consent', 'design-revoke', 'auto-mode-setup', 'team-onboarding',
  'extra-usage', 'usage-credits', 'rename', 'login', 'logout', 'exit', 'quit', 'resume', 'theme', 'vim', 'terminal-setup',
  'ide', 'permissions', 'hooks', 'memory', 'status', 'statusline', 'doctor', 'bug', 'feedback', 'upgrade', 'privacy-settings',
  'release-notes', 'ultrareview', 'list-agents', 'autocompact', 'skill-doctor', 'advisor']);
const slash = { list: [], sel: 0, shown: [] };
async function loadCommands() { try { const r = await api('GET', '/api/commands'); if (!slash.list.length) slash.list = r.commands || []; } catch { /* none yet */ } }
function slashMatches(word) {
  const w = word.toLowerCase();
  const usable = slash.list.filter((c) => !SLASH_HIDE.has(c) && !c.startsWith('_') && !/^workflow-/.test(c));
  const rank = (c) => { const i = SLASH_FIRST.indexOf(c); return i >= 0 ? i : 100 + (c.includes(':') ? 50 : 0); };
  const hits = usable.filter((c) => c.toLowerCase().startsWith(w) || (w.length > 1 && c.toLowerCase().includes(w)));
  return hits.sort((a, b) => (Number(!a.toLowerCase().startsWith(w)) - Number(!b.toLowerCase().startsWith(w))) || rank(a) - rank(b) || a.localeCompare(b)).slice(0, 8);
}
function slashUpdate() {
  const v = $('#input').value;
  const m = /^\/([^\s]*)$/.exec(v);
  const pop = $('#slash-pop');
  slash.shown = m ? slashMatches(m[1]) : [];
  if (!slash.shown.length) { pop.classList.add('hidden'); return; }
  slash.sel = Math.min(slash.sel, slash.shown.length - 1);
  pop.replaceChildren(...slash.shown.map((c, i) => h('button', { class: 'slash-row' + (i === slash.sel ? ' sel' : ''), role: 'option',
    onmousedown: (e) => e.preventDefault(), onclick: () => slashPick(c) },
  h('span', { class: 'slash-name' }, '/' + c), SLASH_KO[c] ? h('span', { class: 'slash-desc' }, SLASH_KO[c]) : null)));
  pop.classList.remove('hidden');
}
function slashPick(c) {
  const i = $('#input');
  i.value = '/' + c + ' ';
  $('#slash-pop').classList.add('hidden'); slash.shown = [];
  autosize(); i.focus();
}
$('#input').addEventListener('input', () => { slash.sel = 0; slashUpdate(); });
$('#input').addEventListener('input', renderSuggestion);
// Tab in the empty box takes the greyed suggestion, as in the desktop app.
$('#input').addEventListener('keydown', (e) => {
  if (e.key === 'Tab' && !e.shiftKey && !e.isComposing && !$('#input').value && useSuggestion()) e.preventDefault();
});
$('#btn-suggest').onclick = () => { useSuggestion(); };
// On a phone there is no Tab key: a swipe to the right across the empty box
// takes the suggestion too. Touch events, because a horizontal pan on a
// textarea can cancel pointer events in the WebView.
(() => {
  const i = $('#input');
  let start = null;
  i.addEventListener('touchstart', (e) => {
    start = e.touches.length === 1 && shownSuggestion()
      ? { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() } : null;
  }, { passive: true });
  i.addEventListener('touchcancel', () => { start = null; }, { passive: true });
  i.addEventListener('touchend', (e) => {
    if (!start) return;
    const t = e.changedTouches[0], dx = t.clientX - start.x, dy = Math.abs(t.clientY - start.y);
    const quick = Date.now() - start.t < 1000;
    start = null;
    if (quick && dx >= 50 && dy < dx / 2 && useSuggestion()) e.preventDefault();
  });
})();
$('#input').addEventListener('focus', () => { if (!slash.list.length) loadCommands().then(slashUpdate); });
$('#input').addEventListener('blur', () => setTimeout(() => $('#slash-pop').classList.add('hidden'), 150));
$('#input').addEventListener('keydown', (e) => {
  if (!slash.shown.length || $('#slash-pop').classList.contains('hidden')) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); slash.sel = (slash.sel + (e.key === 'ArrowDown' ? 1 : -1) + slash.shown.length) % slash.shown.length; slashUpdate(); }
  else if (e.key === 'Tab' || (e.key === 'Enter' && !e.isComposing && !e.shiftKey)) { e.preventDefault(); e.stopImmediatePropagation(); slashPick(slash.shown[slash.sel]); }
  else if (e.key === 'Escape') { e.preventDefault(); $('#slash-pop').classList.add('hidden'); slash.shown = []; }
});

// Ctrl+Enter always sends. On wide screens (physical keyboard, e.g. DeX) plain Enter
// sends and Shift+Enter adds a line; on the phone Enter stays a new line.
// isComposing: Enter that finishes a Korean IME syllable must not send.
$('#input').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
  if (e.ctrlKey || e.metaKey || (isWide() && !e.shiftKey && !e.altKey)) { e.preventDefault(); send(); }
});
$('#btn-menu').onclick = () => openDrawer(!drawerOpen());
$('#btn-drawer-close').onclick = () => openDrawer(false);
$('#btn-files').onclick = () => openFiles(!filesOpen());
$('#btn-files-close').onclick = () => openFiles(false);
$('#scrim').onclick = closeOverlays;
$('#btn-new').onclick = () => state.info && startNew(state.sessionCwd || state.newCwd || currentCwd());
$('#btn-cwd').onclick = () => openFiles(true);
$('#btn-here').onclick = () => { if (closeViewer()) startNew(state.filesPath); };
$('#chip-model').onclick = (e) => { if (sheetKind === 'model') closeSheet(); else { loadModels(); openSheet('model', e.currentTarget); } };
$('#chip-mode').onclick = (e) => (sheetKind === 'mode' ? closeSheet() : openSheet('mode', e.currentTarget));
$('#btn-usage').onclick = (e) => { if (sheetKind === 'usage') closeSheet(); else { openSheet('usage', e.currentTarget); fetchUsage(); } };
$('#btn-usage-row').onclick = () => { closeOverlays(); openSheet('usage', $('#btn-usage')); fetchUsage(); };
$('#btn-mcp').onclick = () => { closeOverlays(); mcpPendingRetries = 0; openSheet('mcp', $('#btn-mcp')); fetchMcp(); };
function openAccount() { closeOverlays(); authShown = ''; openSheet('account', $('#btn-account')); fetchAuth(); }
$('#btn-account').onclick = openAccount;
$('#btn-update').onclick = () => { closeOverlays(); upd.note = ''; openSheet('update', $('#btn-update')); checkUpdate(false); };
$('#btn-doctor').onclick = () => { closeOverlays(); openSheet('doctor', $('#btn-doctor')); runDoctor(); };

// The drawer's settings and tools fold under one row (open or closed is remembered).
// Folded, the row says what needs a look: a new version, a warning, else the usage.
function setFootOpen(open) {
  $('.drawer-foot').classList.toggle('open', open);
  $('#btn-foot-more').setAttribute('aria-expanded', String(open));
  store('pocketFootOpen', open ? '1' : null);
}
$('#btn-foot-more').onclick = () => setFootOpen(!$('.drawer-foot').classList.contains('open'));
setFootOpen(load('pocketFootOpen') === '1');
function footSummary() {
  const rows = [...$('#foot-more').querySelectorAll('.foot-row')].filter((r) => !r.hidden && (r.classList.contains('new') || r.classList.contains('warn')));
  const words = rows.map((r) => { const m = $('.muted', r); return (m && m.textContent.trim()) || $('.grow', r).textContent; });
  const t = $('#btn-foot-more');
  t.classList.toggle('new', rows.some((r) => r.classList.contains('new')));
  t.classList.toggle('warn', rows.some((r) => r.classList.contains('warn')));
  const text = words.length ? words.join(' · ') : $('#usage-mini').textContent;
  if ($('#foot-more-mini').textContent !== text) $('#foot-more-mini').textContent = text;
}
new MutationObserver(footSummary).observe($('#foot-more'), { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'hidden'] });
footSummary();
$('#btn-changes').onclick = (e) => { if (sheetKind === 'changes') { closeSheet(); return; } openSheet('changes', e.currentTarget); loadChanges(); };
$('#sheet-scrim').onclick = closeSheet;
window.addEventListener('resize', placeSheet);

// Global shortcuts for keyboard + mouse use.
//   Esc     close the sheet, then the file viewer
//   Ctrl+B  sessions, Ctrl+E  files
//   Y / N   allow / deny the oldest open approval (not while typing)
document.addEventListener('keydown', (e) => {
  if (e.isComposing || e.defaultPrevented) return;
  // Ctrl+` opens or leaves the terminal. Inside it every other key belongs to the shell.
  if (e.ctrlKey && !e.altKey && !e.metaKey && e.key === '`') { e.preventDefault(); if (termShown()) closeTermView(); else openTermView(); return; }
  if (termShown()) return;
  // Code navigation (keyboard, e.g. DeX): F12 definition, Shift+F12 uses, Ctrl+Shift+O symbols, Ctrl+Shift+H replace.
  if (viewerShown()) {
    const t = activeTab();
    if (t && t.kind === 'text' && t.ed && t.ed.jumpTo) {
      if (e.key === 'F12') { e.preventDefault(); if (e.shiftKey) findUses(t); else goToDefinition(t); return; }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'o') { e.preventDefault(); outlineFilter = ''; openSheet('outline', $('#btn-outline')); return; }
    }
  }
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'h') { e.preventDefault(); replaceFromEditor(activeTab()); return; }
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's' && viewerShown()) {
    const t = activeTab(); if (t && t.ed) { e.preventDefault(); if (t.dirty) saveTab(t); return; }
  }
  const ae = document.activeElement;
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(ae?.tagName || '') || Boolean(ae?.isContentEditable);
  if (e.key === 'Escape') {
    if (sheetKind) { e.preventDefault(); closeSheet(); return; }
    if (sqlShown()) { e.preventDefault(); closeDbView(); return; }
    if (!$('#viewer').classList.contains('hidden')) { e.preventDefault(); closeViewer(); return; }
  }
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
    const k = e.key.toLowerCase();
    if (k === 'b') { e.preventDefault(); openDrawer(!drawerOpen()); return; }
    if (k === 'e') { e.preventDefault(); openFiles(!filesOpen()); return; }
  }
  if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k !== 'y' && k !== 'n') return;
  const card = [...state.permCards.values()].find((c) => c.answer && c.simple);
  if (!card) return;
  e.preventDefault();
  card.answer(k === 'y' ? 'allow' : 'deny');
});
const stop = () => api('POST', `/api/sessions/${state.sessionId}/interrupt`).then(() => toast('중지 요청을 보냈습니다')).catch((e) => toast(e.message));
$('#btn-stop').onclick = stop;
$('#btn-stop2').onclick = stop;
$('#btn-kill').onclick = async () => {
  if (!confirm('이 세션에서 실행 중인 명령을 모두 종료할까요?')) return;
  try { const r = await api('POST', `/api/sessions/${state.sessionId}/procs/kill`); toast(`${r.killed}개 종료`); setTimeout(pollProcs, 2500); }
  catch (e) { toast(e.message); }
};
$('#root-select').onchange = (e) => openDir(e.target.value);
$('#btn-mkdir').onclick = async () => {
  const name = prompt('새 폴더 이름'); if (!name) return;
  try { await api('POST', '/api/fs/mkdir', { path: state.filesPath + '/' + name }); openDir(state.filesPath); } catch (e) { toast(e.message); }
};
$('#upload').onchange = (e) => { uploadFiles([...e.target.files]); e.target.value = ''; };
$('#btn-search').onclick = search;
$('#search-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') search(); });
$('#btn-close').onclick = closeViewer;
$('#btn-edit').onclick = toggleEdit;
$('#btn-open').onclick = () => { const t = activeTab(); if (t) openExternal(t.path); };
$('#btn-save').onclick = () => saveTab(activeTab());
$('#btn-attach').onclick = () => { const t = activeTab(); if (t) insertText(t.path + ' '); };
const withEd = (fn) => () => { const t = activeTab(); if (t && t.ed) { if (t.showingDiff) toggleDiff(t); fn(t); renderBar(); } };
$('#btn-undo').onclick = withEd((t) => t.ed.undo());
$('#btn-redo').onclick = withEd((t) => t.ed.redo());
$('#btn-find').onclick = withEd((t) => t.ed.toggleSearch());
$('#btn-info').onclick = (e) => { const t = activeTab(); if (t && t.ed && t.ed.lspCursor) lspInfo(t, e.currentTarget); };
$('#btn-outline').onclick = (e) => { const t = activeTab(); if (t && t.ed) { if (t.showingDiff) toggleDiff(t); outlineFilter = ''; openSheet('outline', e.currentTarget); } };
$('#btn-more').onclick = (e) => { const t = activeTab(); if (t && t.ed) openSheet('edmore', e.currentTarget); };
$('#btn-replace').onclick = () => openReplace({ dir: state.filesPath, q: $('#search-q').value.trim() });
$('#btn-diff').onclick = () => toggleDiff(activeTab());
$('#btn-sqlrun').onclick = () => {
  const t = activeTab(); if (!t || !t.ed) return;
  const v = t.ed.view;
  const sel = v ? v.state.selection.main : null;
  const what = sel && sel.from !== sel.to ? { sql: v.state.sliceDoc(sel.from, sel.to) } : { sql: t.ed.getText(), ...(sel ? { cursor: sel.head } : {}) };
  if (!what.sql.trim()) { toast('실행할 SQL이 없습니다'); return; }
  sqlFromFile(t.path, what);
};
$('#btn-tabs').onclick = () => { if (!state.tabs.length) return; showViewer(); activateTab(activeTab() || state.tabs[state.tabs.length - 1]); };

renderChips();
renderKeepOn();
start();
