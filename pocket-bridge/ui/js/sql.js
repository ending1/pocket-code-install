// Pocket Code web UI: SQL: saved connections, a query editor and a result table.
// One of several classic scripts (ui/js/, order in index.html) sharing one global scope.
'use strict';

// ------------------------------------------------------------------ SQL
//
// The bridge does the work (lib/sql.js): drivers, one statement at a time, read only,
// writes only after a second "run" in the confirm sheet, transactions that wait for
// commit or rollback (rolled back after 5 minutes). This file draws it:
//   #db-view   the editor (CodeMirror, SQL) above the result table, covering the app
//   sheets     dbconns (pick / open), dbedit (add / change), dbpw (password),
//              dbconfirm (a write), dbtables (tables, columns, indexes), dbcell (one value), dbcsv (save)
// Ways in: the menu, a ```sql block in an answer (put in the editor, not run) and the
// editor's "▶ SQL" on a .sql file (runs the selection or the statement at the cursor).

const KIND_NAME = { postgres: 'PostgreSQL', mysql: 'MySQL / MariaDB', oracle: 'Oracle', sqlite: 'SQLite', jdbc: 'JDBC (기타)' };
const DRIVER_FOR = { postgres: 'pg', mysql: 'mysql2', oracle: 'oracledb' };
const sq = {
  status: null, cur: load('pocketSqlCur') || null, ed: null, edReady: null,
  result: null, error: null, running: false, confirm: null, txDeadline: null, txTimer: null,
  edit: null, pwFor: null, tables: null, tablesFor: null, table: null, tableFilter: '', cell: null, busyNote: '',
};
const sqlShown = () => !$('#db-view').classList.contains('hidden');
const curConn = () => (sq.status ? sq.status.connections.find((c) => c.id === sq.cur) : null) || null;

async function sqlRefresh() {
  try { sq.status = await api('GET', '/api/sql'); } catch (e) { sq.status = sq.status || null; toast('DB 목록을 못 받았습니다: ' + e.message); }
  if (sq.cur && !curConn()) sq.cur = null;
  renderDbHead();
  if (sheetKind && sheetKind.startsWith('db')) renderSheet();
}

async function openDbView() {
  closeOverlays();
  $('#db-view').classList.remove('hidden');
  await sqlRefresh();
  await sqlEditor();
  if (!curConn()) openSheet('dbconns');
  else if (!curConn().open) sqlOpen(curConn());
  renderDbHead(); renderResult();
}
function closeDbView() {
  sqlSaveText();
  sq.pendingRun = null;
  if (/^db(conns|edit|pw|confirm|tables|cell|csv)$/.test(sheetKind || '')) closeSheet();
  $('#db-view').classList.add('hidden');
  const ae = document.activeElement; if (ae && $('#db-view').contains(ae)) ae.blur();
}

// ---- the editor (its text kept per connection)

const sqlTextKey = (id) => 'pocketSql:' + (id || 'none');
function sqlSaveText() { if (sq.ed) store(sqlTextKey(sq.cur), sq.ed.getText().slice(0, 200000)); }
async function sqlEditor() {
  if (sq.ed) return sq.ed;
  if (!sq.edReady) {
    sq.edReady = (async () => {
      const host = $('#db-editor');
      const doc = load(sqlTextKey(sq.cur)) || '';
      let save = null;
      const onChange = () => { clearTimeout(save); save = setTimeout(sqlSaveText, 800); };
      try {
        const CM = await loadCM();
        sq.ed = CM.createEditor({ parent: host, doc, path: 'query.sql', wrap: true, complete: true, onChange });
        // Ctrl+Enter runs (keyboards, DeX). Capture phase: CodeMirror's own Mod-Enter
        // (insert a blank line) would act first.
        host.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); if (e.shiftKey) sqlPlan(false); else sqlRun(); } }, true);
      } catch {
        sq.ed = plainEditor({ parent: host, doc, readOnly: false, onChange });
      }
      return sq.ed;
    })();
  }
  return sq.edReady;
}
// -> { sql, cursor? }: the selection, or everything with the cursor (the bridge picks the statement).
function sqlToRun() {
  const ed = sq.ed;
  if (!ed) return null;
  if (ed.view) {
    const sel = ed.view.state.selection.main;
    if (sel.from !== sel.to) return { sql: ed.view.state.sliceDoc(sel.from, sel.to), offset: sel.from };
    return { sql: ed.getText(), cursor: sel.head };
  }
  return { sql: ed.getText() };
}
// Marks what ran (from/to in the editor's text).
function sqlMark(from, to, offset) {
  const ed = sq.ed;
  if (!ed || !ed.view || from == null) return;
  const text = ed.getText();
  let a = (offset || 0) + from; let b = (offset || 0) + to;
  while (a < b && /\s/.test(text[a])) a++;
  b = Math.min(b, text.length);
  try { ed.view.dispatch({ selection: { anchor: a, head: b } }); } catch { /* text changed meanwhile */ }
}

// ---- header and bar

function renderDbHead() {
  const c = curConn();
  const btn = $('#btn-db-conn');
  btn.replaceChildren(h('span', { class: 'db-conn-name' }, c ? c.name : '접속 고르기'), h('span', { class: 'muted' }, ' ▾'));
  const badges = $('#db-badges'); badges.replaceChildren();
  if (c) {
    badges.append(h('span', { class: 'db-badge' + (c.readOnly ? '' : ' rw') }, c.readOnly ? '읽기 전용' : '쓰기 가능'));
    if (!c.open) badges.append(h('span', { class: 'db-badge off' }, '닫힘'));
  }
  renderDbBar();
}
function renderDbBar() {
  const c = curConn();
  const bar = $('#db-bar'); bar.replaceChildren();
  bar.append(h('button', { class: 'btn small primary', disabled: !c || sq.running, onclick: () => sqlRun(), title: '선택한 부분, 또는 커서가 있는 문장 (Ctrl+Enter)' }, sq.running ? '실행 중…' : '▶ 실행'));
  if (!sq.running) bar.append(h('button', { class: 'btn small', disabled: !c, onclick: () => sqlPlan(false), title: '실행하지 않고 DB의 실행 계획만 봅니다 (Ctrl+Shift+Enter)' }, '계획'));
  if (sq.running) bar.append(h('button', { class: 'btn small', onclick: sqlCancel }, '취소'));
  if (c && c.open && sq.txDeadline) {
    const left = Math.max(0, sq.txDeadline - Date.now());
    bar.append(h('span', { class: 'db-tx', title: '커밋하지 않으면 이 시간 뒤 롤백됩니다' }, txText(left)),
      h('button', { class: 'btn small ok', disabled: sq.running, onclick: () => sqlEnd('commit') }, '커밋'),
      h('button', { class: 'btn small danger', disabled: sq.running, onclick: () => sqlEnd('rollback') }, '롤백'));
  }
  bar.append(h('span', { class: 'grow' }));
  if (c && c.open) bar.append(h('button', { class: 'btn small', onclick: () => { sq.table = null; openSheet('dbtables'); sqlTables(); } }, '테이블'));
}
function txText(left) { return `${Math.floor(left / 60000)}:${pad2(Math.floor(left / 1000) % 60)} 뒤 롤백`; }
function setTx(inTx, leftMs) {
  clearInterval(sq.txTimer); sq.txTimer = null;
  sq.txDeadline = inTx && leftMs != null ? Date.now() + leftMs : null;
  if (sq.txDeadline) {
    let n = 0;
    sq.txTimer = setInterval(() => {
      if (++n % 10 === 0) sqlState(); // the bridge may have rolled back by itself
      // Only the text: rebuilding the bar would swap the buttons under a finger.
      const t = $('#db-bar .db-tx');
      if (t) t.textContent = txText(Math.max(0, sq.txDeadline - Date.now())); else renderDbBar();
    }, 1000);
  }
  renderDbBar();
}
async function sqlState() {
  const c = curConn(); if (!c || !c.open) return;
  try {
    const s = await api('GET', `/api/sql/${c.id}/state`);
    if (s.note) toast(s.note);
    if (!s.inTx && sq.txDeadline) { setTx(false); if (s.note) { sq.error = null; sq.result = { note: s.note }; renderResult(); } }
  } catch (e) {
    if (e.body && e.body.closed) {
      setTx(false);
      if (e.body.note) { toast(e.body.note); sq.error = null; sq.result = { note: e.body.note }; renderResult(); }
      sqlRefresh();
    }
  }
}

// ---- open, run, confirm, commit

async function sqlOpen(c, password) {
  try {
    const body = password != null ? { password } : {};
    await api('POST', `/api/sql/${c.id}/open`, body);
    await sqlRefresh();
    if (sheetKind === 'dbpw' || sheetKind === 'dbconns') closeSheet();
    toast(`${c.name}에 접속했습니다`);
    sqlRunPending();
    return true;
  } catch (e) {
    const b = e.body || {};
    if (b.needPassword) { sq.pwFor = c.id; openSheet('dbpw'); return false; }
    if (b.missingDriver) { sq.edit = { ...c }; openSheet('dbedit'); toast(e.message); return false; }
    if (b.missingJar) { sq.edit = { ...c }; openSheet('dbedit'); toast('JDBC 드라이버 jar를 먼저 넣으세요'); return false; }
    if (sheetKind === 'dbpw') { sq.pwError = e.message; renderSheet(); } else toast(e.message);
    return false;
  }
}
async function sqlSelect(id) {
  sqlSaveText();
  sq.cur = id; store('pocketSqlCur', id);
  sq.result = null; sq.error = null; sq.ran = null; setTx(false);
  if (sq.ed) sq.ed.setText(load(sqlTextKey(id)) || '');
  if (sq.carry) { sqlInsertText(sq.carry); sq.carry = null; } // brought from an answer before a connection was picked
  renderDbHead(); renderResult();
  const c = curConn();
  if (c && !c.open) await sqlOpen(c);
  else if (c && c.open) { closeSheet(); if (c.open.inTx) setTx(true, c.open.txLeftMs); sqlRunPending(); }
}
function sqlRunPending() {
  const c = curConn(); const w = sq.pendingRun;
  if (!w || !c || !c.open || sq.running) return;
  sq.pendingRun = null;
  // Meant for another connection, or waited too long (a password sheet left open): drop it.
  if ((w.connId && w.connId !== c.id) || Date.now() - w.at > 60000) return;
  sqlRun(false, w);
}
// An answer's ```sql block: into the editor, selected, for the user to run.
async function sqlFromChat(code) {
  await openDbView();
  await sqlEditor();
  sqlInsertText(code);
  if (!sq.cur) sq.carry = code;
  toast('쿼리 편집기에 넣었습니다. 확인하고 ▶ 실행을 누르세요');
}
// A .sql file in the editor: run there (what = { sql, cursor? | offset? }).
async function sqlFromFile(file, what) {
  sq.pendingRun = { ...what, file, connId: sq.cur || null, at: Date.now() };
  await openDbView();
  const c = curConn();
  if (!c) toast('접속을 고르면 실행합니다');
  else if (c.open) sqlRunPending();
}

async function sqlRun(more, given) {
  const c = curConn();
  if (!c) { openSheet('dbconns'); return; }
  if (!more && !given) sq.pendingRun = null; // the user's own run replaces a waiting one
  if (!c.open && !(await sqlOpen(c))) return;
  await sqlEditor();
  const what = more ? sq.last : given || sqlToRun();
  if (!what || !what.sql.trim()) { toast('실행할 SQL을 쓰세요'); return; }
  sq.last = what;
  sq.ran = what.file ? { file: what.file, text: what.cursor != null ? '' : what.sql.trim() } : null;
  const maxRows = more ? Math.min((sq.result?.rowCount || 500) * 2, 5000) : undefined;
  sq.running = true; sq.error = null; renderDbBar();
  try {
    const r = await api('POST', `/api/sql/${c.id}/query`, { sql: what.sql, cursor: what.cursor, maxRows });
    if (what.file) { if (r.from != null && sq.ran) sq.ran.text = what.sql.slice(r.from, r.to).trim(); }
    else if (r.from != null) sqlMark(r.from, r.to, what.offset);
    if (r.needsConfirm) { sq.confirm = { ...r, conn: c }; openSheet('dbconfirm'); return; }
    sq.result = r; setTx(r.inTx, r.txLeftMs);
  } catch (e) {
    sq.error = { message: e.message, code: e.body?.code, readOnly: e.body?.readOnly };
    if (what.file && sq.ran && e.body && e.body.from != null) sq.ran.text = what.sql.slice(e.body.from, e.body.to).trim();
    if (e.body && e.body.closed) sqlRefresh();
  } finally {
    sq.running = false; renderDbBar(); renderResult();
  }
}
// ---- execution plan (POST /api/sql/:id/explain): shown in the result area; "대화에 붙이기"
// puts the statement, the plan and the tables it uses into the chat box for Claude.
async function sqlPlan(analyze, again) {
  if (sq.running) return;
  const c = curConn();
  if (!c) { openSheet('dbconns'); return; }
  if (!c.open && !(await sqlOpen(c))) return;
  await sqlEditor();
  const what = again || sqlToRun();
  if (!what || !what.sql.trim()) { toast('계획을 볼 SQL을 쓰세요'); return; }
  sq.ran = null;
  sq.running = true; sq.error = null; renderDbBar();
  try {
    const r = await api('POST', `/api/sql/${c.id}/explain`, { sql: what.sql, cursor: what.cursor, analyze: Boolean(analyze) });
    if (r.from != null) sqlMark(r.from, r.to, what.offset);
    sq.result = { plan: r, what, conn: c.id }; setTx(r.inTx, r.txLeftMs);
  } catch (e) {
    sq.error = { message: e.message, code: e.body?.code };
    if (e.body && e.body.from != null) sqlMark(e.body.from, e.body.to, what.offset);
    if (e.body && e.body.closed) sqlRefresh();
  } finally { sq.running = false; renderDbBar(); renderResult(); }
}
// A table plan (MySQL/MariaDB) as aligned text, for the chat.
function planAsText(p) {
  if (p.format === 'text') return p.text;
  const rows = [p.columns, ...p.rows.map((r) => r.map((v) => (v == null ? 'NULL' : v)))];
  const w = p.columns.map((_, i) => Math.min(40, Math.max(...rows.map((r) => String(r[i]).length))));
  return rows.map((r) => r.map((v, i) => String(v).slice(0, 40).padEnd(w[i])).join(' | ').replace(/\s+$/, '')).join('\n');
}
// Tables named in the statement (whole words, case ignored), longest names first, at most 6.
function planTables(stmt, tables) {
  const s = stmt.toLowerCase();
  const found = [];
  for (const t of [...tables].sort((a, b) => b.name.length - a.name.length)) {
    const n = t.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(^|[^\\w$#])${n}($|[^\\w$#])`).test(s) && !found.some((f) => f.name.toLowerCase() === t.name.toLowerCase())) found.push(t);
    if (found.length >= 6) break;
  }
  return found;
}
async function sqlPlanToChat() {
  const r = sq.result && sq.result.plan; const c = curConn();
  if (!r || !c) return;
  toast('테이블 구조를 읽는 중…');
  const parts = [];
  try {
    if (!sq.tables || sq.tablesFor !== c.id) { sq.tables = (await api('GET', `/api/sql/${c.id}/schema`)).tables; sq.tablesFor = c.id; }
    for (const t of planTables(r.statement, sq.tables || [])) {
      try {
        const x = await api('GET', `/api/sql/${c.id}/schema?` + q({ table: t.name, ...(t.schema ? { schema: t.schema } : {}) }));
        parts.push(tableText({ ...t, columns: x.columns, indexes: x.indexes }));
      } catch { /* a table we cannot read: left out */ }
    }
  } catch { /* no table list: the plan alone */ }
  const info = r.info ? `${r.info.product} ${r.info.version}` : (KIND_NAME[c.kind] || c.kind);
  let text = [`[SQL 실행 계획 · ${info.trim()}]`, '쿼리:', '```sql', r.statement, '```',
    `실행 계획${r.analyzed ? ' (실제로 실행해서 잰 값)' : ' (실행하지 않은 예상)'}:`, '```', planAsText(r), '```', ...parts].join('\n');
  if (text.length > 30000) {
    text = text.slice(0, 30000);
    if ((text.match(/^```/gm) || []).length % 2) text += '\n```'; // cut inside a block: close it
    text += '\n…(길어서 잘림)';
  }
  closeDbView();
  insertText('\n' + text + '\n');
  toast(parts.length ? `쿼리·계획·테이블 ${parts.length}개를 입력창에 넣었습니다` : '쿼리와 계획을 입력창에 넣었습니다');
}
function renderPlan(box, r) {
  const head = `${r.analyzed ? '실제 실행 계획' : '실행 계획 (실행하지 않음)'} · ${r.ms}ms`;
  box.append(h('div', { class: 'db-info' }, head,
    h('span', { class: 'grow' }),
    r.canAnalyze && r.read && !r.analyzed && !r.inTx ? h('button', { class: 'btn small', title: '조회를 실제로 실행해 걸린 시간과 행 수를 잽니다 (읽기 전용, 최대 30초)', onclick: () => sqlPlan(true, sq.result.what) }, '실제 실행') : null,
    h('button', { class: 'btn small', onclick: () => copyText(planAsText(r)).then(() => toast('복사했습니다'), () => toast('복사하지 못했습니다')) }, '복사'),
    h('button', { class: 'btn small primary', onclick: sqlPlanToChat, title: '쿼리, 계획, 쓰는 테이블의 구조를 입력창에 넣습니다 (보내지는 않음)' }, '대화에 붙이기')));
  if (r.format === 'text') { box.append(h('div', { class: 'db-scroll' }, h('pre', { class: 'db-plan' }, r.text || '(빈 계획)'))); return; }
  const table = h('table', { class: 'db-table' });
  table.append(h('thead', null, h('tr', null, ...r.columns.map((n) => h('th', null, n)))));
  table.append(h('tbody', null, ...r.rows.map((row) => h('tr', null, ...row.map((v) => h('td', { class: v === null ? 'null' : '' }, v === null ? 'NULL' : v))))));
  box.append(h('div', { class: 'db-scroll' }, table));
}
async function sqlConfirm() {
  const k = sq.confirm; if (!k) return;
  closeSheet();
  sq.running = true; sq.error = null; renderDbBar();
  try {
    const r = await api('POST', `/api/sql/${k.conn.id}/confirm`, { token: k.token });
    sq.result = r; setTx(r.inTx, r.txLeftMs);
  } catch (e) { sq.error = { message: e.message, code: e.body?.code }; }
  finally { sq.confirm = null; sq.running = false; renderDbBar(); renderResult(); }
}
async function sqlCancel() {
  const c = curConn(); if (!c) return;
  try { const r = await api('POST', `/api/sql/${c.id}/cancel`); if (!r.cancelled) toast('실행 중인 문장이 없습니다'); } catch (e) { toast(e.message); }
}
async function sqlEnd(how) {
  const c = curConn(); if (!c) return;
  try {
    await api('POST', `/api/sql/${c.id}/${how}`);
    setTx(false); sq.ran = null; toast(how === 'commit' ? '커밋했습니다' : '롤백했습니다');
    sq.result = { note: how === 'commit' ? '커밋했습니다.' : '롤백했습니다. 바꾼 내용은 반영되지 않았습니다.' }; sq.error = null; renderResult();
  } catch (e) { toast(e.message); }
}

// ---- result

function cellText(v) {
  if (v === null) return null;
  if (typeof v === 'object' && v && typeof v.blob === 'number') return `(BLOB ${v.blob < 0 ? '' : fmtSize(v.blob)})`;
  return String(v);
}
function renderResult() {
  const box = $('#db-result'); box.replaceChildren();
  if (sq.ran && sq.ran.text && (sq.result || sq.error)) {
    const t = sq.ran.text.replace(/^(\s*--[^\n]*\n)+/, '').trim() || sq.ran.text; // leading comment lines are noise here
    box.append(h('div', { class: 'db-ran', title: sq.ran.file }, h('span', { class: 'muted' }, baseName(sq.ran.file) + ': '), t.length > 300 ? t.slice(0, 300) + '…' : t));
  }
  if (sq.error) {
    box.append(h('div', { class: 'db-err' }, sq.error.code ? h('b', null, sq.error.code + ' ') : null, sq.error.message));
    if (sq.error.readOnly) box.append(h('div', { class: 'db-note' }, '읽기 전용 접속입니다. 쓰려면 접속 편집에서 "읽기 전용"을 끄세요. 운영 DB에는 조회 전용 계정을 쓰는 것이 가장 안전합니다.'));
    return;
  }
  const r = sq.result;
  if (!r) {
    const c = curConn();
    box.append(h('div', { class: 'db-note' }, c ? (c.open ? 'SQL을 쓰고 ▶ 실행을 누르세요. 여러 문장이 있으면 커서가 있는 문장(또는 선택한 부분)만 실행합니다.' : '접속이 닫혀 있습니다. 위의 접속 이름을 눌러 여세요.') : '위의 "접속 고르기"에서 DB를 추가하거나 고르세요.'));
    return;
  }
  if (r.note) { box.append(h('div', { class: 'db-note' }, r.note)); return; }
  if (r.plan) { renderPlan(box, r.plan); return; }
  if (!r.columns) {
    box.append(h('div', { class: 'db-note' }, `${r.updateCount != null && r.updateCount >= 0 ? r.updateCount + '행 바뀜' : '실행했습니다'} · ${r.ms}ms${r.inTx ? ' · 커밋이나 롤백을 누르기 전에는 반영되지 않습니다' : ''}`));
    return;
  }
  const table = h('table', { class: 'db-table' });
  table.append(h('thead', null, h('tr', null, h('th', { class: 'rn' }, '#'), ...r.columns.map((col) => h('th', { title: col.type || '' }, col.name)))));
  const tb = h('tbody');
  r.rows.forEach((row, i) => {
    tb.append(h('tr', null, h('td', { class: 'rn' }, String(i + 1)), ...row.map((v, j) => {
      const t = cellText(v);
      return h('td', { class: t === null ? 'null' : (typeof v === 'number' ? 'num' : ''), onclick: () => { sq.cell = { col: r.columns[j].name, type: r.columns[j].type, v }; openSheet('dbcell'); } }, t === null ? 'NULL' : t.length > 200 ? t.slice(0, 200) + '…' : t);
    })));
  });
  table.append(tb);
  box.append(h('div', { class: 'db-info' }, `${r.rowCount}행${r.more ? ' (더 있음)' : ''} · ${r.ms}ms`,
    r.more && r.rowCount < 5000 ? h('button', { class: 'btn small', onclick: () => sqlRun(true) }, '더 받기') : null,
    h('button', { class: 'btn small', onclick: sqlCopyTsv, title: '탭으로 나눈 글로 복사 (스프레드시트에 붙여넣기)' }, '복사'),
    h('button', { class: 'btn small', onclick: () => { sq.csv = { path: csvDefaultPath() }; openSheet('dbcsv'); }, title: '받은 행을 CSV 파일로 저장' }, 'CSV')),
  h('div', { class: 'db-scroll' }, table));
}
function sqlCopyTsv() {
  const r = sq.result; if (!r || !r.columns) return;
  const esc = (v) => { const t = cellText(v); return t === null ? '' : t.replace(/[\t\n\r]/g, ' '); };
  const text = [r.columns.map((c) => c.name).join('\t'), ...r.rows.map((row) => row.map(esc).join('\t'))].join('\n');
  copyText(text).then(() => toast(`${r.rowCount}행을 복사했습니다`), () => toast('복사하지 못했습니다'));
}
// CSV of the rows shown (what "더 받기" fetched), UTF-8 with a BOM so spreadsheet apps read Korean.
// A text cell that a spreadsheet app would run as a formula (=, +, -, @, tab, CR first) gets a
// leading ' unless it is a plain number such as -12.5 (pg numeric and bigint arrive as text).
const CSV_FORMULA = /^[=+\-@\t\r]/;
const CSV_NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
function csvSafe(t) { return CSV_FORMULA.test(t) && !CSV_NUMBER.test(t) ? "'" + t : t; }
function sqlCsv(r, guard = true) {
  const esc = (v) => { let t = cellText(v); if (t === null) return ''; if (guard && typeof v === 'string') t = csvSafe(t); return /[",\r\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
  return '\ufeff' + [r.columns.map((c) => esc(c.name)), ...r.rows.map((row) => row.map(esc))].map((x) => x.join(',')).join('\r\n') + '\r\n';
}
function csvDefaultPath() {
  const d = new Date();
  const stamp = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  const roots = (state.info && state.info.roots) || [];
  const dir = roots.includes('/sdcard') ? '/sdcard/Download' : ((state.info && state.info.inbox) || '/root/pocket-inbox');
  return `${dir}/sql-${stamp}.csv`;
}
async function sqlSaveCsv() {
  const r = sq.result; const k = sq.csv;
  if (!r || !r.columns || !k) return;
  const p = k.path.trim();
  if (!p.startsWith('/') || !/\.(csv|txt)$/i.test(p)) { k.err = '/로 시작하고 .csv(또는 .txt)로 끝나는 경로를 쓰세요'; renderSheet(); return; }
  k.busy = true; k.err = null; renderSheet();
  try {
    await api('POST', '/api/fs/upload?' + q({ path: p }), new Blob([sqlCsv(r, k.guard !== false)], { type: 'text/csv' }));
    k.saved = p;
  } catch (e) { k.err = e.status === 409 ? '같은 이름의 파일이 있습니다. 이름을 바꾸세요.' : e.message; }
  k.busy = false;
  if (sheetKind === 'dbcsv') renderSheet();
}
function dbCsvSheet() {
  const r = sq.result; const k = sq.csv;
  if (!r || !r.columns || !k) return [h('div', { class: 'sheet-note' }, '저장할 결과가 없습니다')];
  const out = [h('div', { class: 'sheet-title' }, 'CSV로 저장', h('span', { class: 'muted' }, `${r.rowCount}행`))];
  if (k.saved) {
    out.push(h('div', { class: 'sheet-note' }, '저장했습니다: ', h('span', { class: 'mono' }, k.saved)),
      h('div', { class: 'dbg-actions' }, h('button', { class: 'btn small', onclick: closeSheet }, '닫기'),
        h('button', { class: 'btn small primary', onclick: () => openExternal(k.saved) }, NATIVE ? '앱으로 열기' : '내려받기')));
    return out;
  }
  const inp = h('input', { class: 'sheet-input mono', value: k.path, autocapitalize: 'off', spellcheck: 'false' });
  inp.addEventListener('input', () => { k.path = inp.value; });
  inp.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') sqlSaveCsv(); });
  const cut = r.rows.some((row) => row.some((v) => typeof v === 'string' && v.length > 4096 && v.endsWith('…')));
  out.push(h('div', { class: 'sheet-label' }, '저장할 경로'), inp,
    h('div', { class: 'sheet-note' }, `받은 ${r.rowCount}행만 저장합니다${r.more ? ' (더 있음: "더 받기"로 최대 5000행까지 받은 뒤 저장하세요)' : ''}.${cut ? ' 4KB가 넘는 값은 잘려 있습니다.' : ''} BLOB은 크기만 들어갑니다.`),
    h('label', { class: 'db-check' }, (() => { const cb = h('input', { type: 'checkbox' }); cb.checked = k.guard !== false; cb.addEventListener('change', () => { k.guard = cb.checked; }); return cb; })(),
      ' 수식처럼 보이는 칸(=, +, -, @로 시작) 앞에 \' 붙이기 (엑셀에서 실행되지 않게)'),
    k.err ? h('div', { class: 'sheet-note err' }, k.err) : null,
    h('div', { class: 'dbg-actions' }, h('button', { class: 'btn small', onclick: closeSheet }, '취소'),
      h('button', { class: 'btn small primary', disabled: k.busy, onclick: sqlSaveCsv }, k.busy ? '저장 중…' : '저장')));
  return out;
}
function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  const ta = h('textarea', { class: 'offscreen' }); ta.value = text; document.body.append(ta); ta.select();
  const ok = document.execCommand('copy'); ta.remove();
  return ok ? Promise.resolve() : Promise.reject(new Error('copy'));
}

// ---- tables

async function sqlTables(table) {
  const c = curConn(); if (!c) return;
  sq.tablesErr = null;
  try {
    if (table) {
      sq.table = { ...table, columns: null }; renderSheet();
      const r = await api('GET', `/api/sql/${c.id}/schema?` + q({ table: table.name, ...(table.schema ? { schema: table.schema } : {}) }));
      if (sq.table && sq.table.name === table.name) { sq.table.columns = r.columns; sq.table.indexes = r.indexes; }
    } else {
      sq.tables = null; sq.tablesFor = c.id; renderSheet();
      const r = await api('GET', `/api/sql/${c.id}/schema`);
      sq.tables = r.tables;
    }
  } catch (e) { sq.tablesErr = e.message; }
  if (sheetKind === 'dbtables') renderSheet();
}
function tableText(t) {
  const c = curConn();
  return [`${KIND_NAME[c.kind] || c.kind} 테이블 ${t.schema ? t.schema + '.' : ''}${t.name}${t.type === 'VIEW' ? ' (뷰)' : ''}:`,
    ...(t.columns || []).map((col) => `  ${col.name} ${col.type}${col.size ? '(' + col.size + ')' : ''}${col.nullable ? '' : ' NOT NULL'}${col.default != null && col.default !== '' ? ' DEFAULT ' + col.default : ''}`),
    ...(t.indexes && t.indexes.length ? ['인덱스:', ...t.indexes.map((x) => `  ${x.name}${x.primary ? ' PRIMARY KEY' : x.unique ? ' UNIQUE' : ''} ${x.columns}`)] : [])].join('\n');
}
function dbTablesSheet() {
  const c = curConn();
  const out = [h('div', { class: 'sheet-title' }, sq.table ? h('span', null, h('button', { class: 'btn small', onclick: () => { sq.table = null; renderSheet(); } }, '←'), ' ', sq.table.name) : '테이블', h('span', { class: 'muted' }, c ? c.name : ''))];
  if (sq.tablesErr) out.push(h('div', { class: 'sheet-note err' }, sq.tablesErr));
  if (sq.table) {
    const t = sq.table;
    if (!t.columns) { out.push(h('div', { class: 'sheet-note' }, '읽는 중…')); return out; }
    out.push(h('div', { class: 'db-cols' }, ...t.columns.map((col) => h('div', { class: 'db-col' },
      h('span', { class: 'mono' }, col.name), h('span', { class: 'muted' }, `${col.type}${col.size ? '(' + col.size + ')' : ''}${col.nullable ? '' : ' · NOT NULL'}`)))));
    out.push(h('div', { class: 'sheet-label' }, '인덱스'));
    if (t.indexes == null) out.push(h('div', { class: 'sheet-note' }, '인덱스를 읽지 못했습니다'));
    else if (!t.indexes.length) out.push(h('div', { class: 'sheet-note' }, '인덱스가 없습니다'));
    else out.push(h('div', { class: 'db-cols' }, ...t.indexes.map((x) => h('div', { class: 'db-col' },
      h('span', { class: 'mono' }, x.name, x.primary ? h('span', { class: 'db-badge on' }, 'PK') : x.unique ? h('span', { class: 'db-badge' }, 'UNIQUE') : null),
      h('span', { class: 'muted mono' }, x.columns)))));
    const qname = (c.kind === 'mysql' ? (n) => '`' + n + '`' : (n) => (/^[A-Za-z_][\w$#]*$/.test(n) ? n : '"' + n.replace(/"/g, '""') + '"'));
    out.push(h('div', { class: 'dbg-actions' },
      h('button', { class: 'btn small', onclick: () => { const ins = `SELECT * FROM ${t.schema && c.kind === 'postgres' && t.schema !== 'public' ? qname(t.schema) + '.' : ''}${qname(t.name)}`; sqlInsertText(ins); closeSheet(); } }, '편집기에 SELECT'),
      h('button', { class: 'btn small primary', onclick: () => { closeSheet(); closeDbView(); insertText('\n' + tableText(t) + '\n'); toast('테이블 구조를 입력창에 넣었습니다'); } }, '대화에 붙이기')));
    return out;
  }
  if (!sq.tables) { out.push(h('div', { class: 'sheet-note' }, '읽는 중…')); return out; }
  const filter = h('input', { class: 'sheet-input', type: 'search', placeholder: `이름으로 찾기 (${sq.tables.length}개)`, value: sq.tableFilter });
  const list = h('div');
  const draw = () => {
    const f = filter.value.trim().toLowerCase(); sq.tableFilter = filter.value;
    list.replaceChildren(...sq.tables.filter((t) => !f || t.name.toLowerCase().includes(f)).slice(0, 300).map((t) => h('button', { class: 'opt-row', onclick: () => sqlTables(t) },
      h('span', { class: 'grow' }, h('div', { class: 'main mono' }, t.name), h('div', { class: 'sub' }, `${t.schema || ''}${t.type === 'VIEW' ? ' · 뷰' : ''}`)))));
  };
  filter.addEventListener('input', draw); draw();
  out.push(filter, list);
  return out;
}
function sqlInsertText(text) {
  const ed = sq.ed; if (!ed) return;
  if (ed.view) {
    const v = ed.view; const pos = v.state.doc.length;
    const pre = pos && !/\n\s*$/.test(v.state.doc.toString()) ? '\n\n' : '';
    v.dispatch({ changes: { from: pos, insert: pre + text }, selection: { anchor: pos + pre.length, head: pos + pre.length + text.length } });
    v.focus();
  } else ed.setText(ed.getText() + '\n' + text);
}

// ---- sheets

function dbConnsSheet() {
  const st = sq.status;
  const out = [h('div', { class: 'sheet-title' }, '데이터베이스', h('button', { class: 'btn small', onclick: () => { sq.edit = { kind: 'postgres', readOnly: true }; openSheet('dbedit'); } }, '＋ 새 접속'))];
  if (!st) { out.push(h('div', { class: 'sheet-note' }, '불러오는 중…')); return out; }
  if (!st.connections.length) out.push(h('div', { class: 'sheet-note' }, '저장된 접속이 없습니다. "새 접속"으로 추가하세요. PostgreSQL, MySQL/MariaDB, Oracle(11g 이하는 JDBC), SQLite, 그 밖의 JDBC를 쓸 수 있습니다.'));
  for (const c of st.connections) {
    const sub = [KIND_NAME[c.kind] || c.kind, c.kind === 'sqlite' ? baseName(c.file) : c.kind === 'jdbc' ? c.url.replace(/^jdbc:/, '').slice(0, 40) : `${c.user ? c.user + '@' : ''}${c.host}:${c.port}${c.database ? '/' + c.database : ''}`];
    if (c.kind === 'oracle' && c.via === 'jdbc') sub.push('JDBC');
    out.push(h('div', { class: 'svc-row' + (c.id === sq.cur ? ' sel' : '') },
      h('span', { class: 'grow', onclick: () => sqlSelect(c.id) },
        h('div', { class: 'main' }, c.name, ' ', h('span', { class: 'db-badge' + (c.readOnly ? '' : ' rw') }, c.readOnly ? '읽기 전용' : '쓰기'), c.open ? h('span', { class: 'db-badge on' }, c.open.inTx ? '커밋 대기' : '열림') : null),
        h('div', { class: 'sub' }, sub.join(' · '))),
      c.open ? h('button', { class: 'btn small', onclick: async () => { try { await api('POST', `/api/sql/${c.id}/close`); if (c.id === sq.cur) setTx(false); await sqlRefresh(); } catch (e) { toast(e.message); } } }, '닫기') : null,
      h('button', { class: 'btn small', onclick: () => { sq.edit = { ...c }; openSheet('dbedit'); } }, '편집')));
  }
  out.push(h('div', { class: 'sheet-note' }, '접속은 10분 쓰지 않으면 닫힙니다. 쓰기 접속에서 커밋하지 않은 변경은 5분 뒤 롤백됩니다.'));
  return out;
}

function dbEditSheet() {
  const e = sq.edit; const st = sq.status;
  if (!e || !st) return [h('div', { class: 'sheet-note' }, '불러오는 중…')];
  const out = [h('div', { class: 'sheet-title' }, e.id ? '접속 편집' : '새 접속', h('span', { class: 'muted' }, KIND_NAME[e.kind]))];
  const input = (key, ph, type) => {
    const el = h('input', { type: type || 'text', class: 'sheet-input', placeholder: ph, value: e[key] ?? '', autocapitalize: 'off', spellcheck: 'false', autocomplete: 'off' });
    el.addEventListener('input', () => { e[key] = el.value; });
    return el;
  };
  const label = (t) => h('div', { class: 'sheet-label' }, t);
  const kindSel = h('select', { class: 'sheet-input', disabled: Boolean(e.id) }, ...Object.entries(KIND_NAME).map(([k, n]) => { const o = h('option', { value: k }, n); if (k === e.kind) o.selected = true; return o; }));
  kindSel.addEventListener('change', () => { e.kind = kindSel.value; e.port = ''; renderSheet(); });
  out.push(label('종류'), kindSel, label('이름'), input('name', '예: 개발 DB'));
  // Driver for this kind
  const drv = DRIVER_FOR[e.kind] && !(e.kind === 'oracle' && e.via === 'jdbc') ? st.drivers[DRIVER_FOR[e.kind]] : null;
  if (drv && !drv.installed) {
    out.push(h('div', { class: 'sheet-note' }, `${KIND_NAME[e.kind]} 드라이버(${DRIVER_FOR[e.kind]} ${drv.version}, ${fmtSize(drv.bytes)})를 한 번 받아야 합니다.`),
      h('div', { class: 'dbg-actions' }, h('button', { class: 'btn small primary', disabled: sq.installing, onclick: async () => {
        sq.installing = true; renderSheet();
        try { await api('POST', '/api/sql/drivers/install', { name: DRIVER_FOR[e.kind] }); await sqlRefresh(); toast('드라이버를 받았습니다'); } catch (er) { toast('받지 못했습니다: ' + er.message); }
        sq.installing = false; if (sheetKind === 'dbedit') renderSheet();
      } }, sq.installing ? '받는 중…' : '드라이버 받기')));
  }
  if (e.kind === 'sqlite') {
    if (!st.sqlite.available) out.push(h('div', { class: 'sheet-note warn-text' }, `SQLite는 Node 22.13 이상이 필요합니다 (지금 ${st.sqlite.node}).`));
    out.push(label('파일 경로'), input('file', '예: /root/app/data.db'));
  } else if (e.kind === 'jdbc') {
    out.push(label('JDBC URL'), input('url', '예: jdbc:tibero:thin:@10.0.0.5:8629:tibero'), label('드라이버 클래스 (비우면 자동)'), input('driverClass', '예: com.tmax.tibero.jdbc.TbDriver'));
  } else {
    const defPort = { postgres: 5432, mysql: 3306, oracle: 1521 }[e.kind];
    out.push(label('호스트'), input('host', '예: 10.0.0.5'), label('포트'), input('port', String(defPort), 'number'));
    if (e.kind === 'oracle') {
      const via = e.via === 'jdbc' ? 'jdbc' : 'thin';
      out.push(label('연결 방법'), h('div', { class: 'seg' },
        h('button', { class: via === 'thin' ? 'sel' : '', onclick: () => { e.via = 'thin'; renderSheet(); } }, 'Thin (12c 이상)'),
        h('button', { class: via === 'jdbc' ? 'sel' : '', onclick: () => { e.via = 'jdbc'; renderSheet(); } }, 'JDBC (11g 이하)')));
      out.push(label(e.sid ? 'SID' : '서비스 이름'), input('database', e.sid ? '예: ORCL' : '예: ORCLPDB1'),
        h('label', { class: 'db-check' }, (() => { const cb = h('input', { type: 'checkbox' }); cb.checked = Boolean(e.sid); cb.addEventListener('change', () => { e.sid = cb.checked; renderSheet(); }); return cb; })(), ' 서비스 이름 대신 SID'));
    } else out.push(label(e.kind === 'postgres' ? 'DB 이름' : 'DB 이름 (선택)'), input('database', e.kind === 'postgres' ? '예: appdb' : '예: appdb'));
    if (e.kind === 'postgres' || e.kind === 'mysql') {
      const ssl = h('select', { class: 'sheet-input' }, ...[['off', 'SSL 안 씀'], ['verify', 'SSL (인증서 확인)'], ['noverify', 'SSL (인증서 확인 안 함)']].map(([v, n]) => { const o = h('option', { value: v }, n); if ((e.ssl || 'off') === v) o.selected = true; return o; }));
      ssl.addEventListener('change', () => { e.ssl = ssl.value; });
      out.push(label('SSL'), ssl);
    }
  }
  if (e.kind === 'jdbc' || (e.kind === 'oracle' && e.via === 'jdbc')) {
    const j = st.jdbc;
    out.push(h('div', { class: 'sheet-note' }, `JDBC 드라이버 jar: ${j.jars.length ? j.jars.join(', ') : '없음'}. 넣을 곳: ${j.dir} (Oracle 11g는 ojdbc6.jar 또는 ojdbc8.jar, Tibero는 tibero6-jdbc.jar). 라이선스 때문에 함께 배포하지 않습니다.`),
      h('div', { class: 'dbg-actions' }, h('button', { class: 'btn small', onclick: () => { closeSheet(); closeDbView(); openFiles(true); openDir(j.dir); toast('여기에 jar를 업로드하세요'); } }, 'jar 폴더 열기')));
    if (j.jdks.length > 1) {
      const sel = h('select', { class: 'sheet-input' }, h('option', { value: '' }, '자동 (JDK 8 우선)'), ...j.jdks.map((x) => { const o = h('option', { value: x.java }, 'JDK ' + x.version); if (e.jdk === x.java) o.selected = true; return o; }));
      sel.addEventListener('change', () => { e.jdk = sel.value || undefined; });
      out.push(label('JDK'), sel);
    }
  }
  if (e.kind !== 'sqlite') out.push(label('사용자'), input('user', '예: app_reader'));
  // Read only
  const ro = h('input', { type: 'checkbox' }); ro.checked = e.readOnly !== false;
  ro.addEventListener('change', () => { e.readOnly = ro.checked; renderSheet(); });
  out.push(h('label', { class: 'db-check' }, ro, ' 읽기 전용 (권장)'));
  out.push(h('div', { class: 'sheet-note' + (e.readOnly === false ? ' warn-text' : '') }, e.readOnly === false
    ? '쓰기 문장은 실행 전에 한 번 더 확인합니다. 바꾼 내용은 커밋을 누를 때 반영되고, 5분 안에 커밋하지 않으면 롤백됩니다. Oracle·MySQL의 DDL(CREATE, DROP 등)은 바로 반영됩니다.'
    : 'DB에서도 읽기 전용으로 엽니다. 그래도 가장 확실한 것은 조회 전용 DB 계정입니다.'));
  if (e.kind !== 'sqlite') {
    const sp = h('input', { type: 'checkbox' }); sp.checked = Boolean(e.savePassword);
    sp.addEventListener('change', () => { e.savePassword = sp.checked; renderSheet(); });
    out.push(h('label', { class: 'db-check' }, sp, ' 비밀번호 저장'));
    if (e.savePassword) {
      out.push(h('div', { class: 'sheet-note warn-text' }, '저장한 비밀번호는 이 폰의 Claude도 읽을 수 있고, Claude가 이 DB에 접속할 수 있게 됩니다. 운영 DB는 저장하지 마세요.'));
      if (!e.hasPassword) out.push(input('password', '비밀번호 (비우면 처음 접속할 때 입력)', 'password'));
      else out.push(h('div', { class: 'sheet-note' }, '저장된 비밀번호가 있습니다. ', h('a', { href: '#', onclick: async (ev) => { ev.preventDefault(); try { await api('POST', `/api/sql/connections/${e.id}/forget`); e.hasPassword = false; await sqlRefresh(); } catch (er) { toast(er.message); } } }, '지우기')));
    } else out.push(h('div', { class: 'sheet-note' }, '비밀번호는 접속할 때마다 입력하고, 브리지 메모리에만 둡니다.'));
  }
  if (sq.editErr) out.push(h('div', { class: 'sheet-note err' }, sq.editErr));
  out.push(h('div', { class: 'dbg-actions' },
    e.id ? h('button', { class: 'btn small danger', onclick: async () => {
      if (!confirm(`"${e.name}" 접속을 지울까요? (저장된 비밀번호도 지웁니다. DB 자체는 그대로입니다)`)) return;
      try { await api('DELETE', `/api/sql/connections/${e.id}`); if (sq.cur === e.id) { sq.cur = null; store('pocketSqlCur', null); setTx(false); } await sqlRefresh(); openSheet('dbconns'); } catch (er) { toast(er.message); }
    } }, '삭제') : null,
    h('span', { class: 'grow' }),
    h('button', { class: 'btn small', onclick: () => openSheet('dbconns') }, '취소'),
    h('button', { class: 'btn small primary', onclick: async () => {
      sq.editErr = null;
      const body = { ...e }; delete body.open; delete body.hasPassword;
      if (body.port === '') delete body.port; else if (body.port != null) body.port = Number(body.port);
      try {
        const saved = await api('POST', '/api/sql/connections', body);
        e.password = undefined;
        await sqlRefresh();
        await sqlSelect(saved.id);
      } catch (er) { sq.editErr = er.message; renderSheet(); }
    } }, '저장하고 접속')));
  return out;
}

function dbPwSheet() {
  const c = sq.status && sq.status.connections.find((x) => x.id === sq.pwFor);
  if (!c) return [h('div', { class: 'sheet-note' }, '접속이 없습니다')];
  const pw = h('input', { type: 'password', class: 'sheet-input', placeholder: '비밀번호', autocomplete: 'off' });
  const go = () => { sq.pwError = null; sqlOpen(c, pw.value); };
  pw.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') go(); });
  setTimeout(() => pw.focus(), 50);
  return [h('div', { class: 'sheet-title' }, '비밀번호', h('span', { class: 'muted' }, c.name)),
    h('div', { class: 'sheet-note' }, `${c.user || ''}@${c.host || ''}${c.savePassword ? ' · 맞으면 저장합니다 (이 폰의 Claude도 읽을 수 있음)' : ' · 저장하지 않고 이번 접속에만 씁니다'}`),
    pw, sq.pwError ? h('div', { class: 'sheet-note err' }, sq.pwError) : null,
    h('div', { class: 'dbg-actions' }, h('button', { class: 'btn small', onclick: closeSheet }, '취소'), h('button', { class: 'btn small primary', onclick: go }, '접속'))];
}

function dbConfirmSheet() {
  const k = sq.confirm;
  if (!k) return [h('div', { class: 'sheet-note' }, '확인할 문장이 없습니다')];
  const out = [h('div', { class: 'sheet-title' }, k.ddl ? '구조 변경 실행' : '쓰기 실행', h('span', { class: 'muted' }, k.conn.name)),
    h('pre', { class: 'db-stmt' }, k.statement)];
  if (k.detected) out.push(h('div', { class: 'sheet-note warn-text' }, '조회처럼 보이지만, 읽기 전용으로 실행해 보니 DB가 거부했습니다 (데이터를 바꾸는 함수, 시퀀스 등). 쓰기로 실행할까요?'));
  if (k.statementLength > k.statement.length) out.push(h('div', { class: 'sheet-note warn-text' }, `앞 ${k.statement.length.toLocaleString()}자만 보입니다. 실행되는 것은 전체 ${k.statementLength.toLocaleString()}자입니다.`));
  if (k.ddlCommits) out.push(h('div', { class: 'sheet-note warn-text' }, '이 DB에서 DDL은 바로 반영되고 롤백할 수 없습니다.'));
  else out.push(h('div', { class: 'sheet-note' }, '실행 뒤 커밋을 눌러야 반영됩니다. 5분 안에 커밋하지 않으면 롤백됩니다.'));
  out.push(h('div', { class: 'dbg-actions' }, h('button', { class: 'btn small', onclick: () => { sq.confirm = null; sq.ran = null; closeSheet(); renderResult(); } }, '취소'), h('button', { class: 'btn small danger', onclick: sqlConfirm }, '실행')));
  return out;
}

function dbCellSheet() {
  const c = sq.cell; if (!c) return [];
  const t = cellText(c.v);
  return [h('div', { class: 'sheet-title' }, c.col, h('span', { class: 'muted' }, c.type || '')),
    h('pre', { class: 'db-stmt' }, t === null ? 'NULL' : t),
    typeof t === 'string' && t.endsWith('…') ? h('div', { class: 'sheet-note' }, '4KB에서 잘렸습니다.') : null,
    h('div', { class: 'dbg-actions' }, h('button', { class: 'btn small', onclick: () => copyText(t ?? '').then(() => toast('복사했습니다')) }, '복사'), h('button', { class: 'btn small', onclick: closeSheet }, '닫기'))];
}

$('#btn-db').onclick = () => openDbView();
$('#btn-db-close').onclick = closeDbView;
$('#btn-db-conn').onclick = () => { openSheet('dbconns'); sqlRefresh(); };
