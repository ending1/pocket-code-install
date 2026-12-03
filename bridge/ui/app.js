// Pocket Claude web UI. Served by pocket-bridge from the same origin; works in the
// Android WebView (token comes from window.PocketNative) and in a phone browser
// (token pasted once, kept in localStorage).
'use strict';

const NATIVE = window.PocketNative || null;
// The tools screen exists only in the app (newer APKs); a browser or an older app hides the button.
if (NATIVE && NATIVE.openTools) {
  const b = document.getElementById('btn-tools');
  if (b) { b.hidden = false; b.onclick = () => NATIVE.openTools(); }
}
const $ = (s, el = document) => el.querySelector(s);

const state = {
  token: null, info: null,
  sessionId: null, es: null, status: null,
  toolCards: new Map(), permCards: new Map(),
  filesPath: null, viewerFile: null, editing: false,
};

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
  if (!r.ok) throw Object.assign(new Error(j.error || 'HTTP ' + r.status), { status: r.status });
  return j;
}
const q = (o) => Object.entries(o).map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');

function fmtSize(n) { return n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB'; }
function fmtTime(ms) {
  const d = new Date(ms); const p = (x) => String(x).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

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

// ------------------------------------------------------------------ views

function showView(name) {
  for (const v of document.querySelectorAll('.view')) v.classList.toggle('active', v.id === 'view-' + name);
  for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t.dataset.view === name);
  if (isWide()) { // all panes are on screen: make sure the asked-for one is open
    if (name === 'files') setPane('right', true);
    if (name === 'sessions') setPane('left', true);
  }
  if (name === 'files' && !state.filesPath && state.info) openDir(state.info.defaultCwd);
  if (name === 'sessions') refreshSessions();
}

// ------------------------------------------------------------------ wide layout
// At >= 900px (Samsung DeX, tablet, desktop browser) the three views sit side by
// side. Pane sizes and open/closed state are remembered per device.

const WIDE = window.matchMedia('(min-width: 900px)');
const isWide = () => document.body.classList.contains('wide');

function setPane(side, open) {
  document.body.classList.toggle('hide-' + side, !open);
  $('#btn-toggle-' + side).classList.toggle('on', open);
  store('pocketPane-' + side, open ? '1' : '0');
  if (open && side === 'right' && !state.filesPath && state.info) openDir(state.info.defaultCwd);
  if (open && side === 'left' && state.info) refreshSessions();
}
const paneOpen = (side) => !document.body.classList.contains('hide-' + side);

function applyLayout() {
  const wide = WIDE.matches;
  document.body.classList.toggle('wide', wide);
  if (!wide) return;
  for (const side of ['left', 'right']) {
    const saved = load('pocketPane-' + side);
    setPane(side, saved == null ? true : saved === '1');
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
      const v = Math.round(Math.max(200, Math.min(max, px))) + 'px';
      document.documentElement.style.setProperty(key, v);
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

WIDE.addEventListener('change', () => {
  applyLayout();
  if (isWide() && state.info) { refreshSessions(); if (paneOpen('right') && !state.filesPath) openDir(state.info.defaultCwd); }
});
applyLayout();
// Keep the session list (status dots, pending approvals) fresh while it is on screen.
setInterval(() => { if (isWide() && paneOpen('left') && state.info && !document.hidden) refreshSessions(); }, 10000);

function setStatus(status, ts) {
  if (status === 'busy' && state.status !== 'busy') state.busySince = ts || Date.now();
  state.status = status;
  $('#status-dot').className = 'dot ' + (status || '');
  $('#btn-stop').classList.toggle('hidden', status !== 'busy');
  if (status !== 'busy') {
    // Turn over: anything still marked running did not report a result.
    for (const card of state.toolCards.values()) if (card.classList.contains('running')) finishTool(card, '결과 없음');
  }
  tick();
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
  if (pending) what = '승인을 기다리는 중';
  else if (running.length) what = running[running.length - 1].dataset.name + ' 실행 중';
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
function sys(text, cls) { log().append(h('div', { class: 'sys ' + (cls || '') }, text)); scrollDown(); }

function toolSummary(name, input) {
  input = input || {};
  return input.command || input.file_path || input.notebook_path || input.pattern || input.url
    || input.description || input.prompt || JSON.stringify(input).slice(0, 120);
}

function addToolCard(block, ts) {
  const body = h('div', { class: 'tool-body' }, h('pre', null, JSON.stringify(block.input, null, 2)));
  const card = h('div', { class: 'tool running', 'data-id': block.id, 'data-name': block.name, 'data-start': String(ts || Date.now()) },
    h('div', { class: 'tool-head', onclick: () => card.classList.toggle('open') },
      h('span', { class: 'tool-name' }, block.name), h('span', { class: 'tool-sum' }, toolSummary(block.name, block.input)),
      h('span', { class: 'tool-state' }, '실행 중')),
    body);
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
  actions.append(h('button', { class: 'btn danger', onclick: () => answer('deny') }, '거부'));
  const card = h('div', { class: 'perm' }, h('h4', null, '승인 요청 · ' + p.toolName), h('div', { class: 'detail' }, permDetail(p)), actions);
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
  const label = { allow: '허용함', deny: '거부함', cancelled: '취소됨', dropped: '세션 종료로 무효' }[e.behavior] || e.behavior;
  $('.actions', card).replaceWith(h('div', { class: 'verdict' }, label));
}

function onEvent(e) {
  switch (e.kind) {
    case 'ready': if (state.status === 'starting') setStatus('idle'); break;
    case 'user_sent':
      log().append(h('div', { class: 'msg user' }, e.text));
      setStatus('busy', e.ts); state.busySince = e.ts; // a new turn starts the clock again
      scrollDown(true); break;
    case 'permission_request': addPermCard(e); tick(); break;
    case 'permission_resolved': resolvePerm(e); tick(); break;
    case 'interrupt_sent': sys('중지 요청함'); break;
    case 'procs_killed': sys(`실행 중이던 명령 ${e.count}개를 종료했습니다`); pollProcs(); break;
    case 'exited':
      setStatus('exited');
      log().append(h('div', { class: 'sys' }, `세션 종료됨 (code ${e.code}) `,
        h('button', { class: 'btn small', onclick: () => resumeSession(state.sessionId) }, '이어가기')));
      break;
    case 'stderr':
      if (/dangerously-skip-permissions cannot be used with root/.test(e.text)) {
        sys('bypassPermissions 모드는 Claude가 root 권한에서 실행을 거부합니다. 세션 탭에서 manual 또는 acceptEdits 모드로 새 세션을 시작하세요.', 'err');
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
    const b = $('#model-badge'); b.textContent = (m.model || '').replace(/^claude-/, ''); b.classList.remove('hidden');
    return;
  }
  if (m.type === 'assistant') {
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
  }
}

async function connect(id) {
  if (state.es) state.es.close();
  clearTimeout(state.reconnectTimer);
  state.sessionId = id; store('pocketSession', id);
  state.lastSeq = 0; state.reconnectNoted = false;
  state.toolCards.clear(); state.permCards.clear();
  log().replaceChildren();
  $('#model-badge').classList.add('hidden');
  setStatus('starting');
  showView('chat');
  try {
    const s = await api('GET', '/api/sessions/' + id);
    if (id !== state.sessionId) return;
    $('#session-label').textContent = s.cwd + ' · ' + id.slice(0, 8);
    // Wide: the file pane follows the session's folder unless already inside it.
    if (isWide() && paneOpen('right') && !(state.filesPath === s.cwd || (state.filesPath || '').startsWith(s.cwd + '/'))) openDir(s.cwd);
    if (s.resumed) await renderHistory(id);
    if (s.status !== 'starting') setStatus(s.status);
  } catch { /* the stream below reports problems */ }
  if (id === state.sessionId) openStream(id);
  if (isWide() && paneOpen('left')) refreshSessions(); // mark the current session
}

// Earlier turns of a resumed session, read by the bridge from the CLI's own log.
async function renderHistory(id) {
  let hist;
  try { hist = await api('GET', `/api/sessions/${id}/history`); } catch (e) { sys('이전 대화를 불러오지 못했습니다: ' + e.message, 'err'); return; }
  if (id !== state.sessionId) return;
  if (!hist.found || !hist.items.length) { sys('이전 대화 기록이 없습니다'); return; }
  if (hist.total > hist.items.length) sys(`앞의 ${hist.total - hist.items.length}개 항목은 생략했습니다`);
  for (const it of hist.items) {
    if (it.t === 'user') log().append(h('div', { class: 'msg user' }, it.text));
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
    if (!state.reconnectNoted) { sys('브리지 연결 대기 중… (' + e.message + ')', 'err'); state.reconnectNoted = true; }
    state.reconnectTimer = setTimeout(() => openStream(id), 3000);
    return;
  }
  if (id !== state.sessionId) return;
  const es = new EventSource(`/api/sessions/${id}/events?${q({ since: state.lastSeq, ticket })}`);
  es.onopen = () => { if (state.reconnectNoted) { sys('다시 연결됨'); state.reconnectNoted = false; } };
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

async function send() {
  const input = $('#input');
  const text = input.value.trim();
  if (!text) return;
  if (!state.sessionId || state.status === 'exited') {
    try { await newSession(state.filesPath || state.info.defaultCwd, $('#new-mode').value, true); }
    catch (e) { toast(e.message); return; }
  }
  try {
    await api('POST', `/api/sessions/${state.sessionId}/messages`, { text });
    input.value = ''; autosize();
  } catch (e) { toast('전송 실패: ' + e.message); }
}

function autosize() { const i = $('#input'); i.style.height = 'auto'; i.style.height = Math.min(i.scrollHeight, window.innerHeight * 0.4) + 'px'; }
function insertText(t) { const i = $('#input'); i.value = (i.value ? i.value.replace(/\s*$/, ' ') : '') + t; autosize(); showView('chat'); i.focus(); }

// ------------------------------------------------------------------ sessions

async function newSession(cwd, permissionMode, quiet) {
  const s = await api('POST', '/api/sessions', { cwd, permissionMode });
  connect(s.id);
  if (!quiet) toast('세션 시작: ' + s.cwd);
}

async function resumeSession(id) {
  try {
    const cwd = state.histCwd || state.info.defaultCwd;
    const live = await api('GET', '/api/sessions').then((r) => r.sessions.find((s) => s.id === id)).catch(() => null);
    const s = await api('POST', '/api/sessions', { cwd: live ? live.cwd : cwd, resume: id });
    connect(s.id);
  } catch (e) { toast('이어가기 실패: ' + e.message); }
}

let refreshSeq = 0;
async function refreshSessions() {
  const seq = ++refreshSeq; // drop answers that a newer refresh has overtaken
  const cwd = $('#new-cwd').value || state.filesPath || state.info.defaultCwd;
  state.histCwd = cwd;
  $('#hist-cwd').textContent = cwd;
  try {
    const { sessions } = await api('GET', '/api/sessions');
    if (seq !== refreshSeq) return;
    const live = sessions.filter((s) => s.status !== 'exited');
    $('#live-list').replaceChildren(...(live.length ? live.map((s) => h('div', { class: 'row' + (s.id === state.sessionId ? ' current' : '') },
      h('span', { class: 'dot ' + s.status }),
      h('div', { class: 'grow', onclick: () => connect(s.id) }, h('div', { class: 'main' }, s.cwd), h('div', { class: 'sub' }, s.id.slice(0, 8) + ' · ' + s.status + (s.pendingPermissions.length ? ' · 승인 대기 ' + s.pendingPermissions.length : ''))),
      h('button', { class: 'btn small', onclick: async () => { await api('DELETE', '/api/sessions/' + s.id); refreshSessions(); } }, '닫기'),
    )) : [h('div', { class: 'sys' }, '없음')]));
  } catch (e) { toast(e.message); }
  try {
    const { sessions } = await api('GET', '/api/history?' + q({ cwd, limit: 30 }));
    if (seq !== refreshSeq) return;
    $('#hist-list').replaceChildren(...(sessions.length ? sessions.map((s) => h('div', { class: 'row' + (s.id === state.sessionId ? ' current' : ''), onclick: () => resumeSession(s.id) },
      h('div', { class: 'grow' }, h('div', { class: 'main' }, s.preview || '(내용 없음)'), h('div', { class: 'sub' }, fmtTime(s.mtime) + ' · ' + s.id.slice(0, 8) + (s.live ? ' · 실행 중' : ''))),
    )) : [h('div', { class: 'sys' }, '이 폴더의 지난 대화 없음')]));
  } catch (e) { $('#hist-list').replaceChildren(h('div', { class: 'sys err' }, e.message)); }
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
    $('#new-cwd').value = r.path;
    // Wide: the history list beside it follows the folder being browsed.
    if (isWide() && paneOpen('left') && state.histCwd !== r.path) refreshSessions();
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
      return h('div', { class: 'entry', onclick: () => (isDir ? openDir(full) : openFile(full)) },
        h('span', { class: 'icon' }, isDir ? '📁' : '📄'),
        h('span', { class: 'name' }, e.name + (e.type.endsWith('link') ? ' ↪' : '')),
        h('span', { class: 'meta' }, isDir ? '' : fmtSize(e.size), h('br'), e.mtime ? fmtTime(e.mtime) : ''));
    }));
    if (!r.entries.length) $('#file-list').append(h('div', { class: 'sys' }, '빈 폴더'));
  } catch (e) { toast('열기 실패: ' + e.message); }
}

const IMG = /\.(png|jpe?g|gif|webp)$/i;

async function openFile(p) {
  state.viewerFile = { path: p }; state.editing = false;
  $('#viewer-title').textContent = p;
  $('#btn-edit').classList.add('hidden'); $('#btn-save').classList.add('hidden');
  const body = $('#viewer-body'); body.replaceChildren(h('div', { class: 'note' }, '불러오는 중…'));
  $('#viewer').classList.remove('hidden');
  try {
    if (IMG.test(p)) {
      const r = await api('GET', '/api/fs/read?' + q({ path: p, raw: 1 }), undefined, { raw: true });
      const url = URL.createObjectURL(await r.blob());
      body.replaceChildren(h('img', { src: url, alt: p }));
      return;
    }
    const f = await api('GET', '/api/fs/read?' + q({ path: p }));
    if (f.binary) { body.replaceChildren(h('div', { class: 'note' }, `바이너리 파일 (${fmtSize(f.size)})`)); return; }
    state.viewerFile = f;
    const pre = h('pre', { class: 'code' });
    const lines = f.content.split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    for (const l of lines) pre.append(h('span', { class: 'l' }, l || ' '));
    body.replaceChildren(pre);
    $('#btn-edit').classList.remove('hidden');
  } catch (e) {
    body.replaceChildren(h('div', { class: 'note' }, e.status === 413 ? '파일이 너무 커서 표시할 수 없습니다 (2MB 초과)' : '읽기 실패: ' + e.message));
  }
}

function startEdit() {
  const f = state.viewerFile; if (!f || f.content == null) return;
  state.editing = true;
  const ta = h('textarea', { spellcheck: 'false' }); ta.value = f.content;
  $('#viewer-body').replaceChildren(ta);
  $('#btn-edit').classList.add('hidden'); $('#btn-save').classList.remove('hidden');
}

async function saveEdit() {
  const f = state.viewerFile; const ta = $('#viewer-body textarea'); if (!f || !ta) return;
  try {
    await api('PUT', '/api/fs/write', { path: f.path, content: ta.value, expectedMtime: f.mtime });
    toast('저장됨'); openFile(f.path);
  } catch (e) {
    toast(e.status === 409 ? '저장 안 됨: 그 사이 파일이 바뀌었습니다. 닫고 다시 여세요.' : '저장 실패: ' + e.message);
  }
}

function closeViewer() {
  if (state.editing && !confirm('편집한 내용을 버릴까요?')) return;
  state.editing = false;
  $('#viewer').classList.add('hidden');
  for (const img of $('#viewer-body').querySelectorAll('img')) URL.revokeObjectURL(img.src);
  $('#viewer-body').replaceChildren();
}

async function search() {
  const qs = $('#search-q').value.trim(); if (!qs) return openDir(state.filesPath);
  const mode = $('#search-mode').value;
  try {
    const r = await api('GET', '/api/fs/search?' + q({ path: state.filesPath, q: qs, mode, limit: 200 }));
    $('#file-list').replaceChildren(h('div', { class: 'sys' }, `${r.total}건${r.total > r.results.length ? ' (앞 ' + r.results.length + '건 표시)' : ''}`),
      ...r.results.map((x) => h('div', { class: 'entry', onclick: () => openFile(x.path) },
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
window.pocketBack = function () {
  if (!$('#viewer').classList.contains('hidden')) { closeViewer(); return true; }
  if (!isWide() && !$('#view-chat').classList.contains('active')) { showView('chat'); return true; }
  return false;
};

// ------------------------------------------------------------------ start

async function start() {
  state.token = NATIVE ? NATIVE.getToken() : load('pocketToken');
  if (!state.token) return askToken();
  try { state.info = await api('GET', '/api/info'); }
  catch (e) {
    if (e.status === 401) { store('pocketToken', null); return askToken('토큰이 맞지 않습니다'); }
    $('#session-label').textContent = '브리지 연결 실패: ' + e.message; return;
  }
  $('#root-select').replaceChildren(...state.info.roots.map((r) => h('option', { value: r }, r)));
  $('#new-cwd').value = state.info.defaultCwd;
  $('#new-mode').value = load('pocketMode') || 'manual';

  if (isWide()) { // fill the side panes right away
    if (paneOpen('right')) openDir(state.info.defaultCwd);
    if (paneOpen('left')) refreshSessions();
  }
  const last = load('pocketSession');
  if (last) {
    const s = await api('GET', '/api/sessions/' + last).catch(() => null);
    if (s && s.status !== 'exited') { connect(last); return; }
  }
  showView(isWide() ? 'chat' : 'sessions');
}

function askToken(msg) {
  if (NATIVE) { $('#session-label').textContent = '앱에서 토큰을 받지 못했습니다'; return; }
  $('#token-dlg').classList.remove('hidden');
  if (msg) toast(msg);
}

$('#btn-token').onclick = () => { store('pocketToken', $('#token-input').value.trim()); $('#token-dlg').classList.add('hidden'); start(); };
$('#btn-send').onclick = send;
$('#input').addEventListener('input', autosize);
// Ctrl+Enter always sends. On wide screens (physical keyboard, e.g. DeX) plain Enter
// sends and Shift+Enter adds a line; on the phone Enter stays a new line.
// isComposing: Enter that finishes a Korean IME syllable must not send.
$('#input').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
  if (e.ctrlKey || e.metaKey || (isWide() && !e.shiftKey && !e.altKey)) { e.preventDefault(); send(); }
});
$('#btn-toggle-left').onclick = () => setPane('left', !paneOpen('left'));
$('#btn-toggle-right').onclick = () => setPane('right', !paneOpen('right'));

// Global shortcuts for keyboard + mouse use.
//   Esc     close the file viewer
//   Ctrl+B  sessions pane, Ctrl+E  files pane (wide only)
//   Y / N   allow / deny the oldest open approval (not while typing)
document.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
  if (e.key === 'Escape' && !$('#viewer').classList.contains('hidden')) { e.preventDefault(); closeViewer(); return; }
  if (isWide() && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
    const k = e.key.toLowerCase();
    if (k === 'b') { e.preventDefault(); setPane('left', !paneOpen('left')); return; }
    if (k === 'e') { e.preventDefault(); setPane('right', !paneOpen('right')); return; }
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
for (const t of document.querySelectorAll('.tab')) t.onclick = () => showView(t.dataset.view);
$('#root-select').onchange = (e) => openDir(e.target.value);
$('#btn-mkdir').onclick = async () => {
  const name = prompt('새 폴더 이름'); if (!name) return;
  try { await api('POST', '/api/fs/mkdir', { path: state.filesPath + '/' + name }); openDir(state.filesPath); } catch (e) { toast(e.message); }
};
$('#upload').onchange = (e) => { uploadFiles([...e.target.files]); e.target.value = ''; };
$('#btn-search').onclick = search;
$('#search-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') search(); });
$('#btn-close').onclick = closeViewer;
$('#btn-edit').onclick = startEdit;
$('#btn-save').onclick = saveEdit;
$('#btn-attach').onclick = () => { const p = state.viewerFile?.path; closeViewer(); if (p) insertText(p + ' '); };
$('#btn-new').onclick = async () => {
  store('pocketMode', $('#new-mode').value);
  if ($('#new-mode').value === 'bypassPermissions' && !confirm('승인 없이 모든 명령을 실행합니다. 계속할까요?')) return;
  try { await newSession($('#new-cwd').value.trim(), $('#new-mode').value); } catch (e) { toast('시작 실패: ' + e.message); }
};
$('#new-cwd').addEventListener('change', refreshSessions);

start();
