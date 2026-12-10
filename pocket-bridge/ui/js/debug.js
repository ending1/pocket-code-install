// Pocket Code web UI: The debugger (Python, JavaScript/TypeScript, Java): breakpoints, the debug bar,
// variables, watch expressions, the debug console, call stack, output, and the state for a chat message.
// One of several classic scripts (ui/js/, order in index.html) sharing one global scope.
'use strict';

// ------------------------------------------------------------------ debugger
//
// The bridge runs the debug adapter (lib/debug.js) and gives plain routes; this file
// keeps breakpoints per file (localStorage, also when nothing is being debugged),
// shows the debug bar under the editor, opens the file where the program stopped and
// fills the debug sheet (variables / console / call stack / output).

const DEBUG_FILE_RE = /\.(py|js|mjs|cjs|ts|mts|cts|java)$/i;
const debuggable = (p) => DEBUG_FILE_RE.test(p || '');
const dbgLang = (p) => (/\.py$/i.test(p || '') ? 'python' : /\.java$/i.test(p || '') ? 'java' : 'node');
const DBG_LANG_NAME = { python: 'Python', node: 'JavaScript/TypeScript', java: 'Java' };
const BP_KEY = 'pocketBreakpoints';
const DBG_CFG_KEY = 'pocketDebugConfig';
const DBG_WATCH_KEY = 'pocketDebugWatch';
const DBG_OUT_MAX = 200000; // characters of program output kept in the page
const DBG_CONSOLE_MAX = 100; // console entries kept

const dbg = {
  s: null, // the bridge's summary of the debug session (running, stopped or ended)
  es: null, connecting: false, retry: null, lastSeq: 0,
  out: [], outLen: 0, // [{ category, text }]
  frames: [], frameId: null, // call stack while stopped, and the frame whose variables are shown
  scopes: null, vars: new Map(), open: new Set(), // variablesReference -> { vars, more } | 'loading'
  watchVals: new Map(), // expression -> { result, type, ref } | { error }
  console: [], // [{ expr, result, type, error }]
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

// A path typed in the start sheet: relative to the file's folder.
function dbgResolve(base, p) {
  const parts = (p.startsWith('/') ? p : base.replace(/\/[^/]*$/, '') + '/' + p).split('/');
  const out = [];
  for (const x of parts) { if (x === '..') out.pop(); else if (x && x !== '.') out.push(x); }
  return '/' + out.join('/');
}

let dbgStartFile = null;
function openDebugStart(t) {
  if (!t || !debuggable(t.path)) { toast('Python(.py), JavaScript(.js), TypeScript(.ts), Java(.java) 파일을 디버깅할 수 있습니다'); return; }
  dbgStartFile = t.path; dbg.startNote = null; dbg.startMains = null; dbg.buildErrors = false; dbg.javaMode = null; dbg.javaDraft = null;
  if (!dbg.status) refreshDebugStatus();
  openSheet('dbgstart');
}
async function refreshDebugStatus() {
  try { dbg.status = await api('GET', '/api/debug'); } catch (e) { dbg.status = { error: e.message }; }
  if (sheetKind === 'dbgstart') renderSheet();
}

function dbgStartSheet() {
  const p = dbgStartFile;
  const lang = dbgLang(p);
  if (lang === 'java') return dbgJavaStartSheet(p);
  const isTs = /\.(ts|mts|cts)$/i.test(p);
  const cfg = dbgConfigFor(p) || { args: '', cwd: '', stopOnEntry: false, run: '' };
  const t = tabFor(p);
  const out = [h('div', { class: 'sheet-title' }, '디버그 실행', h('span', { class: 'muted' }, isTs ? 'TypeScript' : lang === 'node' ? 'JavaScript' : 'Python'))];
  out.push(h('div', { class: 'sheet-note dbg-file' }, p));
  const st = dbg.status;
  const ls = st && !st.error ? st[lang] : null;
  if (!st) out.push(h('div', { class: 'sheet-note' }, '디버거 확인 중…'));
  else if (st.error) out.push(h('div', { class: 'sheet-note' }, '확인하지 못했습니다: ' + st.error));
  else if (!ls) out.push(h('div', { class: 'sheet-note' }, '브리지가 이 언어의 디버거를 모릅니다. 브리지를 업데이트하세요.'));
  else if (!ls.installed) {
    if (lang === 'python' && !ls.python) {
      out.push(h('div', { class: 'sheet-note' }, 'Python이 설치되어 있지 않습니다. 왼쪽 메뉴 > 개발 도구 관리에서 Python을 먼저 추가하세요.'));
      return out;
    }
    if (lang === 'node' && !ls.node) {
      out.push(h('div', { class: 'sheet-note' }, 'node가 PATH에 없습니다. 왼쪽 메뉴 > 개발 도구 관리에서 Node.js를 먼저 추가하세요.'));
      return out;
    }
    out.push(h('div', { class: 'sheet-note' }, lang === 'python' ? `Python 디버거(debugpy ${st.debugpy})가 아직 없습니다. 한 번만 받으면 됩니다 (약 5MB).`
      : `JavaScript 디버거(VS Code js-debug ${st.jsDebug})가 아직 없습니다. 한 번만 받으면 됩니다 (약 1.2MB).`));
    if (ls.warn) out.push(h('div', { class: 'sheet-note warn-text' }, ls.warn));
    out.push(h('div', { class: 'dbg-actions' }, h('button', {
      class: 'btn primary', disabled: dbg.installing, onclick: async () => {
        dbg.installing = true; renderSheet();
        try { const r = await api('POST', '/api/debug/install', { lang }); dbg.status = { ...dbg.status, ...r }; toast(`${DBG_LANG_NAME[lang]} 디버거를 설치했습니다`); }
        catch (e) { toast('설치 실패: ' + e.message); }
        dbg.installing = false; if (sheetKind === 'dbgstart') renderSheet();
      },
    }, dbg.installing ? '받는 중…' : '디버거 받기')));
    return out;
  }
  if (ls.warn) out.push(h('div', { class: 'sheet-note warn-text' }, ls.warn));
  const input = (ph, v) => h('input', { type: 'text', class: 'sheet-input', placeholder: ph, value: v || '', autocapitalize: 'off', spellcheck: 'false' });
  const run = isTs ? input('예: out/main.js (비우면 이 .ts를 node가 바로 실행)', cfg.run) : null;
  const args = input('인자 (예: --verbose input.txt)', cfg.args);
  const cwd = input('작업 폴더 (비우면 파일이 있는 폴더)', cfg.cwd);
  const entry = h('input', { type: 'checkbox' }); entry.checked = Boolean(cfg.stopOnEntry);
  if (isTs) {
    out.push(h('div', { class: 'sheet-label' }, '실행할 파일'), run,
      h('div', { class: 'sheet-note' }, 'tsc --sourceMap으로 만든 .js를 적으면 이 .ts의 중단점에서 멈춥니다. 비우면 node가 .ts를 직접 실행합니다 (node 22.18 이상, enum 등 일부 문법 제외).'));
  }
  out.push(h('div', { class: 'sheet-label' }, '인자'), args, h('div', { class: 'sheet-label' }, '작업 폴더'), cwd,
    h('label', { class: 'dbg-check' }, entry, '첫 줄에서 멈추기'));
  const n = bpLinesFor(p).length;
  out.push(h('div', { class: 'sheet-note' }, n ? `이 파일의 중단점 ${n}개` : '중단점이 없습니다. 줄 번호를 누르면 중단점이 생깁니다(없으면 끝까지 실행).'));
  if (t && t.dirty) out.push(h('div', { class: 'sheet-note warn-text' }, '저장하지 않은 편집이 있습니다. 디버거는 저장된 파일을 실행합니다.'));
  if (dbgLive()) out.push(h('div', { class: 'sheet-note' }, '지금 디버깅 중인 프로그램은 끝내고 새로 시작합니다.'));
  if (dbg.startNote) out.push(h('div', { class: 'sheet-note warn-text' }, dbg.startNote));
  out.push(h('div', { class: 'dbg-actions' }, h('button', {
    class: 'btn primary', disabled: dbg.busy, onclick: () => {
      const c = { args: args.value.trim(), cwd: cwd.value.trim(), stopOnEntry: entry.checked, run: run ? run.value.trim() : '' };
      dbgConfigSave(p, c);
      startDebug(p, c);
    },
  }, dbg.busy ? '시작하는 중…' : '▶ 디버그 시작')));
  return out;
}

// Java: run a main class (the file's, or one picked), on a chosen JDK; or attach to a
// JVM that listens for a debugger (JDWP), on this phone or another machine.
function dbgJavaStartSheet(p) {
  const cfg = dbg.javaDraft || dbgConfigFor(p) || { mode: 'run', args: '', cwd: '', stopOnEntry: false, mainClass: '', jdk: '', vmArgs: '', host: '127.0.0.1', port: '5005' };
  const t = tabFor(p);
  const out = [h('div', { class: 'sheet-title' }, '디버그 실행', h('span', { class: 'muted' }, 'Java'))];
  out.push(h('div', { class: 'sheet-note dbg-file' }, p));
  const st = dbg.status;
  const ls = st && !st.error ? st.java : null;
  if (!st) { out.push(h('div', { class: 'sheet-note' }, '디버거 확인 중…')); return out; }
  if (st.error) { out.push(h('div', { class: 'sheet-note' }, '확인하지 못했습니다: ' + st.error)); return out; }
  if (!ls) { out.push(h('div', { class: 'sheet-note' }, '브리지가 Java 디버거를 모릅니다. 브리지를 업데이트하세요.')); return out; }
  if (!ls.javals) {
    out.push(h('div', { class: 'sheet-note' }, 'Java 디버거는 Java 코드 도우미(언어 서버) 안에서 돕니다. 왼쪽 메뉴 > 개발 도구 관리에서 "Java 코드 도우미"를 먼저 추가하세요.'));
    return out;
  }
  if (!ls.jdks || !ls.jdks.length) { out.push(h('div', { class: 'sheet-note' }, 'JDK가 없습니다. 개발 도구 관리에서 JDK 21이나 25를 추가하세요.')); return out; }
  if (!ls.installed && !ls.plugin) {
    out.push(h('div', { class: 'sheet-note' }, `Java 디버거(Microsoft java-debug ${st.javaDebug})가 아직 없습니다. 한 번만 받으면 됩니다 (약 3.5MB).`));
    out.push(h('div', { class: 'dbg-actions' }, h('button', {
      class: 'btn primary', disabled: dbg.installing, onclick: async () => {
        dbg.installing = true; renderSheet();
        try { const r = await api('POST', '/api/debug/install', { lang: 'java' }); dbg.status = { ...dbg.status, ...r }; toast('Java 디버거를 설치했습니다'); }
        catch (e) { toast('설치 실패: ' + e.message); }
        dbg.installing = false; if (sheetKind === 'dbgstart') renderSheet();
      },
    }, dbg.installing ? '받는 중…' : '디버거 받기')));
    return out;
  }
  const input = (ph, v, type) => h('input', { type: type || 'text', class: 'sheet-input', placeholder: ph, value: v || '', autocapitalize: 'off', spellcheck: 'false' });
  const mode = dbg.javaMode || cfg.mode || 'run';
  // What was typed stays when switching between the two.
  const setMode = (m) => { if (read) dbg.javaDraft = read(); dbg.javaMode = m; dbg.startNote = null; renderSheet(); };
  out.push(h('div', { class: 'seg' },
    h('button', { class: mode === 'run' ? 'sel' : '', onclick: () => setMode('run') }, '실행'),
    h('button', { class: mode === 'attach' ? 'sel' : '', onclick: () => setMode('attach') }, '포트로 붙기')));
  let read;
  if (mode === 'attach') {
    const host = input('호스트 (예: 127.0.0.1, 192.168.0.10)', cfg.host || '127.0.0.1');
    const port = input('포트 (예: 5005)', cfg.port || '5005', 'number');
    out.push(h('div', { class: 'sheet-label' }, '호스트'), host, h('div', { class: 'sheet-label' }, '포트'), port,
      h('div', { class: 'sheet-note' }, '디버거를 기다리는 JVM에 붙습니다. 이 폰의 JVM은 이렇게 띄워 둡니다: java -agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:5005 … (다른 컴퓨터의 JVM이면 address=*:5005, JDK 8은 address=5005). 소스는 이 프로젝트에서 클래스 이름으로 찾습니다. 연결을 끊어도 그 JVM은 계속 돌아갑니다.'),
      h('div', { class: 'sheet-note warn-text' }, '중단점에 멈추면 그 서버의 해당 스레드가 멈춥니다. 운영 서버에는 쓰지 마세요. 127.0.0.1로 연 디버그 포트도 폰의 다른 앱은 접속할 수 있으니, 다 쓰면 그 JVM을 끝내세요.'));
    read = () => ({ ...cfg, mode, host: host.value.trim(), port: port.value.trim() });
  } else {
    const jdkSel = h('select', { class: 'sheet-input' }, ...ls.jdks.map((j) => {
      const o = h('option', { value: j.java }, `JDK ${j.version}${j.java === ls.default ? ' (기본)' : ''}${j.release !== String(j.version) ? ' · ' + j.release : ''}`);
      if (j.java === (cfg.jdk && ls.jdks.some((x) => x.java === cfg.jdk) ? cfg.jdk : ls.default)) o.selected = true;
      return o;
    }));
    let main;
    if (dbg.startMains && dbg.startMains.length) {
      main = h('select', { class: 'sheet-input' }, ...dbg.startMains.map((m) => {
        const o = h('option', { value: m.mainClass }, m.mainClass); if (m.mainClass === cfg.mainClass) o.selected = true; return o;
      }));
    } else main = input('비우면 이 파일의 클래스 (예: com.example.Main)', cfg.mainClass);
    const args = input('인자 (예: --verbose input.txt)', cfg.args);
    const vm = input('JVM 옵션 (예: -Xmx256m -Dprofile=dev)', cfg.vmArgs);
    const cwd = input('작업 폴더 (비우면 프로젝트 폴더)', cfg.cwd);
    const entry = h('input', { type: 'checkbox' }); entry.checked = Boolean(cfg.stopOnEntry);
    out.push(h('div', { class: 'sheet-label' }, 'main 클래스'), main, h('div', { class: 'sheet-label' }, 'JDK'), jdkSel,
      h('div', { class: 'sheet-label' }, '인자'), args, h('div', { class: 'sheet-label' }, 'JVM 옵션'), vm,
      h('div', { class: 'sheet-label' }, '작업 폴더'), cwd, h('label', { class: 'dbg-check' }, entry, 'main 첫 줄에서 멈추기'));
    if (t && t.dirty) out.push(h('div', { class: 'sheet-note warn-text' }, '저장하지 않은 편집이 있습니다. 디버거는 저장된 파일을 빌드해 실행합니다.'));
    read = () => ({ ...cfg, mode, mainClass: main.value.trim(), jdk: jdkSel.value, args: args.value.trim(), vmArgs: vm.value.trim(), cwd: cwd.value.trim(), stopOnEntry: entry.checked });
  }
  const n = bpAll().filter((b) => /\.java$/i.test(b.path)).reduce((a, b) => a + b.lines.length, 0);
  out.push(h('div', { class: 'sheet-note' }, n ? `Java 파일의 중단점 ${n}개` : '중단점이 없습니다. 줄 번호를 누르면 중단점이 생깁니다.'));
  out.push(h('div', { class: 'sheet-note' }, 'Java 언어 서버가 프로젝트를 처음 읽을 때는 시작에 몇 분 걸릴 수 있습니다 (Maven 플러그인 내려받기 포함).'));
  if (dbgLive()) out.push(h('div', { class: 'sheet-note' }, '지금 디버깅 중인 프로그램은 끝내고 새로 시작합니다.'));
  if (dbg.startNote) out.push(h('div', { class: 'sheet-note warn-text' }, dbg.startNote));
  const go = (force) => { const c = read(); dbgConfigSave(p, c); startDebugJava(p, c, force); };
  out.push(h('div', { class: 'dbg-actions' },
    h('button', { class: 'btn primary', disabled: dbg.busy, onclick: () => go(false) }, dbg.busy ? (mode === 'attach' ? '연결하는 중…' : '시작하는 중…') : mode === 'attach' ? '▶ 붙기' : '▶ 디버그 시작'),
    dbg.buildErrors && mode === 'run' ? h('button', { class: 'btn', disabled: dbg.busy, onclick: () => go(true) }, '그래도 시작') : null));
  return out;
}

async function startDebugJava(p, c, force) {
  if (dbg.busy) return;
  dbg.busy = true; dbg.startNote = null; dbg.buildErrors = false; renderSheet();
  const body = { lang: 'java', program: p, breakpoints: bpAll(), replace: dbgLive() };
  if (c.mode === 'attach') body.attach = { host: c.host, port: Number(c.port) };
  else {
    Object.assign(body, { args: splitArgs(c.args), stopOnEntry: c.stopOnEntry, jdk: c.jdk || undefined, vmArgs: c.vmArgs || undefined, mainClass: c.mainClass || undefined, force: Boolean(force) });
    if (c.cwd) body.cwd = dbgResolve(p, c.cwd);
  }
  try {
    const r = await api('POST', '/api/debug', body);
    dbg.startMains = null;
    closeSheet();
    attachDebug(r, true);
  } catch (e) {
    dbg.startNote = e.message;
    if (e.body && Array.isArray(e.body.mains)) dbg.startMains = e.body.mains;
    if (e.body && e.body.buildErrors) dbg.buildErrors = true;
    if (e.body && e.body.missing) refreshDebugStatus();
  }
  dbg.busy = false;
  if (sheetKind === 'dbgstart') renderSheet();
}

async function startDebug(p, c) {
  if (dbg.busy) return;
  dbg.busy = true; dbg.startNote = null; renderSheet();
  try {
    const program = c.run ? dbgResolve(p, c.run) : p;
    const body = { lang: dbgLang(p), program, args: splitArgs(c.args), stopOnEntry: c.stopOnEntry, breakpoints: bpAll(), replace: dbgLive() };
    if (c.cwd) body.cwd = dbgResolve(p, c.cwd);
    else if (c.run) { // the folder holding both (src/ and dist/): js-debug looks for source maps under it
      const a = p.split('/').slice(0, -1); const b = program.split('/').slice(0, -1);
      let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
      // Not a far-off ancestor (/, /root): js-debug would scan all of it for source maps.
      body.cwd = i >= 3 ? a.slice(0, i).join('/') : b.join('/');
    }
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
  if (fresh) { dbg.out = []; dbg.outLen = 0; dbg.tab = 'vars'; dbg.console = []; }
  dbg.watchVals = new Map();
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
    dbg.watchVals = new Map(); // values of the last stop are not this one's
    for (const c of dbg.console) c.ref = 0; // and their variable refs mean other objects now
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
    await Promise.all([first ? (dbg.open.add(first.ref), loadVars(first.ref)) : null, evalWatches(frameId)]);
  } catch (e) { if (e.status !== 409) toast('변수: ' + e.message); }
}

// ---- watch expressions (kept in the page, per language) and the debug console

function watchList() { try { const all = JSON.parse(load(DBG_WATCH_KEY) || '{}') || {}; return Array.isArray(all[dbg.s && dbg.s.lang]) ? all[dbg.s.lang] : []; } catch { return []; } }
function watchSave(list) {
  let all = {}; try { all = JSON.parse(load(DBG_WATCH_KEY) || '{}') || {}; } catch { /* reset */ }
  all[dbg.s.lang] = list.slice(0, 20);
  store(DBG_WATCH_KEY, JSON.stringify(all));
}
async function evalOne(expression, context, frameId) {
  try { return await api('POST', `/api/debug/${dbg.s.id}/eval`, { expression, context, frame: frameId }); }
  catch (e) { return { error: e.message }; }
}
async function evalWatches(frameId) {
  const list = watchList();
  const vals = await Promise.all(list.map((x) => evalOne(x, 'watch', frameId)));
  if (dbg.frameId !== frameId) return;
  dbg.watchVals = new Map(list.map((x, i) => [x, vals[i]]));
}
async function addWatch(expr) {
  const list = watchList().filter((x) => x !== expr);
  list.push(expr); watchSave(list);
  if (dbg.s && dbg.s.state === 'stopped') dbg.watchVals.set(expr, await evalOne(expr, 'watch', dbg.frameId));
  if (sheetKind === 'debug') renderSheet();
}
function removeWatch(expr) { watchSave(watchList().filter((x) => x !== expr)); dbg.watchVals.delete(expr); renderSheet(); }

async function runConsole(expr) {
  const r = await evalOne(expr, 'repl', dbg.frameId);
  dbg.console.push({ expr, ...r });
  if (dbg.console.length > DBG_CONSOLE_MAX) dbg.console.shift();
  if (r.ref) dbg.open.delete(r.ref);
  if (sheetKind === 'debug') renderSheet();
}

// ---- the debugger's state for a chat message (the bridge masks secret-looking values)

let dbgSnap = null; // { text, masked, truncated } | { error } | null while loading
function openDebugSnapshot() {
  if (!dbg.s || dbg.s.state !== 'stopped') { toast('프로그램이 멈춰 있을 때 첨부할 수 있습니다'); return; }
  dbgSnap = null;
  openSheet('dbgsnap');
  api('GET', `/api/debug/${dbg.s.id}/snapshot`).then((r) => { dbgSnap = r; }, (e) => { dbgSnap = { error: e.message }; })
    .then(() => { if (sheetKind === 'dbgsnap') renderSheet(); });
}
function dbgSnapSheet() {
  const out = [h('div', { class: 'sheet-title' }, '디버그 상태 첨부', h('span', { class: 'muted' }, '보내기 전에 확인하세요'))];
  if (!dbgSnap) { out.push(h('div', { class: 'sheet-note' }, '불러오는 중…')); return out; }
  if (dbgSnap.error) { out.push(h('div', { class: 'sheet-note warn-text' }, dbgSnap.error)); return out; }
  out.push(h('div', { class: 'sheet-note' }, `멈춘 위치, 호출 스택, 지역 변수입니다. 입력창에 넣은 뒤 고치거나 지울 수 있습니다.${dbgSnap.masked ? ` 비밀번호·토큰·키로 보이는 값 ${dbgSnap.masked}개는 ***로 가렸습니다.` : ''}${dbgSnap.truncated ? ' 8KB를 넘는 부분은 잘랐습니다.' : ''}`));
  out.push(h('pre', { class: 'dbg-out dbg-snap' }, dbgSnap.text));
  out.push(h('div', { class: 'dbg-actions' },
    h('button', { class: 'btn', onclick: () => closeSheet() }, '취소'),
    h('button', {
      class: 'btn primary', onclick: () => {
        const text = dbgSnap.text; closeSheet();
        insertText('\n```\n' + text + '\n```\n');
      },
    }, '입력창에 넣기')));
  return out;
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
  const chip = $('#chip-dbg');
  if (chip) chip.classList.toggle('hidden', !(dbg.s && dbg.s.state === 'stopped'));
  const bar = $('#dbg-bar');
  if (!bar) return;
  const s = dbg.s;
  bar.classList.toggle('hidden', !s);
  if (!s) { bar.replaceChildren(); return; }
  const stopped = s.state === 'stopped'; const running = s.state === 'running' || s.state === 'starting';
  const where = stopped && s.stop ? `${s.stop.text || '멈춤'} · ${baseName(s.stop.path || '')}${s.stop.line ? ':' + s.stop.line : ''}` : '';
  const text = s.state === 'starting' ? '시작하는 중…' : running ? '실행 중' : stopped ? where
    : s.byUser ? (s.attach ? '연결 끊음' : '중지함') : s.error ? '끝남 · ' + s.error : `끝남${s.exitCode != null ? ' · 코드 ' + s.exitCode : ''}`;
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
        btn('■', s.attach ? '연결 끊기 (프로그램은 계속 돎)' : '중지 (Shift+F5)', () => debugCommand('stop'), true)]));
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
  const what = s.attach ? s.attach : s.mainClass || baseName(s.program);
  const out = [h('div', { class: 'sheet-title' }, h('span', null, '디버그 ', h('span', { class: 'muted' }, what)),
    stopped ? h('button', { class: 'btn small', title: '멈춘 위치·스택·변수를 채팅 입력창에', onclick: () => openDebugSnapshot() }, '채팅에 첨부') : null), steps,
    h('div', { class: 'seg dbg-seg' }, seg('vars', '변수'), seg('console', '콘솔'), seg('stack', '호출 스택'), seg('out', `출력${dbg.out.length ? ' ·' : ''}`))];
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
  if (dbg.tab === 'console') {
    const log = h('div', { class: 'dbg-vars dbg-console' });
    if (!dbg.console.length) log.append(h('div', { class: 'dbg-var muted' }, '식을 입력하면 멈춘 프레임에서 계산합니다 (예: len(items), user.name). 프로그램 안에서 실행되므로 값을 바꿀 수도 있습니다.'));
    for (const c of dbg.console) {
      log.append(h('div', { class: 'dbg-var dbg-in' }, h('span', { class: 'tw' }, '›'), h('span', { class: 'vv' }, c.expr)));
      if (c.error) log.append(h('div', { class: 'dbg-var dbg-err' }, h('span', { class: 'tw' }, ''), h('span', { class: 'vv' }, c.error)));
      else log.append(varNode({ name: '', value: c.result, type: c.type, ref: c.ref }, 0));
    }
    out.push(log, exprInput('식 (Enter로 실행)', (v) => runConsole(v), 'console'));
    requestAnimationFrame(() => { log.scrollTop = log.scrollHeight; });
    return out.filter(Boolean);
  }
  if (!dbg.scopes) { out.push(h('div', { class: 'sheet-note' }, '불러오는 중…')); return out.filter(Boolean); }
  const SCOPE_KO = { Locals: '지역 변수', Globals: '전역 변수', Local: '지역 변수', Global: '전역 변수', Closure: '클로저', Script: '스크립트', Block: '블록' };
  const watch = h('div', { class: 'dbg-vars' }, h('div', { class: 'dbg-var scope' }, h('span', { class: 'tw' }, ''), h('span', { class: 'vn' }, '조사식')));
  for (const x of watchList()) {
    const r = dbg.watchVals.get(x);
    const node = varNode({ name: x, value: !r ? '…' : r.error ? r.error : r.result, type: r && r.type, ref: r && !r.error ? r.ref : 0 }, 1);
    const rm = h('button', { class: 'icon-btn dbg-rm', title: '조사식 지우기', onclick: (e) => { e.stopPropagation(); removeWatch(x); } }, '×');
    node.firstChild.append(rm);
    if (r && r.error) node.firstChild.classList.add('dbg-err');
    watch.append(node);
  }
  watch.append(exprInput('조사식 추가 (예: total * 2)', (v) => addWatch(v), 'watch'));
  out.push(watch);
  const tree = h('div', { class: 'dbg-vars' });
  for (const sc of dbg.scopes) tree.append(varNode({ name: SCOPE_KO[sc.name] || sc.name, value: '', ref: sc.ref, scope: true }, 0));
  out.push(tree);
  return out.filter(Boolean);
}

// A one-line input that runs `fn(text)` on Enter. The sheet is drawn again afterwards,
// so the new input gets the focus back (the keyboard stays up for the next one).
// What is typed survives the sheet being drawn again (a stop, the stack arriving), and
// so does the focus.
const dbgDrafts = {};
function exprInput(ph, fn, key) {
  const had = document.activeElement && document.activeElement.dataset && document.activeElement.dataset.expr === key;
  const i = h('input', { type: 'text', class: 'sheet-input dbg-expr', placeholder: ph, autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false', enterkeyhint: 'go', 'data-expr': key });
  i.value = dbgDrafts[key] || '';
  i.addEventListener('input', () => { dbgDrafts[key] = i.value; });
  i.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    const v = i.value.trim();
    if (!v || v.length > 2000) return;
    i.value = ''; dbgDrafts[key] = '';
    dbg.refocus = { key, at: Date.now() };
    fn(v);
  });
  const again = dbg.refocus && dbg.refocus.key === key && Date.now() - dbg.refocus.at < 5000;
  if (had || again) requestAnimationFrame(() => { if (i.isConnected) { i.focus({ preventScroll: true }); dbg.refocus = null; } });
  return i;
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

{ const chip = $('#chip-dbg'); if (chip) chip.onclick = () => openDebugSnapshot(); }

document.addEventListener('keydown', (e) => {
  if (!dbg.s || dbg.s.state === 'ended' || !viewerShown()) return;
  const map = { F5: e.shiftKey ? 'stop' : 'continue', F10: 'next', F11: e.shiftKey ? 'stepOut' : 'stepIn' };
  const cmd = map[e.key];
  if (!cmd) return;
  e.preventDefault();
  debugCommand(cmd);
});
