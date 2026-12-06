// Pocket Code web UI: The debugger (Python): breakpoints, the debug bar, variables, call stack and output.
// One of several classic scripts (ui/js/, order in index.html) sharing one global scope.
'use strict';

// ------------------------------------------------------------------ debugger
//
// The bridge runs the debug adapter (lib/debug.js) and gives plain routes; this file
// keeps breakpoints per file (localStorage, also when nothing is being debugged),
// shows the debug bar under the editor, opens the file where the program stopped and
// fills the debug sheet (variables / call stack / output).

const DEBUG_FILE_RE = /\.py$/i;
const debuggable = (p) => DEBUG_FILE_RE.test(p || '');
const BP_KEY = 'pocketBreakpoints';
const DBG_CFG_KEY = 'pocketDebugConfig';
const DBG_OUT_MAX = 200000; // characters of program output kept in the page

const dbg = {
  s: null, // the bridge's summary of the debug session (running, stopped or ended)
  es: null, connecting: false, retry: null, lastSeq: 0,
  out: [], outLen: 0, // [{ category, text }]
  frames: [], frameId: null, // call stack while stopped, and the frame whose variables are shown
  scopes: null, vars: new Map(), open: new Set(), // variablesReference -> { vars, more } | 'loading'
  tab: 'vars', status: null, busy: false, installing: false, startNote: null,
};
const dbgLive = () => Boolean(dbg.s && dbg.s.state !== 'ended');

// ---- breakpoints (kept per file in the page)

function bpStore() { try { return JSON.parse(load(BP_KEY) || '{}') || {}; } catch { return {}; } }
function bpLinesFor(p) { const v = bpStore()[p]; return Array.isArray(v) ? v.filter((n) => Number.isInteger(n) && n > 0) : []; }
function bpSave(p, lines) {
  const st = bpStore();
  delete st[p];
  if (lines.length) st[p] = lines.slice(0, 200); // re-added last: the oldest files drop first
  const keys = Object.keys(st);
  for (const k of keys.slice(0, Math.max(0, keys.length - 100))) delete st[k];
  store(BP_KEY, JSON.stringify(st));
}
function bpAll() { return Object.entries(bpStore()).filter(([p, l]) => debuggable(p) && Array.isArray(l) && l.length).map(([path, lines]) => ({ path, lines })); }

const bpTimers = new Map();
// From the editor: a tap on the gutter, or edits that moved breakpoints.
function onBreakpointsChanged(t, lines) {
  bpSave(t.path, lines);
  if (!dbgLive()) return;
  clearTimeout(bpTimers.get(t.path));
  bpTimers.set(t.path, setTimeout(() => sendBreakpoints(t.path), 300));
}
async function sendBreakpoints(p) {
  bpTimers.delete(p);
  if (!dbgLive()) return;
  try {
    const r = await api('POST', `/api/debug/${dbg.s.id}/breakpoints`, { path: p, lines: bpLinesFor(p) });
    markBreakpoints(p, r.items);
  } catch (e) { if (e.status !== 404 && e.status !== 409) toast('중단점: ' + e.message); }
}
// Hollow dots where the debugger could not place a breakpoint.
function markBreakpoints(p, items) {
  const t = tabFor(p);
  if (!t || !t.ed || !t.ed.setBreakpoints) return;
  const off = new Set((items || []).filter((it) => !it.verified).map((it) => it.asked || it.line));
  t.ed.setBreakpoints(bpLinesFor(p).map((line) => ({ line, off: off.has(line) })));
}

// Editor options for a newly opened text tab (editor.js calls this).
function debugEditorOpts(t, p) {
  if (!debuggable(p)) return {};
  return { breakpoints: bpLinesFor(p), onBreakpoints: (lines) => onBreakpointsChanged(t, lines) };
}
// After a tab's editor is made: show where the program is stopped, if it is this file.
function debugTabReady(t) {
  if (!t.ed || !t.ed.setExecLine) return;
  const st = dbg.s && dbg.s.state === 'stopped' && dbg.s.stop;
  const fr = st && (dbg.frames.find((f) => f.id === dbg.frameId) || null);
  const at = fr && fr.path ? fr : st;
  if (at && at.path === t.path) t.ed.setExecLine(at.line);
  if (dbgLive() && dbg.s.breakpoints) { const b = dbg.s.breakpoints.find((x) => x.path === t.path); if (b) markBreakpoints(t.path, b.items); }
}
function clearExecLines() { for (const t of state.tabs) if (t.ed && t.ed.setExecLine) t.ed.setExecLine(null); }

// ---- starting

function dbgConfigFor(p) { try { return (JSON.parse(load(DBG_CFG_KEY) || '{}') || {})[p] || null; } catch { return null; } }
function dbgConfigSave(p, cfg) {
  let all = {}; try { all = JSON.parse(load(DBG_CFG_KEY) || '{}') || {}; } catch { /* reset */ }
  delete all[p]; all[p] = cfg;
  const keys = Object.keys(all); for (const k of keys.slice(0, Math.max(0, keys.length - 50))) delete all[k];
  store(DBG_CFG_KEY, JSON.stringify(all));
}

// "a b 'c d'" -> ['a', 'b', 'c d'] (quotes group, backslash escapes)
function splitArgs(s) {
  const out = []; let cur = ''; let quote = null; let any = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) { if (c === quote) quote = null; else if (c === '\\' && quote === '"' && i + 1 < s.length) cur += s[++i]; else cur += c; continue; }
    if (c === '"' || c === "'") { quote = c; any = true; continue; }
    if (c === '\\' && i + 1 < s.length) { cur += s[++i]; any = true; continue; }
    if (/\s/.test(c)) { if (cur || any) out.push(cur); cur = ''; any = false; continue; }
    cur += c;
  }
  if (cur || any) out.push(cur);
  return out;
}

let dbgStartFile = null;
function openDebugStart(t) {
  if (!t || !debuggable(t.path)) { toast('지금은 Python 파일(.py)만 디버깅할 수 있습니다'); return; }
  dbgStartFile = t.path; dbg.startNote = null;
  if (!dbg.status) refreshDebugStatus();
  openSheet('dbgstart');
}
async function refreshDebugStatus() {
  try { dbg.status = await api('GET', '/api/debug'); } catch (e) { dbg.status = { error: e.message }; }
  if (sheetKind === 'dbgstart') renderSheet();
}

function dbgStartSheet() {
  const p = dbgStartFile;
  const cfg = dbgConfigFor(p) || { args: '', cwd: '', stopOnEntry: false };
  const t = tabFor(p);
  const out = [h('div', { class: 'sheet-title' }, '디버그 실행', h('span', { class: 'muted' }, 'Python'))];
  out.push(h('div', { class: 'sheet-note dbg-file' }, p));
  const st = dbg.status;
  if (!st) out.push(h('div', { class: 'sheet-note' }, '디버거 확인 중…'));
  else if (st.error) out.push(h('div', { class: 'sheet-note' }, '확인하지 못했습니다: ' + st.error));
  else if (!st.python.installed) {
    if (!st.python.python) {
      out.push(h('div', { class: 'sheet-note' }, 'Python이 설치되어 있지 않습니다. 왼쪽 메뉴 > 개발 도구 관리에서 Python을 먼저 추가하세요.'));
      return out;
    }
    out.push(h('div', { class: 'sheet-note' }, `Python 디버거(debugpy ${st.debugpy})가 아직 없습니다. 한 번만 받으면 됩니다 (약 5MB).`));
    out.push(h('div', { class: 'dbg-actions' }, h('button', {
      class: 'btn primary', disabled: dbg.installing, onclick: async () => {
        dbg.installing = true; renderSheet();
        try { const r = await api('POST', '/api/debug/install', { lang: 'python' }); dbg.status = { ...dbg.status, python: r.python }; toast('Python 디버거를 설치했습니다'); }
        catch (e) { toast('설치 실패: ' + e.message); }
        dbg.installing = false; if (sheetKind === 'dbgstart') renderSheet();
      },
    }, dbg.installing ? '받는 중…' : '디버거 받기')));
    return out;
  }
  const args = h('input', { type: 'text', class: 'sheet-input', placeholder: '인자 (예: --verbose input.txt)', value: cfg.args || '', autocapitalize: 'off', spellcheck: 'false' });
  const cwd = h('input', { type: 'text', class: 'sheet-input', placeholder: '작업 폴더 (비우면 파일이 있는 폴더)', value: cfg.cwd || '', autocapitalize: 'off', spellcheck: 'false' });
  const entry = h('input', { type: 'checkbox' }); entry.checked = Boolean(cfg.stopOnEntry);
  out.push(h('div', { class: 'sheet-label' }, '인자'), args, h('div', { class: 'sheet-label' }, '작업 폴더'), cwd,
    h('label', { class: 'dbg-check' }, entry, '첫 줄에서 멈추기'));
  const n = bpLinesFor(p).length;
  out.push(h('div', { class: 'sheet-note' }, n ? `이 파일의 중단점 ${n}개` : '중단점이 없습니다. 줄 번호를 누르면 중단점이 생깁니다(없으면 끝까지 실행).'));
  if (t && t.dirty) out.push(h('div', { class: 'sheet-note warn-text' }, '저장하지 않은 편집이 있습니다. 디버거는 저장된 파일을 실행합니다.'));
  if (dbgLive()) out.push(h('div', { class: 'sheet-note' }, '지금 디버깅 중인 프로그램은 끝내고 새로 시작합니다.'));
  if (dbg.startNote) out.push(h('div', { class: 'sheet-note warn-text' }, dbg.startNote));
  out.push(h('div', { class: 'dbg-actions' }, h('button', {
    class: 'btn primary', disabled: dbg.busy, onclick: () => {
      const c = { args: args.value.trim(), cwd: cwd.value.trim(), stopOnEntry: entry.checked };
      dbgConfigSave(p, c);
      startDebug(p, c);
    },
  }, dbg.busy ? '시작하는 중…' : '▶ 디버그 시작')));
  return out;
}

async function startDebug(p, c) {
  if (dbg.busy) return;
  dbg.busy = true; dbg.startNote = null; renderSheet();
  try {
    const body = { lang: 'python', program: p, args: splitArgs(c.args), stopOnEntry: c.stopOnEntry, breakpoints: bpAll(), replace: dbgLive() };
    if (c.cwd) body.cwd = c.cwd;
    const r = await api('POST', '/api/debug', body);
    closeSheet();
    attachDebug(r, true);
  } catch (e) {
    dbg.startNote = e.message;
    if (e.body && e.body.missing) refreshDebugStatus();
  }
  dbg.busy = false;
  if (sheetKind === 'dbgstart') renderSheet();
}

// A session to follow: just started, or found running when the page loads.
function attachDebug(summary, fresh) {
  if (dbg.es) { dbg.es.close(); dbg.es = null; }
  clearTimeout(dbg.retry);
  clearExecLines();
  dbg.s = summary; dbg.lastSeq = 0; dbg.frames = []; dbg.frameId = null; dbg.scopes = null; dbg.vars.clear(); dbg.open.clear();
  if (fresh) { dbg.out = []; dbg.outLen = 0; dbg.tab = 'vars'; }
  // The stream replays from the start (for the output); state events up to this summary are old news.
  dbg.stateFrom = summary.lastSeq || 0;
  onDebugState(summary);
  openDebugStream();
}

async function openDebugStream() {
  const s = dbg.s;
  if (!s || dbg.es || dbg.connecting) return;
  dbg.connecting = true;
  let ticket;
  try { ticket = (await api('POST', `/api/debug/${s.id}/ticket`)).ticket; }
  catch (e) {
    dbg.connecting = false;
    if (e.status === 404) { debugGone(); return; }
    dbg.retry = setTimeout(openDebugStream, 3000);
    return;
  }
  dbg.connecting = false;
  const same = () => dbg.s && dbg.s.id === s.id; // dbg.s is replaced on every state event
  if (!same() || dbg.es) return;
  const es = new EventSource(`/api/debug/${s.id}/events?${q({ since: dbg.lastSeq, ticket })}`);
  const seen = (ev) => { const n = Number(ev.lastEventId); if (n <= dbg.lastSeq) return false; dbg.lastSeq = n; return true; };
  const parse = (ev) => { try { return JSON.parse(ev.data); } catch { return null; } };
  es.addEventListener('state', (ev) => { if (seen(ev) && dbg.lastSeq > dbg.stateFrom) { const d = parse(ev); if (d) onDebugState(d); } });
  es.addEventListener('output', (ev) => { if (seen(ev)) { const d = parse(ev); if (d) onDebugOutput(d); } });
  es.addEventListener('breakpoints', (ev) => { if (seen(ev)) { const d = parse(ev); if (d) markBreakpoints(d.path, d.items); } });
  es.onerror = () => {
    es.close();
    if (dbg.es !== es) return;
    dbg.es = null; state.verifiedAt = 0;
    if (same() && dbg.s.state !== 'ended') dbg.retry = setTimeout(openDebugStream, 2000);
  };
  dbg.es = es;
}

function debugGone() {
  if (dbg.s && dbg.s.state !== 'ended') { dbg.s = { ...dbg.s, state: 'ended', error: '브리지가 다시 시작되어 디버깅이 끝났습니다' }; clearExecLines(); }
  renderDebugBar();
  if (sheetKind === 'debug') renderSheet();
}

function onDebugState(s) {
  const was = dbg.s && dbg.s.state;
  dbg.s = s;
  if (s.state === 'stopped' && s.stop) {
    dbg.frames = []; dbg.frameId = null; dbg.scopes = null; dbg.vars.clear();
    loadStack().then(() => {
      if (dbg.s !== s) return;
      showStopLine();
      if (sheetKind === 'debug') renderSheet();
    });
  } else {
    clearExecLines();
    if (s.state === 'ended') {
      if (dbg.es) { dbg.es.close(); dbg.es = null; }
      if (was && was !== 'ended' && !s.byUser) toast(s.error ? '디버깅 끝: ' + s.error : `프로그램이 끝났습니다${s.exitCode != null ? ' (코드 ' + s.exitCode + ')' : ''}`);
    }
  }
  renderDebugBar();
  if (sheetKind === 'debug') renderSheet();
}

function onDebugOutput(d) {
  dbg.out.push(d); dbg.outLen += d.text.length;
  while (dbg.outLen > DBG_OUT_MAX && dbg.out.length > 1) dbg.outLen -= dbg.out.shift().text.length;
  if (sheetKind === 'debug' && dbg.tab === 'out') renderSheet();
  renderDebugBar();
}

async function loadStack() {
  try {
    const r = await api('GET', `/api/debug/${dbg.s.id}/stack`);
    dbg.frames = r.frames || [];
    const mine = dbg.frames.find((f) => f.path && f.hint !== 'subtle' && f.hint !== 'label') || dbg.frames[0];
    dbg.frameId = mine ? mine.id : null;
    if (dbg.frameId != null) await loadScopes(dbg.frameId);
  } catch (e) { if (e.status !== 409) toast('호출 스택: ' + e.message); }
}

async function loadScopes(frameId) {
  dbg.scopes = null; dbg.vars.clear(); dbg.open.clear();
  try {
    const r = await api('GET', `/api/debug/${dbg.s.id}/scopes?${q({ frame: frameId })}`);
    if (dbg.frameId !== frameId) return;
    dbg.scopes = r.scopes || [];
    const first = dbg.scopes.find((s) => !s.expensive);
    if (first) { dbg.open.add(first.ref); await loadVars(first.ref); }
  } catch (e) { if (e.status !== 409) toast('변수: ' + e.message); }
}

async function loadVars(ref) {
  if (dbg.vars.has(ref)) return;
  dbg.vars.set(ref, 'loading');
  try { dbg.vars.set(ref, await api('GET', `/api/debug/${dbg.s.id}/vars?${q({ ref })}`)); }
  catch (e) { dbg.vars.delete(ref); if (e.status !== 409) toast('변수: ' + e.message); }
}

// Opens the file and line of the shown frame and marks it.
function showStopLine() {
  const fr = dbg.frames.find((f) => f.id === dbg.frameId) || null;
  const at = fr && fr.path ? fr : dbg.s.stop;
  clearExecLines();
  if (!at || !at.path) return;
  if (!filesOpen()) openFiles(true); // the viewer lives in the files panel
  openFile(at.path, null, at.line).then(() => { const t = tabFor(at.path); if (t && t.ed && t.ed.setExecLine) t.ed.setExecLine(at.line); });
}

async function debugCommand(cmd) {
  if (!dbg.s) return;
  try {
    const r = await api('POST', `/api/debug/${dbg.s.id}/${cmd}`);
    if (r && r.state && dbg.s && r.id === dbg.s.id && r.state !== dbg.s.state && !(dbg.s.state === 'stopped' && r.state === 'running' && dbg.lastSeq > (r.lastSeq || 0))) onDebugState(r);
  } catch (e) {
    if (e.status === 404) debugGone(); else toast(e.message);
  }
}

// ---- the debug bar (under the editor)

function renderDebugBar() {
  const bar = $('#dbg-bar');
  if (!bar) return;
  const s = dbg.s;
  bar.classList.toggle('hidden', !s);
  if (!s) { bar.replaceChildren(); return; }
  const stopped = s.state === 'stopped'; const running = s.state === 'running' || s.state === 'starting';
  const where = stopped && s.stop ? `${s.stop.text || '멈춤'} · ${baseName(s.stop.path || '')}${s.stop.line ? ':' + s.stop.line : ''}` : '';
  const text = s.state === 'starting' ? '시작하는 중…' : running ? '실행 중' : stopped ? where
    : s.byUser ? '중지함' : s.error ? '끝남 · ' + s.error : `끝남${s.exitCode != null ? ' · 코드 ' + s.exitCode : ''}`;
  const btn = (label, title, fn, on) => h('button', { class: 'icon-btn', title, disabled: !on, onclick: fn }, label);
  bar.className = 'dbg-bar ' + s.state;
  bar.replaceChildren(
    h('button', { class: 'dbg-status', title: '변수 · 호출 스택 · 출력', onclick: () => openSheet('debug') },
      h('span', { class: 'dbg-dot' }), h('span', { class: 'dbg-text' }, text)),
    ...(s.state === 'ended'
      ? [h('button', { class: 'btn small', onclick: () => { const t = tabFor(s.program); if (t) activateTab(t); dbgStartFile = s.program; refreshDebugStatus(); openSheet('dbgstart'); } }, '다시 실행'),
        h('button', { class: 'icon-btn', title: '디버그 막대 닫기', onclick: () => { if (dbg.es) { dbg.es.close(); dbg.es = null; } clearTimeout(dbg.retry); dbg.s = null; renderDebugBar(); if (sheetKind === 'debug') closeSheet(); } }, '×')]
      : [btn('▶', '계속 (F5)', () => debugCommand('continue'), stopped),
        btn('⤼', '한 줄씩 (F10)', () => debugCommand('next'), stopped),
        btn('⤓', '안으로 (F11)', () => debugCommand('stepIn'), stopped),
        btn('⤒', '밖으로 (Shift+F11)', () => debugCommand('stepOut'), stopped),
        btn('⏸', '일시 정지', () => debugCommand('pause'), s.state === 'running'),
        btn('■', '중지 (Shift+F5)', () => debugCommand('stop'), true)]));
}

// ---- the debug sheet: variables / call stack / output

function debugSheet() {
  const s = dbg.s;
  if (!s) return [h('div', { class: 'sheet-note' }, '디버깅 중인 프로그램이 없습니다')];
  const stopped = s.state === 'stopped';
  const seg = (id, label) => h('button', { class: dbg.tab === id ? 'sel' : '', onclick: () => { dbg.tab = id; renderSheet(); } }, label);
  const steps = s.state === 'ended' ? null : h('div', { class: 'dbg-steps' },
    ...[['▶', 'continue'], ['⤼', 'next'], ['⤓', 'stepIn'], ['⤒', 'stepOut']].map(([l, c]) => h('button', { class: 'btn small', disabled: !stopped, onclick: () => debugCommand(c) }, l)),
    h('button', { class: 'btn small', onclick: () => debugCommand('stop') }, '■'));
  const out = [h('div', { class: 'sheet-title' }, '디버그', h('span', { class: 'muted' }, baseName(s.program))), steps,
    h('div', { class: 'seg dbg-seg' }, seg('vars', '변수'), seg('stack', '호출 스택'), seg('out', `출력${dbg.out.length ? ' ·' : ''}`))];
  if (dbg.tab === 'out') {
    const pre = h('pre', { class: 'dbg-out' }, ...dbg.out.map((o) => h('span', { class: 'o-' + o.category }, o.text)));
    if (!dbg.out.length) pre.append(h('span', { class: 'o-console' }, '(아직 출력이 없습니다)'));
    out.push(pre);
    requestAnimationFrame(() => { pre.scrollTop = pre.scrollHeight; });
    return out.filter(Boolean);
  }
  if (!stopped) { out.push(h('div', { class: 'sheet-note' }, s.state === 'ended' ? '디버깅이 끝났습니다.' : '프로그램이 멈추면(중단점, 일시 정지) 보입니다.')); return out.filter(Boolean); }
  if (dbg.tab === 'stack') {
    if (!dbg.frames.length) out.push(h('div', { class: 'sheet-note' }, '불러오는 중…'));
    for (const f of dbg.frames) {
      out.push(h('button', {
        class: 'opt-row' + (f.id === dbg.frameId ? ' sel' : ''), onclick: async () => {
          dbg.frameId = f.id; showStopLine(); renderSheet(); await loadScopes(f.id); if (sheetKind === 'debug') renderSheet();
        },
      }, h('span', { class: 'check' }, f.id === dbg.frameId ? '▶' : ''),
      h('div', { class: 'grow' }, h('div', { class: 'main mono' }, f.name), h('div', { class: 'sub' }, `${f.file || '(소스 없음)'}${f.line ? ':' + f.line : ''}`))));
    }
    return out.filter(Boolean);
  }
  if (!dbg.scopes) { out.push(h('div', { class: 'sheet-note' }, '불러오는 중…')); return out.filter(Boolean); }
  const SCOPE_KO = { Locals: '지역 변수', Globals: '전역 변수' };
  const tree = h('div', { class: 'dbg-vars' });
  for (const sc of dbg.scopes) tree.append(varNode({ name: SCOPE_KO[sc.name] || sc.name, value: '', ref: sc.ref, scope: true }, 0));
  out.push(tree);
  return out.filter(Boolean);
}

function varNode(v, depth) {
  const open = v.ref && dbg.open.has(v.ref);
  const row = h('div', { class: 'dbg-var' + (v.scope ? ' scope' : ''), 'data-depth': String(Math.min(depth, 8)) },
    h('span', { class: 'tw' }, v.ref ? (open ? '▾' : '▸') : ''),
    h('span', { class: 'vn' }, v.name),
    v.scope ? null : h('span', { class: 'vv' }, v.value),
    v.type && !v.scope ? h('span', { class: 'vt' }, v.type) : null);
  row.addEventListener('click', async () => {
    if (v.ref) {
      if (open) dbg.open.delete(v.ref); else { dbg.open.add(v.ref); if (!dbg.vars.has(v.ref)) { renderSheet(); await loadVars(v.ref); } }
      if (sheetKind === 'debug') renderSheet();
    } else row.classList.toggle('full');
  });
  const box = h('div', null, row);
  if (open) {
    const got = dbg.vars.get(v.ref);
    if (!got || got === 'loading') box.append(h('div', { class: 'dbg-var muted', 'data-depth': String(Math.min(depth + 1, 8)) }, '…'));
    else {
      for (const c of got.vars) box.append(varNode(c, depth + 1));
      if (!got.vars.length) box.append(h('div', { class: 'dbg-var muted', 'data-depth': String(Math.min(depth + 1, 8)) }, '(비어 있음)'));
      if (got.more) box.append(h('div', { class: 'dbg-var muted', 'data-depth': String(Math.min(depth + 1, 8)) }, `… ${got.more}개 더 (생략)`));
    }
  }
  return box;
}

// ---- page start and keys

async function resumeDebug() {
  try {
    const st = await api('GET', '/api/debug');
    dbg.status = st;
    if (st.session && !dbg.s) attachDebug(st.session, true);
  } catch { /* an older bridge without the debugger */ }
}

document.addEventListener('keydown', (e) => {
  if (!dbg.s || dbg.s.state === 'ended' || !viewerShown()) return;
  const map = { F5: e.shiftKey ? 'stop' : 'continue', F10: 'next', F11: e.shiftKey ? 'stepOut' : 'stepIn' };
  const cmd = map[e.key];
  if (!cmd) return;
  e.preventDefault();
  debugCommand(cmd);
});
