// Pocket Code web UI: Layout (drawer, panes, splitters) and the status line.
// One of several classic scripts (ui/js/, order in index.html) sharing one global scope.
'use strict';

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
  renderSuggestion();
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
  for (const g of new Set(running.map((c) => c.group).filter(Boolean))) updateGroup(g);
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
  if (card.group) updateGroup(card.group);
}
