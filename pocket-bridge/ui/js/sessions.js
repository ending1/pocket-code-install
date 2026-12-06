// Pocket Code web UI: Session list, session menu and search over past conversations.
// One of several classic scripts (ui/js/, order in index.html) sharing one global scope.
'use strict';

// ------------------------------------------------------------------ sessions

async function newSession(cwd) {
  const body = { cwd, permissionMode: prefs.mode || 'manual' };
  if (state.info && state.info.runAs && state.info.runAs.choice) body.runAs = runAsNow();
  if (body.runAs === 'root' && body.permissionMode === 'bypassPermissions') body.permissionMode = 'manual';
  if (prefs.model && prefs.model !== 'default') body.model = prefs.model;
  if (prefs.effort) body.effort = prefs.effort;
  const s = await api('POST', '/api/sessions', body);
  await connect(s.id);
}

async function resumeSession(id, quiet, cwd) {
  try {
    const live = await api('GET', '/api/sessions').then((r) => r.sessions.find((s) => s.id === id)).catch(() => null);
    // Keep the model / effort / mode the session had (or the defaults for a past one).
    const was = live || (id === state.sessionId && state.cur) || {};
    const body = { cwd: live ? live.cwd : (cwd || state.sessionCwd || state.histCwd || state.info.defaultCwd), resume: id,
      permissionMode: was.permissionMode || prefs.mode || 'manual' };
    const model = was.model || prefs.model; const effort = was.effort || prefs.effort;
    if (model && model !== 'default') body.model = model;
    if (effort) body.effort = effort;
    if (state.info && state.info.runAs && state.info.runAs.choice) body.runAs = (live && live.runAs) || (id === state.sessionId && state.curRunAs) || runAsNow();
    if (body.permissionMode === 'bypassPermissions' && (body.runAs || runAsNow()) === 'root') body.permissionMode = 'manual';
    const s = await api('POST', '/api/sessions', body);
    await connect(s.id);
  } catch (e) { if (quiet) throw e; toast('이어가기 실패: ' + e.message); }
}

function renameSheet(m, name) {
  const s = m.s;
  const named = m.live ? s.named : Boolean(s.name);
  const input = h('input', { class: 'rename-input', type: 'text', maxlength: '100', value: named ? name : '', placeholder: name, 'aria-label': '새 이름' });
  const save = async (value) => {
    try {
      const r = await api('PUT', '/api/names/' + s.id, { name: value });
      closeSheet();
      toast(r.name ? '이름을 바꿨습니다' : '원래 이름으로 돌렸습니다');
      // A running one says so itself (renamed event); a past one open on screen gets it here.
      if (state.sessionId === s.id && !m.live) { state.title = r.name || s.preview; $('#session-label').textContent = state.title || '새 대화'; }
      if (hs.q) runSearch(hs.q); else refreshSessions(); // search results show the change too
    } catch (e) { toast(e.message); }
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); save(input.value); } if (e.key === 'Escape') closeSheet(); });
  setTimeout(() => { input.focus(); input.select(); }, 50);
  return [h('div', { class: 'sheet-title' }, '이름 바꾸기'),
    h('div', { class: 'rename-box' }, input),
    h('div', { class: 'sheet-btns' },
      named ? h('button', { class: 'btn', onclick: () => save('') }, '원래 이름으로') : null,
      h('button', { class: 'btn', onclick: () => closeSheet() }, '취소'),
      h('button', { class: 'btn primary', onclick: () => save(input.value) }, '저장'))];
}

async function closeSession(id) {
  try { await api('DELETE', '/api/sessions/' + id); } catch (e) { toast(e.message); }
  setTimeout(refreshSessions, 800);
}

// ------------------------------------------------------------------ session menu (⋯ or long press)

let sessMenu = null; // { live: true, s } for a running session, { live: false, s } for a past one
function openSessMenu(item, anchor) { sessMenu = item; openSheet('sessmenu', anchor); }

// Long press on a row opens the menu; the click that follows the press is swallowed.
function longPress(el, fn) {
  let t = null; let fired = false; let x0 = 0; let y0 = 0;
  const cancel = () => { if (t) { clearTimeout(t); t = null; } };
  el.addEventListener('pointerdown', (e) => {
    fired = false; x0 = e.clientX; y0 = e.clientY; cancel();
    t = setTimeout(() => { t = null; fired = true; if (navigator.vibrate) navigator.vibrate(15); fn(); }, 500);
  });
  el.addEventListener('pointermove', (e) => { if (Math.abs(e.clientX - x0) > 10 || Math.abs(e.clientY - y0) > 10) cancel(); });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) el.addEventListener(ev, cancel);
  el.addEventListener('click', (e) => { if (fired) { fired = false; e.stopImmediatePropagation(); e.preventDefault(); } }, true);
  el.addEventListener('contextmenu', (e) => { e.preventDefault(); cancel(); fn(); });
}

function sessMenuSheet() {
  const m = sessMenu;
  if (!m) return [];
  const s = m.s;
  const name = m.live ? (s.title || baseName(s.cwd)) : (s.name || s.preview || '(내용 없음)');
  if (m.renaming) return renameSheet(m, name);
  const item = (label, sub, fn, danger) => h('button', { class: 'opt-row' + (danger ? ' danger' : ''), onclick: fn },
    h('span', { class: 'check' }, ''), h('div', { class: 'grow' }, h('div', { class: 'main' }, label), sub ? h('div', { class: 'sub' }, sub) : null));
  const out = [h('div', { class: 'sheet-title' }, h('span', { class: 'sess-menu-name' }, name),
    h('span', { class: 'muted' }, m.live ? (STATUS_KO[s.status] || s.status) : fmtAgo(s.mtime)))];
  const rename = item('이름 바꾸기', null, () => { m.renaming = true; renderSheet(); });
  if (m.live) {
    out.push(item('열기', null, () => { closeSheet(); connect(s.id); }), rename);
    if (s.status === 'busy' || (s.pendingPermissions || []).length) {
      out.push(item('작업 멈추기', '지금 하던 일만 멈춥니다. 세션은 그대로 남습니다', async () => {
        closeSheet();
        try { await api('POST', '/api/sessions/' + s.id + '/interrupt'); toast('중지를 요청했습니다'); } catch (e) { toast(e.message); }
      }));
    }
    out.push(item('세션 종료', 'Claude를 끕니다. 대화 내용은 최근 대화에 남아 이어갈 수 있습니다', async () => {
      const working = s.status === 'busy' || (s.pendingPermissions || []).length;
      if (working && !confirm('Claude가 작업 중입니다. 종료하면 하던 일이 중간에 끊깁니다. 종료할까요?')) return;
      closeSheet();
      await closeSession(s.id);
    }, true));
  } else {
    out.push(item('이어가기', null, () => { closeSheet(); resumeSession(s.id); }), rename);
    out.push(item('목록에서 지우기', '대화 기록을 브리지 휴지통으로 옮깁니다 (30일 보관)', async () => {
      if (!confirm('이 대화를 목록에서 지울까요?\n\n대화 기록 파일을 브리지 휴지통으로 옮겨 30일 동안 보관한 뒤 지웁니다. 이 대화는 더 이상 이어갈 수 없습니다. 바뀐 파일은 그대로 둡니다.')) return;
      closeSheet();
      try {
        await api('DELETE', '/api/history/' + s.id);
        toast('목록에서 지웠습니다');
        if (state.sessionId === s.id) startNew();
      } catch (e) { toast(e.body && e.body.live ? '실행 중인 세션입니다. 먼저 세션을 종료하세요.' : e.message); }
      if (hs.q) runSearch(hs.q); else refreshSessions(); // search results show the change too
    }, true));
  }
  return out;
}

const STATUS_KO = { starting: '시작 중', idle: '대기', busy: '작업 중', exited: '종료됨' };

let refreshSeq = 0;
async function refreshSessions() {
  if (!state.info) return;
  const seq = ++refreshSeq; // drop answers that a newer refresh has overtaken
  const cwd = currentCwd();
  state.histCwd = cwd;
  $('#hist-cwd').textContent = cwd;
  let liveIds = new Set();
  try {
    const { sessions } = await api('GET', '/api/sessions');
    if (seq !== refreshSeq) return;
    const live = sessions.filter((s) => s.status !== 'exited');
    liveIds = new Set(live.map((s) => s.id));
    $('#live-list').replaceChildren(...(live.length ? live.map((s) => {
      const more = h('button', { class: 'x', title: '세션 메뉴', 'aria-label': '세션 메뉴', onclick: (ev) => { ev.stopPropagation(); openSessMenu({ live: true, s }, more); } }, '⋯');
      const row = h('div', { class: 'row' + (s.id === state.sessionId ? ' current' : ''), onclick: () => connect(s.id) },
        h('span', { class: 'dot ' + s.status }),
        h('div', { class: 'grow' }, h('div', { class: 'main' }, s.title || baseName(s.cwd)), h('div', { class: 'sub' }, baseName(s.cwd) + ' · ' + (STATUS_KO[s.status] || s.status))),
        s.pendingPermissions.length ? h('span', { class: 'badge-wait' }, '승인 ' + s.pendingPermissions.length) : null,
        more);
      longPress(row, () => openSessMenu({ live: true, s }, more));
      return row;
    }) : [h('div', { class: 'empty-note' }, '실행 중인 세션 없음')]));
  } catch (e) { toast(e.message); }
  if (hs.q) { renderSearch(); return; }
  try {
    const { sessions } = await api('GET', '/api/history?' + q({ cwd, limit: 40 }));
    if (seq !== refreshSeq) return;
    const past = sessions.filter((s) => !liveIds.has(s.id));
    $('#hist-list').replaceChildren(...(past.length ? past.map((s) => {
      const more = h('button', { class: 'x', title: '대화 메뉴', 'aria-label': '대화 메뉴', onclick: (ev) => { ev.stopPropagation(); openSessMenu({ live: false, s }, more); } }, '⋯');
      const row = h('div', { class: 'row' + (s.id === state.sessionId ? ' current' : ''), onclick: () => resumeSession(s.id) },
        h('div', { class: 'grow' }, h('div', { class: 'main' }, s.name || s.preview || '(내용 없음)'), h('div', { class: 'sub' }, fmtAgo(s.mtime))),
        more);
      longPress(row, () => openSessMenu({ live: false, s }, more));
      return row;
    }) : [h('div', { class: 'empty-note' }, '이 폴더의 지난 대화 없음')]));
  } catch (e) { $('#hist-list').replaceChildren(h('div', { class: 'empty-note' }, e.message)); }
}

// ------------------------------------------------------------------ search past conversations

const hs = { q: '', seq: 0, timer: null, data: null, busy: false };
function markHit(text, needle) {
  const t = String(text || '');
  const i = needle ? t.toLowerCase().indexOf(needle.toLowerCase()) : -1;
  if (i < 0) return [t];
  return [t.slice(0, i), h('mark', null, t.slice(i, i + needle.length)), t.slice(i + needle.length)];
}
async function runSearch(qv) {
  hs.q = qv;
  const seq = ++hs.seq;
  hs.busy = true; renderSearch();
  try {
    const r = await api('GET', '/api/history/search?' + q({ q: qv, limit: 40 }));
    if (seq !== hs.seq) return;
    hs.data = r;
  } catch (e) { if (seq === hs.seq) hs.data = { error: e.message }; }
  if (seq === hs.seq) { hs.busy = false; renderSearch(); }
}
function renderSearch() {
  const r = hs.data;
  $('#hist-cwd').textContent = hs.busy ? `'${hs.q}' 찾는 중…`
    : r && r.error ? '검색 실패'
      : r ? `'${hs.q}' · 모든 폴더 · ${r.results.length}개` + (r.partial === 'limit' ? ' (앞의 것만 표시)' : r.partial ? ` (최근 ${r.scanned}개 대화까지만 찾음)` : '') : '';
  if (hs.busy && !r) { $('#hist-list').replaceChildren(); return; }
  if (!r) return;
  if (r.error) { $('#hist-list').replaceChildren(h('div', { class: 'empty-note' }, r.error)); return; }
  $('#hist-list').replaceChildren(...(r.results.length ? r.results.map((s) => {
    const more = h('button', { class: 'x', title: '대화 메뉴', 'aria-label': '대화 메뉴', onclick: (ev) => { ev.stopPropagation(); openSessMenu({ live: false, s }, more); } }, '⋯');
    const open = () => { if (s.live) connect(s.id); else resumeSession(s.id, false, s.cwd); closeOverlays(); };
    const where = [s.cwd ? baseName(s.cwd) : null, fmtAgo(s.mtime), s.hits > 1 ? s.hits + '곳' : null, s.live ? '실행 중' : null].filter(Boolean).join(' · ');
    const row = h('div', { class: 'row search-row' + (s.id === state.sessionId ? ' current' : ''), onclick: open },
      h('div', { class: 'grow' },
        h('div', { class: 'main' }, ...markHit(s.name || s.preview || '(내용 없음)', hs.q)),
        s.snippet && s.role !== 'name' ? h('div', { class: 'snippet' }, h('span', { class: 'who' }, s.role === 'user' ? '나' : 'Claude'), ...markHit(s.snippet, hs.q)) : null,
        h('div', { class: 'sub' }, where)),
      more);
    longPress(row, () => openSessMenu({ live: false, s }, more));
    return row;
  }) : [h('div', { class: 'empty-note' }, '찾은 대화가 없습니다')]));
}
function clearSearch() {
  hs.q = ''; hs.data = null; hs.seq++; clearTimeout(hs.timer);
  $('#hist-q').value = ''; $('#hist-q-clear').classList.add('hidden');
  refreshSessions();
}
$('#hist-q').addEventListener('input', (e) => {
  if (e.isComposing) return; // Korean: search when the syllable is done
  const v = e.target.value.trim();
  $('#hist-q-clear').classList.toggle('hidden', !e.target.value);
  clearTimeout(hs.timer);
  if (v.length < 2) { if (hs.q) clearSearch(); return; }
  hs.timer = setTimeout(() => runSearch(v), 450);
});
$('#hist-q').addEventListener('compositionend', (e) => e.target.dispatchEvent(new Event('input')));
$('#hist-q').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') clearSearch();
  if (e.key === 'Enter' && !e.isComposing) { const v = e.target.value.trim(); if (v.length >= 2) { clearTimeout(hs.timer); runSearch(v); } e.target.blur(); }
});
$('#hist-q-clear').addEventListener('click', clearSearch);
