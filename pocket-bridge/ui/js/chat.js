// Pocket Code web UI: The conversation: events from Claude, tool cards, approvals, sending, attachments.
// One of several classic scripts (ui/js/, order in index.html) sharing one global scope.
'use strict';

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
  if (groupable(block.name)) {
    const g = toolGroup();
    card.group = g; g.cards.push(card);
    $('.group-list', g).append(card);
    updateGroup(g);
  } else log().append(card);
  tick();
}

// Tool steps in a row fold into one line, as in the desktop app: "작업 중 · <what>" while
// they run, "명령 3개 · 읽기 1개" after; a tap opens the cards. File edits, subagents, the
// checklist and questions stay as cards of their own. Anything else in the log ends a group.
const groupable = (name) => !(isSubagent(name) || EDIT_TOOLS.has(name) || ['TodoWrite', 'AskUserQuestion', 'ExitPlanMode'].includes(name));
function toolGroup() {
  const last = log().lastElementChild;
  if (last && last.classList.contains('tool-group')) return last;
  const g = h('div', { class: 'tool-group' },
    h('div', { class: 'group-head', onclick: () => g.classList.toggle('open') },
      h('span', { class: 'group-mark' }), h('span', { class: 'group-text' }), h('span', { class: 'group-state' })),
    h('div', { class: 'group-list' }));
  g.cards = [];
  log().append(g);
  return g;
}
function updateGroup(g) {
  const cards = g.cards;
  const now = Date.now();
  const running = cards.filter((c) => c.classList.contains('running'));
  const errors = cards.filter((c) => c.classList.contains('error')).length;
  const start = Math.min(...cards.map((c) => Number(c.dataset.start) || now));
  const what = (c) => String((c.dataset.name === 'Bash' && c.toolInput && c.toolInput.description) || toolSummary(c.dataset.name, c.toolInput) || '').replace(/\s+/g, ' ');
  let text, st;
  if (running.length) {
    // A step still waiting for approval comes first; otherwise the newest running one.
    const asked = new Set([...state.permCards.values()].filter((p) => p.answer).map((p) => p.toolUseId));
    const c = running.find((x) => asked.has(x.dataset.id)) || running[running.length - 1];
    const waiting = asked.has(c.dataset.id);
    text = (waiting ? '승인 대기' : '작업 중') + ' · ' + toolLabel(c.dataset.name) + (what(c) ? ': ' + what(c) : '');
    st = fmtElapsed(now - start);
  } else {
    if (cards.length === 1) text = toolLabel(cards[0].dataset.name) + (what(cards[0]) ? ' · ' + what(cards[0]) : '');
    else {
      const counts = new Map();
      for (const c of cards) { const l = toolLabel(c.dataset.name); counts.set(l, (counts.get(l) || 0) + 1); }
      text = [...counts].map(([l, n]) => `${l} ${n}개`).join(' · ');
    }
    // A step with no end time was cut off (stopped, session ended) and never got a result.
    const cut = cards.filter((c) => !c.dataset.end).length;
    const end = Math.max(...cards.map((c) => Number(c.dataset.end) || Number(c.dataset.start) || 0));
    st = (errors ? `오류 ${errors}` : cut ? '중단됨' : '완료') + (end > start ? ' · ' + fmtElapsed(end - start) : '');
  }
  g.classList.toggle('running', running.length > 0);
  g.classList.toggle('error', errors > 0);
  $('.group-text', g).textContent = text;
  $('.group-state', g).textContent = st;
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
      state.suggestStale = true; setSuggestion(null);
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
    case 'prefs':
      if (state.info) state.info.promptSuggestions = e.promptSuggestions;
      renderSuggestion(); if (sheetKind === 'mode') renderSheet(); break;
    case 'exited':
      setSuggestion(null);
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
  // A suggestion made just before the CLI read the new message can arrive after
  // user_sent: from user_sent until that turn's result, suggestions are stale.
  if (m.type === 'prompt_suggestion') { if (!state.suggestStale) setSuggestion(m.suggestion); return; }
  if (m.type === 'assistant') setSuggestion(null); // a turn is running again
  if (m.type === 'result') state.suggestStale = false;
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
  state.lastSeq = 0; state.reconnectNoted = false; state.title = null; state.suggestStale = false; setSuggestion(null);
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
  state.cur = null; state.title = null; state.sessionCwd = null; state.suggestStale = false; setSuggestion(null);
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
  es.onopen = () => {
    const back = state.reconnectNoted || state.restoreNoted || state.streamDropped; // after a break: maybe a new bridge
    state.downSince = 0; state.restoreNoted = false; state.streamDropped = false;
    if (state.reconnectNoted) { sys('다시 연결됨'); state.reconnectNoted = false; }
    if (back) checkBridgeVersion();
  };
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
    state.verifiedAt = 0; state.streamDropped = true;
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

// ------------------------------------------------------------------ next-request suggestion
// After a reply the CLI may guess the next request (bridge setting 다음 요청 제안).
// It shows greyed in the empty box while Claude is idle; ↵ or Tab puts it in the box
// to edit or send. Nothing is sent by itself.

const INPUT_HINT = 'Claude에게 요청…';
// Voice input is listening (start.js's voice state is not loaded yet when this file runs).
const listening = () => $('#btn-mic').classList.contains('on');
function setSuggestion(text) {
  state.suggestion = typeof text === 'string' && text.trim() ? text.trim().slice(0, 500) : null;
  renderSuggestion();
}
function shownSuggestion() {
  const i = $('#input');
  if (!state.suggestion || state.status !== 'idle' || listening() || i.value) return null;
  return state.info && state.info.promptSuggestions === false ? null : state.suggestion;
}
function renderSuggestion() {
  const i = $('#input');
  if (listening()) return; // voiceUi owns the placeholder while listening
  const s = shownSuggestion();
  i.placeholder = s || INPUT_HINT;
  i.classList.toggle('suggesting', Boolean(s));
  $('#btn-suggest').classList.toggle('hidden', !s);
}
function useSuggestion() {
  const s = shownSuggestion();
  if (!s) return false;
  const i = $('#input');
  i.value = s; autosize(); renderSuggestion(); i.focus();
  i.setSelectionRange(s.length, s.length);
  return true;
}

// Also refreshes the suggestion: every place that sets the box's text calls this.
function autosize() { const i = $('#input'); i.style.height = 'auto'; i.style.height = Math.min(i.scrollHeight, window.innerHeight * 0.4) + 'px'; renderSuggestion(); }
function insertText(t) { const i = $('#input'); i.value = (i.value ? i.value.replace(/\s*$/, ' ') : '') + t; autosize(); closeOverlays(); i.focus(); }
