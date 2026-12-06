// pocket-bridge: The health check (상태 점검) shown in the app.
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const {
  BRIDGE_IS_ROOT, CLAUDE_USER, CONFIG, ROOTS
} = require('./core');
const Account = require('./account');
const Lsp = require('./lsp');
const Debug = require('./debug');
const Models = require('./models');
const Server = require('../server');
const Update = require('./update');

// ---------------------------------------------------------------- doctor (상태 점검)
// One look at everything that tends to break on site: network, clock, Claude login,
// plan limits, disk, memory, sessions, version. Each check: ok | warn | fail | info,
// plus an optional fix the app offers as a button.

const STARTED_AT = Date.now();

function timed(p, ms, what) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(what + ' timed out')), ms); })]).finally(() => clearTimeout(t));
}

async function netCheck() {
  const t0 = Date.now();
  try {
    const r = await fetch('https://api.anthropic.com/', { method: 'HEAD', signal: AbortSignal.timeout(10000) });
    return { ok: true, ms: Date.now() - t0, date: r.headers.get('date') };
  } catch (e) {
    return { ok: false, code: (e.cause && e.cause.code) || e.name, message: (e.cause && e.cause.message) || e.message };
  }
}

function onPath(cmd) {
  for (const d of (process.env.PATH || '').split(':')) {
    if (!d) continue;
    try { fs.accessSync(path.join(d, cmd), fs.constants.X_OK); return true; } catch { /* next */ }
  }
  return false;
}

function memAvailable() {
  try {
    const m = /MemAvailable:\s+(\d+)\s*kB/.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
    return m ? Number(m[1]) * 1024 : null;
  } catch { return null; }
}

const fmtBytes = (n) => (n >= 1073741824 ? (n / 1073741824).toFixed(1) + ' GB' : Math.round(n / 1048576) + ' MB');
function fmtDuration(ms) {
  const m = Math.floor(ms / 60000);
  return m < 60 ? `${m}분` : m < 1440 ? `${Math.floor(m / 60)}시간 ${m % 60}분` : `${Math.floor(m / 1440)}일 ${Math.floor((m % 1440) / 60)}시간`;
}

async function doctor() {
  const checks = [];
  const add = (id, label, status, detail, fix) => checks.push({ id, label, status, detail: detail || '', fix: fix || null });
  const [net, auth, upd, usage] = await Promise.allSettled([
    netCheck(),
    timed(Account.authStatus(true), 35000, 'claude auth status'),
    timed(Update.updateCheck(), 15000, 'update check'),
    timed(Models.readUsage(), 15000, 'usage'),
  ]);

  add('bridge', '브리지', 'ok', `${Server.VERSION} · 켜진 지 ${fmtDuration(Date.now() - STARTED_AT)} · Node ${process.version}`);

  const n = net.value;
  if (n && n.ok) add('net', '인터넷 (Claude 서버)', n.ms > 3000 ? 'warn' : 'ok', n.ms > 3000 ? `응답이 느립니다 (${n.ms} ms)` : `응답 ${n.ms} ms`);
  else {
    const c = String((n && n.code) || '');
    const why = /ENOTFOUND|EAI_AGAIN/.test(c) ? '주소를 찾지 못했습니다. 와이파이·모바일 데이터·VPN을 확인하세요.'
      : /ETIMEDOUT|Timeout|ABORT/i.test(c) ? '응답이 없습니다. 망이 막혀 있거나 매우 느립니다.'
        : /CERT|SSL|TLS/i.test(c) ? '보안 연결에 실패했습니다. 휴대폰 시계나 회사 프록시를 확인하세요.'
          : '연결하지 못했습니다.';
    add('net', '인터넷 (Claude 서버)', 'fail', `${why} (${c || (n && n.message) || 'error'})`);
  }

  if (n && n.ok && n.date) {
    const skew = Math.round((Date.now() - Date.parse(n.date)) / 1000);
    if (Number.isFinite(skew) && Math.abs(skew) > 300) add('clock', '휴대폰 시계', 'warn', `서버보다 ${Math.round(Math.abs(skew) / 60)}분 ${skew > 0 ? '빠릅니다' : '느립니다'}. 로그인과 연결이 실패할 수 있습니다. 설정 > 날짜 및 시간에서 자동 설정을 켜세요.`);
    else add('clock', '휴대폰 시계', 'ok', '서버 시간과 맞습니다');
  }

  if (Server.CLAUDE_VERSION) add('cli', 'Claude Code', 'ok', Server.CLAUDE_VERSION);
  else add('cli', 'Claude Code', 'fail', 'claude 명령을 실행하지 못했습니다. 설치 명령을 다시 실행하세요.');
  if (CLAUDE_USER) add('runas', 'Claude 실행 계정', 'ok', `새 세션 기본: ${CONFIG.runAs === 'root' ? 'root' : '일반 사용자 ' + CLAUDE_USER.name + ' (uid ' + CLAUDE_USER.uid + ')'} · 권한 모드 시트에서 세션마다 고를 수 있습니다`);
  else if (BRIDGE_IS_ROOT) add('runas', 'Claude 실행 계정', 'warn', 'root로 실행됩니다 (uid 1000 계정이 없거나 proot가 아님). 모든 권한 허용 모드는 쓸 수 없습니다.');

  const a = auth.value;
  if (a && a.loggedIn === true) add('auth', 'Claude 로그인', 'ok', [a.subscriptionType ? a.subscriptionType + ' 플랜' : null, a.authMethod].filter(Boolean).join(' · ') || '로그인됨');
  else if (a && a.loggedIn === false) add('auth', 'Claude 로그인', 'fail', '로그인되어 있지 않습니다.', 'login');
  else add('auth', 'Claude 로그인', 'warn', '확인하지 못했습니다: ' + ((a && a.error) || (auth.reason && auth.reason.message) || ''), 'login');

  const u = usage.value && usage.value.data;
  if (u && Array.isArray(u.limits) && u.limits.length) {
    const top = u.limits.reduce((x, y) => ((y.percent || 0) > (x.percent || 0) ? y : x));
    const pct = Math.round(top.percent || 0);
    const when = top.resetsAt ? ` · ${new Date(top.resetsAt).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })} 초기화` : '';
    const name = top.group === 'weekly' ? '주간' : top.group === 'session' ? '5시간' : String(top.kind || '').replace(/_/g, ' ');
    add('usage', '사용 한도', pct >= 100 ? 'fail' : pct >= 80 ? 'warn' : 'ok', `${name} 한도 ${pct}% 사용${when}${usage.value.stale ? ' (지난번 확인 값)' : ''}`, pct >= 80 ? 'usage' : null);
  } else add('usage', '사용 한도', 'info', '실행 중인 대화가 있어야 확인할 수 있습니다');

  try {
    const st = await fsp.statfs(os.homedir());
    const free = st.bavail * st.bsize; const total = st.blocks * st.bsize;
    add('disk', '저장 공간', free < 512 * 1048576 ? 'fail' : free < 2 * 1073741824 ? 'warn' : 'ok',
      `${fmtBytes(free)} 남음 (전체 ${fmtBytes(total)})${free < 2 * 1073741824 ? '. 빌드·설치가 실패할 수 있습니다. 큰 파일이나 ~/.m2, ~/.npm 캐시를 정리하세요.' : ''}`);
  } catch (e) { add('disk', '저장 공간', 'info', '확인하지 못했습니다: ' + e.message); }

  const mem = memAvailable();
  const lspN = Lsp.lspServers.size;
  if (mem != null) {
    const low = mem < 400 * 1048576;
    add('memory', '메모리', low ? 'warn' : 'ok',
      `${fmtBytes(mem)} 여유${lspN ? ` · 언어 서버 ${lspN}개 실행 중` : ''}${low ? '. 부족하면 Android가 Termux를 종료할 수 있습니다.' : ''}`,
      low && lspN ? 'lsp-stop' : null);
  }

  const live = [...Server.sessions.values()].filter((x) => x.status !== 'exited');
  const stuck = live.filter((x) => x.status === 'busy' && !x.pending.size && Date.now() - x.lastActivity > 20 * 60 * 1000);
  const waiting = live.filter((x) => x.pending.size);
  add('sessions', '대화', stuck.length ? 'warn' : 'ok',
    `실행 중 ${live.length}개 / 최대 ${CONFIG.maxLiveSessions}개` + (waiting.length ? ` · 승인 대기 ${waiting.length}개` : '')
    + (stuck.length ? ` · 20분 넘게 출력이 없는 대화 ${stuck.length}개 (중지 후 다시 요청해 보세요)` : ''), stuck.length || waiting.length ? 'sessions' : null);

  const up = upd.value;
  if (up && up.bridge) add('update', '업데이트', up.bridge.newer ? 'warn' : 'ok', up.bridge.newer ? `새 브리지 ${up.bridge.latest}가 있습니다` : `브리지 ${up.bridge.current} 최신`, up.bridge.newer ? 'update' : null);
  else add('update', '업데이트', 'info', '확인하지 못했습니다' + (upd.reason ? ': ' + upd.reason.message : ''));

  try { await fsp.mkdir(CONFIG.inbox, { recursive: true }); await fsp.access(CONFIG.inbox, fs.constants.W_OK); add('inbox', '받은 파일 폴더', 'ok', CONFIG.inbox); }
  catch (e) { add('inbox', '받은 파일 폴더', 'warn', `${CONFIG.inbox}: ${e.code || e.message}`); }

  const sd = ROOTS.includes('/sdcard') || ROOTS.some((r) => r.startsWith('/storage/'));
  add('sdcard', '휴대폰 저장소 (/sdcard)', sd ? 'ok' : 'info', sd ? '파일 탭에서 열 수 있습니다' : '연결되어 있지 않습니다 (파일 탭에서 사진·다운로드 폴더를 볼 수 없음)');

  const tools = ['git', 'svn', 'java', 'mvn', 'python3', 'ssh'];
  const have = tools.filter(onPath);
  add('tools', '개발 도구', 'info', `있음: ${have.join(', ') || '없음'}${have.length < tools.length ? ` · 없음: ${tools.filter((t) => !have.includes(t)).join(', ')}` : ''}`, 'tools');

  if (have.includes('python3')) {
    const d = await timed(Debug.checkPython(), 25000, 'debugpy').catch((e) => ({ installed: false, reason: e.message }));
    add('debug', '디버거 (Python)', d.installed ? 'ok' : 'info', d.installed ? `debugpy ${d.debugpy} · Python ${d.python}` : `없음 (${d.reason}). .py 파일 편집기 ⋯ > 디버그 실행에서 받을 수 있습니다`);
  }
  {
    const d = await timed(Debug.checkNode(), 25000, 'node').catch((e) => ({ installed: false, reason: e.message }));
    if (d.node) {
      add('debug-js', '디버거 (JavaScript/TypeScript)', d.installed && !d.warn ? 'ok' : d.warn ? 'warn' : 'info',
        d.installed ? `js-debug ${d.jsDebug} · node ${d.node}${d.warn ? ` · ${d.warn}` : ''}` : `없음 (${d.reason}). .js/.ts 파일 편집기 ⋯ > 디버그 실행에서 받을 수 있습니다${d.warn ? ` · ${d.warn}` : ''}`);
    }
  }
  {
    const d = await Debug.checkJava().catch((e) => ({ installed: false, javals: false, reason: e.message }));
    if (d.javals) {
      const jdks = (d.jdks || []).map((j) => j.version).join(', ');
      add('debug-java', '디버거 (Java)', d.installed ? 'ok' : 'info',
        d.installed ? `java-debug ${d.plugin} · JDK ${jdks || '없음'}` : `없음 (${d.reason}). .java 파일 편집기 ⋯ > 디버그 실행에서 받을 수 있습니다`);
    }
  }

  return { at: Date.now(), checks };
}

module.exports.doctor = doctor;
