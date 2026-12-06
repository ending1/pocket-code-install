// Pocket Code web UI. Served by pocket-bridge from the same origin; works in the
// Android WebView (token comes from window.PocketNative) and in a phone browser
// (token pasted once, kept in localStorage).
'use strict';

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
function renderMarkdown(text) {
  const frag = document.createDocumentFragment();
  const parts = text.split(/```/);
  parts.forEach((part, i) => {
    if (i % 2 === 1) {
      const nl = part.indexOf('\n');
      const code = nl >= 0 ? part.slice(nl + 1) : part;
      frag.append(h('pre', null, h('code', null, code.replace(/\n$/, ''))));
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

// ------------------------------------------------------------------ layout
// Phone: the session list is a drawer (☰) and the file browser a panel (📁), both
// sliding over the chat. Wide (>= 900px: DeX, tablet, desktop): both sit beside
// the chat; sizes and open/closed state are remembered per device.

const WIDE = window.matchMedia('(min-width: 900px)');
const isWide = () => document.body.classList.contains('wide');

function setPane(side, open) {
  document.body.classList.toggle('hide-' + side, !open);
  $(side === 'left' ? '#btn-menu' : '#btn-files').classList.toggle('on', open);
  store('pocketPane-' + side, open ? '1' : '0');
  if (open) onPaneOpened(side);
}
const paneOpen = (side) => !document.body.classList.contains('hide-' + side);

function onPaneOpened(side) {
  if (!state.info) return;
  if (side === 'left') refreshSessions();
  if (side === 'right' && !state.filesPath) openDir(currentCwd());
}

function updateScrim() {
  const any = !isWide() && (document.body.classList.contains('drawer-open') || document.body.classList.contains('files-open'));
  $('#scrim').classList.toggle('hidden', !any);
}
function drawerOpen() { return isWide() ? paneOpen('left') : document.body.classList.contains('drawer-open'); }
function filesOpen() { return isWide() ? paneOpen('right') : document.body.classList.contains('files-open'); }

function openDrawer(open = true) {
  if (isWide()) { setPane('left', open); return; }
  document.body.classList.toggle('drawer-open', open);
  if (open) { document.body.classList.remove('files-open'); onPaneOpened('left'); }
  updateScrim();
}
function openFiles(open = true) {
  if (!open && !closeViewer()) return; // the viewer lives inside the panel
  if (isWide()) { setPane('right', open); return; }
  document.body.classList.toggle('files-open', open);
  if (open) { document.body.classList.remove('drawer-open'); onPaneOpened('right'); }
  updateScrim();
}
// On the phone, the panels close once their job is done (a session picked, a file attached).
function closeOverlays() {
  if (isWide()) return;
  if (document.body.classList.contains('files-open') && !closeViewer()) return;
  document.body.classList.remove('drawer-open', 'files-open'); updateScrim();
}

function applyLayout() {
  const wide = WIDE.matches;
  document.body.classList.toggle('wide', wide);
  document.body.classList.remove('drawer-open', 'files-open');
  updateScrim();
  if (wide) {
    for (const side of ['left', 'right']) {
      const saved = load('pocketPane-' + side);
      setPane(side, saved == null ? side === 'left' : saved === '1');
    }
  } else {
    $('#btn-menu').classList.remove('on'); $('#btn-files').classList.remove('on');
  }
}

for (const sp of document.querySelectorAll('.splitter')) {
  const key = sp.dataset.var;
  const saved = load('pocketSplit' + key);
  if (saved) document.documentElement.style.setProperty(key, saved);
  sp.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    sp.setPointerCapture(ev.pointerId);
    sp.classList.add('drag'); document.body.classList.add('dragging');
    const move = (e) => {
      const W = window.innerWidth;
      const px = sp.dataset.side === 'left' ? e.clientX : W - e.clientX;
      const max = sp.dataset.side === 'left' ? W * 0.4 : W * 0.65;
      document.documentElement.style.setProperty(key, Math.round(Math.max(200, Math.min(max, px))) + 'px');
    };
    const up = () => {
      sp.removeEventListener('pointermove', move); sp.removeEventListener('pointerup', up);
      sp.classList.remove('drag'); document.body.classList.remove('dragging');
      store('pocketSplit' + key, document.documentElement.style.getPropertyValue(key));
    };
    sp.addEventListener('pointermove', move); sp.addEventListener('pointerup', up);
  });
  sp.addEventListener('dblclick', () => { document.documentElement.style.removeProperty(key); store('pocketSplit' + key, null); });
}

WIDE.addEventListener('change', () => { applyLayout(); closeSheet(); });
applyLayout();
// Keep the session list (status dots, pending approvals) fresh while it is on screen.
setInterval(() => { if (drawerOpen() && state.info && !document.hidden) refreshSessions(); }, 10000);

// ------------------------------------------------------------------ status

function setStatus(status, ts) {
  if (status === 'busy' && state.status !== 'busy') state.busySince = ts || Date.now();
  state.status = status;
  $('#status-dot').className = 'dot ' + (status || 'none');
  $('#btn-stop').classList.toggle('hidden', status !== 'busy');
  if (status !== 'busy') {
    // Turn over: anything still marked running did not report a result.
    for (const card of state.toolCards.values()) if (card.classList.contains('running')) finishTool(card, '결과 없음');
  }
  tick();
  updateKeepOn();
}

function fmtElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? s + '초' : Math.floor(s / 60) + '분 ' + String(s % 60).padStart(2, '0') + '초';
}

// Once a second: refresh the "working" bar and the elapsed time on running tools,
// so a long command never looks like a frozen app.
function tick() {
  const bar = $('#working');
  if (state.status !== 'busy') { bar.classList.add('hidden'); return; }
  const now = Date.now();
  let what = 'Claude 작업 중';
  const pending = [...state.permCards.values()].some((c) => !c.classList.contains('done'));
  const running = [...state.toolCards.values()].filter((c) => c.classList.contains('running'));
  const doing = running.filter((c) => c.dataset.name !== 'TodoWrite');
  if (pending) what = '승인을 기다리는 중';
  else if (doing.length) what = workingWords(doing[doing.length - 1]);
  if (!pending && state.todos) {
    const done = state.todos.filter((t) => t.status === 'completed').length;
    const cur = state.todos.find((t) => t.status === 'in_progress');
    if (done < state.todos.length) what = `할 일 ${done}/${state.todos.length}` + (cur ? ' · ' + (cur.activeForm || cur.content) : '') + (doing.length ? ' · ' + toolLabel(doing[doing.length - 1].dataset.name) : '');
  }
  $('#working-text').textContent = `${what} · ${fmtElapsed(now - (state.busySince || now))}`;
  bar.classList.remove('hidden');
  // A tool whose approval is still open has not started: say so instead of "실행 중".
  const waiting = new Set([...state.permCards.values()].filter((c) => c.answer).map((c) => c.toolUseId));
  for (const c of running) {
    $('.tool-state', c).textContent = (waiting.has(c.dataset.id) ? '승인 대기 ' : '실행 중 ') + fmtElapsed(now - Number(c.dataset.start));
  }
}
setInterval(tick, 1000);

// Commands the session's Claude process left running (background tasks, or a
// command that kept going after Claude moved on). Shown so nothing burns CPU unseen.
async function pollProcs() {
  const bar = $('#procs-bar');
  if (!state.sessionId || state.status === 'exited' || document.hidden) { bar.classList.add('hidden'); return; }
  try {
    const { procs } = await api('GET', `/api/sessions/${state.sessionId}/procs`);
    if (!procs.length) { bar.classList.add('hidden'); return; }
    $('#procs-text').textContent = `실행 중인 명령 ${procs.length}개 · ${procs[procs.length - 1].cmd}`;
    bar.classList.remove('hidden');
  } catch { bar.classList.add('hidden'); }
}
setInterval(pollProcs, 5000);

function finishTool(card, label) {
  card.classList.remove('running');
  const secs = card.dataset.start ? ' · ' + fmtElapsed((Number(card.dataset.end) || Date.now()) - Number(card.dataset.start)) : '';
  $('.tool-state', card).textContent = label + secs;
}

// ------------------------------------------------------------------ chat

const log = () => $('#log');
function scrollDown(force) {
  const l = log();
  if (force || l.scrollHeight - l.scrollTop - l.clientHeight < 200) l.scrollTop = l.scrollHeight;
}
function sys(text, cls) { log().append(h('div', { class: 'sys ' + (cls || '') }, text)); scrollDown(); updateEmpty(); }
function updateEmpty() { $('#empty').classList.toggle('hidden', Boolean(state.sessionId) || log().children.length > 0); }

// Tool names in words. MCP tools (mcp__server__tool) show as "server · tool".
const TOOL_KO = {
  Bash: '명령', Read: '읽기', Edit: '수정', MultiEdit: '수정', Write: '쓰기', NotebookEdit: '노트북 수정',
  Grep: '검색', Glob: '파일 찾기', Task: '하위 작업', Agent: '하위 작업', TodoWrite: '할 일',
  WebSearch: '웹 검색', WebFetch: '웹 페이지', Skill: '스킬', ToolSearch: '도구 찾기', Monitor: '지켜보기',
  ScheduleWakeup: '예약', TaskStop: '작업 멈춤', AskUserQuestion: '질문', ExitPlanMode: '계획',
};
function toolLabel(name) {
  if (TOOL_KO[name]) return TOOL_KO[name];
  const m = /^mcp__(.+?)__(.+)$/.exec(name || '');
  return m ? m[1].replace(/^claude_ai_/, '') + ' · ' + m[2] : name;
}
const isSubagent = (name) => name === 'Task' || name === 'Agent';
function todoCount(input) {
  const list = Array.isArray(input && input.todos) ? input.todos : [];
  return `${list.filter((t) => t.status === 'completed').length}/${list.length} 완료`;
}
function toolSummary(name, input) {
  input = input || {};
  if (isSubagent(name)) return input.description || (input.prompt || '').slice(0, 120);
  if (name === 'TodoWrite') return todoCount(input);
  if (name === 'WebSearch') return input.query || '';
  if (name === 'Skill') return input.skill || input.command || '';
  if (name === 'Grep') return input.pattern + (input.path ? '  · ' + input.path : '');
  return input.command || input.file_path || input.notebook_path || input.pattern || input.url
    || input.description || input.prompt || JSON.stringify(input).slice(0, 120);
}
// Status line while a tool runs: "명령 실행 중: npm test", "하위 작업 중: 원인 찾기 (단계 3)".
function workingWords(card) {
  const name = card.dataset.name;
  const sum = String(toolSummary(name, card.toolInput) || '').replace(/\s+/g, ' ').slice(0, 60);
  if (isSubagent(name)) return `하위 작업 중: ${sum}` + (card.subCount ? ` (단계 ${card.subCount})` : '');
  return `${toolLabel(name)} 실행 중` + (sum ? ': ' + sum : '');
}
// A checklist from TodoWrite (not every CLI version uses it).
function todoList(input) {
  const list = Array.isArray(input && input.todos) ? input.todos : [];
  return h('ul', { class: 'todo-list' }, ...list.map((t) => h('li', { class: 'todo ' + (t.status || '') },
    h('span', { class: 'todo-mark' }, t.status === 'completed' ? '☑' : t.status === 'in_progress' ? '◐' : '☐'),
    h('span', null, t.status === 'in_progress' ? (t.activeForm || t.content) : t.content))));
}

// A subagent's answer comes wrapped by the CLI (tool list, a hand-back frame, the agent id,
// a usage tag, every line indented). Only the report is shown, plus a short usage line.
function subagentReport(raw) {
  let t = String(raw || '').replace(/<tools-used-before-summary>[\s\S]*?<\/tools-used-before-summary>/g, '');
  let usage = '';
  t = t.replace(/<usage>([\s\S]*?)<\/usage>/g, (all, u) => {
    const num = (k) => { const m = new RegExp(k + ':\\s*(\\d+)').exec(u); return m ? Number(m[1]) : null; };
    const parts = [];
    if (num('subagent_tokens') != null) parts.push('토큰 ' + num('subagent_tokens').toLocaleString());
    if (num('tool_uses') != null) parts.push('도구 ' + num('tool_uses') + '회');
    if (num('duration_ms') != null) parts.push((num('duration_ms') / 1000).toFixed(1) + '초');
    usage = parts.join(' · ');
    return '';
  });
  const follows = t.indexOf('The report follows:');
  if (/\[Subagent hand-back\]/.test(t) && follows >= 0) t = t.slice(follows + 'The report follows:'.length);
  t = t.replace(/\n?\s*agentId: [0-9a-f]+ \(use SendMessage[^\n]*\)\s*$/, '');
  // Take away the indent the CLI put on every line.
  const lines = t.replace(/^\s*\n/, '').replace(/\s+$/, '').split('\n');
  const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => l.match(/^ */)[0].length));
  if (indent > 0 && Number.isFinite(indent)) t = lines.map((l) => l.slice(indent)).join('\n'); else t = lines.join('\n');
  return { text: t.trim() || String(raw || ''), usage };
}

// Messages from inside a subagent carry parent_tool_use_id: they go into its card as
// steps instead of into the conversation.
function addSubStep(m) {
  const card = state.toolCards.get(m.parent_tool_use_id);
  const steps = card && $('.sub-steps', card);
  if (!steps) return false;
  if (m.type === 'assistant') {
    for (const c of m.message.content || []) {
      if (c.type === 'tool_use') {
        card.subCount = (card.subCount || 0) + 1;
        const row = h('li', { class: 'sub-step running' }, h('span', { class: 'sub-name' }, toolLabel(c.name)), h('span', { class: 'sub-sum' }, toolSummary(c.name, c.input)));
        state.subSteps.set(c.id, row);
        steps.append(row);
        steps.scrollTop = steps.scrollHeight;
        $('.tool-sum', card).textContent = toolSummary(card.dataset.name, card.toolInput) + ' · 단계 ' + card.subCount;
      } else if (c.type === 'text' && c.text.trim()) {
        const note = $('.sub-note', card);
        note.textContent = c.text.trim().slice(0, 300);
        note.classList.remove('hidden');
      }
    }
  } else if (m.type === 'user' && Array.isArray(m.message && m.message.content)) {
    for (const c of m.message.content) {
      const row = c.type === 'tool_result' && state.subSteps.get(c.tool_use_id);
      if (row) { row.classList.remove('running'); if (c.is_error) row.classList.add('error'); state.subSteps.delete(c.tool_use_id); }
    }
  }
  tick();
  return true;
}

function addToolCard(block, ts) {
  const input = block.input || {};
  let body;
  let extra = null;
  if (isSubagent(block.name)) {
    // Steps show without opening the card; the full request is one tap away.
    extra = h('div', { class: 'sub-box' }, h('div', { class: 'sub-note hidden' }), h('ul', { class: 'sub-steps' }));
    body = h('div', { class: 'tool-body' }, h('div', { class: 'sys' }, '요청' + (input.subagent_type ? ' · ' + input.subagent_type : '')), h('pre', null, input.prompt || JSON.stringify(input, null, 2)));
  } else if (block.name === 'TodoWrite') {
    state.todos = Array.isArray(input.todos) ? input.todos : null;
    extra = todoList(input);
    body = h('div', { class: 'tool-body' });
  } else body = h('div', { class: 'tool-body' }, h('pre', null, JSON.stringify(block.input, null, 2)));
  const card = h('div', { class: 'tool running' + (isSubagent(block.name) ? ' subagent' : ''), 'data-id': block.id, 'data-name': block.name, 'data-start': String(ts || Date.now()) },
    h('div', { class: 'tool-head', onclick: () => card.classList.toggle('open') },
      h('span', { class: 'tool-name', title: block.name }, toolLabel(block.name)), h('span', { class: 'tool-sum' }, toolSummary(block.name, block.input)),
      h('span', { class: 'tool-state' }, '실행 중')),
    toolActions(block.name, block.input, () => card),
    extra,
    body);
  card.toolInput = block.input;
  state.toolCards.set(block.id, card);
  log().append(card);
  tick();
}

function addToolResult(block, ts) {
  const card = state.toolCards.get(block.tool_use_id);
  if (!card) return;
  let text = block.content;
  if (Array.isArray(text)) text = text.map((c) => (c.type === 'text' ? c.text : '[' + c.type + ']')).join('\n');
  text = String(text ?? '');
  if (block.is_error) card.classList.add('error');
  card.dataset.end = String(ts || Date.now());
  finishTool(card, block.is_error ? '오류' : '완료');
  if (!block.is_error) afterToolEdit(card, ts);
  if (isSubagent(card.dataset.name) && !block.is_error) {
    for (const r of card.querySelectorAll('.sub-step.running')) r.classList.remove('running');
    const rep = subagentReport(text);
    $('.sub-box', card).append(h('div', { class: 'sub-result' }, renderMarkdown(rep.text.length > 20000 ? rep.text.slice(0, 20000) + '\n…(생략)' : rep.text)),
      rep.usage ? h('div', { class: 'sub-usage' }, rep.usage) : null);
    return;
  }
  if (card.dataset.name === 'TodoWrite') return; // the checklist says it all
  $('.tool-body', card).append(h('div', { class: 'sys' }, '결과'), h('pre', null, text.length > 20000 ? text.slice(0, 20000) + '\n…(생략)' : text));
}

function diffView(oldS, newS) {
  const pre = h('pre');
  for (const l of String(oldS ?? '').split('\n')) pre.append(h('span', { class: 'diff-del' }, '- ' + l));
  for (const l of String(newS ?? '').split('\n')) pre.append(h('span', { class: 'diff-add' }, '+ ' + l));
  return pre;
}

function permDetail(p) {
  const i = p.input || {};
  switch (p.toolName) {
    case 'Bash': return h('div', null, i.description ? h('div', { class: 'sys' }, i.description) : null, h('pre', null, i.command));
    case 'Edit': return h('div', null, h('div', { class: 'sys' }, i.file_path), diffView(i.old_string, i.new_string));
    case 'MultiEdit': return h('div', null, h('div', { class: 'sys' }, i.file_path), ...(i.edits || []).map((e) => diffView(e.old_string, e.new_string)));
    case 'Write': return h('div', null, h('div', { class: 'sys' }, i.file_path), h('pre', null, String(i.content || '').split('\n').slice(0, 60).join('\n')));
    default: return h('pre', null, JSON.stringify(i, null, 2));
  }
}

// The CLI's own "from now on" suggestions for one approval, in words.
function ruleWords(r) {
  const c = r.ruleContent;
  if (!c) return `${r.toolName} 도구 전체`;
  if (r.toolName === 'Bash') {
    const pre = c.match(/^(.+?)(?::\*| \*)$/);
    return pre ? `'${pre[1]}'(으)로 시작하는 명령` : `명령 '${c}'`;
  }
  return `${r.toolName}(${c})`;
}
function alwaysChoices(p) {
  const out = [];
  (p.suggestions || []).forEach((s, index) => {
    if (!s || typeof s !== 'object') return;
    if (s.type === 'addRules' && Array.isArray(s.rules) && s.rules.length) {
      const what = s.rules.map(ruleWords).join(', ');
      out.push({ index, scope: 'session', label: '이 세션 동안 묻지 않기', sub: what });
      out.push({ index, scope: 'folder', label: '이 폴더에서 계속 묻지 않기', sub: what + ' · 폴더의 .claude/settings.local.json 에 저장' });
    } else if (s.type === 'setMode' && s.mode) {
      const label = s.mode === 'acceptEdits' ? '이 세션 동안 파일 수정은 묻지 않기' : `이 세션 동안 '${s.mode}' 모드로`;
      out.push({ index, scope: 'session', label, sub: s.mode === 'acceptEdits' ? "권한 모드가 '수정 자동 허용'으로 바뀝니다" : '' });
    } else if (s.type === 'addDirectories' && Array.isArray(s.directories) && s.directories.length) {
      out.push({ index, scope: 'session', label: '이 세션 동안 이 폴더도 작업 폴더로', sub: s.directories.join(', ') });
    }
  });
  return out;
}

function addPermCard(p) {
  if (state.permCards.has(p.requestId)) return;
  const answer = async (behavior, extra) => {
    for (const b of card.querySelectorAll('button')) b.disabled = true;
    try { await api('POST', `/api/sessions/${state.sessionId}/permissions/${encodeURIComponent(p.requestId)}`, { behavior, ...extra }); }
    catch (e) { toast('응답 실패: ' + e.message); for (const b of card.querySelectorAll('button')) b.disabled = false; }
  };
  const actions = h('div', { class: 'actions' });
  // AskUserQuestion: answer by allowing with the chosen options filled in (format not verified yet).
  if (p.toolName === 'AskUserQuestion' && Array.isArray(p.input?.questions)) {
    const answers = {};
    for (const qq of p.input.questions) {
      actions.append(h('div', { class: 'sys' }, qq.question));
      for (const o of qq.options || []) {
        actions.append(h('button', { class: 'btn opt', onclick: (ev) => {
          answers[qq.question] = o.label;
          for (const b of ev.target.parentNode.querySelectorAll('.opt')) if (b.dataset.q === qq.question) b.classList.remove('primary');
          ev.target.classList.add('primary');
        }, 'data-q': qq.question }, o.label + (o.description ? ' — ' + o.description : '')));
      }
    }
    actions.append(h('button', { class: 'btn ok', onclick: () => answer('allow', { updatedInput: { ...p.input, answers } }) }, '답변 보내기'));
  } else {
    actions.append(h('button', { class: 'btn ok', onclick: () => answer('allow') }, '허용'));
  }
  // "Allow from now on": the choices open under the buttons.
  const choices = p.toolName === 'AskUserQuestion' ? [] : alwaysChoices(p);
  const list = h('div', { class: 'always-list hidden' }, ...choices.map((c) => h('button', { class: 'opt-row', onclick: () => answer('allow', { always: { scope: c.scope, index: c.index } }) },
    h('span', { class: 'check' }, '✓'), h('div', { class: 'grow' }, h('div', { class: 'main' }, c.label), c.sub ? h('div', { class: 'sub' }, c.sub) : null))));
  if (choices.length) actions.append(h('button', { class: 'btn', onclick: () => list.classList.toggle('hidden') }, '계속 허용…'));
  actions.append(h('button', { class: 'btn danger', onclick: () => answer('deny') }, '거부'));
  const card = h('div', { class: 'perm' }, h('h4', null, '승인 요청 · ' + p.toolName), h('div', { class: 'detail' }, permDetail(p)), actions, choices.length ? list : null);
  // Keyboard (wide screens): Y allows, N denies the oldest open request.
  // AskUserQuestion needs a choice first, so Y does not answer it.
  card.answer = answer; card.simple = p.toolName !== 'AskUserQuestion'; card.toolUseId = p.toolUseId;
  if (card.simple) for (const [b, k] of [[actions.querySelector('.btn.ok'), 'Y'], [actions.querySelector('.btn.danger'), 'N']]) b.append(h('span', { class: 'kbd wide-only' }, k));
  state.permCards.set(p.requestId, card);
  log().append(card);
  scrollDown(true);
}

function resolvePerm(e) {
  const card = state.permCards.get(e.requestId);
  if (!card) return;
  card.classList.add('done');
  card.answer = null;
  // Run time starts when the tool is allowed, not when approval was asked.
  const tool = card.toolUseId && state.toolCards.get(card.toolUseId);
  if (tool && e.behavior === 'allow' && tool.classList.contains('running')) tool.dataset.start = String(e.ts || Date.now());
  const label = ({ allow: '허용함', deny: '거부함', cancelled: '취소됨', dropped: '세션 종료로 무효' }[e.behavior] || e.behavior)
    + (e.always === 'session' ? ' · 이 세션 동안 계속' : e.always === 'folder' ? ' · 이 폴더에서 계속' : '');
  $('.actions', card).replaceWith(h('div', { class: 'verdict' }, label));
  const list = $('.always-list', card); if (list) list.remove();
}

function onEvent(e) {
  switch (e.kind) {
    case 'ready': if (state.status === 'starting') setStatus('idle'); if (!state.models.length) setTimeout(loadModels, 1500);
      setTimeout(fetchMcp, 8000); // drawer count; connectors connect a few seconds after start
      break;
    case 'settings':
      state.cur = { model: e.model, resolvedModel: e.resolvedModel, effort: e.effort, permissionMode: e.permissionMode };
      renderChips(); break;
    case 'user_sent': {
      log().append(userBubble(e.text, e));
      const t = e.text || (e.images ? `사진 ${e.images}장` : '');
      if (!state.title && t) { state.title = t; $('#session-label').textContent = t; }
      setStatus('busy', e.ts); state.busySince = e.ts; // a new turn starts the clock again
      scrollDown(true); break;
    }
    case 'permission_request': addPermCard(e); tick(); break;
    case 'permission_resolved': resolvePerm(e); tick(); break;
    case 'interrupt_sent': sys('중지 요청함'); break;
    case 'procs_killed': sys(`실행 중이던 명령 ${e.count}개를 종료했습니다`); pollProcs(); break;
    case 'renamed':
      state.title = e.title; $('#session-label').textContent = e.title || '새 대화'; break;
    case 'files_rewound':
      sys(`↶ 파일 ${(e.files || []).length}개를 요청 전 상태로 되돌렸습니다 (다음 메시지에서 Claude에게 알립니다)`);
      refreshOpenTabs(e.files || []); if (sheetKind === 'changes') loadChanges(); break;
    case 'file_reverted':
      sys(`↶ ${baseName(e.path)} ${e.removed ? '휴지통으로 옮김 (이 대화에서 새로 만든 파일)' : '대화 시작 전 내용으로 되돌림'}`);
      refreshOpenTabs([e.path]); break;
    case 'restored': {
      setStatus('starting');
      const more = (e.interrupted ? ' 하던 작업은 중간에 끊겼으니, 이어서 하려면 메시지를 보내세요.' : '')
        + (e.droppedApprovals ? ` 승인 대기 ${e.droppedApprovals}건은 취소되었습니다.` : '');
      sys('↻ 브리지가 다시 시작되어 이 대화를 자동으로 이어서 열었습니다.' + more);
      refreshSessions(); break;
    }
    case 'exited':
      if (e.restarting) { setStatus('exited'); sys('브리지가 다시 시작되는 중입니다. 이 대화는 다시 켜지면 자동으로 이어집니다.'); break; }
      setStatus('exited');
      log().append(h('div', { class: 'sys' }, `세션 종료됨 (code ${e.code}) `,
        h('button', { class: 'btn small', onclick: () => resumeSession(state.sessionId) }, '이어가기')));
      break;
    case 'stderr':
      if (/dangerously-skip-permissions cannot be used with root/.test(e.text)) {
        sys('모든 권한 허용 모드는 Claude가 root 계정에서 거부합니다. 권한 모드에서 실행 계정을 일반 사용자로 고른 뒤 새 세션을 시작하세요.', 'err');
      } else if (e.text.trim()) sys(e.text.trim().slice(0, 500), 'err');
      break;
    case 'bridge_error': sys('브리지 오류: ' + e.message, 'err'); break;
    case 'bridge_warning': sys(e.message); break;
    case 'claude': onClaude(e.data, e.ts); break;
    default: break;
  }
  scrollDown();
}

function onClaude(m, ts) {
  if (m.type === 'system' && m.subtype === 'init') {
    if (state.cur && !state.cur.resolvedModel) { state.cur.resolvedModel = m.model; renderChips(); }
    if (Array.isArray(m.slash_commands)) slash.list = m.slash_commands;
    return;
  }
  if (m.type === 'system' && m.subtype === 'status' && m.status === 'compacting') { sys('대화를 압축하는 중…'); return; }
  if (m.type === 'system' && m.subtype === 'compact_boundary') {
    const md = m.compact_metadata || {};
    const k = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n));
    sys('대화를 압축했습니다' + (md.pre_tokens && md.post_tokens ? ` (${k(md.pre_tokens)} → ${k(md.post_tokens)} 토큰)` : '') + (md.trigger === 'auto' ? ' · 자동' : ''));
    return;
  }
  if (m.parent_tool_use_id && (m.type === 'assistant' || m.type === 'user') && addSubStep(m)) return;
  if (m.type === 'assistant') {
    // After /compact the CLI sends the kept recent messages again, with the same uuid.
    if (m.uuid) { if (state.seenUuids.has(m.uuid)) return; state.seenUuids.add(m.uuid); }
    for (const c of m.message.content || []) {
      if (c.type === 'text' && c.text.trim()) log().append(h('div', { class: 'msg assistant' }, renderMarkdown(c.text)));
      else if (c.type === 'tool_use') addToolCard(c, ts);
    }
    return;
  }
  if (m.type === 'user') {
    const content = m.message?.content;
    if (Array.isArray(content)) for (const c of content) if (c.type === 'tool_result') addToolResult(c, ts);
    return;
  }
  if (m.type === 'result') {
    setStatus('idle');
    const secs = m.duration_ms ? (m.duration_ms / 1000).toFixed(1) + '초' : '';
    if (m.subtype !== 'success' || m.is_error) sys(`오류로 끝남 (${m.subtype}) ${secs}`, 'err');
    else sys('완료 · ' + secs);
    fetchUsage(); // a turn just spent some of the plan limit
  }
}

function setHeader(title, cwd) {
  $('#session-label').textContent = title;
  $('#session-cwd').textContent = cwd || '';
}

async function connect(id) {
  if (state.es) { state.es.close(); state.es = null; }
  clearTimeout(state.reconnectTimer);
  state.sessionId = id; store('pocketSession', id);
  if (state.mcp && state.mcp.sessionId !== id) resetMcp();
  state.lastSeq = 0; state.reconnectNoted = false; state.title = null;
  state.toolCards.clear(); state.permCards.clear(); state.subSteps.clear(); state.todos = null; state.seenUuids.clear();
  log().replaceChildren(); updateEmpty();
  $('#btn-changes').classList.remove('hidden'); chg.data = null;
  setHeader('불러오는 중…', '');
  setStatus('starting');
  closeOverlays();
  try {
    const s = await api('GET', '/api/sessions/' + id);
    if (id !== state.sessionId) return;
    state.sessionCwd = s.cwd; state.title = s.title;
    state.cur = { model: s.model, resolvedModel: s.resolvedModel, effort: s.effort, permissionMode: s.permissionMode };
    state.curRunAs = s.runAs || null;
    renderChips();
    setHeader(s.title || '새 대화', s.cwd);
    // Wide: the file pane follows the session's folder unless already inside it.
    if (isWide() && paneOpen('right') && !(state.filesPath === s.cwd || (state.filesPath || '').startsWith(s.cwd + '/'))) openDir(s.cwd);
    if (s.resumed) await renderHistory(id);
    if (s.status !== 'starting') setStatus(s.status);
  } catch { /* the stream below reports problems */ }
  if (id === state.sessionId) openStream(id);
  if (drawerOpen()) refreshSessions(); // mark the current session
}

// "새 세션": an empty chat. The session itself starts with the first message, in
// the folder shown under the greeting and with the chosen model and mode.
function startNew(cwd) {
  if (state.es) { state.es.close(); state.es = null; }
  clearTimeout(state.reconnectTimer);
  state.sessionId = null; store('pocketSession', null);
  resetMcp();
  state.cur = null; state.title = null; state.sessionCwd = null;
  state.toolCards.clear(); state.permCards.clear(); state.subSteps.clear(); state.todos = null; state.seenUuids.clear();
  state.newCwd = cwd || state.newCwd || state.info.defaultCwd;
  log().replaceChildren();
  $('#btn-changes').classList.add('hidden'); chg.data = null;
  setHeader('새 세션', '');
  $('#empty-cwd').textContent = state.newCwd;
  setStatus(null);
  renderChips();
  updateEmpty();
  closeOverlays();
  if (drawerOpen()) refreshSessions();
}

// Folder the drawer's history and a new file browser start from.
function currentCwd() { return state.sessionCwd || state.newCwd || state.filesPath || state.info.defaultCwd; }

// Earlier turns of a resumed session, read by the bridge from the CLI's own log.
async function renderHistory(id) {
  let hist;
  try { hist = await api('GET', `/api/sessions/${id}/history`); } catch (e) { sys('이전 대화를 불러오지 못했습니다: ' + e.message, 'err'); return; }
  if (id !== state.sessionId) return;
  if (!hist.found || !hist.items.length) { sys('이전 대화 기록이 없습니다'); return; }
  if (hist.total > hist.items.length) sys(`앞의 ${hist.total - hist.items.length}개 항목은 생략했습니다`);
  for (const it of hist.items) {
    if (it.t === 'user') log().append(userBubble(it.text, { id: it.id }));
    else if (it.t === 'text') log().append(h('div', { class: 'msg assistant' }, renderMarkdown(it.text)));
    else if (it.t === 'tool_use') addToolCard({ id: it.id, name: it.name, input: it.input }, it.ts);
    else if (it.t === 'tool_result') addToolResult({ tool_use_id: it.toolUseId, content: it.text, is_error: it.isError }, it.ts);
  }
  for (const card of state.toolCards.values()) if (card.classList.contains('running')) finishTool(card, '결과 없음');
  log().append(h('div', { class: 'divider' }, '여기부터 이어서'));
  scrollDown(true);
}

// The event stream authenticates with a one-time ticket (EventSource cannot send
// headers). Browser auto-reconnect is disabled: on any error we close the stream,
// re-verify the server, get a fresh ticket and resume from the last event seen.
// The bridge stopped answering while the app is open (Android ended Termux, or it
// crashed): after 10 s the app starts it again, at most once a minute. The app checks
// first that nothing answers on the port, and reloads this page when the bridge is back.
function reviveBridge() {
  if (!NATIVE || !NATIVE.bridgeGone || !state.downSince) return;
  if (Date.now() - state.downSince < 10000 || Date.now() - (state.reviveAt || 0) < 60000) return;
  state.reviveAt = Date.now();
  sys('브리지가 응답하지 않아 다시 켜는 중…');
  NATIVE.bridgeGone();
}

async function openStream(id) {
  if (id !== state.sessionId) return;
  let ticket;
  try { ticket = (await api('POST', `/api/sessions/${id}/ticket`)).ticket; }
  catch (e) {
    if (e.status === 404) { // the bridge restarted and no longer has this session
      setStatus('exited');
      log().append(h('div', { class: 'sys' }, '브리지가 재시작되어 세션이 닫혔습니다 ',
        h('button', { class: 'btn small', onclick: () => resumeSession(id) }, '이어가기')));
      scrollDown(true);
      return;
    }
    if (e.status === 503 && e.body && e.body.restoring) {
      if (!state.restoreNoted) { sys('브리지가 다시 시작되어 이 대화를 여는 중…'); state.restoreNoted = true; }
    } else {
      if (!state.reconnectNoted) { sys('브리지 연결 대기 중… (' + e.message + ')', 'err'); state.reconnectNoted = true; state.downSince = Date.now(); }
      reviveBridge();
    }
    state.reconnectTimer = setTimeout(() => openStream(id), 3000);
    return;
  }
  if (id !== state.sessionId) return;
  const es = new EventSource(`/api/sessions/${id}/events?${q({ since: state.lastSeq, ticket })}`);
  es.onopen = () => { state.downSince = 0; state.restoreNoted = false; if (state.reconnectNoted) { sys('다시 연결됨'); state.reconnectNoted = false; } };
  es.onmessage = (ev) => {
    try {
      const e = JSON.parse(ev.data);
      if (e.seq <= state.lastSeq) return;
      state.lastSeq = e.seq;
      onEvent(e);
    } catch (err) { console.error(err); }
  };
  es.onerror = () => {
    es.close();
    if (state.es !== es) return;
    state.verifiedAt = 0;
    state.reconnectTimer = setTimeout(() => openStream(id), 2000);
  };
  state.es = es;
}

let sending = false;
async function send() {
  const input = $('#input');
  let text = input.value.trim();
  if ((!text && !attach.items.length) || sending) return;
  if (attach.busy) { toast('사진을 준비하는 중입니다. 잠시 후 다시 보내 주세요.'); return; }
  if (voice.on) voiceEnd(true); // what is in the box is what gets sent
  sending = true; $('#btn-send').disabled = true;
  try {
    if (!state.sessionId) await newSession(state.newCwd || currentCwd());
    else if (state.status === 'exited') await resumeSession(state.sessionId, true);
    const items = attach.items.slice();
    const files = items.filter((a) => a.kind === 'file');
    for (const a of files) if (!a.path) a.path = await uploadAttachment(a); // kept on the item, so a retry does not upload twice
    if (files.length) text = (text ? text + '\n\n' : '') + '첨부 파일:\n' + files.map((a) => a.path).join('\n');
    const images = items.filter((a) => a.kind === 'image');
    const body = { text };
    if (images.length) {
      body.images = images.map((a) => ({ mediaType: a.mediaType, data: a.data }));
      body.attachId = 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      rememberThumbs(body.attachId, images.map((a) => a.url));
    }
    try { await api('POST', `/api/sessions/${state.sessionId}/messages`, body); }
    catch (e) { if (body.attachId) sentThumbs.delete(body.attachId); throw e; }
    input.value = ''; autosize();
    // Only what was sent: anything added meanwhile stays. Sent photos' URLs now belong to the bubble.
    attach.items = attach.items.filter((a) => !items.includes(a));
    renderAttach();
  } catch (e) { toast('전송 실패: ' + e.message); }
  finally { sending = false; $('#btn-send').disabled = false; }
}

// ------------------------------------------------------------------ attachments
// The + button: camera, photos, files (and paste / drop on wide screens). Photos are
// shrunk here and go with the message as image blocks, so Claude sees them at once.
// Other files are uploaded to the inbox folder and their paths added to the message.

const ATT_MAX_IMAGES = 8;
// Long side. Enough to read code off a monitor photo, and within the API's 2000 px
// limit for requests that carry many images (the whole conversation is resent each turn).
const ATT_MAX_EDGE = 2000;
const ATT_MAX_TOTAL_B64 = 20 * 1024 * 1024; // per message, as the bridge allows
const ATT_KEEP_BYTES = 1536 * 1024; // PNG/GIF/WebP this small and this size are sent unchanged
const ATT_MAX_FILE = 25 * 1024 * 1024; // the bridge's upload limit
const ATT_KEEP_TYPES = ['image/png', 'image/gif', 'image/webp'];
const attach = { items: [], busy: 0 };
const sentThumbs = new Map(); // attachId -> object URLs, for the sent message bubble

function rememberThumbs(id, urls) {
  sentThumbs.set(id, urls);
  while (sentThumbs.size > 40) {
    const [old, list] = sentThumbs.entries().next().value;
    list.forEach((u) => URL.revokeObjectURL(u)); sentThumbs.delete(old);
  }
}

function blobToB64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

// A photo ready to send, or null when the WebView cannot decode it (HEIC, say).
// Drawn through an <img>, which knows the size before decoding the pixels and
// applies the camera's EXIF rotation.
async function prepareImage(file) {
  const src = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = src;
    try { await img.decode(); } catch { return null; }
    const w = img.naturalWidth; const hh = img.naturalHeight;
    if (!w || !hh) return null;
    const scale = Math.min(1, ATT_MAX_EDGE / Math.max(w, hh));
    let blob = file; let mediaType = file.type;
    // JPEGs are always redrawn: the redraw bakes in the camera's rotation.
    if (scale < 1 || file.size > ATT_KEEP_BYTES || !ATT_KEEP_TYPES.includes(file.type)) {
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(w * scale)); c.height = Math.max(1, Math.round(hh * scale));
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height); // transparent PNG -> white, not black
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, c.width, c.height);
      blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.88));
      mediaType = 'image/jpeg';
      c.width = c.height = 0; // free the canvas memory now
      if (!blob) return null;
    }
    const data = await blobToB64(blob);
    if (data.length > 5 * 1024 * 1024) return null;
    return { kind: 'image', name: file.name || '사진', mediaType, data, size: blob.size, url: URL.createObjectURL(blob) };
  } finally { URL.revokeObjectURL(src); }
}

async function addAttachments(files) {
  files = [...files];
  if (!files.length) return;
  attach.busy++; renderAttach();
  try {
    for (const f of files) {
      const isImage = /^image\//.test(f.type) && f.type !== 'image/svg+xml';
      if (isImage && attach.items.filter((a) => a.kind === 'image').length < ATT_MAX_IMAGES) {
        const img = await prepareImage(f);
        const total = attach.items.reduce((n, a) => n + (a.data ? a.data.length : 0), 0);
        if (img && total + img.data.length > ATT_MAX_TOTAL_B64) {
          URL.revokeObjectURL(img.url);
          toast('사진이 너무 많습니다. 나눠서 보내 주세요.'); continue;
        }
        if (img) { attach.items.push(img); renderAttach(); continue; }
      } else if (isImage) {
        toast(`사진은 한 번에 ${ATT_MAX_IMAGES}장까지 보낼 수 있습니다. 나머지는 파일로 올립니다.`);
      }
      if (f.size > ATT_MAX_FILE) { toast(`${f.name}: 25MB가 넘어 첨부할 수 없습니다`); continue; }
      attach.items.push({ kind: 'file', name: f.name || 'file', size: f.size, file: f });
      renderAttach();
    }
  } catch (e) { toast('첨부 실패: ' + e.message); }
  finally { attach.busy--; renderAttach(); }
}

function removeAttachment(item) {
  if (sending) { toast('보내는 중에는 뺄 수 없습니다'); return; }
  attach.items = attach.items.filter((a) => a !== item);
  if (item.url) URL.revokeObjectURL(item.url);
  renderAttach();
}

function renderAttach() {
  const tray = $('#attach-tray');
  const kids = attach.items.map((a) => a.kind === 'image'
    ? h('div', { class: 'att-thumb', title: a.name },
      h('img', { src: a.url, alt: a.name }),
      h('button', { class: 'att-x', title: '빼기', onclick: () => removeAttachment(a) }, '✕'))
    : h('div', { class: 'att-file', title: a.path || a.name },
      h('span', { class: 'att-icon' }, '📄'),
      h('span', { class: 'att-name' }, a.name), h('span', { class: 'muted' }, fmtSize(a.size)),
      h('button', { class: 'att-x', title: '빼기', onclick: () => removeAttachment(a) }, '✕')));
  if (attach.busy) kids.push(h('div', { class: 'att-busy' }, h('span', { class: 'spinner' }), '준비 중'));
  tray.replaceChildren(...kids);
  tray.classList.toggle('hidden', !kids.length);
}

async function uploadAttachment(a) {
  const d = new Date();
  const stamp = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  const safe = a.name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(-120) || 'file';
  const inbox = (state.info && state.info.inbox) || '/root/pocket-inbox';
  for (let n = 0; ; n++) {
    const p = `${inbox}/${stamp}${n ? '-' + n : ''}-${safe}`;
    try { await api('POST', '/api/fs/upload?' + q({ path: p }), a.file); return p; }
    catch (e) { if (e.status !== 409 || n >= 20) throw new Error(a.name + ': ' + e.message); }
  }
}

function attachSheet() {
  const tile = (icon, label, input) => h('button', { class: 'att-tile', onclick: () => { closeSheet(); $(input).click(); } },
    h('span', { class: 'att-tile-icon' }, icon), h('span', null, label));
  return [
    h('div', { class: 'sheet-title' }, '첨부', h('span', { class: 'muted' }, `사진은 ${ATT_MAX_IMAGES}장까지`)),
    h('div', { class: 'att-tiles' }, tile('📷', '카메라', '#att-camera'), tile('🖼', '사진', '#att-photo'), tile('📄', '파일', '#att-file')),
    h('div', { class: 'sheet-note' }, '사진은 줄여서 메시지와 함께 보내고, 다른 파일은 ' + ((state.info && state.info.inbox) || '~/pocket-inbox') + ' 에 올린 뒤 경로를 붙입니다.'),
  ];
}

function userBubble(text, e = {}) {
  const urls = e.attachId ? sentThumbs.get(e.attachId) : null;
  const pics = urls ? h('div', { class: 'msg-pics' }, ...urls.map((u) => h('img', { src: u, alt: '첨부 사진' })))
    : e.images ? h('div', { class: 'msg-pics-note' }, `📷 사진 ${e.images}장`) : null;
  const el = h('div', { class: 'msg user' }, pics, text || null);
  // A tap shows what can be done with the message: copy it, or put files back to before it.
  if (e.id) el.onclick = () => { if (!String(window.getSelection ? window.getSelection() : '')) toggleMsgActs(el, e.id, text); };
  return el;
}

function toggleMsgActs(el, id, text) {
  const next = el.nextElementSibling;
  const open = next && next.classList.contains('msg-acts');
  for (const o of log().querySelectorAll('.msg-acts')) o.remove();
  if (open) return;
  el.after(h('div', { class: 'msg-acts' },
    text ? h('button', { class: 'btn small', onclick: () => copyText(text) }, '복사') : null,
    h('button', { class: 'btn small', onclick: (ev) => rewindAsk(id, text, ev.currentTarget) }, '↶ 이 요청 전으로 파일 되돌리기')));
}

function copyText(text) {
  const done = () => toast('복사했습니다');
  const fallback = () => { // WebViews without the clipboard API
    const ta = h('textarea'); ta.style.position = 'fixed'; ta.style.opacity = '0'; // CSSOM: allowed by the page's CSP
    ta.value = text; document.body.append(ta); ta.select();
    try { document.execCommand('copy'); done(); } catch { toast('복사하지 못했습니다'); }
    ta.remove();
  };
  if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, fallback); else fallback();
}

function autosize() { const i = $('#input'); i.style.height = 'auto'; i.style.height = Math.min(i.scrollHeight, window.innerHeight * 0.4) + 'px'; }
function insertText(t) { const i = $('#input'); i.value = (i.value ? i.value.replace(/\s*$/, ' ') : '') + t; autosize(); closeOverlays(); i.focus(); }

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

// ------------------------------------------------------------------ files

function rootOf(p) { return state.info.roots.filter((r) => p === r || p.startsWith(r + '/')).sort((a, b) => b.length - a.length)[0]; }

let openDirSeq = 0;
async function openDir(p) {
  const seq = ++openDirSeq; // only the latest request may draw (start and connect can race)
  try {
    const r = await api('GET', '/api/fs/list?' + q({ path: p }));
    if (seq !== openDirSeq) return;
    state.filesPath = r.path;
    $('#btn-up').disabled = !r.parent;
    $('#btn-up').onclick = () => r.parent && openDir(r.parent);
    const root = rootOf(r.path);
    $('#root-select').value = root;
    const crumbs = $('#crumbs'); crumbs.replaceChildren();
    let acc = root;
    crumbs.append(h('a', { href: '#', onclick: (e) => { e.preventDefault(); openDir(root); } }, root));
    for (const seg of r.path.slice(root.length).split('/').filter(Boolean)) {
      acc += '/' + seg; const target = acc;
      crumbs.append(' / ', h('a', { href: '#', onclick: (e) => { e.preventDefault(); openDir(target); } }, seg));
    }
    $('#file-list').replaceChildren(...r.entries.map((e) => {
      const isDir = e.type === 'dir' || e.type === 'dir-link';
      const full = r.path.replace(/\/$/, '') + '/' + e.name;
      return h('div', { class: 'entry', onclick: () => (isDir ? openDir(full) : openFile(full, e.size)) },
        h('span', { class: 'icon' }, isDir ? '📁' : '📄'),
        h('span', { class: 'name' }, e.name + (e.type.endsWith('link') ? ' ↪' : '')),
        h('span', { class: 'meta' }, isDir ? '' : fmtSize(e.size), h('br'), e.mtime ? fmtTime(e.mtime) : ''));
    }));
    if (!r.entries.length) $('#file-list').append(h('div', { class: 'sys' }, '빈 폴더'));
  } catch (e) { toast('열기 실패: ' + e.message); }
}

const IMG = /\.(png|jpe?g|gif|webp|bmp|avif|ico|svg)$/i; // svg as <img> runs no script
const VIDEO = /\.(mp4|webm|m4v|mov|3gp)$/i;
const AUDIO = /\.(mp3|m4a|aac|wav|ogg|oga|opus|flac)$/i;
// Formats the viewer cannot show: go straight to "open in another app".
const OTHER_APP = /\.(pdf|docx?|xlsx?|pptx?|hwpx?|odt|ods|odp|rtf|zip|7z|rar|tar|gz|tgz|apk|jar|war|ear|class|exe|dll|so|mkv|avi)$/i;
const MAX_MEDIA_BYTES = 80 * 1024 * 1024; // media and images are loaded whole into memory
const MAX_DOWNLOAD_BYTES = 300 * 1024 * 1024;

// Raw bytes of a file, or null when the bridge says it is bigger than max (the body is dropped unread).
async function fetchRaw(p, max) {
  const r = await api('GET', '/api/fs/read?' + q({ path: p, raw: 1 }), undefined, { raw: true });
  const len = Number(r.headers.get('content-length'));
  if (len > max) { r.body && r.body.cancel().catch(() => {}); return null; }
  return r.blob();
}

// In the app: the phone opens the file with its own viewer app. In a browser: a download.
async function openExternal(p) {
  if (NATIVE && NATIVE.openExternal) { toast('여는 중…'); NATIVE.openExternal(p); return; }
  try {
    const blob = await fetchRaw(p, MAX_DOWNLOAD_BYTES);
    if (!blob) { toast('파일이 너무 큽니다 (300MB 초과)'); return; }
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: baseName(p) }); document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (e) { toast('내려받기 실패: ' + e.message); }
}
window.pocketOnOpened = (r) => { if (r && !r.ok) toast('열지 못했습니다: ' + (r.error || '')); };

function otherAppNote(text, p) {
  return h('div', { class: 'note open-note' }, h('div', null, text),
    h('button', { class: 'btn primary', onclick: () => openExternal(p) }, NATIVE ? '휴대폰 앱으로 열기' : '내려받기'));
}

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
const FILE_KINDS = new Set(['loading', 'text', 'media', 'other', 'error']); // tabs that show one file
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
  if (t.kind === 'text') checkTab(t);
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
      lsp: CM && LSP_FILE_RE.test(f.path) ? makeLsp(t) : null });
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
async function checkTab(t) {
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
  if (viewerShown()) { const t = activeTab(); if (t && t.showingDiff) toggleDiff(t); else closeViewer(); return true; }
  if (!isWide() && document.body.classList.contains('files-open')) { openFiles(false); return true; }
  if (!isWide() && document.body.classList.contains('drawer-open')) { openDrawer(false); return true; }
  return false;
};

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
});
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
  $('#input').placeholder = on ? '듣는 중… 말을 마치면 잠시 멈추세요' : 'Claude에게 요청…';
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
    if (t && t.ed && t.ed.jumpTo) {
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
$('#btn-tabs').onclick = () => { if (!state.tabs.length) return; showViewer(); activateTab(activeTab() || state.tabs[state.tabs.length - 1]); };

renderChips();
renderKeepOn();
start();
