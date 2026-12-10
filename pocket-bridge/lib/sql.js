// pocket-bridge: SQL: saved connections, one statement at a time, results as a table.
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const {
  CONFIG, HttpError, log, safePath
} = require('./core');
const PINS = require('./sql-drivers');
const JDBC = require('./sql-jdbc');
const { listJdks } = require('./debug-java');

// ---------------------------------------------------------------- SQL
//
// Drivers: pure JavaScript, one bundled file each (sqldrivers/build.js), downloaded from
// the install repo the first time a kind is used and checked against the hashes in
// sql-drivers.js: pg (PostgreSQL), mysql2 (MySQL/MariaDB), oracledb Thin (Oracle 12.1+).
// SQLite is Node's own node:sqlite (22.13+), run in a worker thread so a slow query
// cannot stop the bridge. Everything else (Oracle 11g and older, Tibero, ...) goes through
// the JDBC helper (sql-jdbc.js) with the user's own driver jars in ~/.pocket-sql/jdbc.
//
// Safety (docs/design-debug-sql.md §2.5):
// - One statement per request. A small scanner that knows strings, quoted names,
//   comments, $$ and q'[..]' quotes splits the text; more than one statement is refused.
// - Read only (the default) is enforced by the database where it can be: a read-only
//   session (PostgreSQL, MySQL), a read-only transaction around each statement (Oracle),
//   a read-only file (SQLite), setReadOnly + rollback (JDBC). On top of that only
//   statements that look like reads are sent. A read-only database account is the real
//   protection; the app says so.
// - With read only off, a write needs a second request (confirm) carrying the token the
//   first one returned. Writes run in a transaction that waits for commit or rollback,
//   and is rolled back after 5 minutes without either (timed here, app open or not).
// - Passwords are not saved unless asked (then secrets.json, 0600, apart from the rest).
//   They are never logged, never in an answer, and go to the JDBC helper on its stdin.
//   Under proot, Claude can read the bridge's files, saved passwords included: the app
//   says so where the choice is made.
// - Nothing from a query (its text or its rows) is logged.

const SQL_DIR = process.env.POCKET_SQL_DIR || path.join(os.homedir(), '.pocket-sql');
const DRIVER_DIR = path.join(SQL_DIR, 'drivers');
const JDBC_DIR = path.join(SQL_DIR, 'jdbc'); // the user's driver jars
const HELPER_DIR = path.join(SQL_DIR, `helper-${JDBC.HASH}`);
const STORE_DIR = path.join(CONFIG.stateDir, 'sql');
const CONN_FILE = path.join(STORE_DIR, 'connections.json');
const SECRET_FILE = path.join(STORE_DIR, 'secrets.json');

const KINDS = ['postgres', 'mysql', 'oracle', 'sqlite', 'jdbc'];
const DRIVER_OF = { postgres: 'pg', mysql: 'mysql2', oracle: 'oracledb' };
const DEFAULT_PORT = { postgres: 5432, mysql: 3306, oracle: 1521 };
const MAX_OPEN = 4;
const IDLE_MS = 10 * 60 * 1000;
const TX_MS = Number(process.env.POCKET_SQL_TX_MS) || 5 * 60 * 1000;
const CONFIRM_MS = 2 * 60 * 1000;
const QUERY_MS = 30 * 1000;
const ROWS_DEFAULT = 500;
const ROWS_MAX = 5000;
const CELL_MAX = 4096;
const ANSWER_MAX = 8 * 1024 * 1024; // rows stop here (more: true)
const SQL_MAX = 256 * 1024;

// ---- the statement scanner

// -> { statements: [text], words: [UPPER bare words of the first, with '(' after marked] }
function scanSql(sql, kind) {
  const s = String(sql);
  const stmts = []; let start = 0; const words = []; let first = true; let seen = false; // seen: more than spaces and comments
  const ranges = []; // [from, to] of each statement in the text (to: after its ';')
  const isOracle = kind === 'oracle' || kind === 'oracle-jdbc';
  const isMy = kind === 'mysql';
  const isGeneric = kind === 'jdbc'; // a JDBC database we do not know: the careful reading
  let execComment = false; // MySQL /*! ... */: the server runs what is inside
  let inExec = false; // inside one: its '*/' ends it
  let ambiguous = ''; // generic JDBC: something databases read in different ways
  const isPg = kind === 'postgres';
  const ID = /[\w$#\u0080-\uffff]/;
  // PL/SQL blocks keep their semicolons: the whole text is one statement.
  const head = s.replace(/^(\s|--[^\n]*\n?|\/\*[\s\S]*?\*\/)+/, '');
  if (isOracle && /^(BEGIN|DECLARE|CREATE\s+(OR\s+REPLACE\s+)?((NON)?EDITIONABLE\s+)?(PROCEDURE|FUNCTION|PACKAGE|TRIGGER|TYPE)\b)/i.test(head)) {
    const text = s.replace(/\n\s*\/\s*$/, '').trim();
    return { statements: text ? [text] : [], ranges: [[0, s.length]], words: (head.match(/[A-Za-z_][\w$#]*/g) || []).map((w) => w.toUpperCase()), block: true };
  }
  let i = 0;
  while (i < s.length) {
    const c = s[i]; const n = s[i + 1];
    // MySQL needs a space (or control character) after '--': '1--1' is 1 - -1. Elsewhere '--' starts a comment.
    if (c === '-' && n === '-' && isGeneric && i + 2 < s.length && !/[\s\x00-\x1f]/.test(s[i + 2])) ambiguous = ambiguous || "'--' 바로 뒤에 공백이 없는 것";
    if (c === '-' && n === '-' && (!(isMy || isGeneric) || i + 2 >= s.length || /[\s\x00-\x1f]/.test(s[i + 2]))) { const e = s.indexOf('\n', i); i = e < 0 ? s.length : e + 1; continue; }
    if (isMy && c === '#') { const e = s.indexOf('\n', i); i = e < 0 ? s.length : e + 1; continue; }
    if (inExec && c === '*' && n === '/') { inExec = false; i += 2; continue; }
    if (c === '/' && n === '*') {
      // MySQL/MariaDB run /*! ... */ and /*M! ... */: read on as code.
      const ex = (isMy || isGeneric) && /^\/\*M?!\d*/.exec(s.slice(i, i + 12));
      if (ex) { execComment = true; inExec = true; i += ex[0].length; continue; }
      // PostgreSQL nests /* /* */ */; elsewhere the first */ ends it (generic: refused when nested).
      let j = i + 2; let depth = 1;
      while (j < s.length && depth) {
        if (s[j] === '/' && s[j + 1] === '*') { if (isPg) depth++; else if (isGeneric) ambiguous = ambiguous || '주석 안의 /*'; j += 2; continue; }
        if (s[j] === '*' && s[j + 1] === '/') { depth--; j += 2; continue; }
        j++;
      }
      i = j; continue;
    }
    if (c !== ';' && !/\s/.test(c)) seen = true;
    // Oracle q'[...]' and nq'[...]'
    const qAt = isOracle && !/[\w$#]/.test(s[i - 1] || '') ? ((c === 'q' || c === 'Q') && n === "'" ? i : ((c === 'n' || c === 'N') && (n === 'q' || n === 'Q') && s[i + 2] === "'" ? i + 1 : -1)) : -1;
    if (qAt >= 0 && qAt + 2 < s.length) {
      seen = true;
      const open = s[qAt + 2]; const close = { '[': ']', '{': '}', '(': ')', '<': '>' }[open] || open;
      const e = s.indexOf(close + "'", qAt + 3); i = e < 0 ? s.length : e + 2; continue;
    }
    // PostgreSQL E'...' (backslash escapes)
    const pgE = kind === 'postgres' && (c === 'e' || c === 'E') && n === "'" && !/[\w$#]/.test(s[i - 1] || '');
    if (pgE) { seen = true; i++; }
    const qc = s[i];
    if (qc === "'" || qc === '"' || qc === '`') {
      let j = i + 1;
      while (j < s.length) {
        if (s[j] === '\\' && isGeneric && qc !== '`') ambiguous = ambiguous || '따옴표 안의 \\';
        if (s[j] === '\\' && ((isMy && qc !== '`') || (pgE && qc === "'"))) { j += 2; continue; }
        if (s[j] === qc) { if (s[j + 1] === qc) { j += 2; continue; } break; }
        j++;
      }
      i = j + 1; continue;
    }
    if (isGeneric && c === '$') { const re = /\$[^$\s;'"]*\$/y; re.lastIndex = i; if (re.test(s)) ambiguous = ambiguous || '$$ 따옴표'; }
    if (isGeneric && c === '[') {
      // SQL Server [names] ("]]" is a "]" inside): a quote, ';' or comment inside reads two ways.
      let j = i + 1;
      while (j < s.length && s[j] !== ']') j++;
      if (s[j + 1] === ']' || /['";]|--|\/\*/.test(s.slice(i, j))) ambiguous = ambiguous || '[ ] 안의 따옴표나 ;';
    }
    if (c === '$' && isPg && !ID.test(s[i - 1] || '')) {
      const re = /\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/y; re.lastIndex = i;
      const m = re.exec(s);
      if (m) { const e = s.indexOf(m[0], i + m[0].length); i = e < 0 ? s.length : e + m[0].length; continue; }
    }
    if (c === ';') {
      const t = s.slice(start, i).trim();
      if (seen) { stmts.push(t); ranges.push([start, i + 1]); first = false; }
      start = i + 1; i++; seen = false; continue;
    }
    if (/[A-Za-z_\u0080-\uffff]/.test(c) && !ID.test(s[i - 1] || '')) {
      let j = i; while (j < s.length && ID.test(s[j])) j++;
      if (first) { let k = j; while (/\s/.test(s[k] || '')) k++; words.push(s.slice(i, j).toUpperCase() + (s[k] === '(' ? '(' : '')); }
      i = j; continue;
    }
    i++;
  }
  const t = s.slice(start).trim();
  if (seen) { stmts.push(t); ranges.push([start, s.length]); }
  return { statements: stmts, ranges, words, execComment, ambiguous };
}

const READ_FIRST = new Set(['SELECT', 'WITH', 'VALUES', 'TABLE', 'SHOW', 'DESC', 'DESCRIBE', 'EXPLAIN', 'PRAGMA']);
// Reserved words that never name a column: a statement with one of them writes.
const WRITE_ANY = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'TRUNCATE', 'DROP', 'ALTER', 'CREATE', 'GRANT', 'REVOKE', 'INTO', 'UPSERT', 'LOCK', 'CALL']);
// PRAGMAs that only read (SQLite); any other PRAGMA counts as a write.
const PRAGMA_READ_ARG = new Set(['TABLE_INFO', 'TABLE_XINFO', 'INDEX_LIST', 'INDEX_INFO', 'INDEX_XINFO', 'FOREIGN_KEY_LIST', 'FOREIGN_KEY_CHECK', 'INTEGRITY_CHECK', 'QUICK_CHECK', 'TABLE_LIST']);
const PRAGMA_READ = new Set([...PRAGMA_READ_ARG, 'DATABASE_LIST', 'COMPILE_OPTIONS', 'FUNCTION_LIST', 'COLLATION_LIST', 'MODULE_LIST', 'PRAGMA_LIST', 'USER_VERSION', 'SCHEMA_VERSION', 'APPLICATION_ID', 'PAGE_COUNT', 'PAGE_SIZE', 'FREELIST_COUNT', 'ENCODING', 'JOURNAL_MODE', 'FOREIGN_KEYS', 'DATA_VERSION']);
// Transactions are the bridge's: these would end or start one behind its back.
const TX_FIRST = new Set(['COMMIT', 'ROLLBACK', 'BEGIN', 'START', 'SAVEPOINT', 'RELEASE', 'END', 'ABORT', 'XA']);
// MySQL commits what is pending before these too (besides DDL).
const MYSQL_COMMITS = new Set(['LOCK', 'UNLOCK', 'OPTIMIZE', 'REPAIR', 'CHECK', 'FLUSH', 'RESET', 'CACHE', 'INSTALL', 'UNINSTALL', 'LOAD', 'CHANGE', 'STOP']);
// Statements whose plan can be shown (EXPLAIN never runs them; ANALYZE does, reads only).
const EXPLAINABLE = new Set(['SELECT', 'WITH', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'REPLACE', 'VALUES', 'TABLE']);
const PLAN_LINES = 2000;
// ANALYZE runs the statement: plain queries only (MariaDB's ANALYZE TABLE t is maintenance
// that commits, so TABLE/VALUES are left out everywhere).
const ANALYZABLE = new Set(['SELECT', 'WITH']);
const undoFailed = () => Object.assign(new Error('실행 계획을 되돌리지 못했습니다'), { planUndoFailed: true });
const DDL_FIRST = new Set(['CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME', 'GRANT', 'REVOKE', 'COMMENT', 'ANALYZE', 'PURGE', 'FLASHBACK']);

// -> { sql, write, ddl, first }
function classify(sql, kind, cursor) {
  if (typeof sql !== 'string' || !sql.trim()) throw new HttpError(400, '실행할 문장이 없습니다');
  if (sql.length > SQL_MAX) throw new HttpError(413, '문장이 너무 깁니다 (256KB)');
  let sc = scanSql(sql, kind);
  // The editor sent all its text and where the cursor is: the statement the cursor is in
  // (or the one just before it, when it sits after a ';').
  if (Number.isInteger(cursor) && sc.statements.length > 1) {
    let k = sc.ranges.findIndex(([a, b]) => cursor >= a && cursor < b);
    if (k < 0) k = sc.ranges.reduce((best, [a], j) => (a <= cursor ? j : best), 0);
    const [a, b] = sc.ranges[k];
    const one = classify(sql.slice(a, b), kind);
    return { ...one, from: a, to: b };
  }
  if (sc.statements.length === 0) throw new HttpError(400, '실행할 문장이 없습니다 (주석만 있음)');
  if (sc.statements.length > 1) throw new HttpError(400, `한 번에 한 문장만 실행합니다 (${sc.statements.length}개 있음). 실행할 문장을 선택하거나 커서를 그 문장에 두세요.`);
  const words = sc.words.map((w) => w.replace(/\($/, ''));
  const first = words[0] || '';
  if (sc.ambiguous) throw new HttpError(400, `이 DB에서는 ${sc.ambiguous}을(를) 어떻게 읽는지 알 수 없어 실행하지 않습니다. 그 부분을 바꿔 쓰세요.`);
  if (!sc.block && (TX_FIRST.has(first) || (first === 'SET' && kind !== 'oracle' && (words[1] === 'TRANSACTION' || words.includes('AUTOCOMMIT'))) || (first === 'SET' && words[1] === 'SESSION' && /^(AUTOCOMMIT|CHARACTERISTICS)$/.test(words[2] || '')))) {
    throw new HttpError(400, '커밋·롤백·트랜잭션 시작은 문장 대신 실행 막대의 커밋/롤백 버튼으로 하세요.');
  }
  const plain = sc.words.filter((w) => !w.endsWith('(')).map((w) => w); // REPLACE(...) is a function
  let write = sc.block || !READ_FIRST.has(first) || plain.some((w) => WRITE_ANY.has(w));
  if (first === 'PRAGMA') {
    // PRAGMA [schema.]name [= value | (arg)]
    const m = /^\s*PRAGMA\s+(?:[\w"]+\s*\.\s*)?"?(\w+)"?\s*(=|\()?/i.exec(sc.statements[0]);
    const name = m ? m[1].toUpperCase() : '';
    if (!PRAGMA_READ.has(name) || m[2] === '=' || (m[2] === '(' && !PRAGMA_READ_ARG.has(name))) write = true;
  }
  if (sc.execComment) write = true; // what runs is hidden from a quick reading: ask first
  if (first === 'WITH' && /^(FUNCTION|PROCEDURE)$/.test(words[1] || '')) write = true; // Oracle 12c+ inline PL/SQL
  if (first === 'EXPLAIN' && plain.includes('ANALYZE')) write = true; // PostgreSQL runs it
  if ((kind === 'mysql' || kind === 'jdbc') && /\b(OUTFILE|DUMPFILE)\b/i.test(sc.statements[0])) write = true; // also behind ANSI_QUOTES / NO_BACKSLASH_ESCAPES readings
  // An Oracle block with COMMIT/ROLLBACK ends the transaction like DDL does.
  const blockCommits = Boolean(sc.block) && kind === 'oracle' && /\b(COMMIT|ROLLBACK)\b|\bEXECUTE\s+IMMEDIATE\b/i.test(sc.statements[0]); // dynamic SQL may be DDL
  const ddl = DDL_FIRST.has(first) || (kind === 'mysql' && (MYSQL_COMMITS.has(first) || (first === 'SET' && words[1] === 'PASSWORD'))) || blockCommits;
  return { sql: sc.statements[0], write, ddl, first, from: sc.ranges[0][0], to: sc.ranges[0][1] };
}

// ---- storage

let conns = null; // id -> spec
let secrets = null; // id -> password
function loadStore() {
  if (conns) return;
  fs.mkdirSync(STORE_DIR, { recursive: true, mode: 0o700 });
  try { conns = new Map(Object.entries(JSON.parse(fs.readFileSync(CONN_FILE, 'utf8')))); } catch { conns = new Map(); }
  try { secrets = new Map(Object.entries(JSON.parse(fs.readFileSync(SECRET_FILE, 'utf8')))); } catch { secrets = new Map(); }
}
function writeJson600(file, obj) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}
function saveStore() {
  writeJson600(CONN_FILE, Object.fromEntries(conns));
  writeJson600(SECRET_FILE, Object.fromEntries(secrets));
}

const HOST_RE = /^[A-Za-z0-9._:\[\]-]{1,253}$/;
const NAME_RE = /^[^\0\r\n]{1,128}$/;
async function cleanSpec(b, old) {
  const kind = b.kind;
  if (!KINDS.includes(kind)) throw new HttpError(400, 'DB 종류를 고르세요');
  const name = String(b.name || '').trim();
  if (!name || name.length > 60 || /[\0\r\n]/.test(name)) throw new HttpError(400, '이름은 1~60자');
  const spec = { id: old ? old.id : crypto.randomBytes(6).toString('hex'), name, kind, readOnly: b.readOnly !== false, savePassword: Boolean(b.savePassword) };
  if (kind === 'sqlite') {
    spec.file = (await safePath(String(b.file || ''), { mustExist: spec.readOnly }));
  } else if (kind === 'jdbc') {
    const url = String(b.url || '').trim();
    if (!/^jdbc:[a-z0-9]+:/i.test(url) || url.length > 1000 || /[\0\r\n]/.test(url)) throw new HttpError(400, 'JDBC URL은 jdbc:로 시작합니다 (예: jdbc:tibero:thin:@host:8629:db)');
    // A password in the URL would be saved, shown and answered in clear: it goes in the password field.
    if (/password\s*=|[?&;:]pwd\s*=|:\/\/[^/@?;]*:[^/@?;]*@|:thin:[^@/:]+\/[^@]+@/i.test(url)) throw new HttpError(400, 'JDBC URL에 비밀번호를 넣지 마세요. 사용자와 비밀번호 칸에 따로 넣으세요.');
    spec.url = url;
    if (b.driverClass) { if (!/^[\w.$]{1,200}$/.test(b.driverClass)) throw new HttpError(400, '드라이버 클래스 이름이 이상합니다'); spec.driverClass = b.driverClass; }
  } else {
    const host = String(b.host || '').trim();
    if (!HOST_RE.test(host)) throw new HttpError(400, '호스트를 확인하세요');
    const port = b.port == null || b.port === '' ? DEFAULT_PORT[kind] : Number(b.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, '포트는 1~65535');
    Object.assign(spec, { host, port });
    const db = String(b.database || '').trim();
    if (db && !NAME_RE.test(db)) throw new HttpError(400, 'DB 이름을 확인하세요');
    if (kind === 'oracle' && !db) throw new HttpError(400, 'Oracle은 서비스 이름(또는 SID)이 필요합니다');
    spec.database = db;
    if (kind === 'oracle') { spec.via = b.via === 'jdbc' ? 'jdbc' : 'thin'; spec.sid = Boolean(b.sid); }
    if (kind === 'postgres' || kind === 'mysql') spec.ssl = ['off', 'verify', 'noverify'].includes(b.ssl) ? b.ssl : 'off';
  }
  if (kind !== 'sqlite') {
    const user = String(b.user || '').trim();
    if (user && !NAME_RE.test(user)) throw new HttpError(400, '사용자 이름을 확인하세요');
    spec.user = user;
  }
  if (kind === 'jdbc' || (kind === 'oracle' && spec.via === 'jdbc')) {
    if (b.jdk) { if (!listJdks().some((j) => j.java === b.jdk)) throw new HttpError(400, '그 JDK가 없습니다'); spec.jdk = b.jdk; }
  }
  return spec;
}

function publicSpec(s) {
  return { ...s, hasPassword: secrets.has(s.id), open: openConns.has(s.id) ? openConns.get(s.id).summary() : null };
}

// ---- drivers

const loaded = new Map();
const verified = new Map(); // name -> "size:mtime" of a file whose hash matched
function driverFile(name) { return path.join(DRIVER_DIR, `${name}-${PINS[name].version}.js`); }
// The file, if its size and sha256 match the pin; a damaged one is removed (so the app
// offers the download again).
function driverBody(name) {
  const f = driverFile(name);
  let st; try { st = fs.statSync(f); } catch { return null; }
  if (st.size !== PINS[name].bytes) { fs.rmSync(f, { force: true }); return null; }
  const body = fs.readFileSync(f);
  if (crypto.createHash('sha256').update(body).digest('hex') !== PINS[name].sha256) { fs.rmSync(f, { force: true }); verified.delete(name); return null; }
  verified.set(name, `${st.size}:${st.mtimeMs}`);
  return body;
}
function driverInstalled(name) {
  if (loaded.has(name)) return true;
  try { const st = fs.statSync(driverFile(name)); if (verified.get(name) === `${st.size}:${st.mtimeMs}`) return true; } catch { return false; }
  return driverBody(name) != null;
}
function requireDriver(name) {
  if (loaded.has(name)) return loaded.get(name);
  // Checked before loading, and the checked bytes are what is compiled (not the file again).
  const body = driverBody(name);
  if (!body) throw new HttpError(409, `${name} 드라이버가 아직 없습니다`, { missingDriver: name });
  const Module = require('module');
  const file = driverFile(name);
  const m = new Module(file, module);
  m.filename = file; m.paths = Module._nodeModulePaths(path.dirname(file));
  m._compile(body.toString('utf8'), file);
  loaded.set(name, m.exports);
  return m.exports;
}

let installingDriver = null;
async function installDriver(name) {
  if (!PINS[name]) throw new HttpError(400, '모르는 드라이버');
  if (driverInstalled(name)) return { installed: true };
  if (installingDriver) throw new HttpError(409, '다른 드라이버를 받는 중입니다');
  installingDriver = name;
  try {
    const base = require('./update').updateBase();
    let r;
    try { r = await fetch(`${base}/${PINS[name].file}`, { signal: AbortSignal.timeout(60000) }); } catch (e) { throw new HttpError(502, `드라이버를 받지 못했습니다 (${e.cause?.code || e.name}). 인터넷 연결을 확인하세요.`); }
    if (!r.ok) throw new HttpError(502, `드라이버를 받지 못했습니다 (HTTP ${r.status})`);
    // Read no more than the pinned size.
    const chunks = []; let got = 0;
    for await (const ch of r.body) {
      got += ch.length;
      if (got > PINS[name].bytes) throw new HttpError(502, '받은 드라이버가 예상보다 큽니다');
      chunks.push(Buffer.from(ch));
    }
    const body = Buffer.concat(chunks);
    if (body.length !== PINS[name].bytes || crypto.createHash('sha256').update(body).digest('hex') !== PINS[name].sha256) throw new HttpError(502, '받은 드라이버의 체크섬이 맞지 않습니다');
    await fsp.mkdir(DRIVER_DIR, { recursive: true, mode: 0o755 });
    const tmp = driverFile(name) + '.tmp';
    await fsp.writeFile(tmp, body, { mode: 0o644 });
    await fsp.rename(tmp, driverFile(name));
    for (const f of await fsp.readdir(DRIVER_DIR)) if (f.startsWith(name + '-') && f !== path.basename(driverFile(name))) await fsp.rm(path.join(DRIVER_DIR, f), { force: true });
    log('sql: driver installed', name, PINS[name].version);
    return { installed: true };
  } finally { installingDriver = null; }
}

function sqliteAvailable() {
  const [maj, min] = process.versions.node.split('.').map(Number);
  return maj > 22 || (maj === 22 && min >= 13);
}

// ---- values

function cell(v) {
  if (v == null) return null;
  if (typeof v === 'bigint') return Number.isSafeInteger(Number(v)) ? Number(v) : String(v);
  if (typeof v === 'number') return Number.isFinite(v) ? v : String(v);
  if (typeof v === 'boolean') return v;
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return { blob: v.length };
  if (typeof v === 'object' && Object.keys(v).length === 1 && typeof v.blob === 'number') return v; // already a size (SQLite, JDBC)
  if (v instanceof Date) return isNaN(v) ? null : localIso(v);
  if (typeof v === 'object') { try { v = JSON.stringify(v); } catch { v = String(v); } }
  const s = String(v);
  return s.length > CELL_MAX ? s.slice(0, CELL_MAX) + '…' : s;
}
function localIso(d) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const ms = d.getMilliseconds();
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${ms ? '.' + p(ms, 3) : ''}`;
}
// Rows until the answer is big enough.
function limitRows(rows, max) {
  const out = []; let size = 0; let cut = false;
  for (const r of rows) {
    if (out.length >= max) { cut = true; break; }
    const row = r.map(cell);
    size += JSON.stringify(row).length;
    if (size > ANSWER_MAX) { cut = true; break; }
    out.push(row);
  }
  return { rows: out, more: cut || rows.length > max };
}

function dbError(e, conn) {
  if (e instanceof HttpError) return e;
  let m = String(e && e.message || e).trim();
  if (/NJS-138/.test(m)) m = 'Oracle 11g 이하는 Thin 드라이버로 접속할 수 없습니다. 접속 설정에서 연결 방법을 "JDBC"로 바꾸세요 (ojdbc jar 필요).';
  const extra = {};
  if (e && e.code) extra.code = String(e.code);
  if (e && e.position) extra.position = Number(e.position);
  if (e && e.sqlState) extra.sqlState = e.sqlState;
  if (e && e.errorNum) extra.code = 'ORA-' + String(e.errorNum).padStart(5, '0');
  return new HttpError(conn && conn.cancelled ? 409 : 400, m.slice(0, 2000), extra);
}

// ---- adapters: open(pw), run(sql, {max, read, wrap}) -> {columns, rows, more, updateCount}, cancel(),
//      begin(), commit(), rollback(), tables(), columns(t), close()
// wrap: a read outside a transaction. It runs in a read-only transaction that is rolled back
// afterwards, so a "read" that writes anyway (a function with side effects, a setting
// turned off) is refused or undone by the database itself, not only by the scanner.

function pgAdapter(spec) {
  const { Client, Cursor, types } = requireDriver('pg');
  let client = null; let cfg = null;
  // Numbers that fit, booleans; everything else as the server's text (numeric, int8, dates).
  const keep = new Set([16, 17, 21, 23, 700, 701]); // bool, bytea, int2, int4, float4, float8
  const typeCfg = { getTypeParser: (oid, fmt) => (keep.has(oid) ? types.getTypeParser(oid, fmt) : (v) => v) };
  // The extended protocol (a cursor): the server takes one statement only.
  const runCursor = (sql, max) => new Promise((resolve, reject) => {
    const cur = client.query(new Cursor(sql, null, { rowMode: 'array' }));
    cur.read(max + 1, (err, rows, result) => {
      if (err) { cur.close(() => {}); reject(err); return; }
      const fields = (result && result.fields) || cur._result?.fields || [];
      cur.close(() => {
        if (!fields.length) resolve({ updateCount: result ? result.rowCount : null });
        else resolve({ columns: fields.map((f) => ({ name: f.name, type: String(f.dataTypeID) })), ...limitRows(rows, max) });
      });
    });
  });
  return {
    async open(pw) {
      cfg = {
        host: spec.host, port: spec.port, database: spec.database || undefined, user: spec.user || undefined, password: pw ?? undefined,
        connectionTimeoutMillis: 15000, application_name: 'pocket-code', types: typeCfg, statement_timeout: QUERY_MS,
        ssl: spec.ssl === 'off' ? false : { rejectUnauthorized: spec.ssl === 'verify' },
      };
      client = new Client(cfg);
      client.on('error', () => {}); // a dropped connection: the next query says so
      await client.connect();
      if (spec.readOnly) await client.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
      const v = await client.query('SHOW server_version');
      return { product: 'PostgreSQL', version: v.rows[0].server_version };
    },
    async run(sql, { max, wrap }) {
      if (wrap) await client.query('BEGIN READ ONLY');
      try { return await runCursor(sql, max); } finally {
        // A late cancel can hit the ROLLBACK itself: once more, or the session stays in a read-only transaction.
        if (wrap) await client.query('ROLLBACK').catch(() => client.query('ROLLBACK').catch(() => {}));
      }
    },
    async cancel() {
      if (!client || !client.processID) return;
      const c = new Client({ ...cfg, statement_timeout: undefined });
      c.on('error', () => {});
      try { await c.connect(); await c.query('SELECT pg_cancel_backend($1)', [client.processID]); } finally { c.end().catch(() => {}); }
    },
    begin: () => client.query('BEGIN'),
    // A failed statement spoils a PostgreSQL transaction: each write gets a savepoint to
    // go back to (what psql's ON_ERROR_ROLLBACK does), so what came before is kept.
    savepoint: () => client.query('SAVEPOINT pocket_stmt'),
    undoSavepoint: () => client.query('ROLLBACK TO SAVEPOINT pocket_stmt'),
    releaseSavepoint: () => client.query('RELEASE SAVEPOINT pocket_stmt'),
    // COMMIT of a failed transaction answers ROLLBACK, without an error.
    async commit() {
      const r = await client.query('COMMIT');
      if (r.command !== 'COMMIT') throw Object.assign(new Error('트랜잭션 안의 문장이 실패해 있어 커밋되지 않고 롤백되었습니다'), { txGone: true });
    },
    rollback: () => client.query('ROLLBACK'),
    ddlCommits: false,
    async tables() {
      const r = await client.query("SELECT table_schema, table_name, table_type FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema') ORDER BY table_schema = current_schema() DESC, table_schema, table_name LIMIT 5000");
      return r.rows.map((x) => ({ schema: x.table_schema, name: x.table_name, type: x.table_type === 'VIEW' ? 'VIEW' : 'TABLE' }));
    },
    async columns(t, schema) {
      const r = await client.query('SELECT column_name, data_type, character_maximum_length, is_nullable, column_default FROM information_schema.columns WHERE table_name = $1 AND table_schema = COALESCE($2, current_schema()) ORDER BY ordinal_position', [t, schema || null]);
      return r.rows.map((x) => ({ name: x.column_name, type: x.data_type, size: x.character_maximum_length, nullable: x.is_nullable === 'YES', default: x.column_default }));
    },
    async indexes(t, schema) {
      const r = await client.query("SELECT c.relname AS name, i.indisunique AS uniq, i.indisprimary AS pk, pg_get_indexdef(i.indexrelid) AS def FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_class tb ON tb.oid = i.indrelid JOIN pg_namespace n ON n.oid = tb.relnamespace WHERE tb.relname = $1 AND n.nspname = COALESCE($2, current_schema()) ORDER BY i.indisprimary DESC, c.relname", [t, schema || null]);
      // "CREATE INDEX x ON t USING btree (a, b) WHERE ...": the part after USING
      return r.rows.map((x) => ({ name: x.name, unique: x.uniq, primary: x.pk, columns: (/ USING \w+ (.*)$/.exec(x.def) || [, x.def])[1] }));
    },
    close: () => client && client.end().catch(() => {}),
  };
}

function mysqlAdapter(spec) {
  const mysql = requireDriver('mysql2');
  let conn = null; let cfg = null;
  const q = (c, sql, params) => new Promise((resolve, reject) => c.query(sql, params || [], (e, r) => (e ? reject(e) : resolve(r))));
  const runQuery = (sql, max) => self.runQuery(sql, max);
  const self = {
    async open(pw) {
      cfg = {
        host: spec.host, port: spec.port, database: spec.database || undefined, user: spec.user || undefined, password: pw ?? undefined,
        connectTimeout: 15000, multipleStatements: false, dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, decimalNumbers: false,
        ssl: spec.ssl === 'off' ? undefined : { rejectUnauthorized: spec.ssl === 'verify' },
      };
      conn = mysql.createConnection(cfg);
      conn.on('error', () => {});
      await new Promise((resolve, reject) => conn.connect((e) => (e ? reject(e) : resolve())));
      if (spec.readOnly) await q(conn, 'SET SESSION TRANSACTION READ ONLY');
      const v = await q(conn, 'SELECT VERSION() AS v');
      return { product: /mariadb/i.test(v[0].v) ? 'MariaDB' : 'MySQL', version: v[0].v };
    },
    async run(sql, { max, wrap }) {
      if (wrap) await q(conn, 'START TRANSACTION READ ONLY');
      try { return await runQuery(sql, max); } finally { if (wrap) await q(conn, 'ROLLBACK').catch(() => {}); }
    },
    runQuery(sql, max) {
      return new Promise((resolve, reject) => {
        const rows = []; let fields = null; let ok = null;
        const query = conn.query({ sql, rowsAsArray: true });
        query.on('error', reject);
        query.on('fields', (f) => { fields = f; });
        query.on('result', (r) => {
          if (Array.isArray(r)) { if (rows.length <= max) rows.push(r); } else ok = r; // rows past the limit are read and dropped
        });
        query.on('end', () => {
          if (!fields) resolve({ updateCount: ok ? ok.affectedRows : null });
          else resolve({ columns: fields.map((f) => ({ name: f.name, type: String(f.columnType) })), ...limitRows(rows, max) });
        });
      });
    },
    async cancel() {
      if (!conn || !conn.threadId) return;
      const c = mysql.createConnection(cfg);
      c.on('error', () => {});
      try { await new Promise((res, rej) => c.connect((e) => (e ? rej(e) : res()))); await q(c, `KILL QUERY ${Number(conn.threadId)}`); } finally { c.end(() => {}); }
    },
    begin: () => q(conn, 'START TRANSACTION'),
    commit: () => q(conn, 'COMMIT'),
    rollback: () => q(conn, 'ROLLBACK'),
    ddlCommits: true,
    async tables() {
      const r = await q(conn, "SELECT table_schema, table_name, table_type FROM information_schema.tables WHERE table_schema = DATABASE() ORDER BY table_name LIMIT 5000");
      return r.map((x) => ({ schema: x.table_schema || x.TABLE_SCHEMA, name: x.table_name || x.TABLE_NAME, type: /VIEW/.test(x.table_type || x.TABLE_TYPE) ? 'VIEW' : 'TABLE' }));
    },
    async columns(t) {
      const r = await q(conn, 'SELECT column_name, column_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? ORDER BY ordinal_position', [t]);
      return r.map((x) => ({ name: x.column_name || x.COLUMN_NAME, type: x.column_type || x.COLUMN_TYPE, nullable: (x.is_nullable || x.IS_NULLABLE) === 'YES', default: x.column_default ?? x.COLUMN_DEFAULT }));
    },
    async indexes(t) {
      const r = await q(conn, "SELECT index_name AS n, MIN(non_unique) AS nu, GROUP_CONCAT(COALESCE(column_name, '(식)') ORDER BY seq_in_index SEPARATOR ', ') AS c FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? GROUP BY index_name ORDER BY index_name = 'PRIMARY' DESC, index_name", [t]);
      return r.map((x) => ({ name: x.n, unique: Number(x.nu) === 0, primary: x.n === 'PRIMARY', columns: '(' + (x.c || '') + ')' }));
    },
    // end() never calls back on a connection that failed or dropped: then destroy.
    close: () => conn && new Promise((res) => {
      const t = setTimeout(() => { try { conn.destroy(); } catch { /* gone */ } res(); }, 2000);
      try { conn.end(() => { clearTimeout(t); res(); }); } catch { clearTimeout(t); res(); }
    }),
  };
  return self;
}

function oracleAdapter(spec) {
  const ora = requireDriver('oracledb');
  let conn = null;
  const opts = {
    outFormat: ora.OUT_FORMAT_ARRAY,
    fetchTypeHandler: (m) => {
      if (m.dbType === ora.DB_TYPE_NUMBER) return { type: ora.STRING };
      if (m.dbType === ora.DB_TYPE_CLOB || m.dbType === ora.DB_TYPE_NCLOB) return { type: ora.STRING };
      return undefined;
    },
  };
  return {
    async open(pw) {
      const connectString = spec.sid
        ? `(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=${spec.host})(PORT=${spec.port}))(CONNECT_DATA=(SID=${spec.database.replace(/[^\w.$#-]/g, '')})))`
        : `${spec.host.includes(':') ? `[${spec.host}]` : spec.host}:${spec.port}/${spec.database}`;
      conn = await ora.getConnection({ user: spec.user, password: pw ?? '', connectString, connectTimeout: 15, transportConnectTimeout: 15 });
      conn.callTimeout = QUERY_MS + 5000;
      return { product: 'Oracle', version: conn.oracleServerVersionString };
    },
    async run(sql, { max, wrap }) {
      const text = /;\s*$/.test(sql) && !/\bEND\s*;\s*$/i.test(sql) ? sql.replace(/;\s*$/, '') : sql;
      // No read-only session in Oracle: a read-only transaction around each read.
      // (A function with PRAGMA AUTONOMOUS_TRANSACTION still commits on its own.)
      const ro = spec.readOnly || wrap;
      try {
        if (ro) await conn.execute('SET TRANSACTION READ ONLY');
        const r = await conn.execute(text, [], { ...opts, maxRows: max + 1 });
        if (!r.metaData) return { updateCount: r.rowsAffected ?? null };
        // BLOBs come as Lob objects: their size is shown, and they are let go.
        for (const row of r.rows) {
          for (let i = 0; i < row.length; i++) {
            const v = row[i];
            if (v && typeof v === 'object' && typeof v.getData === 'function') { row[i] = { blob: v.length }; try { v.destroy(); } catch { /* gone */ } }
          }
        }
        return { columns: r.metaData.map((m) => ({ name: m.name, type: m.dbTypeName })), ...limitRows(r.rows, max) };
      } finally {
        if (ro) await conn.rollback().catch(() => {});
      }
    },
    // EXPLAIN PLAN writes its rows into PLAN_TABLE (a temporary table), which a read-only
    // transaction refuses (ORA-01456, checked on 11g and 23). So no read-only transaction
    // here: in a transaction a savepoint before it and back to it after, else a rollback.
    // The statement itself is never run.
    async explain(text, { inTx, id }) {
      if (inTx) await conn.execute('SAVEPOINT pocket_plan');
      try {
        await conn.execute(`EXPLAIN PLAN SET STATEMENT_ID = '${id}' FOR ${text}`);
        const r = await conn.execute("SELECT plan_table_output FROM TABLE(DBMS_XPLAN.DISPLAY('PLAN_TABLE', :id, 'TYPICAL'))", [id], { outFormat: ora.OUT_FORMAT_ARRAY, maxRows: PLAN_LINES });
        return { lines: r.rows.map((x) => (x[0] == null ? '' : String(x[0]))) };
      } finally {
        // Not undone: the PLAN_TABLE rows would go out with the next commit. The caller closes the connection.
        let ok = true;
        if (inTx) await conn.execute('ROLLBACK TO SAVEPOINT pocket_plan').catch(() => { ok = false; });
        else await conn.rollback().catch(() => { ok = false; });
        if (!ok) throw undoFailed();
      }
    },
    cancel: () => conn && conn.break(),
    begin: async () => {},
    commit: () => conn.commit(),
    rollback: () => conn.rollback(),
    ddlCommits: true,
    async tables() {
      const r = await conn.execute("SELECT USER, table_name, 'TABLE' FROM user_tables UNION ALL SELECT USER, view_name, 'VIEW' FROM user_views ORDER BY 2", [], { outFormat: ora.OUT_FORMAT_ARRAY, maxRows: 5000 });
      return r.rows.map(([schema, name, type]) => ({ schema, name, type }));
    },
    async columns(t) {
      const r = await conn.execute('SELECT column_name, data_type, data_length, nullable, data_default FROM user_tab_columns WHERE table_name = :t ORDER BY column_id', [t], { outFormat: ora.OUT_FORMAT_ARRAY });
      return r.rows.map(([name, type, size, nullable, def]) => ({ name, type, size, nullable: nullable === 'Y', default: def == null ? null : String(def).trim() }));
    },
    async indexes(t) {
      const r = await conn.execute("SELECT i.index_name, i.uniqueness, (SELECT COUNT(*) FROM user_constraints k WHERE k.constraint_type = 'P' AND k.index_name = i.index_name AND k.table_name = i.table_name), LISTAGG(c.column_name, ', ') WITHIN GROUP (ORDER BY c.column_position) FROM user_indexes i JOIN user_ind_columns c ON c.index_name = i.index_name WHERE i.table_name = :t GROUP BY i.index_name, i.uniqueness, i.table_name ORDER BY 3 DESC, 1", [t], { outFormat: ora.OUT_FORMAT_ARRAY });
      return r.rows.map(([name, uq, pk, cols]) => ({ name, unique: uq === 'UNIQUE', primary: Number(pk) > 0, columns: '(' + cols + ')' }));
    },
    close: () => conn && conn.close().catch(() => {}),
  };
}

// SQLite: node:sqlite is synchronous and a long statement stays inside native code, where
// a worker thread cannot be stopped. So it runs in its own node process (IPC), which
// cancel kills and starts again.
const SQLITE_CHILD = `
process.removeAllListeners('warning');
const { DatabaseSync } = require('node:sqlite');
const [file, ro] = [process.env.POCKET_SQLITE_FILE, process.env.POCKET_SQLITE_RO === '1'];
const db = new DatabaseSync(file, { readOnly: ro });
const cell = (v) => typeof v === 'bigint' ? (Number.isSafeInteger(Number(v)) ? Number(v) : String(v)) : (v instanceof Uint8Array ? { blob: v.length } : (typeof v === 'string' && v.length > ${CELL_MAX} ? v.slice(0, ${CELL_MAX}) + '\\u2026' : v));
process.on('message', (m) => {
  let began = false;
  try {
    if (m.op === 'exec') { db.exec(m.sql); process.send({ id: m.id, ok: true }); return; }
    if (m.wrap) { db.exec('BEGIN'); began = true; }
    const st = db.prepare(m.sql);
    if (typeof st.setReadBigInts === 'function') st.setReadBigInts(true);
    let cols = typeof st.columns === 'function' ? st.columns().map((c) => c.name) : null;
    if (m.read) {
      if (typeof st.setReturnArrays === 'function') st.setReturnArrays(true);
      const rows = []; let size = 0; let cut = false;
      for (const r of st.iterate()) {
        if (rows.length > m.max) break;
        const row = Array.isArray(r) ? r.map(cell) : (cols || (cols = Object.keys(r))).map((k) => cell(r[k]));
        size += JSON.stringify(row).length;
        if (size > ${ANSWER_MAX}) { cut = true; break; }
        rows.push(row);
      }
      process.send({ id: m.id, ok: true, columns: cols || [], rows, cut });
    } else {
      const r = st.run();
      process.send({ id: m.id, ok: true, changes: cell(r.changes) });
    }
  } catch (e) { process.send({ id: m.id, ok: false, error: e.message, code: e.code }); } finally { if (began) try { db.exec('ROLLBACK'); } catch {} }
});
process.on('disconnect', () => process.exit(0));
process.send({ ready: true });
`;
// Environment for the SQLite and JDBC child processes: only what they need to start
// (LD_LIBRARY_PATH, LD_PRELOAD and PREFIX in Termux or proot, the JDK's), never the
// bridge's tokens, keys or database URLs.
const CHILD_ENV_RE = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|LC_[A-Z]+|TZ|TMPDIR|TMP|TEMP|LD_LIBRARY_PATH|LD_PRELOAD|PREFIX|JAVA_HOME|TERMUX_[A-Z_]+|ANDROID_[A-Z_]+|PROOT_[A-Z_]+|BOOTCLASSPATH|DEX2OATBOOTCLASSPATH|EXTERNAL_STORAGE)$/;
function childEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (CHILD_ENV_RE.test(k) && !/TOKEN|SECRET|PASS|KEY/i.test(k)) env[k] = v;
  return { ...env, ...extra };
}
function sqliteAdapter(spec) {
  let p = null; let seq = 0; const pending = new Map();
  const failAll = (e) => { for (const x of pending.values()) x.reject(e); pending.clear(); };
  const start = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-warnings', '-e', SQLITE_CHILD], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env: childEnv({ POCKET_SQLITE_FILE: spec.file, POCKET_SQLITE_RO: spec.readOnly ? '1' : '0' }),
    });
    p = child;
    let err = '';
    child.stderr.on('data', (d) => { err = (err + d).slice(-500); });
    child.on('message', (m) => {
      if (m.ready) { resolve(); return; }
      const x = pending.get(m.id); if (!x) return;
      pending.delete(m.id);
      if (m.ok) x.resolve(m); else x.reject(Object.assign(new Error(m.error), { code: m.code }));
    });
    child.on('error', (e) => { reject(e); failAll(e); });
    child.on('exit', () => {
      const lines = err.trim().split('\n').filter(Boolean);
      const e = new Error(lines.filter((l) => /error/i.test(l)).pop() || lines.pop() || 'SQLite 프로세스가 끝났습니다');
      reject(e); if (p === child) failAll(e);
    });
  });
  const call = (m) => new Promise((resolve, reject) => {
    if (!p || p.exitCode != null || !p.connected) { reject(new Error('SQLite 프로세스가 끝났습니다')); return; }
    const id = ++seq; pending.set(id, { resolve, reject }); p.send({ ...m, id });
  });
  return {
    async open() {
      if (!sqliteAvailable()) throw new HttpError(409, `SQLite는 Node 22.13 이상이 필요합니다 (지금 ${process.version})`);
      await start();
      const v = await call({ sql: 'SELECT sqlite_version()', read: true, max: 1 });
      return { product: 'SQLite', version: String(v.rows[0][0]) };
    },
    async run(sql, { max, read, wrap }) {
      const r = await call({ sql, read, max, wrap: Boolean(wrap) });
      if (!read) return { updateCount: r.changes };
      const out = limitRows(r.rows, max);
      return { columns: r.columns.map((n) => ({ name: n, type: '' })), ...out, more: out.more || Boolean(r.cut) };
    },
    dead: () => !p || p.exitCode != null,
    // The process is killed (an open transaction is lost) and started again.
    async cancel() {
      const old = p;
      if (!old) return;
      failAll(new Error('취소했습니다'));
      old.kill('SIGKILL');
      await start();
    },
    begin: () => call({ op: 'exec', sql: 'BEGIN' }),
    commit: () => call({ op: 'exec', sql: 'COMMIT' }),
    rollback: () => call({ op: 'exec', sql: 'ROLLBACK' }),
    ddlCommits: false,
    cancelLosesTx: true,
    async tables() {
      const r = await call({ sql: "SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name", read: true, max: 5000 });
      return r.rows.map(([name, type]) => ({ schema: 'main', name, type: type.toUpperCase() }));
    },
    async columns(t) {
      const r = await call({ sql: `PRAGMA table_info("${String(t).replace(/"/g, '""')}")`, read: true, max: 2000 });
      return r.rows.map(([, name, type, notnull, def]) => ({ name, type, nullable: !notnull, default: def }));
    },
    async indexes(t) {
      const qid = (x) => '"' + String(x).replace(/"/g, '""') + '"';
      const list = await call({ sql: `PRAGMA index_list(${qid(t)})`, read: true, max: 500 });
      const out = [];
      for (const [, name, uniq, origin] of list.rows) {
        const cols = await call({ sql: `PRAGMA index_info(${qid(name)})`, read: true, max: 200 });
        out.push({ name, unique: Boolean(uniq), primary: origin === 'pk', columns: '(' + cols.rows.map((x) => x[2] ?? '(식)').join(', ') + ')' });
      }
      return out.sort((a, b) => b.primary - a.primary || String(a.name).localeCompare(String(b.name)));
    },
    close: () => { if (p && p.exitCode == null) p.kill('SIGKILL'); },
  };
}

// JDBC: the helper process, built on first use.
let helperBuild = null;
function buildHelper() {
  if (fs.existsSync(path.join(HELPER_DIR, 'pocketcode', 'sql', 'Helper.class'))) return Promise.resolve();
  if (helperBuild) return helperBuild;
  helperBuild = (async () => {
    const jdks = listJdks(require('./lsp').findJava21());
    const jdk = jdks.find((j) => fs.existsSync(path.join(path.dirname(j.java), 'javac')));
    if (!jdk) throw new HttpError(409, 'JDBC 도우미를 만들 javac가 없습니다. 개발 도구 관리에서 JDK 21이나 25를 추가하세요.');
    const javac = path.join(path.dirname(jdk.java), 'javac');
    const work = `${HELPER_DIR}.build-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    try {
      await fsp.mkdir(path.join(work, 'src'), { recursive: true });
      await fsp.mkdir(path.join(work, 'out'), { recursive: true });
      const src = path.join(work, 'src', 'Helper.java');
      await fsp.writeFile(src, JDBC.JAVA);
      const args = jdk.version >= 9 ? ['--release', '8'] : ['-source', '8', '-target', '8'];
      await new Promise((resolve, reject) => execFile(javac, [...args, '-nowarn', '-encoding', 'UTF-8', '-d', path.join(work, 'out'), src], { timeout: 120000 },
        (e, _o, err) => (e ? reject(new HttpError(500, 'JDBC 도우미 빌드 실패: ' + String(err || e.message).slice(0, 300))) : resolve())));
      await fsp.rm(HELPER_DIR, { recursive: true, force: true });
      await fsp.rename(path.join(work, 'out'), HELPER_DIR);
      for (const f of await fsp.readdir(SQL_DIR)) if (/^helper-[0-9a-f]+$/.test(f) && path.join(SQL_DIR, f) !== HELPER_DIR) await fsp.rm(path.join(SQL_DIR, f), { recursive: true, force: true });
      log('sql: JDBC helper built with', jdk.release);
    } finally {
      await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
    }
  })().finally(() => { helperBuild = null; });
  return helperBuild;
}
function jdbcJars() {
  try { return fs.readdirSync(JDBC_DIR).filter((f) => /\.jar$/i.test(f)).sort(); } catch { return []; }
}
function pickJdk(spec) {
  const jdks = listJdks(require('./lsp').findJava21());
  if (spec.jdk) { const j = jdks.find((x) => x.java === spec.jdk); if (j) return j; }
  return jdks.find((j) => j.version === 8) || jdks[0] || null; // old drivers (ojdbc6) are happiest on 8
}

function jdbcAdapter(spec) {
  const isOracle = spec.kind === 'oracle';
  const url = isOracle
    ? (spec.sid ? `jdbc:oracle:thin:@${spec.host}:${spec.port}:${spec.database}` : `jdbc:oracle:thin:@//${spec.host}:${spec.port}/${spec.database}`)
    : spec.url;
  let proc = null; let seq = 0; const pending = new Map(); let buf = ''; let errTail = '';
  let pass = null; let opened = false; // kept in memory to connect again after a hard cancel
  let lost = false; // the helper ended while open: its transaction went with it
  const call = async (m, ms) => {
    if (opened && (!proc || proc.exitCode != null)) await start(); // killed by cancel
    return send(m, ms);
  };
  const send = (m, ms) => new Promise((resolve, reject) => {
    if (!proc || proc.exitCode != null) { reject(new Error('JDBC 도우미가 끝났습니다')); return; }
    const id = ++seq;
    const t = setTimeout(() => { pending.delete(id); reject(new Error('JDBC 도우미가 답하지 않습니다')); kill(); }, ms || QUERY_MS + 20000);
    pending.set(id, { resolve: (r) => { clearTimeout(t); resolve(r); }, reject: (e) => { clearTimeout(t); reject(e); } });
    proc.stdin.write(JSON.stringify({ ...m, id }) + '\n');
  });
  const kill = () => { if (proc && proc.exitCode == null) { try { proc.kill('SIGKILL'); } catch { /* gone */ } } };
  const answer = (r) => {
    if (r.ok) return r;
    throw Object.assign(new Error(r.error || 'JDBC error'), { code: r.code ? String(r.code) : undefined, sqlState: r.sqlState || undefined });
  };
  const start = async () => {
      if (!jdbcJars().length) throw new HttpError(409, `JDBC 드라이버 jar가 없습니다. ${JDBC_DIR} 에 넣으세요 (예: Oracle 11g는 ojdbc6.jar).`, { missingJar: true, jarDir: JDBC_DIR });
      await buildHelper();
      const jdk = pickJdk(spec);
      if (!jdk) throw new HttpError(409, 'JDK가 없습니다');
      proc = spawn(jdk.java, ['-Xmx160m', '-Djava.awt.headless=true', '-cp', HELPER_DIR, 'pocketcode.sql.Helper'], { stdio: ['pipe', 'pipe', 'pipe'], env: childEnv({ HOME: os.homedir(), LANG: 'C.UTF-8' }) });
      proc.stdin.on('error', () => {});
      proc.stdout.setEncoding('utf8');
      buf = '';
      proc.stdout.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          let r; try { r = JSON.parse(line); } catch { continue; }
          const p = pending.get(r.id); if (p) { pending.delete(r.id); p.resolve(r); }
        }
      });
      proc.stderr.on('data', (d) => { errTail = (errTail + d).slice(-1000); });
      proc.on('exit', () => { if (opened) lost = true; for (const p of pending.values()) p.reject(new Error('JDBC 도우미가 끝났습니다' + (errTail ? ': ' + errTail.trim().split('\n').pop() : ''))); pending.clear(); });
      proc.on('error', (e) => { for (const p of pending.values()) p.reject(e); pending.clear(); });
      const r = answer(await send({ op: 'open', url, user: spec.user || '', password: pass, readOnly: spec.readOnly, oracle: isOracle || /^jdbc:oracle:/i.test(url), tibero: /^jdbc:tibero:/i.test(url), jarDir: JDBC_DIR, driverClass: spec.driverClass || null }, 40000));
      return { product: r.product, version: r.version, driver: r.driver, jdk: jdk.release };
  };
  return {
    async open(pw) {
      pass = pw ?? null;
      const info = await start();
      opened = true;
      return info;
    },
    async run(sql, { max, wrap }) {
      const text = isOracle && /;\s*$/.test(sql) && !/\bEND\s*;\s*$/i.test(sql) ? sql.replace(/;\s*$/, '') : sql;
      const r = answer(await call({ op: 'query', sql: text, maxRows: max, timeoutSec: Math.ceil(QUERY_MS / 1000), rollback: Boolean(wrap) }));
      if (!r.columns) return { updateCount: r.updateCount };
      return { columns: r.columns, ...limitRows(r.rows, max), more: r.more || r.rows.length > max };
    },
    // Statement.cancel first. Old drivers send Oracle's break out of band, which some
    // networks (NAT, containers) drop: if the statement has not stopped in 3 s, the
    // helper is killed (the server rolls its session back) and the next request connects again.
    async cancel() {
      if (!proc || proc.exitCode != null) return {};
      proc.stdin.write('{"op":"cancel"}\n');
      for (let i = 0; i < 30 && pending.size; i++) await new Promise((r) => setTimeout(r, 100));
      if (!pending.size) return {};
      kill();
      return { lost: true };
    },
    takeLost: () => { const l = lost; lost = false; return l; },
    // Oracle and Tibero: EXPLAIN PLAN in the helper, as for the Thin driver (see there).
    ...(isOracle || /^jdbc:(oracle|tibero):/i.test(url) ? {
      explain: async (text, { inTx, id }) => {
        const t = /;\s*$/.test(text) ? text.replace(/;\s*$/, '') : text;
        return { lines: answer(await call({ op: 'explain', sql: t, statementId: id, inTx: Boolean(inTx), maxLines: PLAN_LINES, timeoutSec: Math.ceil(QUERY_MS / 1000) })).lines };
      },
    } : {}),
    // PostgreSQL through JDBC: a failed statement spoils the transaction there too.
    ...(/^jdbc:postgresql:/i.test(url) ? {
      savepoint: async () => answer(await call({ op: 'savepoint' })),
      undoSavepoint: async () => answer(await call({ op: 'undoSavepoint' })),
      releaseSavepoint: async () => answer(await call({ op: 'releaseSavepoint' })),
    } : {}),
    begin: async () => {},
    commit: async () => answer(await call({ op: 'commit' })),
    rollback: async () => answer(await call({ op: 'rollback' })),
    ddlCommits: isOracle || /^jdbc:(oracle|tibero|mysql|mariadb):/i.test(url),
    tables: async () => answer(await call({ op: 'tables' })).tables,
    columns: async (t) => answer(await call({ op: 'columns', table: t })).columns,
    indexes: async (t) => answer(await call({ op: 'indexes', table: t })).indexes.sort((x, y) => y.primary - x.primary),
    indexesRisky: !isOracle && !/^jdbc:(oracle|tibero):/i.test(url), // others use the driver's getIndexInfo
    close: async () => {
      opened = false;
      if (!proc || proc.exitCode != null) return;
      proc.stdin.write('{"op":"close"}\n');
      const p = proc;
      setTimeout(() => { if (p.exitCode == null) p.kill('SIGKILL'); }, 6000).unref();
    },
  };
}

function adapterFor(spec) {
  if (spec.kind === 'postgres') return pgAdapter(spec);
  if (spec.kind === 'mysql') return mysqlAdapter(spec);
  if (spec.kind === 'oracle') return spec.via === 'jdbc' ? jdbcAdapter(spec) : oracleAdapter(spec);
  if (spec.kind === 'sqlite') return sqliteAdapter(spec);
  return jdbcAdapter(spec);
}
function scanKind(spec) {
  if (spec.kind !== 'jdbc') return spec.kind;
  if (/^jdbc:(oracle|tibero):/i.test(spec.url)) return 'oracle';
  if (/^jdbc:postgresql:/i.test(spec.url)) return 'postgres';
  if (/^jdbc:(mysql|mariadb):/i.test(spec.url)) return 'mysql';
  return 'jdbc';
}

// ---- open connections

const openConns = new Map(); // id -> Conn
// "Not allowed in a read-only transaction": PostgreSQL and MySQL SQLSTATE 25006, Oracle ORA-01456.
function readOnlyRefusal(e, kind) {
  const x = e.extra || {};
  const code = String(x.code || '');
  if (x.sqlState === '25006' || ['25006', 'ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION', 'ORA-01456'].includes(code)) return true;
  // Bare vendor numbers (JDBC) only where they mean this.
  return (kind === 'mysql' && code === '1792') || (kind === 'oracle' && code === '1456');
}
class Conn {
  constructor(spec) {
    this.spec = spec;
    this.a = adapterFor(spec);
    this.busy = null; this.inTx = false; this.txTimer = null; this.txEndsAt = null;
    this.confirms = new Map(); this.lastUsed = Date.now(); this.info = null; this.note = null; this.closed = false;
  }
  // A JDBC helper that ended (killed for not answering, out of memory) took its
  // transaction with it, though the next request connects again.
  checkLost() {
    if (!(this.a.takeLost && this.a.takeLost()) || !this.inTx) return false;
    this.setTx(false); this.note = 'JDBC 도우미가 끝나 진행 중이던 변경이 롤백되었습니다';
    return true;
  }
  ddlBlocked(c) {
    // Oracle and MySQL commit what is pending before DDL, even when the DDL then fails.
    if (c.ddl && this.a.ddlCommits && this.inTx) throw new HttpError(409, '커밋하지 않은 변경이 있습니다. 이 DB는 구조 변경(DDL) 때 그 변경을 함께 커밋하므로, 먼저 커밋이나 롤백을 하세요.');
  }
  summary() {
    return { readOnly: this.spec.readOnly, busy: Boolean(this.busy), inTx: this.inTx, txLeftMs: this.txLeft(), info: this.info, note: this.note };
  }
  async lock(fn) {
    if (this.busy) throw new HttpError(409, '앞의 문장이 아직 실행 중입니다. 끝나거나 취소한 뒤 다시 하세요.');
    this.busy = (async () => fn())();
    try { return await this.busy; } finally { this.busy = null; this.lastUsed = Date.now(); }
  }
  async query(b) {
    const c = classify(b.sql, scanKind(this.spec), Number.isInteger(b.cursor) ? b.cursor : undefined);
    const at = Number.isInteger(b.cursor) ? { from: c.from, to: c.to } : {};
    const max = Math.min(Math.max(Number(b.maxRows) || ROWS_DEFAULT, 1), ROWS_MAX);
    if (c.write) {
      if (this.spec.readOnly) throw new HttpError(403, `읽기 전용 접속입니다. ${c.first || '이 문장'}은(는) 실행하지 않습니다 (조회 문장만). 쓰려면 접속 설정에서 읽기 전용을 끄세요.`, { readOnly: true, ...at });
      return this.askConfirm(c, max, at);
    }
    try {
      return { ...(await this.lock(() => this.read(c.sql, max))), ...at };
    } catch (e) {
      // Looked like a read, but the database refused it in the read-only transaction
      // (a function that writes, a sequence): on a writable connection, ask as for a write.
      if (!this.spec.readOnly && e instanceof HttpError && readOnlyRefusal(e, scanKind(this.spec))) return this.askConfirm(c, max, at, true);
      if (e instanceof HttpError && at.from != null) e.extra = { ...(e.extra || {}), ...at }; // which statement failed
      throw e;
    }
  }
  // The plan of one statement (POST /api/sql/:id/explain {sql, cursor?, analyze?}).
  // EXPLAIN alone never runs the statement. ANALYZE runs it, so only for reads, and like
  // any read: in a read-only transaction that is rolled back (or inside the open one).
  planKind() {
    const kind = scanKind(this.spec);
    const product = String((this.info && this.info.product) || '');
    const ver = String((this.info && this.info.version) || '');
    const [maj, min, pat] = (ver.match(/\d+/g) || []).map(Number);
    const atLeast = (a, b, c) => maj > a || (maj === a && (min > b || (min === b && (pat || 0) >= c)));
    const mysql8 = /^mysql$/i.test(product) && atLeast(8, 0, 18);
    const mariadb = /mariadb/i.test(product) || /mariadb/i.test(ver);
    if (this.a.explain) return { how: 'oracle', analyze: null };
    if (kind === 'postgres') return { how: 'postgres', analyze: 'EXPLAIN (ANALYZE, BUFFERS) ' };
    if (kind === 'mysql') return { how: mariadb ? 'mariadb' : 'mysql', analyze: mariadb ? 'ANALYZE ' : (mysql8 ? 'EXPLAIN ANALYZE ' : null), tree: !mariadb && atLeast(8, 0, 16) };
    if (kind === 'sqlite') return { how: 'sqlite', analyze: null };
    return null;
  }
  async explain(b) {
    const cursor = Number.isInteger(b.cursor) ? b.cursor : undefined;
    const c = classify(b.sql, scanKind(this.spec), cursor);
    const at = cursor != null ? { from: c.from, to: c.to } : {};
    const pk = this.planKind();
    if (!pk) throw new HttpError(400, '이 DB는 실행 계획 보기를 지원하지 않습니다', at);
    if (!EXPLAINABLE.has(c.first) || c.ddl || /^\s*(BEGIN|DECLARE)\b/i.test(c.sql)) throw new HttpError(400, '실행 계획은 SELECT·INSERT·UPDATE·DELETE·MERGE 문장만 볼 수 있습니다', at);
    const analyze = Boolean(b.analyze);
    if (analyze && (c.write || !ANALYZABLE.has(c.first))) throw new HttpError(400, '실제로 실행해 보는 계획은 SELECT·WITH 조회 문장만 됩니다', at);
    if (analyze && !pk.analyze) throw new HttpError(400, '이 DB에서는 실제 실행 계획을 볼 수 없습니다', at);
    // In an open transaction a read is not wrapped in a read-only one: no ANALYZE there.
    if (analyze && this.inTx) throw new HttpError(409, '트랜잭션이 열려 있는 동안에는 실제 실행 계획을 볼 수 없습니다. 커밋이나 롤백한 뒤에 하세요', at);
    const text = c.sql.replace(/;\s*$/, '');
    const out = await this.lock(async () => {
      this.checkLost();
      const t0 = Date.now();
      this.cancelled = false; this.timedOut = false;
      const timer = setTimeout(() => { this.timedOut = true; this.cancel().catch(() => {}); }, QUERY_MS);
      try {
        if (pk.how === 'oracle') {
          const id = 'POCKET' + crypto.randomBytes(6).toString('hex').toUpperCase();
          const r = await this.a.explain(text, { inTx: this.inTx, id });
          return { format: 'text', text: r.lines.join('\n').replace(/\s+$/, ''), ms: Date.now() - t0 };
        }
        const pre = analyze ? pk.analyze
          : pk.how === 'postgres' ? 'EXPLAIN '
          : pk.how === 'sqlite' ? 'EXPLAIN QUERY PLAN '
          : pk.tree ? 'EXPLAIN FORMAT=TREE ' : 'EXPLAIN ';
        let r;
        // MySQL/MariaDB refuse EXPLAIN of a write in a read-only transaction: outside a
        // transaction it runs in an ordinary one that is rolled back. (A read-only
        // connection's session refuses it too: then the database's error is shown.)
        if (c.write && (pk.how === 'mysql' || pk.how === 'mariadb') && !this.inTx && !this.spec.readOnly) {
          await this.a.begin();
          try { r = await this.a.run(pre + text, { max: PLAN_LINES, read: true, wrap: false }); } finally { let ok = true; await this.a.rollback().catch(() => { ok = false; }); if (!ok) throw undoFailed(); }
        } else if (this.inTx && this.a.savepoint) {
          // A plan keeps nothing: always back to before it.
          await this.a.savepoint();
          try { r = await this.a.run(pre + text, { max: PLAN_LINES, read: true, wrap: false }); } finally { let ok = true; await this.a.undoSavepoint().catch(() => { ok = false; }); if (!ok) throw undoFailed(); }
        } else r = await this.a.run(pre + text, { max: PLAN_LINES, read: true, wrap: !this.inTx });
        const ms = Date.now() - t0;
        const rows = r.rows || [];
        if (pk.how === 'sqlite') {
          // id, parent, notused, detail: a tree by parent
          const kids = new Map();
          for (const [id, parent, , detail] of rows) { if (!kids.has(parent)) kids.set(parent, []); kids.get(parent).push([id, detail]); }
          const lines = []; const seen = new Set();
          const walk = (p, depth) => { for (const [id, detail] of kids.get(p) || []) { if (seen.has(id)) continue; seen.add(id); lines.push('  '.repeat(depth) + (depth ? '└ ' : '') + detail); walk(id, depth + 1); } };
          walk(0, 0);
          if (!lines.length) for (const row of rows) lines.push(String(row[3] ?? row.join(' ')));
          return { format: 'text', text: lines.join('\n'), ms };
        }
        // One text column (PostgreSQL, MySQL's TREE and EXPLAIN ANALYZE): the lines. Else a table.
        if (r.columns && r.columns.length === 1) return { format: 'text', text: rows.map((x) => String(x[0] ?? '')).join('\n'), ms };
        return { format: 'table', columns: (r.columns || []).map((x) => x.name), rows: rows.map((row) => row.map((v) => (v == null ? null : String(v)))), ms };
      } catch (e) {
        if (e && e.planUndoFailed) {
          this.drop('실행 계획을 되돌리지 못해 접속을 닫았습니다. 커밋하지 않은 변경은 서버가 세션을 정리할 때 롤백됩니다.');
          throw new HttpError(502, '실행 계획을 되돌리지 못해 접속을 닫았습니다', { closed: true, ...at });
        }
        if (this.timedOut) throw new HttpError(408, `${QUERY_MS / 1000}초가 넘어 취소했습니다`);
        if (this.cancelled) throw new HttpError(409, '취소했습니다');
        const err = dbError(e, this);
        if (at.from != null) err.extra = { ...(err.extra || {}), ...at };
        throw err;
      } finally { clearTimeout(timer); }
    });
    return { ...out, statement: text.slice(0, 20000), analyzed: analyze, read: !c.write, canAnalyze: Boolean(pk.analyze) && ANALYZABLE.has(c.first), info: this.info, inTx: this.inTx, txLeftMs: this.txLeft(), ...at };
  }
  askConfirm(c, max, at, detected = false) {
    this.ddlBlocked(c);
    const token = crypto.randomBytes(12).toString('hex');
    this.confirms.set(token, { sql: c.sql, ddl: c.ddl, max, at: Date.now() });
    for (const [k, v] of this.confirms) if (Date.now() - v.at > CONFIRM_MS) this.confirms.delete(k);
    return {
      needsConfirm: true, token, ddl: c.ddl, statement: c.sql.slice(0, 4000), statementLength: c.sql.length, ...at,
      ddlCommits: c.ddl && this.a.ddlCommits, // Oracle/MySQL: DDL is committed at once
      ...(detected ? { detected: true } : {}),
    };
  }
  async read(sql, max) {
    this.checkLost();
    if (!this.inTx || !this.a.savepoint) return this.exec(sql, max, true);
    // In a transaction: a failed read must not spoil it (PostgreSQL).
    await this.a.savepoint();
    try {
      const r = await this.exec(sql, max, true);
      await this.a.releaseSavepoint().catch(() => {});
      return r;
    } catch (e) { await this.a.undoSavepoint().catch(() => {}); throw e; }
  }
  async confirm(b) {
    const t = this.confirms.get(String(b.token || ''));
    if (!t || Date.now() - t.at > CONFIRM_MS) throw new HttpError(409, '확인이 만료되었습니다. 다시 실행하세요.');
    this.confirms.delete(String(b.token));
    return this.lock(async () => {
      this.checkLost();
      this.ddlBlocked(t);
      let fresh = false; // the transaction began with this statement
      if (!this.inTx && !(t.ddl && this.a.ddlCommits)) { await this.a.begin(); this.setTx(true); fresh = true; }
      if (this.inTx && this.a.savepoint) await this.a.savepoint();
      let r;
      try {
        r = await this.exec(t.sql, t.max, false);
      } catch (e) {
        // Nothing else waited in it: nothing to keep. Else back to before this statement.
        if (fresh) {
          // Not rolled back: a later START TRANSACTION (MySQL) would commit it. Give the connection up.
          let ok = true; await this.a.rollback().catch(() => { ok = false; }); this.setTx(false);
          if (!ok) this.drop('롤백하지 못해 접속을 닫았습니다');
        } else if (this.inTx && this.a.undoSavepoint) await this.a.undoSavepoint().catch(() => {});
        const code = String((e && e.extra && e.extra.code) || (e && (e.code || e.errno)) || '');
        if (this.inTx && (code === 'ER_LOCK_DEADLOCK' || (code === '1213' && scanKind(this.spec) === 'mysql'))) { this.setTx(false); this.note = '교착 상태(deadlock)로 DB가 트랜잭션 전체를 롤백했습니다'; }
        throw e;
      }
      if (!fresh && this.inTx && this.a.releaseSavepoint) await this.a.releaseSavepoint().catch(() => {});
      if (t.ddl && this.a.ddlCommits) this.setTx(false); else this.setTx(true);
      return { ...r, inTx: this.inTx, txLeftMs: this.txLeft() };
    });
  }
  async exec(sql, max, read) {
    const t0 = Date.now();
    this.cancelled = false;
    const timer = setTimeout(() => { this.timedOut = true; this.cancel().catch(() => {}); }, QUERY_MS);
    this.timedOut = false;
    try {
      let r;
      for (let attempt = 0; ; attempt++) {
        try { r = await this.a.run(sql, { max, read, wrap: read && !this.inTx }); break; } catch (e) {
          // Oracle, right after a table was created or changed: a read-only transaction
          // cannot read it for a few seconds (ORA-01466). Wait and try again.
          const c = String(e.code || e.errorNum || '');
          if ((this.spec.readOnly || (read && !this.inTx)) && /^(1466|ORA-01466)$/.test(c) && attempt < 3 && !this.cancelled && !this.timedOut) { await new Promise((ok) => setTimeout(ok, 1500)); continue; }
          throw e;
        }
      }
      return { ...r, rowCount: r.rows ? r.rows.length : undefined, ms: Date.now() - t0, inTx: this.inTx, txLeftMs: this.txLeft() };
    } catch (e) {
      if (this.timedOut) throw new HttpError(408, `${QUERY_MS / 1000}초가 넘어 취소했습니다`);
      if (this.cancelled) throw new HttpError(409, '취소했습니다');
      throw dbError(e, this);
    } finally { clearTimeout(timer); }
  }
  async cancel() {
    if (!this.busy) return { cancelled: false };
    this.cancelled = true;
    const r = await this.a.cancel().catch(() => ({}));
    if ((this.a.cancelLosesTx || (r && r.lost)) && this.inTx) { this.setTx(false); this.note = '취소하면서 진행 중이던 변경이 롤백되었습니다'; }
    return { cancelled: true };
  }
  txLeft() { return this.inTx && this.txEndsAt ? Math.max(0, this.txEndsAt - Date.now()) : null; }
  setTx(on) {
    clearTimeout(this.txTimer); this.txTimer = null;
    if (this.closed) on = false;
    this.inTx = on; this.txEndsAt = on ? Date.now() + TX_MS : null;
    if (on) this.rollbackLater(TX_MS, 0);
  }
  // The timer's rollback. Busy (a statement running) or failing: only the rollback is
  // tried again shortly, the time is not given back.
  rollbackLater(ms, tries) {
    this.txTimer = setTimeout(() => {
      if (this.closed || !this.inTx) return;
      if (this.busy) { this.rollbackLater(2000, tries); return; } // a statement runs: wait, it does not count
      this.lock(() => this.a.rollback()).then(() => {
        this.setTx(false); this.note = `${Math.round(TX_MS / 60000)}분 동안 커밋하지 않아 롤백했습니다`; log('sql: rolled back after', TX_MS / 1000, 's', this.spec.id);
      }).catch(() => {
        if (tries < 10) { this.rollbackLater(5000, tries + 1); return; }
        // Rollback keeps failing: the connection is closed, so nothing can commit it later
        // (MySQL's next START TRANSACTION would). The server rolls the session back.
        this.drop('롤백하지 못해 접속을 닫았습니다. 커밋하지 않은 변경은 서버가 세션을 정리할 때 롤백됩니다.');
      });
    }, ms);
    this.txTimer.unref();
  }
  async end(how) {
    if (!this.inTx) return { inTx: false };
    await this.lock(async () => {
      if (this.checkLost()) {
        if (how === 'commit') throw new HttpError(409, 'JDBC 도우미가 끝나 변경이 이미 롤백되었습니다. 커밋하지 못했습니다.');
        return;
      }
      try { await (how === 'commit' ? this.a.commit() : this.a.rollback()); } catch (e) {
        if (e && e.txGone) { this.setTx(false); this.note = null; throw new HttpError(409, e.message); }
        throw dbError(e, this);
      }
    });
    this.setTx(false); this.note = null;
    return { inTx: false, done: how };
  }
  drop(note) {
    this.setTx(false); this.note = note; dropNotes.set(this.spec.id, note);
    if (openConns.get(this.spec.id) === this) openConns.delete(this.spec.id);
    log('sql: dropped', this.spec.id);
    this.close().catch(() => {});
  }
  async close() {
    this.closed = true;
    clearTimeout(this.txTimer);
    if (this.busy) {
      await this.cancel().catch(() => {});
      await Promise.race([this.busy.catch(() => {}), new Promise((r) => setTimeout(r, 5000))]);
    }
    if (this.inTx) await this.a.rollback().catch(() => {});
    this.inTx = false;
    await Promise.resolve(this.a.close()).catch(() => {});
  }
}

setInterval(() => {
  for (const [id, c] of openConns) {
    if (!c.busy && !c.inTx && Date.now() - c.lastUsed > IDLE_MS) { openConns.delete(id); c.close(); log('sql: closed idle', id); }
  }
}, 60000).unref();

const opening = new Map(); // id -> promise: two opens at once give the same connection
function openConn(spec, b) {
  if (openConns.has(spec.id)) return Promise.resolve(openConns.get(spec.id));
  if (opening.has(spec.id)) return opening.get(spec.id);
  const p = openConn1(spec, b).finally(() => opening.delete(spec.id));
  opening.set(spec.id, p);
  return p;
}
async function openConn1(spec, b) {
  if (openConns.size + opening.size >= MAX_OPEN) throw new HttpError(409, `동시에 열 수 있는 접속은 ${MAX_OPEN}개입니다. 다른 접속을 닫으세요.`);
  const pw = typeof b.password === 'string' ? b.password : (secrets.get(spec.id) ?? null);
  if (pw == null && spec.kind !== 'sqlite' && !b.noPassword) throw new HttpError(401, '비밀번호를 입력하세요', { needPassword: true });
  if (typeof b.password === 'string' && b.password.length > 1000) throw new HttpError(400, '비밀번호가 너무 깁니다');
  const c = new Conn(spec);
  try {
    c.info = await c.a.open(pw);
  } catch (e) {
    await Promise.resolve(c.a.close()).catch(() => {});
    if (e instanceof HttpError) throw e;
    const m = /NJS-138/.test(String(e.message)) ? dbError(e).message : String(e.message || e);
    throw new HttpError(502, '접속하지 못했습니다: ' + m.slice(0, 500), { code: e.code ? String(e.code) : (e.errorNum ? 'ORA-' + String(e.errorNum).padStart(5, '0') : undefined) });
  }
  if (openConns.size >= MAX_OPEN) { c.close(); throw new HttpError(409, '동시에 열 수 있는 접속 수를 넘었습니다'); }
  openConns.set(spec.id, c); dropNotes.delete(spec.id);
  // "Save" ticked: the password that just worked is kept.
  if (spec.savePassword && typeof b.password === 'string' && secrets.get(spec.id) !== b.password) { secrets.set(spec.id, b.password); saveStore(); }
  log('sql: opened', spec.id, spec.kind, c.info.product, c.info.version);
  return c;
}

function getSpec(id) {
  loadStore();
  const s = conns.get(id);
  if (!s) throw new HttpError(404, '그런 접속이 없습니다');
  return s;
}
const dropNotes = new Map(); // id -> why the bridge closed it (said once)
function getOpen(id) {
  const c = openConns.get(id);
  if (!c) { const note = dropNotes.get(id); dropNotes.delete(id); throw new HttpError(409, note || '접속이 열려 있지 않습니다', { closed: true, ...(note ? { note } : {}) }); }
  return c;
}

function status() {
  loadStore();
  try { fs.mkdirSync(JDBC_DIR, { recursive: true, mode: 0o755 }); } catch { /* shown as empty */ }
  return {
    connections: [...conns.values()].map(publicSpec),
    drivers: Object.fromEntries(Object.entries(PINS).map(([k, v]) => [k, { version: v.version, bytes: v.bytes, installed: driverInstalled(k) }])),
    sqlite: { available: sqliteAvailable(), node: process.version },
    jdbc: { dir: JDBC_DIR, jars: jdbcJars(), jdks: listJdks(require('./lsp').findJava21()).map((j) => ({ java: j.java, version: j.version, release: j.release })), built: fs.existsSync(HELPER_DIR) },
    limits: { rows: ROWS_DEFAULT, rowsMax: ROWS_MAX, queryMs: QUERY_MS, txMs: TX_MS },
  };
}

// method, ['api','sql',...], body
async function handle(method, parts, b) {
  loadStore();
  const [, , a, op] = parts;
  if (method === 'GET' && !a) return status();
  if (a === 'drivers' && op === 'install' && method === 'POST') return installDriver(String(b.name || ''));
  if (a === 'connections') {
    if (method === 'POST' && !op) {
      const old = b.id ? getSpec(String(b.id)) : null;
      if (old && openConns.has(old.id)) throw new HttpError(409, '열려 있는 접속은 닫은 뒤 고치세요');
      const spec = await cleanSpec(b, old);
      conns.set(spec.id, spec);
      const target = (x) => JSON.stringify([x.kind, x.host, x.port, x.database, x.sid, x.via, x.url, x.user, x.file]);
      if (!spec.savePassword || (old && target(old) !== target(spec))) secrets.delete(spec.id);
      if (spec.savePassword && typeof b.password === 'string' && b.password) secrets.set(spec.id, b.password.slice(0, 1000));
      saveStore();
      return publicSpec(spec);
    }
    if (method === 'DELETE' && op) {
      const s = getSpec(op);
      if (opening.has(s.id)) await opening.get(s.id).catch(() => {});
      const c = openConns.get(s.id); if (c) { openConns.delete(s.id); await c.close(); }
      conns.delete(s.id); secrets.delete(s.id); saveStore();
      return { deleted: true };
    }
    if (method === 'POST' && parts[4] === 'forget') { const s = getSpec(op); secrets.delete(s.id); saveStore(); return publicSpec(s); }
  }
  if (!a || !/^[0-9a-f]{12}$/.test(a)) throw new HttpError(404, 'not found');
  const spec = getSpec(a);
  if (method === 'POST' && op === 'open') { const c = await openConn(spec, b); return { ...publicSpec(spec), open: c.summary() }; }
  if (method === 'POST' && op === 'close') {
    if (opening.has(a)) await opening.get(a).catch(() => {});
    const c = openConns.get(a); if (c) { openConns.delete(a); await c.close(); log('sql: closed', a); }
    return publicSpec(spec);
  }
  const c = getOpen(a);
  if (method === 'POST' && op === 'query') return c.query(b);
  if (method === 'POST' && op === 'explain') return c.explain(b);
  if (method === 'POST' && op === 'confirm') return c.confirm(b);
  if (method === 'POST' && (op === 'commit' || op === 'rollback')) return c.end(op);
  if (method === 'POST' && op === 'cancel') return c.cancel();
  if (method === 'GET' && op === 'state') { const s = c.summary(); c.note = null; return s; }
  if (method === 'GET' && op === 'schema') {
    return c.lock(async () => {
      try {
        if (b.table) {
          const t = String(b.table); const sch = b.schema ? String(b.schema) : null;
          const columns = await c.a.columns(t, sch);
          let indexes = null;
          if (c.a.indexes && !(c.inTx && c.a.indexesRisky)) {
            const sp = c.inTx && c.a.savepoint;
            try {
              if (sp) await c.a.savepoint();
              indexes = await c.a.indexes(t, sch);
              if (sp) await c.a.releaseSavepoint().catch(() => {});
            } catch { if (sp) await c.a.undoSavepoint().catch(() => {}); indexes = null; }
          }
          return { table: t, columns, indexes };
        }
        return { tables: await c.a.tables() };
      } catch (e) { throw dbError(e, c); }
    });
  }
  throw new HttpError(404, 'not found');
}

async function closeAll() {
  await Promise.all([...openConns.values()].map((c) => c.close()));
  openConns.clear();
}

module.exports.handle = handle;
module.exports.closeAll = closeAll;
module.exports.classify = classify;
module.exports.scanSql = scanSql;
module.exports.SQL_DIR = SQL_DIR;
module.exports.JDBC_DIR = JDBC_DIR;
