// Pocket Code web UI: Bottom sheets: model and mode, usage, MCP, account, update, changed files, health check.
// One of several classic scripts (ui/js/, order in index.html) sharing one global scope.
'use strict';

// ------------------------------------------------------------------ model, effort, permission mode

const EFFORT_KO = { low: '낮음', medium: '중간', high: '높음', xhigh: '매우 높음', max: '최대' };
const MODES = [
  { id: 'manual', short: '항상 묻기', name: '항상 묻기', desc: '도구를 쓸 때마다 앱에서 승인합니다' },
  { id: 'acceptEdits', short: '편집 자동', name: '편집 자동 승인', desc: '파일 수정은 바로 하고, 명령 실행은 묻습니다' },
  { id: 'plan', short: '계획', name: '계획 모드', desc: '살펴보고 계획만 세웁니다. 아무것도 바꾸지 않습니다' },
  { id: 'auto', short: '자동', name: '자동', desc: 'Claude가 판단해 진행하고, 위험해 보이는 것만 묻습니다' },
  { id: 'bypassPermissions', short: '모두 허용', name: '모든 권한 허용', desc: '하나도 묻지 않고 바로 실행합니다. 지우기 같은 되돌리기 어려운 명령도 그대로 하니 주의하세요', userOnly: true },
];
// Who Claude runs as: the open session's, or what a new session would use.
function runAsNow() {
  if (state.sessionId && state.status !== 'exited' && state.curRunAs) return state.curRunAs;
  const ra = state.info && state.info.runAs;
  if (!ra) return 'user';
  return ra.choice ? (prefs.runAs || ra.default) : ra.default;
}
const modeInfo = (id) => MODES.find((m) => m.id === id) || { id, short: id, name: id, desc: '' };

// What the chips show: the open session's settings, or the defaults for a new one.
function shown() {
  if (state.sessionId && state.cur) return state.cur;
  return { model: prefs.model || null, resolvedModel: null, effort: prefs.effort || null, permissionMode: prefs.mode || 'manual' };
}

function selectedModel(cur) {
  const want = cur.model || 'default';
  return state.models.find((m) => m.value === want)
    || state.models.find((m) => m.resolvedModel === want || m.resolvedModel === cur.resolvedModel) || null;
}

// "Default (recommended)" is shown by the model it stands for, e.g. "Opus 5.5".
function modelName(cur) {
  const m = selectedModel(cur);
  const resolved = cur.resolvedModel || (m && m.resolvedModel);
  if (m && m.value !== 'default') return m.displayName;
  const same = resolved && state.models.find((x) => x.value !== 'default' && x.resolvedModel === resolved);
  if (same) return same.displayName;
  if (resolved) return resolved.replace(/^claude-/, '');
  return m ? '기본 모델' : (cur.model || '기본 모델');
}

function renderChips() {
  const cur = shown();
  const m = selectedModel(cur);
  const effort = m && !m.supportsEffort ? null : cur.effort;
  const chip = $('#chip-model');
  chip.replaceChildren(h('b', null, modelName(cur)), effort ? ' ' + (EFFORT_KO[effort] || effort) : '', ' ▾');
  const mode = modeInfo(cur.permissionMode || 'manual');
  const cm = $('#chip-mode');
  cm.replaceChildren('권한: ', h('b', null, mode.short), ' ▾');
  cm.classList.toggle('warn', cur.permissionMode && cur.permissionMode !== 'manual');
}

async function loadModels() {
  try { state.models = (await api('GET', '/api/models')).models || []; } catch { /* keep what we have */ }
  renderChips();
  if (sheetKind === 'model') renderSheet();
}

// Changes go to the running session right away (from its next turn) and are kept
// as the defaults for new sessions too.
async function applySetting(change) {
  const keep = () => {
    if (change.model != null) prefs.model = change.model;
    if (change.effort != null) prefs.effort = change.effort;
    if (change.permissionMode != null) prefs.mode = change.permissionMode;
    savePrefs();
  };
  if (!state.sessionId || state.status === 'exited' || !state.cur) { keep(); renderChips(); return true; }
  const id = state.sessionId; // the user may switch sessions while this runs
  const take = (s) => {
    if (id !== state.sessionId) return;
    state.cur = { model: s.model, resolvedModel: s.resolvedModel, effort: s.effort, permissionMode: s.permissionMode };
    renderChips();
  };
  try {
    take(await api('POST', `/api/sessions/${id}/settings`, change));
    keep();
    return true;
  } catch (e) {
    toast('바꾸지 못했습니다: ' + e.message);
    // Part of the change may still have happened: show what the session really uses.
    try { take(await api('GET', '/api/sessions/' + id)); } catch { renderChips(); }
    return false;
  }
}

// ------------------------------------------------------------------ sheet (bottom sheet on the phone, popover when wide)

let sheetKind = null; let sheetAnchor = null;
function openSheet(kind, anchor) {
  sheetKind = kind; sheetAnchor = anchor;
  // Wide screens place the sheet beside its drawer row: unfold the settings if the row is folded away.
  if (isWide() && anchor && anchor.closest && anchor.closest('#foot-more')) setFootOpen(true);
  renderSheet();
  $('#sheet').classList.remove('hidden'); $('#sheet-scrim').classList.remove('hidden');
  for (const c of document.querySelectorAll('.chip, .ring')) c.classList.toggle('on', c === anchor);
  placeSheet();
}
function closeSheet() {
  sheetKind = null;
  $('#sheet').classList.add('hidden'); $('#sheet-scrim').classList.add('hidden');
  for (const c of document.querySelectorAll('.chip, .ring')) c.classList.remove('on');
}
function placeSheet() {
  const sh = $('#sheet');
  if (!isWide() || !sheetAnchor || !sheetAnchor.offsetParent) { sh.style.left = sh.style.bottom = ''; return; }
  const r = sheetAnchor.getBoundingClientRect();
  sh.style.bottom = Math.round(window.innerHeight - r.top + 8) + 'px';
  sh.style.left = Math.round(Math.max(8, Math.min(window.innerWidth - 348, r.right - 340))) + 'px';
}
function renderSheet() {
  const el = $('#sheet');
  if (sheetKind === 'model') el.replaceChildren(...modelSheet());
  else if (sheetKind === 'mode') el.replaceChildren(...modeSheet());
  else if (sheetKind === 'usage') el.replaceChildren(...usageSheet());
  else if (sheetKind === 'mcp') el.replaceChildren(...mcpSheet());
  else if (sheetKind === 'account') el.replaceChildren(...accountSheet());
  else if (sheetKind === 'outline') el.replaceChildren(...outlineSheet());
  else if (sheetKind === 'edmore') el.replaceChildren(...edMoreSheet());
  else if (sheetKind === 'hits') el.replaceChildren(...hitsSheet());
  else if (sheetKind === 'attach') el.replaceChildren(...attachSheet());
  else if (sheetKind === 'update') el.replaceChildren(...updateSheet());
  else if (sheetKind === 'lspinfo') el.replaceChildren(...lspInfoSheet());
  else if (sheetKind === 'changes') el.replaceChildren(...changesSheet());
  else if (sheetKind === 'doctor') el.replaceChildren(...doctorSheet());
  else if (sheetKind === 'sessmenu') el.replaceChildren(...sessMenuSheet());
  else if (sheetKind === 'debug') el.replaceChildren(...debugSheet());
  else if (sheetKind === 'dbgstart') el.replaceChildren(...dbgStartSheet());
  else if (sheetKind === 'dbgsnap') el.replaceChildren(...dbgSnapSheet());
  else if (sheetKind === 'dbconns') el.replaceChildren(...dbConnsSheet().filter((x) => x != null && x !== false));
  else if (sheetKind === 'dbedit') el.replaceChildren(...dbEditSheet().filter((x) => x != null && x !== false));
  else if (sheetKind === 'dbpw') el.replaceChildren(...dbPwSheet().filter((x) => x != null && x !== false));
  else if (sheetKind === 'dbconfirm') el.replaceChildren(...dbConfirmSheet().filter((x) => x != null && x !== false));
  else if (sheetKind === 'dbtables') el.replaceChildren(...dbTablesSheet().filter((x) => x != null && x !== false));
  else if (sheetKind === 'dbcell') el.replaceChildren(...dbCellSheet().filter((x) => x != null && x !== false));
  else if (sheetKind === 'dbcsv') el.replaceChildren(...dbCsvSheet().filter((x) => x != null && x !== false));
}

let showMoreModels = false;
function modelSheet() {
  const cur = shown();
  const sel = selectedModel(cur);
  const live = Boolean(state.sessionId && state.status !== 'exited');
  const out = [h('div', { class: 'sheet-title' }, '모델', h('span', { class: 'muted' }, live ? '다음 요청부터 적용' : '새 세션에 적용'))];
  if (!state.models.length) {
    out.push(h('div', { class: 'sheet-note' }, '세션을 한 번 시작하면 모델 목록이 나옵니다.'));
    return out;
  }
  const row = (m) => h('button', { class: 'opt-row' + (sel === m ? ' sel' : ''), onclick: async () => {
    if (sel !== m && await applySetting({ model: m.value })) renderSheet();
  } },
  h('span', { class: 'check' }, sel === m ? '✓' : ''),
  h('div', { class: 'grow' }, h('div', { class: 'main' }, m.value === 'default' ? '기본값 (' + modelName({ model: 'default', resolvedModel: m.resolvedModel }) + ')' : m.displayName),
    m.description ? h('div', { class: 'sub' }, m.description) : null));
  const main = state.models.filter((m) => !m.overflow);
  const more = state.models.filter((m) => m.overflow);
  out.push(...main.map(row));
  if (more.length) {
    const open = showMoreModels || more.includes(sel);
    out.push(h('button', { class: 'opt-row', onclick: () => { showMoreModels = !open; renderSheet(); } },
      h('span', { class: 'check' }, ''), h('div', { class: 'grow' }, h('div', { class: 'main' }, '더 많은 모델')), h('span', { class: 'key' }, open ? '▴' : '▾')));
    if (open) out.push(...more.map(row));
  }
  const levels = sel && sel.supportsEffort ? sel.supportedEffortLevels : [];
  if (levels.length) {
    out.push(h('div', { class: 'sheet-sep' }), h('div', { class: 'sheet-label' }, h('span', null, '노력'), h('span', null, '높을수록 깊이 생각하고 느려집니다')));
    const curEffort = cur.effort; // unknown: nothing marked, so every level can be picked
    out.push(h('div', { class: 'seg' }, ...levels.map((l) => h('button', { class: l === curEffort ? 'sel' : '', onclick: async () => {
      if (l !== curEffort && await applySetting({ effort: l })) renderSheet();
    } }, EFFORT_KO[l] || l))));
  }
  return out;
}

function modeSheet() {
  const cur = shown();
  const live = Boolean(state.sessionId && state.status !== 'exited');
  const out = [h('div', { class: 'sheet-title' }, '권한 모드', h('span', { class: 'muted' }, live ? '바로 적용' : '새 세션에 적용'))];
  for (const m of MODES) {
    if (m.userOnly && runAsNow() === 'root' && cur.permissionMode !== m.id) continue;
    out.push(h('button', { class: 'opt-row' + (cur.permissionMode === m.id ? ' sel' : ''), onclick: async () => {
      if (cur.permissionMode !== m.id && await applySetting({ permissionMode: m.id })) renderSheet();
    } }, h('span', { class: 'check' }, cur.permissionMode === m.id ? '✓' : ''),
    h('div', { class: 'grow' }, h('div', { class: 'main' }, m.name), h('div', { class: 'sub' }, m.desc))));
  }
  if (cur.permissionMode && !MODES.some((m) => m.id === cur.permissionMode)) {
    out.push(h('div', { class: 'sheet-note' }, '지금 모드: ' + cur.permissionMode));
  }
  const ra = state.info && state.info.runAs;
  if (ra && ra.choice) {
    const who = runAsNow();
    out.push(h('div', { class: 'sheet-title' }, 'Claude 실행 계정', h('span', { class: 'muted' }, live ? '이 세션: ' + (who === 'root' ? 'root' : '일반 사용자') : '새 세션에 적용')));
    if (live) out.push(h('div', { class: 'sheet-note' }, '실행 계정은 새 세션부터 바꿀 수 있습니다.'));
    else {
      for (const [id, name, desc] of [['user', '일반 사용자 (' + (ra.user || 'uid 1000') + ')', '권장. 모든 권한 허용 모드를 쓸 수 있습니다. apt 같은 root 전용 명령은 앱 터미널에서 직접 하세요'],
        ['root', 'root', 'apt 설치처럼 root가 필요한 일을 Claude가 직접 합니다. 모든 권한 허용 모드는 쓸 수 없습니다']]) {
        out.push(h('button', { class: 'opt-row' + (who === id ? ' sel' : ''), onclick: () => {
          prefs.runAs = id;
          if (id === 'root' && prefs.mode === 'bypassPermissions') prefs.mode = 'manual';
          savePrefs(); renderChips(); renderSheet();
        } }, h('span', { class: 'check' }, who === id ? '✓' : ''), h('div', { class: 'grow' }, h('div', { class: 'main' }, name), h('div', { class: 'sub' }, desc))));
      }
    }
  }
  if (state.info && typeof state.info.promptSuggestions === 'boolean') {
    const on = state.info.promptSuggestions;
    out.push(h('div', { class: 'sheet-title' }, '다음 요청 제안', h('span', { class: 'muted' }, '화면은 바로, 사용량은 새 세션부터')));
    for (const [val, name, desc] of [[true, '켜기', 'Claude가 답한 뒤 다음에 보낼 만한 요청을 입력창에 흐리게 보여 줍니다. ↵ 버튼이나 입력창을 오른쪽으로 쓸어서(키보드는 Tab) 넣고, 고치거나 그대로 보냅니다. 끈 채로 시작한 대화는 세션을 닫고 이어가면 나옵니다'],
      [false, '끄기', '제안이 화면에서 바로 사라집니다. 답변마다 제안을 만드는 짧은 요청은 새로 시작하는 세션부터 나가지 않아 사용량이 조금 줄어듭니다']]) {
      out.push(h('button', { class: 'opt-row' + (on === val ? ' sel' : ''), onclick: async () => {
        if (on === val) return;
        try {
          const r = await api('POST', '/api/prefs', { promptSuggestions: val });
          state.info.promptSuggestions = r.promptSuggestions;
        } catch (e) { toast('바꾸지 못했습니다: ' + e.message); return; }
        renderSuggestion(); renderSheet();
      } }, h('span', { class: 'check' }, on === val ? '✓' : ''), h('div', { class: 'grow' }, h('div', { class: 'main' }, name), h('div', { class: 'sub' }, desc))));
    }
  }
  return out;
}

// ------------------------------------------------------------------ plan usage

const LIMIT_KO = { session: '5시간 제한', weekly_all: '주간 · 모든 모델', weekly_opus: '주간 · Opus', weekly_sonnet: '주간 · Sonnet' };
const limitName = (l) => LIMIT_KO[l.kind] || String(l.kind || '제한').replace(/_/g, ' ');

function fmtReset(iso) {
  if (!iso) return '';
  const d = new Date(iso); if (isNaN(d)) return '';
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const day = '일월화수목금토'[d.getDay()];
  return (sameDay ? '' : `${d.getMonth() + 1}/${d.getDate()}(${day}) `) + fmtClock(d) + '에 초기화';
}
const pctClass = (p) => (p >= 100 ? 'full' : p >= 80 ? 'warn' : '');

let usageBusy = false;
async function fetchUsage() {
  if (usageBusy || !state.info) return;
  usageBusy = true;
  try {
    const r = await api('GET', '/api/usage' + (state.sessionId ? '?' + q({ session: state.sessionId }) : ''));
    if (r.data) state.usage = r;
  } catch { /* keep the last numbers */ }
  finally { usageBusy = false; }
  renderUsage();
  if (sheetKind === 'usage') renderSheet();
}

function renderUsage() {
  const d = state.usage && state.usage.data;
  const ring = $('#btn-usage');
  const sess = d && d.limits.find((l) => l.kind === 'session');
  const p = sess ? Math.max(0, Math.min(100, sess.percent)) : 0;
  $('#ring-fg').style.strokeDasharray = `${(p * 0.88).toFixed(1)} 88`;
  ring.className = 'ring ' + (sess ? pctClass(p) : 'unknown');
  ring.title = sess ? `5시간 제한 ${Math.round(p)}%` : '사용량';
  $('#usage-mini').textContent = d ? d.limits.slice(0, 2).map((l) => (l.kind === 'session' ? '5시간 ' : l.group === 'weekly' ? '주간 ' : '') + Math.round(l.percent) + '%').join(' · ') : '';
}

function usageSheet() {
  const u = state.usage; const d = u && u.data;
  const plan = d && d.plan ? d.plan.charAt(0).toUpperCase() + d.plan.slice(1) : '';
  const out = [h('div', { class: 'sheet-title' }, '사용량' + (plan ? ' · ' + plan : ''),
    h('button', { class: 'btn small', onclick: () => { fetchUsage(); toast('새로 고치는 중…'); } }, '새로 고침'))];
  if (!d) {
    out.push(h('div', { class: 'sheet-note' }, '세션이 실행 중일 때 Claude에게서 받아 옵니다. 세션을 시작한 뒤 다시 열어 보세요.'));
    return out;
  }
  if (!d.limits.length) out.push(h('div', { class: 'sheet-note' }, '이 계정은 사용량 제한 정보가 없습니다.'));
  for (const l of d.limits) {
    const p = Math.max(0, Math.min(100, l.percent));
    const bar = h('span'); bar.style.width = p + '%'; // CSSOM: the page CSP blocks style attributes
    out.push(h('div', { class: 'usage-row' },
      h('div', { class: 'top' }, h('span', null, limitName(l)), h('span', { class: 'muted' }, fmtReset(l.resetsAt) + '  ' + Math.round(l.percent) + '%')),
      h('div', { class: 'bar ' + pctClass(p) }, bar)));
  }
  out.push(h('div', { class: 'sheet-note' }, (u.stale ? '실행 중인 세션이 없어 마지막으로 받은 값입니다 · ' : '') + fmtAgo(u.at) + ' 기준'));
  return out;
}

// ------------------------------------------------------------------ connected services (MCP)

const MCP_STATUS = {
  connected: { name: '연결됨', cls: 'ok' }, pending: { name: '연결 중', cls: 'warn' },
  'needs-auth': { name: '인증 필요', cls: 'warn' }, failed: { name: '실패', cls: 'bad' }, disabled: { name: '꺼짐', cls: 'off' },
};
const CONNECTORS_URL = 'https://claude.ai/settings/connectors';
const mcpLabel = (s) => s.name.replace(/^claude\.ai /, '');
const mcpIsConnector = (s) => s.source === 'claudeai' || s.transport === 'claudeai-proxy';

let mcpBusy = false; let mcpAgain = false; let mcpPendingRetries = 0; let mcpRetryTimer = null;
const mcpActing = new Set(); // server names with an action on the way
const mcpOpen = new Set(); // server names whose tool list is shown

// Another session on screen: the old list must not show (nor its count in the drawer).
function resetMcp() {
  state.mcp = null; clearTimeout(mcpRetryTimer); mcpPendingRetries = 0;
  renderMcpMini();
  if (sheetKind === 'mcp') renderSheet();
}

async function fetchMcp() {
  if (!state.info) return;
  if (mcpBusy) { mcpAgain = true; return; } // asked while a read is on the way: read again after it
  mcpBusy = true;
  const sid = state.sessionId;
  try {
    const r = await api('GET', '/api/mcp' + (sid ? '?' + q({ session: sid }) : ''));
    if (sid === state.sessionId) state.mcp = r; else mcpAgain = true; // the session changed meanwhile
  } catch (e) { if (sheetKind === 'mcp') toast('서비스 목록을 못 받았습니다: ' + e.message); }
  finally { mcpBusy = false; }
  if (mcpAgain) { mcpAgain = false; fetchMcp(); return; }
  renderMcpMini();
  if (sheetKind === 'mcp') renderSheet();
  // Connectors come up a few seconds after a session starts: look again while any is pending.
  clearTimeout(mcpRetryTimer);
  const pending = state.mcp && !state.mcp.stale && (!state.mcp.servers.length || state.mcp.servers.some((s) => s.status === 'pending'));
  if (pending && sheetKind === 'mcp' && mcpPendingRetries < 5) { mcpPendingRetries++; mcpRetryTimer = setTimeout(fetchMcp, 3000); }
}

function renderMcpMini() {
  const m = state.mcp;
  const n = m ? m.servers.filter((s) => s.status === 'connected').length : 0;
  $('#mcp-mini').textContent = m && m.servers.length ? n + '개 연결' : '';
}

// Toggles and reconnects need the session the list came from, still running, on screen.
function mcpCanAct() {
  const m = state.mcp;
  return Boolean(m && !m.stale && m.sessionId && m.sessionId === state.sessionId && state.status !== 'exited');
}

async function mcpAction(s, action) {
  const sid = state.sessionId;
  if (!mcpCanAct() || mcpActing.has(s.name)) return;
  mcpActing.add(s.name); renderSheet();
  try {
    const r = await api('POST', '/api/sessions/' + sid + '/mcp', { action, name: s.name });
    if (sid === state.sessionId && r.servers) state.mcp = r;
    const now = r.servers && r.servers.find((x) => x.name === s.name); // no list: done, but the re-read failed
    toast(mcpLabel(s) + ': ' + (now ? (MCP_STATUS[now.status] || { name: now.status }).name : '완료'));
  } catch (e) { toast(mcpLabel(s) + ' 실패: ' + e.message); }
  finally { mcpActing.delete(s.name); }
  renderMcpMini();
  if (sheetKind === 'mcp') renderSheet();
  mcpPendingRetries = 0; setTimeout(fetchMcp, action === 'disable' ? 500 : 2000);
}

function mcpRow(s, canAct) {
  const st = MCP_STATUS[s.status] || { name: s.status, cls: 'off' };
  const busy = mcpActing.has(s.name);
  const btn = (label, action) => h('button', { class: 'btn small', disabled: !canAct || busy, onclick: (e) => { e.stopPropagation(); mcpAction(s, action); } }, busy ? '…' : label);
  let act = null;
  if (s.status === 'connected') act = btn('끄기', 'disable');
  else if (s.status === 'disabled') act = btn('켜기', 'enable');
  else if (s.status === 'failed' || s.status === 'pending') act = btn('다시 연결', 'reconnect');
  else if (s.status === 'needs-auth' && mcpIsConnector(s)) {
    act = h('a', { class: 'btn small', href: CONNECTORS_URL, target: '_blank', rel: 'noopener noreferrer' }, 'claude.ai에서 연결');
  }
  const sub = [st.name, s.tools.length ? '도구 ' + s.tools.length + '개' : null, mcpIsConnector(s) ? 'claude.ai' : '직접 추가'].filter(Boolean).join(' · ');
  const open = mcpOpen.has(s.name) && s.tools.length;
  const row = h('div', { class: 'svc-row', onclick: () => { if (!s.tools.length) return; if (mcpOpen.has(s.name)) mcpOpen.delete(s.name); else mcpOpen.add(s.name); renderSheet(); } },
    h('span', { class: 'svc-dot ' + st.cls }),
    h('div', { class: 'grow' }, h('div', { class: 'main' }, mcpLabel(s)), h('div', { class: 'sub' }, sub),
      s.error ? h('div', { class: 'sub err' }, s.error) : null,
      s.status === 'needs-auth' && !mcpIsConnector(s) ? h('div', { class: 'sub' }, 'Termux에서 claude를 실행해 /mcp로 인증하세요') : null),
    act);
  return open ? [row, h('div', { class: 'svc-tools' }, s.tools.join(', '))] : [row];
}

function mcpSheet() {
  const m = state.mcp;
  const out = [h('div', { class: 'sheet-title' }, '연결된 서비스',
    h('button', { class: 'btn small', onclick: () => { mcpPendingRetries = 0; fetchMcp(); toast('새로 고치는 중…'); } }, '새로 고침'))];
  if (!m || !m.servers.length) {
    out.push(h('div', { class: 'sheet-note' }, m && m.at
      ? '아직 불러오는 중이거나 연결된 서비스가 없습니다. claude.ai의 커넥터 설정에서 지라, 구글 드라이브 같은 서비스를 연결할 수 있습니다.'
      : '세션이 실행 중일 때 Claude에게서 받아 옵니다. 세션을 시작한 뒤 다시 열어 보세요.'));
    out.push(h('div', { class: 'sheet-note' }, h('a', { href: CONNECTORS_URL, target: '_blank', rel: 'noopener noreferrer' }, 'claude.ai 커넥터 설정 열기')));
    return out;
  }
  const canAct = mcpCanAct();
  const order = { connected: 0, pending: 1, failed: 2, 'needs-auth': 3, disabled: 4 };
  const list = [...m.servers].sort((a, b) => (order[a.status] ?? 5) - (order[b.status] ?? 5));
  for (const s of list) out.push(...mcpRow(s, canAct));
  out.push(h('div', { class: 'sheet-note' },
    m.stale ? '실행 중인 세션이 없어 마지막으로 받은 목록입니다 · ' + fmtAgo(m.at) + ' 기준'
      : (canAct ? '끄면 이 작업 폴더의 다음 세션에서도 꺼져 있습니다(PC의 Claude Code와 같은 설정). 항목을 누르면 도구 목록이 보입니다.' : '다른 세션에서 받은 목록입니다. 켜고 끄려면 그 세션을 여세요.')));
  out.push(h('div', { class: 'sheet-note' }, '새 서비스는 ', h('a', { href: CONNECTORS_URL, target: '_blank', rel: 'noopener noreferrer' }, 'claude.ai 커넥터 설정'),
    '에서 연결하거나 Termux에서 claude mcp add로 추가합니다. 추가한 뒤에는 새 세션부터 쓸 수 있습니다.'));
  return out;
}

// ------------------------------------------------------------------ Claude account (sign in from the app)
//
// The bridge runs `claude auth login` and hands over the sign-in URL. The phone's
// browser opens it; after sign-in the page shows a code, which is pasted here and
// sent back. If the browser hands the code over by itself, the poll sees "done".

const LOGIN_ACTIVE = new Set(['starting', 'waiting', 'checking']);
const AUTH_METHOD_KO = { 'claude.ai': 'Claude 구독', console_api_key: 'Console', oauth_token: '토큰', api_key: 'API 키' };
let authPollTimer = null; let authShown = '';
let loginCode = ''; let loginWanted = false; // loginWanted: "다시 로그인" pressed while signed in

// Every read and every action bumps authSeq; an answer that left before the latest
// change is dropped, so a slow poll cannot put back an older sign-in step.
let authSeq = 0;
async function fetchAuth(fresh) {
  if (!state.info) return;
  const my = ++authSeq;
  const before = state.auth && state.auth.login.state;
  try {
    const r = await api('GET', '/api/auth' + (fresh ? '?fresh=1' : ''));
    if (my !== authSeq) return; // a newer read or action owns the screen
    state.auth = r;
  } catch (e) { if (my === authSeq && sheetKind === 'account') toast('계정 상태를 못 받았습니다: ' + e.message); if (my !== authSeq) return; }
  const a = state.auth;
  if (a && before && before !== 'done' && a.login.state === 'done') {
    loginWanted = false; loginCode = '';
    toast('Claude에 로그인했습니다');
  }
  renderAuth();
  clearTimeout(authPollTimer);
  if (a && LOGIN_ACTIVE.has(a.login.state) && !document.hidden) authPollTimer = setTimeout(() => fetchAuth(), 2000);
}

function renderAuth() {
  const a = state.auth;
  $('#account-mini').textContent = !a ? '' : a.loggedIn ? (a.subscriptionType ? cap(a.subscriptionType) : '로그인됨') : a.loggedIn === false ? '로그인 필요' : '';
  $('#btn-account').classList.toggle('warn', Boolean(a && a.loggedIn === false));
  if (sheetKind !== 'account') return;
  // Re-render only on a change, so a poll does not wipe the code field while typing.
  const key = JSON.stringify([a, loginWanted]);
  if (key === authShown) return;
  authShown = key;
  renderSheet();
}
const cap = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1);

async function loginStart(method) {
  authSeq++; loginCode = '';
  state.auth = { ...(state.auth || {}), login: { state: 'starting' } };
  renderAuth();
  try {
    const l = await api('POST', '/api/auth/login', method ? { method } : {});
    state.auth = { ...state.auth, login: l };
    if (l.state === 'starting') toast('로그인 주소를 아직 못 받았습니다. 잠시 뒤 다시 확인합니다');
  } catch (e) { toast('로그인을 시작하지 못했습니다: ' + e.message); }
  fetchAuth(true);
}

async function loginSendCode() {
  const code = loginCode.trim();
  if (!code) { toast('코드를 붙여 넣으세요'); return; }
  authSeq++;
  try {
    const l = await api('POST', '/api/auth/code', { code });
    loginCode = '';
    state.auth = { ...state.auth, login: l };
    renderAuth();
  } catch (e) { toast('코드를 보내지 못했습니다: ' + e.message); }
  fetchAuth();
}

async function loginCancel() {
  authSeq++; loginWanted = false; loginCode = '';
  try { await api('POST', '/api/auth/cancel'); } catch { /* the next read shows the state */ }
  fetchAuth(true);
}

// ------------------------------------------------------------------ update
// Bridge (server + screens) and app only: no apt, no tools. The bridge downloads its
// new files from the install repo (version.json, hashed); the app restarts it through
// Termux. The app downloads its own APK and the system installer asks the user.

const upd = { info: null, checking: false, busy: '', note: '' };
function appVer() { try { return JSON.parse((NATIVE && NATIVE.appVersion && NATIVE.appVersion()) || 'null'); } catch { return null; } }
function updState() {
  const i = upd.info; const a = appVer();
  return {
    bridge: Boolean(i && i.bridge.newer),
    app: Boolean(i && i.app && a && i.app.versionCode > a.versionCode),
    appUnknown: Boolean(NATIVE && !a), // an app older than 0.5.0 cannot tell its version
  };
}
function renderUpdateMini() {
  const u = updState();
  const el = $('#update-mini');
  el.textContent = u.bridge || u.app ? '새 버전' : upd.info ? '최신' : '';
  $('#btn-update').classList.toggle('new', u.bridge || u.app);
}
async function checkUpdate(quiet) {
  if (upd.checking) return;
  upd.checking = true; if (sheetKind === 'update') renderSheet();
  try { upd.info = await api('GET', '/api/update'); store('pocketUpdateAt', String(Date.now())); upd.note = ''; }
  catch (e) { if (!quiet) upd.note = '확인하지 못했습니다: ' + e.message; }
  finally { upd.checking = false; renderUpdateMini(); if (sheetKind === 'update') renderSheet(); }
}
async function updateBridgeNow() {
  let live = [];
  try { live = (await api('GET', '/api/sessions')).sessions.filter((s) => s.status !== 'exited'); } catch { /* ask anyway */ }
  const busy = live.filter((s) => s.status === 'busy' || (s.pendingPermissions || []).length);
  if (busy.length && !confirm(`작업 중인 세션이 ${busy.length}개 있습니다. 브리지를 다시 시작하면 끊깁니다. 계속할까요?`)) return;
  upd.busy = 'bridge'; upd.note = '브리지 파일을 내려받는 중…'; renderSheet();
  try {
    const r = await api('POST', '/api/update/bridge', {});
    if (!r.updated) { upd.note = '이미 최신입니다'; return; }
    if (NATIVE && NATIVE.restartBridge) {
      upd.note = `브리지 ${r.version} 설치됨. 다시 시작합니다…`; renderSheet();
      setTimeout(() => NATIVE.restartBridge(), 600); // the app reloads the page when the bridge is back
    } else {
      upd.note = `브리지 ${r.version} 설치됨. Termux에서 pocket-bridge restart 를 실행하면 적용됩니다.`;
    }
  } catch (e) { upd.note = '업데이트 실패: ' + e.message; }
  finally { if (upd.busy === 'bridge') upd.busy = ''; renderSheet(); }
}
function updateAppNow() {
  const i = upd.info;
  if (!i || !i.app) return;
  if (NATIVE && NATIVE.updateApp) {
    upd.busy = 'app'; upd.note = '앱을 내려받는 중…'; renderSheet();
    NATIVE.updateApp(i.app.url, i.app.sha256);
  } else if (NATIVE) {
    // Apps before 0.5.0: the link opens in the phone's browser, which downloads the APK.
    upd.note = '브라우저에서 내려받은 PocketCode.apk 를 눌러 설치하세요.'; renderSheet();
    location.assign(i.app.url);
  } else {
    upd.note = '휴대폰에서 설치 페이지의 PocketCode.apk 를 받으세요.'; renderSheet();
  }
}
window.pocketOnAppUpdate = function (r) {
  upd.note = r.message || '';
  if (r.state !== 'confirm') upd.busy = '';
  if (sheetKind === 'update') renderSheet(); else if (r.message) toast(r.message);
};
function updateSheet() {
  const i = upd.info; const u = updState(); const a = appVer();
  const out = [h('div', { class: 'sheet-title' }, '업데이트',
    h('button', { class: 'btn small', disabled: upd.checking || Boolean(upd.busy), onclick: () => checkUpdate(false) }, upd.checking ? '확인 중…' : '다시 확인'))];
  if (!i) { out.push(h('div', { class: 'sheet-note' }, upd.note || (upd.checking ? '최신 버전을 확인하는 중…' : ''))); return out; }
  const row = (name, cur, latest, newer, onclick, busy, extra) => h('div', { class: 'svc-row' },
    h('span', { class: 'svc-dot ' + (newer ? 'warn' : 'ok') }),
    h('div', { class: 'grow' }, h('div', { class: 'main' }, name),
      h('div', { class: 'sub' }, newer ? `${cur} → ${latest}` : `${cur} · 최신`, extra ? ' · ' + extra : '')),
    newer ? h('button', { class: 'btn small primary', disabled: Boolean(upd.busy), onclick }, busy ? '진행 중…' : '업데이트') : null);
  out.push(row('브리지 (서버·화면)', i.bridge.current, i.bridge.latest, u.bridge, updateBridgeNow, upd.busy === 'bridge', u.bridge ? '다시 시작함' : ''));
  if (NATIVE && i.app) {
    if (u.appUnknown) out.push(row('앱', '버전 확인 불가', i.app.versionName, true, updateAppNow, upd.busy === 'app', '브라우저로 받기'));
    else out.push(row('앱', a.versionName, i.app.versionName, u.app, updateAppNow, upd.busy === 'app'));
  }
  if (upd.note) out.push(h('div', { class: 'sheet-note' }, upd.note));
  out.push(h('div', { class: 'sheet-note muted' }, 'apt나 개발 도구 설치 없이 브리지와 앱만 바꿉니다. 브리지를 먼저, 앱은 그다음에 업데이트하세요.'));
  return out;
}

// ------------------------------------------------------------------ changed files (±) and going back
// From Claude Code's own file checkpoints (bridge: /changes, /rewind). Only files changed
// with Claude's Edit/Write tools are known; shell commands are not tracked by the CLI.

const chg = { data: null, sid: null, loading: false, err: '', busy: '' };
const CHG_KO = { created: '새 파일', modified: '수정', deleted: '없어짐', unknown: '확인 불가' };

function changeError(e) {
  if (e.body && e.body.busy) return 'Claude가 작업 중입니다. 끝난 뒤 다시 해 주세요.';
  if (e.body && e.body.notRunning) return '대화가 실행 중이 아닙니다. 이어가기 후 다시 해 주세요.';
  if (e.body && e.body.unknown) return '이 대화 전의 사본이 없어 원래 상태를 알 수 없습니다. 직접 확인해 주세요.';
  if (e.body && e.body.canRewind === false) return '이 요청 시점의 파일 기록이 없습니다 (이 기능이 생기기 전의 요청일 수 있습니다).';
  if (e.status === 404) return '목록이 바뀌었습니다. 새로 고친 뒤 다시 해 주세요.';
  return '실패: ' + e.message;
}

function refreshOpenTabs(paths) { for (const p of paths) { const t = tabFor(p); if (t) checkTab(t); } }

async function loadChanges() {
  const sid = state.sessionId;
  if (!sid) return;
  chg.loading = true; chg.err = ''; if (sheetKind === 'changes') renderSheet();
  try { chg.data = await api('GET', `/api/sessions/${sid}/changes`); chg.sid = sid; }
  catch (e) { chg.data = null; chg.err = changeError(e); }
  finally { chg.loading = false; if (sheetKind === 'changes') renderSheet(); }
}

function changesSheet() {
  const out = [h('div', { class: 'sheet-title' }, '이 대화에서 바뀐 파일',
    h('button', { class: 'btn small', disabled: chg.loading, onclick: loadChanges }, chg.loading ? '불러오는 중…' : '새로 고침'))];
  const d = chg.sid === state.sessionId ? chg.data : null;
  if (chg.err) out.push(h('div', { class: 'sheet-note err' }, chg.err));
  else if (!d) out.push(h('div', { class: 'sheet-note' }, '불러오는 중…'));
  else if (!d.files.length) out.push(h('div', { class: 'sheet-note' }, 'Claude가 바꾼 파일이 없습니다.'));
  else {
    // The CLI counts lines for the rewind (what going back would add/remove): the other way round for "Claude changed".
    out.push(h('div', { class: 'sheet-note' }, `${d.files.length}개 파일 · 줄 +${d.deletions} −${d.insertions} · 첫 요청 "${(d.since.text || '').slice(0, 30)}" 이후`));
    for (const f of d.files) {
      out.push(h('div', { class: 'svc-row chg-row' },
        h('span', { class: 'chg-badge ' + f.status }, CHG_KO[f.status] || f.status),
        h('div', { class: 'grow', onclick: () => openChange(f) }, h('div', { class: 'main' }, baseName(f.path)), h('div', { class: 'sub' }, f.path)),
        h('button', { class: 'btn small', onclick: () => openChange(f) }, '비교'),
        f.canRevert ? h('button', { class: 'btn small', disabled: Boolean(chg.busy), onclick: () => revertChange(f) }, chg.busy === f.path ? '…' : '되돌리기') : null));
    }
    out.push(h('div', { class: 'sheet-btns' },
      h('button', { class: 'btn small danger', disabled: Boolean(chg.busy), onclick: () => rewindAsk(d.since.id, d.since.text) }, '전부 대화 시작 전으로')));
  }
  out.push(h('div', { class: 'sheet-note muted' }, 'Claude가 Edit·Write 도구로 바꾼 파일입니다. 명령(Bash)으로 바뀐 파일은 나오지 않습니다. 대화의 내 메시지를 누르면 그 요청 전으로 되돌릴 수도 있습니다. "확인 불가"는 대화 전 사본이 없는 파일이라 하나씩 되돌리기를 하지 않습니다.'));
  return out;
}

async function openChange(f) {
  const sid = state.sessionId;
  closeSheet();
  const key = 'sess-change:' + f.path;
  const old = state.tabs.find((x) => x.changeKey === key);
  if (old) closeTab(old, true);
  const t = newTab(f.path, 'diff', '변경 ' + baseName(f.path));
  t.changeKey = key;
  t.el.append(h('div', { class: 'note' }, '불러오는 중…'));
  openFiles(true); showViewer(); activateTab(t);
  try { await loadCM(); } catch { /* plain fallback */ }
  let r;
  try { r = await api('GET', `/api/sessions/${sid}/changes/file?` + q({ path: f.path })); }
  catch (e) { t.el.replaceChildren(h('div', { class: 'note' }, changeError(e))); return; }
  if (r.outside) { t.el.replaceChildren(h('div', { class: 'note' }, '허용된 폴더 밖의 파일이라 여기서는 열 수 없습니다.')); return; }
  if (r.binary || r.tooBig) { t.el.replaceChildren(h('div', { class: 'note' }, r.binary ? '바이너리 파일이라 비교할 수 없습니다.' : '파일이 커서(1 MB 넘음) 비교할 수 없습니다.')); return; }
  t.title = `대화 시작 전 → 지금 · ${f.path}${r.created ? ' (새 파일)' : ''}${r.unknown ? ' (이전 사본 없음)' : ''}${r.after == null ? ' (지금은 없음)' : ''}`;
  t.el.replaceChildren();
  const host = h('div', { class: 'ed-host' }); t.el.append(host);
  t.diff = makeDiff(host, r.before || '', r.after || '', f.path);
  renderBar();
}

async function revertChange(f) {
  const msg = f.status === 'created'
    ? `${baseName(f.path)} 은(는) 이 대화에서 Claude가 새로 만든 파일입니다. 치울까요? (브리지 휴지통 ~/.pocket-bridge/trash 로 옮기며 30일 동안 보관합니다)`
    : `${baseName(f.path)} 을(를) 이 대화를 시작하기 전 내용으로 되돌릴까요?`;
  if (!confirm(`${msg}\n\n${f.path}\n\n다음 메시지에서 Claude에게 되돌린 사실을 알려 줍니다.`)) return;
  chg.busy = f.path; renderSheet();
  try { await api('POST', `/api/sessions/${state.sessionId}/changes/revert`, { path: f.path }); toast('되돌렸습니다'); }
  catch (e) { toast(changeError(e)); }
  finally { chg.busy = ''; await loadChanges(); }
}

async function rewindAsk(id, text, btn) {
  if (!state.sessionId || state.status === 'exited') { toast('대화를 이어간 뒤에 되돌릴 수 있습니다'); return; }
  const sid = state.sessionId;
  if (btn) btn.disabled = true;
  try {
    const d = await api('POST', `/api/sessions/${sid}/rewind`, { id, dryRun: true });
    const files = d.filesChanged || [];
    if (!files.length) { toast('이 요청 뒤로 바뀐 파일이 없습니다'); return; }
    const list = files.slice(0, 8).map((f) => '· ' + shortPath(f)).join('\n') + (files.length > 8 ? `\n… 외 ${files.length - 8}개` : '');
    if (!confirm(`"${String(text || '').slice(0, 40)}" 요청 직전 상태로 파일 ${files.length}개를 되돌립니다 (그 뒤로 바뀐 줄 +${d.deletions || 0} −${d.insertions || 0}).\n\n${list}\n\n대화 내용은 그대로 남고, 다음 메시지에서 Claude에게 되돌린 사실을 알려 줍니다. 명령(Bash)으로 바뀐 파일은 되돌리지 않습니다.\n\n계속할까요?`)) return;
    const r = await api('POST', `/api/sessions/${sid}/rewind`, { id });
    toast(`파일 ${r.files.length}개를 되돌렸습니다`);
    for (const o of log().querySelectorAll('.msg-acts')) o.remove();
  } catch (e) { toast(changeError(e)); }
  finally { if (btn) btn.disabled = false; }
}

// ------------------------------------------------------------------ 상태 점검
// The bridge checks network, clock, login, limits, disk, memory, sessions and version;
// the app adds what only Android knows (notifications, battery optimisation).

const doc = { data: null, running: false, err: '', at: 0 };
const DOC_DOT = { ok: 'ok', warn: 'warn', fail: 'bad', info: 'off' };
const DOC_ICON = { ok: '✅', warn: '⚠️', fail: '❌', info: 'ℹ️' };
const FIX_LABEL = { login: '로그인', update: '업데이트', usage: '사용량', 'lsp-stop': '언어 서버 끄기', sessions: '대화 보기', tools: '도구 관리',
  'n-notif': '켜기', 'n-batt-app': '제외하기', 'n-batt-termux': '설정 열기' };

function nativeHealth() { try { return JSON.parse((NATIVE && NATIVE.healthInfo && NATIVE.healthInfo()) || 'null'); } catch { return null; } }

function nativeChecks() {
  const n = nativeHealth();
  if (!n) return [];
  const out = [{ id: 'n-notif', label: '알림', status: n.notifications ? 'ok' : 'warn',
    detail: n.notifications ? '다른 앱을 쓰는 동안에도 승인 요청과 작업 완료를 알려 줍니다' : '꺼져 있습니다. 다른 앱을 쓰는 동안 승인 요청을 놓칠 수 있습니다.', fix: n.notifications ? null : 'n-notif' },
  { id: 'n-batt-app', label: '배터리 최적화 (Pocket Code)', status: n.batteryApp ? 'ok' : 'warn',
    detail: n.batteryApp ? '제외됨' : '최적화 대상이면 화면이 꺼진 동안 알림이 늦거나 오지 않을 수 있습니다.', fix: n.batteryApp ? null : 'n-batt-app' }];
  if (n.batteryTermux != null) {
    out.push({ id: 'n-batt-termux', label: '배터리 최적화 (Termux)', status: n.batteryTermux ? 'ok' : 'warn',
      detail: n.batteryTermux ? '제외됨' : '최적화 대상이면 Android가 Termux(브리지·Claude)를 멈출 수 있습니다. Termux를 "제한 없음"으로 두세요.', fix: n.batteryTermux ? null : 'n-batt-termux' });
  }
  out.push({ id: 'n-app', label: '앱', status: 'info', detail: `Pocket Code ${n.app || '?'} · Android ${n.android || '?'}${n.termux ? ' · Termux ' + n.termux : ''}` });
  return out;
}

function doctorAll() { return [...nativeChecks(), ...((doc.data && doc.data.checks) || [])]; }

function renderDoctorMini() {
  if (!doc.data) return;
  const all = doctorAll();
  const bad = all.filter((c) => c.status === 'fail').length; const warn = all.filter((c) => c.status === 'warn').length;
  $('#doctor-mini').textContent = bad ? `문제 ${bad}` : warn ? `주의 ${warn}` : '정상';
  $('#btn-doctor').classList.toggle('new', bad + warn > 0);
}

async function runDoctor() {
  if (doc.running) return;
  doc.running = true; doc.err = ''; if (sheetKind === 'doctor') renderSheet();
  try { doc.data = await api('GET', '/api/doctor'); doc.at = Date.now(); }
  catch (e) { doc.err = '브리지에 물어보지 못했습니다: ' + e.message; }
  finally { doc.running = false; renderDoctorMini(); if (sheetKind === 'doctor') renderSheet(); }
}

function doctorFixAvailable(f) {
  if (f.startsWith('n-')) return Boolean(NATIVE && NATIVE.fixSetting);
  if (f === 'tools') return Boolean(NATIVE && NATIVE.openTools);
  return Boolean(FIX_LABEL[f]);
}

async function doctorFix(f) {
  switch (f) {
    case 'login': openAccount(); break;
    case 'update': closeSheet(); $('#btn-update').click(); break;
    case 'usage': openSheet('usage', $('#btn-usage')); fetchUsage(); break;
    case 'sessions': closeSheet(); openDrawer(true); refreshSessions(); break;
    case 'tools': NATIVE.openTools(); break;
    case 'lsp-stop':
      try { const r = await api('POST', '/api/lsp/stopall', {}); toast(`언어 서버 ${r.stopped}개를 껐습니다`); } catch (e) { toast(e.message); }
      runDoctor(); break;
    case 'n-notif': NATIVE.fixSetting('notifications'); break;
    case 'n-batt-app': NATIVE.fixSetting('battery-app'); break;
    case 'n-batt-termux': NATIVE.fixSetting('battery-termux'); break;
    default: break;
  }
}

async function restartBridgeAsk() {
  let busy = [];
  try { busy = (await api('GET', '/api/sessions')).sessions.filter((s) => s.status === 'busy' || (s.pendingPermissions || []).length); } catch { /* ask anyway */ }
  if (!confirm((busy.length ? `작업 중인 대화가 ${busy.length}개 있습니다. ` : '') + '브리지를 다시 시작할까요? 실행 중인 대화는 끊기지만, 내용은 남아 있어 이어가기로 계속할 수 있습니다.')) return;
  closeSheet();
  NATIVE.restartBridge(); // the app reloads the page when the bridge is back
}

function copyDoctor() {
  const lines = doctorAll().map((c) => `${DOC_ICON[c.status] || ''} ${c.label}: ${c.detail}`);
  copyText(`Pocket Code 상태 점검 (${new Date(doc.at || Date.now()).toLocaleString('ko-KR')})\n` + lines.join('\n'));
}

function doctorSheet() {
  const out = [h('div', { class: 'sheet-title' }, '상태 점검', h('span', { class: 'title-btns' },
    h('button', { class: 'btn small', disabled: doc.running || !doc.data, onclick: copyDoctor }, '복사'),
    h('button', { class: 'btn small', disabled: doc.running, onclick: runDoctor }, doc.running ? '점검 중…' : '다시 점검')))];
  if (doc.err) out.push(h('div', { class: 'sheet-note err' }, doc.err));
  if (!doc.data && doc.running) out.push(h('div', { class: 'sheet-note' }, '휴대폰과 브리지를 점검하는 중… (길면 30초)'));
  const all = doctorAll();
  if (doc.data) {
    const bad = all.filter((c) => c.status === 'fail').length; const warn = all.filter((c) => c.status === 'warn').length;
    out.push(h('div', { class: 'doc-sum ' + (bad ? 'bad' : warn ? 'warn' : 'ok') },
      bad ? `문제 ${bad}개${warn ? `, 주의 ${warn}개` : ''}가 있습니다. 오른쪽 버튼이 있는 것부터 고쳐 보세요.` : warn ? `주의할 점이 ${warn}개 있습니다.` : '모두 정상입니다.'));
  }
  const order = { fail: 0, warn: 1, ok: 2, info: 3 };
  for (const c of [...all].sort((a, b) => order[a.status] - order[b.status])) {
    const can = c.fix && doctorFixAvailable(c.fix);
    out.push(h('div', { class: 'svc-row doc-row' },
      h('span', { class: 'svc-dot ' + (DOC_DOT[c.status] || 'off') }),
      h('div', { class: 'grow' }, h('div', { class: 'main' }, c.label), h('div', { class: 'sub' + (c.status === 'fail' ? ' err' : '') }, c.detail)),
      can ? h('button', { class: 'btn small' + (c.status === 'fail' ? ' primary' : ''), onclick: () => doctorFix(c.fix) }, FIX_LABEL[c.fix]) : null));
  }
  if (NATIVE && NATIVE.restartBridge) {
    out.push(h('div', { class: 'sheet-sep' }), h('div', { class: 'sheet-btns' }, h('button', { class: 'btn small', onclick: restartBridgeAsk }, '브리지 다시 시작')),
      h('div', { class: 'sheet-note muted' }, '대화가 응답하지 않거나 화면이 이상할 때 써 보세요. 브리지가 아예 꺼지면 앱이 처음 화면에서 다시 켜 줍니다.'));
  }
  if (doc.at) out.push(h('div', { class: 'sheet-note muted' }, `점검 시각 ${fmtClock(new Date(doc.at))} · "복사"로 결과를 다른 사람에게 보낼 수 있습니다`));
  return out;
}

// From the app: a tapped notification opens its session; settings changed outside the page.
window.pocketOpenSession = function (id) {
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) return;
  if (!state.info) { state.pendingOpen = id; return; } // the page is still starting: start() opens it
  closeOverlays();
  if (id !== state.sessionId) connect(id);
};
window.pocketHealthChanged = function () { renderDoctorMini(); if (sheetKind === 'doctor') renderSheet(); };

function accountSheet() {
  const a = state.auth;
  const out = [h('div', { class: 'sheet-title' }, 'Claude 계정',
    h('button', { class: 'btn small', onclick: () => { fetchAuth(true); toast('새로 고치는 중…'); } }, '새로 고침'))];
  if (!a) { out.push(h('div', { class: 'sheet-note' }, '계정 상태를 확인하는 중…')); return out; }
  const l = a.login || { state: 'idle' };
  if (a.loggedIn) {
    const org = a.orgName && !/'s Organization$/.test(a.orgName) ? a.orgName : null; // the default personal org says nothing new
    const sub = [a.subscriptionType ? cap(a.subscriptionType) + ' 플랜' : null, AUTH_METHOD_KO[a.authMethod] || a.authMethod, org].filter(Boolean).join(' · ');
    out.push(h('div', { class: 'svc-row' }, h('span', { class: 'svc-dot ok' }),
      h('div', { class: 'grow' }, h('div', { class: 'main' }, a.email || '로그인됨'), h('div', { class: 'sub' }, sub)),
      LOGIN_ACTIVE.has(l.state) || loginWanted ? null : h('button', { class: 'btn small', onclick: () => { loginWanted = true; renderAuth(); } }, '다시 로그인')));
    if (l.state === 'done' && state.sessionId) {
      out.push(h('div', { class: 'sheet-note' }, '로그인 전에 시작한 세션은 예전 계정 상태 그대로입니다. ',
        h('button', { class: 'btn small', onclick: () => { closeSheet(); startNew(currentCwd()); } }, '새 세션')));
    }
    if (!loginWanted && !LOGIN_ACTIVE.has(l.state)) return out;
  } else if (a.loggedIn === false) {
    out.push(h('div', { class: 'svc-row' }, h('span', { class: 'svc-dot bad' }),
      h('div', { class: 'grow' }, h('div', { class: 'main' }, '로그인되어 있지 않습니다'), h('div', { class: 'sub' }, '로그인해야 Claude와 대화할 수 있습니다'))));
  } else {
    out.push(h('div', { class: 'sheet-note' }, '상태를 확인하지 못했습니다' + (a.error ? ': ' + a.error : '')));
  }
  out.push(h('div', { class: 'sheet-sep' }), ...loginSteps(l));
  return out;
}

// The CLI's usual answers in Korean; anything else is shown as it came.
function loginMsgKo(m) {
  if (/full code|including the #/i.test(m)) return '코드가 잘렸습니다. 가운데 # 을 포함해 전체를 복사해 붙여 넣으세요.';
  if (/wasn.t accepted|expired|already used/i.test(m)) return '코드가 맞지 않거나 만료되었습니다. 다시 로그인해 새 코드를 받으세요.';
  if (/within 10 minutes/i.test(m)) return '10분 안에 코드를 받지 못했습니다.';
  if (/did not finish/i.test(m)) return '로그인이 끝나지 않았습니다.';
  return m;
}

function loginSteps(l) {
  if (l.state === 'starting') return [h('div', { class: 'sheet-note' }, '로그인 주소를 받는 중…')];
  if (l.state === 'checking') return [h('div', { class: 'sheet-note' }, '확인 중…')];
  if (l.state === 'waiting') {
    const input = h('input', { class: 'code-input', type: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', placeholder: '여기에 코드 붙여넣기',
      oninput: (e) => { loginCode = e.target.value; }, onkeydown: (e) => { if (e.key === 'Enter' && !e.isComposing) loginSendCode(); } });
    input.value = loginCode;
    return [
      l.message ? h('div', { class: 'sheet-note err' }, loginMsgKo(l.message)) : null,
      h('div', { class: 'login-step' }, h('span', { class: 'num' }, '1'), h('div', { class: 'grow' }, '브라우저에서 Claude 계정으로 로그인하고 승인합니다.'),
        h('a', { class: 'btn small primary', href: l.url, target: '_blank', rel: 'noopener noreferrer' }, '브라우저 열기')),
      h('div', { class: 'login-step' }, h('span', { class: 'num' }, '2'), h('div', { class: 'grow' }, '화면에 나온 코드를 복사해 아래에 붙여 넣습니다. 브라우저가 알아서 끝내면 이 화면이 저절로 바뀝니다.')),
      h('div', { class: 'code-row' }, input, h('button', { class: 'btn small primary', onclick: loginSendCode }, '확인')),
      h('div', { class: 'sheet-note' }, h('button', { class: 'btn small', onclick: loginCancel }, '취소'), '  10분 안에 마쳐야 합니다'),
    ];
  }
  const out = [];
  // A cancel needs no note: the person pressed it (or it was an earlier attempt).
  const why = { failed: '로그인하지 못했습니다', timeout: '시간이 지나 로그인을 멈췄습니다' }[l.state];
  if (why) out.push(h('div', { class: 'sheet-note err' }, why + (l.message ? ' — ' + loginMsgKo(l.message) : '')));
  out.push(h('div', { class: 'login-actions' },
    h('button', { class: 'btn primary', onclick: () => loginStart('claudeai') }, why ? '다시 로그인' : 'Claude 구독으로 로그인'),
    h('button', { class: 'btn small', onclick: () => loginStart('console') }, 'Console(API) 계정')));
  if (state.auth && state.auth.loggedIn) out.push(h('div', { class: 'sheet-note' }, h('button', { class: 'btn small', onclick: () => { loginWanted = false; renderAuth(); } }, '그만두기'), '  새로 로그인하면 지금 계정을 대신합니다'));
  else out.push(h('div', { class: 'sheet-note' }, 'Pro·Max 구독이면 위 버튼, API 요금제라면 Console을 고르세요.'));
  return out;
}
