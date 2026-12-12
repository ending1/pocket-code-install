#!/usr/bin/env node
// pocket-bridge: localhost bridge between an Android app and the Claude Code CLI
// running inside Termux / proot Ubuntu.
//
// - Keeps one long-lived `claude -p` process per chat session (bidirectional
//   stream-json), so only the first message pays the start-up cost.
// - Streams every CLI event to the app over Server-Sent Events.
// - Routes permission prompts (control_request can_use_tool) to the app and
//   writes the app's allow/deny answer back to the CLI.
// - Exposes a small file API limited to configured root folders.
//
// No external dependencies: Node >= 18 built-ins only.
'use strict';

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const readline = require('readline');

const {
  BRIDGE_IS_ROOT, CLAUDE_USER, asUser: runAsUser, CONFIG, CONTROL_TIMEOUT_MS, EFFORTS, HttpError, MODEL_RE,
  PERMISSION_MODES, ROOTS, TICKET_TTL_MS, TOKEN_FILE, USER_NOTE, authorized, checkImages,
  cleanName, convNames, initRoots, issueTicket, log, normMode, readJson, safePath, saveNames,
  sendJson, serverProof, useTicket
} = require('./lib/core');
const Account = require('./lib/account');
const Changes = require('./lib/changes');
const Doctor = require('./lib/doctor');
const Files = require('./lib/files');
const History = require('./lib/history');
const Lsp = require('./lib/lsp');
const Models = require('./lib/models');
const Terminals = require('./lib/terminals');
const Debug = require('./lib/debug');
const Sql = require('./lib/sql');
const Ext = require('./lib/ext');
const DocText = require('./lib/doctext');
const Update = require('./lib/update');

const VERSION = '0.27.3';
// The updater runs a downloaded server with --self-check: load everything, start nothing.
const SELF_CHECK = process.argv[2] === '--self-check';

// ---------------------------------------------------------------- bridge-wide preferences

// Kept on disk, so a restart or a restored session keeps the choice.
// promptSuggestions: after each reply the CLI guesses the next request (one short extra
// model call), which the app shows greyed in the empty input box.
const PREFS_FILE = path.join(CONFIG.stateDir, 'prefs.json');
const PREFS = { promptSuggestions: true };
try {
  const p = JSON.parse(fs.readFileSync(PREFS_FILE, 'utf8'));
  if (p && typeof p.promptSuggestions === 'boolean') PREFS.promptSuggestions = p.promptSuggestions;
} catch { /* no file yet: defaults */ }

function setPrefs(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new HttpError(400, 'body must be an object');
  if (b.promptSuggestions == null) throw new HttpError(400, 'nothing to change');
  if (typeof b.promptSuggestions !== 'boolean') throw new HttpError(400, 'promptSuggestions must be true or false');
  const old = PREFS.promptSuggestions;
  PREFS.promptSuggestions = b.promptSuggestions;
  try {
    const tmp = PREFS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(PREFS), { mode: 0o600 });
    fs.renameSync(tmp, PREFS_FILE);
  } catch (e) {
    PREFS.promptSuggestions = old;
    throw new HttpError(500, 'could not save prefs.json: ' + e.message);
  }
  for (const s of sessions.values()) {
    s.applySuggestionPause();
    // Other phones/browsers showing a session see the change at once.
    if (s.status !== 'exited') s.push({ kind: 'prefs', promptSuggestions: PREFS.promptSuggestions });
  }
  return { ...PREFS };
}

// ---------------------------------------------------------------- sessions

const sessions = new Map(); // id -> Session

class Session {
  constructor({ cwd, resume, model, effort, permissionMode, previous, runAs }) {
    this.id = resume || crypto.randomUUID();
    // 'user' or 'root' (only means something on the phone, where the bridge is root).
    this.runAs = CLAUDE_USER ? (runAs === 'root' || runAs === 'user' ? runAs : CONFIG.runAs) : (BRIDGE_IS_ROOT ? 'root' : 'user');
    this.cwd = cwd;
    this.resumed = Boolean(resume);
    this.model = model || null; // what was asked for (an alias such as "opus" or a full name)
    this.effort = effort || null;
    this.applied = {}; // what the CLI says it runs with: { model, effort } (from get_settings)
    this.title = null; // first user message, shown in the session list
    this.permissionMode = permissionMode || CONFIG.permissionMode;
    // Claude refuses to skip all permission checks as root.
    if (this.runsAsRoot() && this.permissionMode === 'bypassPermissions') this.rootBypass = true;
    this.status = 'starting'; // starting | idle | busy | exited
    this.createdAt = Date.now();
    this.lastActivity = Date.now();
    this.events = [];
    this.eventBytes = 0;
    // A resumed session continues the event numbering of the exited one it
    // replaces and keeps its SSE clients, so their Last-Event-ID stays valid.
    this.seq = previous ? previous.seq : 0;
    this.clients = previous ? previous.clients : new Set();
    this.pending = new Map(); // request_id -> permission request
    this.ownRequests = new Map(); // request_id -> callback
    this.reqCounter = 0;
    this.info = {}; // from system/init
    this.exitCode = null;
    this.prompts = []; // { id, text, ts }: messages sent here; files can go back to before each
    // Finished turns and how the last one ended (app notifications); a resume continues them.
    this.turns = previous ? previous.turns : 0;
    this.lastResult = previous ? previous.lastResult : null;
    this.rewinding = false; // files are being put back: no new message meanwhile
    this.changesSince = null; // the message the last change list counts from
    this.busySince = null;
    this.lastChanges = null; // Set of paths from the last change list (what the file routes accept)
    // Told to Claude with the next message after files were put back (kept across a resume).
    this.rewindNote = previous ? previous.rewindNote : null;
  }

  // After files were put back from the app, Claude's picture of them is out of date.
  noteRewind(what) {
    this.rewindNote = (this.rewindNote ? this.rewindNote + '; ' : '') + what;
  }

  start() {
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--permission-mode', this.permissionMode,
      '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio'];
    if (this.resumed) args.push('--resume', this.id); else args.push('--session-id', this.id);
    if (this.model) args.push('--model', this.model);
    if (this.effort) args.push('--effort', this.effort);
    const asUser = Boolean(CLAUDE_USER) && this.runAs === 'user';
    // Not root: "skip all permission checks" can be chosen later in the session too.
    if (asUser || !BRIDGE_IS_ROOT) args.push('--allow-dangerously-skip-permissions');
    if (asUser) args.push('--append-system-prompt', USER_NOTE);

    // File checkpoints: lets the app list Claude's changes and put files back (rewind_files).
    const env = { ...process.env, DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: 'true' };
    const opts0 = { cwd: this.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] };
    const opts = asUser ? runAsUser(opts0) : opts0;
    this.proc = spawn(CONFIG.claudeBin, args, opts);
    this.proc.on('error', (e) => this.push({ kind: 'bridge_error', message: 'spawn failed: ' + e.message }));
    readline.createInterface({ input: this.proc.stdout }).on('line', (l) => this.onLine(l));
    this.proc.stderr.on('data', (d) => this.push({ kind: 'stderr', text: d.toString('utf8').slice(0, 4000) }));
    this.proc.on('exit', (code, signal) => {
      this.status = 'exited';
      this.exitCode = code;
      // Android killing all of Termux kills the CLI a moment before the bridge: keep such a
      // session in live.json for a few seconds, so it is restored if the bridge dies too.
      if (signal && !this.closing && !shuttingDown) { this.killedAt = Date.now(); setTimeout(saveLive, LIVE_KEEP_KILLED_MS + 100).unref(); }
      saveLive();
      for (const [rid] of this.pending) this.push({ kind: 'permission_resolved', requestId: rid, behavior: 'dropped' });
      this.pending.clear();
      // Our own control requests will never be answered now.
      const own = [...this.ownRequests.values()];
      this.ownRequests.clear();
      for (const cb of own) { try { cb({ subtype: 'error', error: 'session exited' }); } catch { /* ignore */ } }
      // When the bridge itself stops, say whether the session comes back on its own.
      const restarting = shuttingDown && CONFIG.restore && !this.closing && !this.fresh();
      this.push(restarting ? { kind: 'exited', code, signal, restarting: true } : { kind: 'exited', code, signal });
      log('session', this.id, 'exited', code, signal);
    });
    this.proc.stdin.on('error', () => { /* process gone; exit handler reports it */ });

    // The CLI reads this option once per process: a session started with suggestions off
    // makes none at all (no extra model calls). Turned on later, a running session gets
    // them from its next start (resume, restore). Checked with CLI 2.1.334, 2026-12-08.
    this.suggestOn = PREFS.promptSuggestions;
    this.control({ subtype: 'initialize', promptSuggestions: this.suggestOn }, (resp) => {
      if (this.status === 'exited') return;
      if (this.status === 'starting') this.status = 'idle';
      this.initialized = true;
      this.suggestPaused = false;
      this.applySuggestionPause();
      saveLive();
      const r = resp.response || {};
      if (Array.isArray(r.models)) Models.saveModels(r.models);
      if (r.current_permission_mode) this.permissionMode = normMode(r.current_permission_mode);
      this.push({ kind: 'ready', ok: resp.subtype === 'success' });
      this.refreshSettings().catch(() => { /* the app then shows the asked-for model only */ });
    });
  }

  alive() { return this.status !== 'exited' && this.proc && !this.proc.stdin.destroyed; }

  // Turned off while this session runs with suggestions: ask the CLI to pause them.
  // Best effort: CLI 2.1.334 answers success but keeps making them unless a server-side
  // flag is on, so the bridge also drops them (onLine) and the app hides them.
  applySuggestionPause() {
    const want = !PREFS.promptSuggestions;
    // suggestPaused: false at start (a new CLI runs unpaused), null when unknown.
    if (!this.suggestOn || !this.initialized || !this.alive() || this.suggestPaused === want) return;
    this.suggestPaused = want;
    try {
      this.control({ subtype: 'set_prompt_suggestions_paused', paused: want }, (resp) => {
        if (resp.subtype === 'success' || resp.error === 'session exited') return;
        this.suggestPaused = null; // refused: the CLI's state is unknown, so the next change is sent
        log('session', this.id, 'set_prompt_suggestions_paused failed:', resp.error);
      });
    } catch { this.suggestPaused = null; }
  }

  // Nothing said in it yet (a new session): there is no transcript to resume.
  fresh() { return !this.resumed && this.prompts.length === 0; }

  write(obj) {
    if (!this.alive()) throw new HttpError(409, 'session has exited');
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
  }

  // For writes made from inside the stdout handler: never throw there, an
  // uncaught throw in an event handler would kill the whole bridge.
  tryWrite(obj) {
    if (!this.alive()) return false;
    try { this.proc.stdin.write(JSON.stringify(obj) + '\n'); return true; } catch { return false; }
  }

  control(request, cb) {
    const rid = 'bridge-' + (++this.reqCounter);
    if (cb) this.ownRequests.set(rid, cb);
    try { this.write({ type: 'control_request', request_id: rid, request }); } catch (e) { this.ownRequests.delete(rid); throw e; }
    return rid;
  }

  // Control request that resolves with the CLI's answer, or fails with an HttpError.
  controlP(request, ms = CONTROL_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      let rid = null;
      const t = setTimeout(() => { this.ownRequests.delete(rid); reject(new HttpError(504, 'Claude did not answer ' + request.subtype)); }, ms);
      try {
        rid = this.control(request, (resp) => {
          clearTimeout(t);
          if (resp.subtype === 'success') resolve(resp.response || {});
          else reject(new HttpError(resp.error === 'session exited' ? 409 : 400, resp.error || request.subtype + ' failed'));
        });
      } catch (e) { clearTimeout(t); reject(e); }
    });
  }

  async refreshSettings() {
    const r = await this.controlP({ subtype: 'get_settings' });
    const a = r.applied || {};
    this.applied = { model: a.model || null, effort: a.effort || null };
    this.pushSettings();
  }

  pushSettings() {
    this.push({ kind: 'settings', model: this.model, resolvedModel: this.applied.model || this.info.model || null,
      effort: this.applied.effort || null, permissionMode: this.permissionMode });
  }

  // Change model / effort / permission mode of the running CLI (the next turn uses them).
  async applySettings(b) {
    if (!b || typeof b !== 'object') throw new HttpError(400, 'JSON object required');
    try {
      await this.applySettingsInner(b);
    } finally {
      // Report what the CLI really runs with, also when a step failed part way.
      this.lastActivity = Date.now();
      await this.refreshSettings().catch(() => {});
    }
    return this.summary();
  }

  // The CLI runs as root: as root on a PC/WSL bridge, or a phone session that asked for root.
  runsAsRoot() { return CLAUDE_USER ? this.runAs === 'root' : BRIDGE_IS_ROOT; }

  async applySettingsInner(b) {
    if (b.permissionMode != null) {
      if (!PERMISSION_MODES.has(b.permissionMode)) throw new HttpError(400, 'bad permissionMode');
      if (b.permissionMode === 'bypassPermissions' && this.runsAsRoot()) throw new HttpError(400, 'skipping all permission checks needs the normal user, not root');
      const r = await this.controlP({ subtype: 'set_permission_mode', mode: b.permissionMode });
      this.permissionMode = normMode(r.mode || b.permissionMode);
    }
    if (b.model != null) {
      if (!MODEL_RE.test(b.model)) throw new HttpError(400, 'bad model');
      await this.controlP({ subtype: 'set_model', model: b.model });
      this.model = b.model;
    }
    if (b.effort != null) {
      if (!EFFORTS.has(b.effort)) throw new HttpError(400, 'bad effort');
      await this.controlP({ subtype: 'apply_flag_settings', settings: { effortLevel: b.effort } });
      this.effort = b.effort;
    }
  }

  // Reconnect, or turn on/off, one MCP server. The CLI keeps on/off per working folder
  // (~/.claude.json), so later sessions there see it too. Answers the new list, or
  // servers:null when the action worked but reading the list again did not.
  async mcpAction(b) {
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw new HttpError(400, 'body must be an object');
    if (!Models.MCP_ACTIONS.has(b.action)) throw new HttpError(400, 'action must be reconnect, enable or disable');
    if (typeof b.name !== 'string' || !b.name || b.name.length > 200) throw new HttpError(400, 'name required');
    if (!this.alive()) throw new HttpError(409, 'session is not running');
    if (b.action === 'reconnect') await this.controlP({ subtype: 'mcp_reconnect', serverName: b.name }, Models.MCP_RECONNECT_TIMEOUT_MS);
    else await this.controlP({ subtype: 'mcp_toggle', serverName: b.name, enabled: b.action === 'enable' });
    try { return await Models.mcpStatusOf(this); } catch { return { at: Date.now(), sessionId: this.id, servers: null, stale: false }; }
  }

  push(ev) {
    const e = { seq: ++this.seq, ts: Date.now(), ...ev };
    const frame = `id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`;
    this.events.push({ seq: e.seq, frame });
    this.eventBytes += frame.length;
    while (this.events.length > 1 && (this.events.length > CONFIG.maxEvents || this.eventBytes > CONFIG.maxEventBytes)) {
      this.eventBytes -= this.events.shift().frame.length;
    }
    for (const c of this.clients) {
      // A stalled client would buffer without limit; drop it, it can reconnect with ?since=.
      if (c.writableLength > CONFIG.maxClientBacklog) { this.clients.delete(c); c.destroy(); continue; }
      c.write(frame);
    }
  }

  onLine(line) {
    this.lastActivity = Date.now();
    let m;
    try { m = JSON.parse(line); } catch { this.push({ kind: 'raw', text: line.slice(0, 4000) }); return; }

    if (m.type === 'control_request') {
      const r = m.request || {};
      if (r.subtype === 'can_use_tool') {
        const p = {
          requestId: m.request_id, toolName: r.tool_name, input: r.input,
          suggestions: r.permission_suggestions, toolUseId: r.tool_use_id, ts: Date.now(),
        };
        this.pending.set(m.request_id, p);
        this.push({ kind: 'permission_request', ...p });
      } else {
        // Hooks, MCP-over-control etc. are not supported: answer so the CLI does not hang.
        this.tryWrite({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: 'not supported by pocket-bridge: ' + r.subtype } });
        this.push({ kind: 'bridge_warning', message: 'unsupported control request: ' + r.subtype });
      }
      return;
    }

    if (m.type === 'control_response') {
      const resp = m.response || {};
      const cb = this.ownRequests.get(resp.request_id);
      if (cb) {
        this.ownRequests.delete(resp.request_id);
        try { cb(resp); } catch (e) { this.push({ kind: 'bridge_error', message: e.message }); }
      }
      return; // initialize response is large and not useful to the app
    }

    if (m.type === 'control_cancel_request') {
      if (this.pending.delete(m.request_id)) this.push({ kind: 'permission_resolved', requestId: m.request_id, behavior: 'cancelled' });
      return;
    }

    // Turned off while one was being made, or the CLI ignored the pause: not shown.
    if (m.type === 'prompt_suggestion' && (!PREFS.promptSuggestions || typeof m.suggestion !== 'string')) {
      this.suggestionsDropped = (this.suggestionsDropped || 0) + 1; // made while off (a session started with them off makes none: tests check 0)
      return;
    }

    if (m.type === 'system' && m.subtype === 'init') {
      this.info = { claudeSessionId: m.session_id, model: m.model, cwd: m.cwd, permissionMode: m.permissionMode, tools: m.tools };
      if (Array.isArray(m.slash_commands)) saveCommands(m.slash_commands);
    }
    if (m.type === 'system' && typeof m.permissionMode === 'string' && normMode(m.permissionMode) !== this.permissionMode) {
      this.permissionMode = normMode(m.permissionMode); // changed by the CLI itself, e.g. on leaving plan mode
      this.pushSettings();
    }
    if (m.type === 'result') {
      this.status = 'idle';
      this.turns++;
      this.lastResult = { n: this.turns, ok: m.subtype === 'success' && !m.is_error, subtype: m.subtype || null,
        text: typeof m.result === 'string' ? m.result.slice(0, 400) : '', ms: m.duration_ms || null, ts: Date.now() };
      saveLive();
    }
    this.push({ kind: 'claude', data: m });
  }

  sendUser(text, images, attachId) {
    if (text == null) text = '';
    if (typeof text !== 'string') throw new HttpError(400, 'text must be a string');
    const imgs = checkImages(images);
    if (!text.trim() && !imgs.length) throw new HttpError(400, 'text required');
    if (this.rewinding) throw new HttpError(409, 'files are being put back; send again in a moment', { busy: true });
    // Images first, then the request: that is the order the API docs recommend.
    // Files were put back from the app since the last message: say so first.
    const note = this.rewindNote ? `[Pocket Code 앱 알림] 사용자가 앱에서 파일을 되돌렸습니다: ${this.rewindNote}. 이 파일들은 지금 디스크에 있는 내용이 기준이니, 필요하면 다시 읽고 진행하세요.` : null;
    const content = imgs.length || note
      ? [...imgs.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mediaType, data: i.data } })),
        ...(note ? [{ type: 'text', text: note }] : []),
        ...(text.trim() ? [{ type: 'text', text }] : [])]
      : text;
    // Our own id for the message: the CLI keeps it, and file checkpoints are taken per message.
    const id = crypto.randomUUID();
    this.write({ type: 'user', uuid: id, message: { role: 'user', content } });
    this.rewindNote = null;
    this.prompts.push({ id, text: text.trim() ? text.slice(0, 200) : `사진 ${imgs.length}장`, ts: Date.now() });
    if (this.prompts.length > 2000) this.prompts.splice(0, this.prompts.length - 2000);
    this.busySince = Date.now();
    if (!this.title) this.title = text.trim() ? text.slice(0, 120) : `사진 ${imgs.length}장`;
    this.status = 'busy';
    this.lastActivity = Date.now();
    saveLive();
    const ev = { kind: 'user_sent', text, id };
    if (imgs.length) ev.images = imgs.length;
    if (typeof attachId === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(attachId)) ev.attachId = attachId;
    this.push(ev);
  }

  answer(requestId, { behavior, message, updatedInput, always }) {
    const p = this.pending.get(requestId);
    if (!p) throw new HttpError(404, 'no pending permission request ' + requestId);
    let response;
    if (behavior === 'allow') {
      response = { behavior: 'allow', updatedInput: updatedInput || p.input };
      if (always != null) response.updatedPermissions = alwaysRules(p, always);
    }
    else if (behavior === 'deny') response = { behavior: 'deny', message: message || 'Denied by user in app' };
    else throw new HttpError(400, 'behavior must be allow or deny');
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
    this.pending.delete(requestId);
    this.lastActivity = Date.now();
    this.push(response.updatedPermissions ? { kind: 'permission_resolved', requestId, behavior, always: always.scope } : { kind: 'permission_resolved', requestId, behavior });
  }

  // Stop = stop everything: interrupt the turn, then end commands it left running
  // (the CLI does not kill a running Bash command on interrupt; checked 2026-12-02).
  interrupt() {
    this.control({ subtype: 'interrupt' });
    this.push({ kind: 'interrupt_sent' });
    setTimeout(() => {
      const n = killProcs(this);
      if (n) this.push({ kind: 'procs_killed', count: n, reason: 'interrupt' });
    }, 2000);
  }

  close() {
    if (!shuttingDown) { this.closing = true; saveLive(); }
    if (this.status === 'exited' || !this.proc) return;
    try { this.proc.stdin.end(); } catch { /* ignore */ }
    const p = this.proc;
    setTimeout(() => { if (p.exitCode === null && p.signalCode === null) p.kill('SIGTERM'); }, 3000);
  }

  summary() {
    return {
      id: this.id, cwd: this.cwd, status: this.status, resumed: this.resumed, title: convNames.get(this.id) || this.title, named: convNames.has(this.id),
      permissionMode: this.permissionMode, model: this.model, resolvedModel: this.applied.model || this.info.model || null,
      effort: this.applied.effort || this.effort, runAs: this.runAs,
      createdAt: this.createdAt, lastActivity: this.lastActivity, lastSeq: this.seq,
      pendingPermissions: [...this.pending.values()], exitCode: this.exitCode, clients: this.clients.size,
      suggestionsDropped: this.suggestionsDropped || 0,
    };
  }
}

// "Allow from now on" on an approval: one of the CLI's own suggestions for that request,
// kept for this session only, or for the folder (the CLI writes .claude/settings.local.json).
// Only what the CLI suggested is accepted; the page picks it by its index.
const ALWAYS_TYPES = new Set(['addRules', 'setMode', 'addDirectories']);
function alwaysRules(p, always) {
  if (!always || typeof always !== 'object') throw new HttpError(400, 'always must be an object');
  const scope = always.scope;
  if (scope !== 'session' && scope !== 'folder') throw new HttpError(400, 'always.scope must be session or folder');
  const list = Array.isArray(p.suggestions) ? p.suggestions : [];
  const s = list[always.index];
  if (!Number.isInteger(always.index) || !s || !ALWAYS_TYPES.has(s.type)) throw new HttpError(400, 'no such suggestion');
  // A mode or an extra folder only ever lasts for the session; rules may be kept for the folder.
  if (scope === 'folder' && s.type !== 'addRules') throw new HttpError(400, 'only rules can be kept for the folder');
  return [{ ...s, destination: scope === 'folder' ? 'localSettings' : 'session' }];
}

// ---------------------------------------------------------------- child processes

// Processes started by a session's claude process (Bash commands, background
// tasks). Read from /proc so it works inside proot without ps.
function descendants(rootPid) {
  const children = new Map(); // ppid -> [pid]
  const info = new Map();
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      const cmd = fs.readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' ');
      const pid = Number(name);
      info.set(pid, cmd);
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(pid);
    } catch { /* process ended while scanning */ }
  }
  const out = [];
  const walk = (pid) => { for (const c of children.get(pid) || []) { out.push({ pid: c, cmd: info.get(c) || '' }); walk(c); } };
  walk(rootPid);
  return out;
}

// Commands only: hide the shell wrappers Claude uses to launch them.
function sessionProcs(s) {
  if (!s.proc || s.status === 'exited') return [];
  return descendants(s.proc.pid).filter((p) => p.cmd && !/^(\/bin\/)?(ba)?sh -c source .*shell-snapshots/.test(p.cmd));
}

function killProcs(s) {
  if (!s.proc || s.status === 'exited') return 0;
  const pids = descendants(s.proc.pid).map((p) => p.pid);
  for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
  setTimeout(() => { for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } }, 2000);
  return pids.length;
}

function getSession(id) {
  const s = sessions.get(id);
  // Not back yet after a restart: the app waits and asks again instead of giving up.
  if (!s && restorePending.has(id)) throw new HttpError(503, 'session is being restored', { restoring: true });
  if (!s) throw new HttpError(404, 'no such session');
  return s;
}

// ---------------------------------------------------------------- restore after a restart

// Sessions open right now, on disk, so a bridge that is restarted (an update, or Android
// killing Termux) resumes them. Written on every status change, so it is current also
// when the bridge dies without a chance to save. Sessions closed on purpose are left out.
const LIVE_FILE = path.join(CONFIG.stateDir, 'live.json');
const RESTORE_MAX_AGE_MS = 24 * 3600 * 1000;
let shuttingDown = false;
let liveTimer = null;
const LIVE_KEEP_KILLED_MS = 5000;
const restorePending = new Map(); // id -> live.json entry, still to be resumed after a restart
function liveEntries() {
  const keep = (s) => !s.closing && !s.fresh() && (s.status !== 'exited' || (s.killedAt && Date.now() - s.killedAt < LIVE_KEEP_KILLED_MS));
  // Not restored yet: kept as they were, so a bridge dying again during the restore loses none.
  const waiting = [...restorePending.values()].filter((e) => !sessions.has(e.id));
  return waiting.concat([...sessions.values()].filter(keep).map((s) => ({
    id: s.id, cwd: s.cwd, model: s.model, effort: s.effort, permissionMode: s.permissionMode, runAs: s.runAs,
    title: s.title, seq: s.seq, turns: s.turns, lastResult: s.lastResult, rewindNote: s.rewindNote,
    busy: s.status === 'busy', pending: s.pending.size, ts: Date.now(),
  })));
}
function saveLiveNow() {
  if (liveTimer) { clearTimeout(liveTimer); liveTimer = null; }
  try {
    const tmp = LIVE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(liveEntries()), { mode: 0o600 });
    fs.renameSync(tmp, LIVE_FILE);
  } catch (e) { log('live.json:', e.message); }
}
function saveLive() {
  if (shuttingDown || liveTimer) return;
  liveTimer = setTimeout(saveLiveNow, 300);
}

async function restoreSessions() {
  let list = [];
  try { list = JSON.parse(fs.readFileSync(LIVE_FILE, 'utf8')); } catch { return; }
  if (!Array.isArray(list)) return;
  list = list.filter((e) => e && typeof e.id === 'string' && Changes.UUID_RE.test(e.id));
  for (const e of list) restorePending.set(e.id, e);
  for (const e of list) {
    try {
      if (sessions.has(e.id)) continue;
      if (!(Date.now() - Number(e.ts) < RESTORE_MAX_AGE_MS)) continue;
      if ([...sessions.values()].filter((x) => x.status !== 'exited').length >= CONFIG.maxLiveSessions) break;
      const cwd = await safePath(e.cwd);
      if (!(await fsp.stat(cwd)).isDirectory()) continue;
      if (!(await History.findTranscript(e.id))) continue; // nothing was said in it yet
      const s = new Session({
        cwd, resume: e.id,
        model: MODEL_RE.test(e.model || '') ? e.model : null,
        effort: EFFORTS.has(e.effort) ? e.effort : null,
        permissionMode: PERMISSION_MODES.has(e.permissionMode) ? e.permissionMode : null,
        runAs: e.runAs,
      });
      if (s.rootBypass) s.permissionMode = 'manual';
      // Numbering goes on past what the app saw, so its Last-Event-ID stays usable.
      s.seq = (Number(e.seq) || 0) + 1000;
      s.turns = Number(e.turns) || 0; // the app counts finished turns for notifications
      s.lastResult = e.lastResult && typeof e.lastResult === 'object' ? e.lastResult : null;
      s.rewindNote = typeof e.rewindNote === 'string' ? e.rewindNote : null;
      s.history = await History.readTranscript(e.id).catch(() => ({ found: false, total: 0, items: [] }));
      const first = s.history.items.find((it) => it.t === 'user');
      s.title = (typeof e.title === 'string' && e.title) || (first ? first.text.slice(0, 120) : null);
      if (sessions.has(s.id)) continue; // opened from the app meanwhile
      sessions.set(s.id, s);
      s.start();
      s.push({ kind: 'restored', interrupted: Boolean(e.busy), droppedApprovals: Number(e.pending) || 0 });
      log('session', s.id, 'restored after a restart in', cwd);
      // One at a time: several CLIs starting at once are heavy on a phone.
      await new Promise((r) => setTimeout(r, 1500));
    } catch (err) { log('restore', e && e.id, err.message); }
    finally { restorePending.delete(e.id); }
  }
  restorePending.clear();
  saveLive();
}

// Close idle sessions that nobody watches; they can be resumed later.
setInterval(() => {
  const limit = CONFIG.idleMinutes * 60 * 1000;
  for (const [id, s] of sessions) {
    if (s.status === 'exited' && Date.now() - s.lastActivity > limit) { sessions.delete(id); continue; }
    if (s.status === 'idle' && s.clients.size === 0 && s.pending.size === 0 && Date.now() - s.lastActivity > limit) {
      log('closing idle session', id);
      s.close();
    }
  }
}, 60 * 1000).unref();

// ---------------------------------------------------------------- slash commands

// The CLI lists its slash commands (its own, skills, the user's) when a turn starts.
// Kept on disk so the app can offer them before the first message of a new session.
const COMMANDS_FILE = path.join(CONFIG.stateDir, 'commands.json');
let COMMANDS = [];
try { COMMANDS = JSON.parse(fs.readFileSync(COMMANDS_FILE, 'utf8')); if (!Array.isArray(COMMANDS)) COMMANDS = []; } catch { COMMANDS = []; }
function saveCommands(list) {
  const clean = [...new Set(list.filter((c) => typeof c === 'string' && /^[A-Za-z0-9][A-Za-z0-9:._-]{0,80}$/.test(c)))].slice(0, 500);
  if (JSON.stringify(clean) === JSON.stringify(COMMANDS)) return;
  COMMANDS = clean;
  try { fs.writeFileSync(COMMANDS_FILE, JSON.stringify(COMMANDS), { mode: 0o600 }); } catch (e) { log('commands.json:', e.message); }
}

// ---------------------------------------------------------------- claude version (best effort)

let CLAUDE_VERSION = null;
if (!SELF_CHECK) execFile(CONFIG.claudeBin, ['--version'], { timeout: 60000 }, (err, out) => { if (!err) CLAUDE_VERSION = out.trim(); });

// ---------------------------------------------------------------- web UI (static, no secrets)

const UI_DIR = path.join(__dirname, 'ui');
const UI_TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
const UI_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

async function serveUi(res, rel) {
  const file = path.resolve(UI_DIR, rel);
  const type = UI_TYPES[path.extname(file).toLowerCase()];
  if (!file.startsWith(UI_DIR + path.sep) || !type) return sendJson(res, 404, { error: 'not found' });
  let buf;
  try { buf = await fsp.readFile(file); } catch { return sendJson(res, 404, { error: 'not found' }); }
  let csp = UI_CSP;
  if (type.startsWith('text/html')) {
    // The editor (CodeMirror) adds its styles in <style> elements; a fresh nonce per
    // page load lets exactly those through without allowing inline styles in general.
    const nonce = crypto.randomBytes(16).toString('base64');
    buf = Buffer.from(buf.toString('utf8').replace('%STYLE_NONCE%', nonce));
    csp = csp.replace("style-src 'self'", `style-src 'self' 'nonce-${nonce}'`);
  }
  res.writeHead(200, {
    'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-cache',
    'Content-Security-Policy': csp, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  });
  res.end(buf);
}

// ---------------------------------------------------------------- attention (app notifications)
// The app polls this while it is in the background, and tells the user when Claude
// waits for an approval or has finished. Small on purpose: it runs every few seconds.

const INTERACTIVE_TOOLS = new Set(['AskUserQuestion']); // need a choice, not just allow/deny

// What the approval is about, for a notification. `full`: the summary is all of the
// request worth seeing (a short command or a path), so allowing from the notification
// is allowing what was shown; otherwise the app must be opened to see it.
function permSummary(p) {
  const i = p.input && typeof p.input === 'object' ? p.input : {};
  const s = String(i.command || i.file_path || i.notebook_path || i.url || i.query || i.pattern || i.description || i.prompt || JSON.stringify(i) || '');
  const shown = ['Bash', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Read', 'Glob', 'Grep'].includes(p.toolName);
  return { text: s.slice(0, 300), full: shown && s.length <= 300 };
}

function attention() {
  return {
    at: Date.now(), version: VERSION,
    sessions: [...sessions.values()].map((s) => ({
      id: s.id, title: convNames.get(s.id) || s.title, cwd: s.cwd, status: s.status, busySince: s.status === 'busy' ? s.busySince : null,
      turns: s.turns, lastResult: s.lastResult, lastActivity: s.lastActivity, exitCode: s.exitCode,
      pending: [...s.pending.values()].map((p) => ({
        requestId: p.requestId, toolName: p.toolName, summary: permSummary(p).text, full: permSummary(p).full,
        description: p.input && typeof p.input.description === 'string' ? p.input.description.slice(0, 200) : null,
        interactive: INTERACTIVE_TOOLS.has(p.toolName), ts: p.ts,
      })),
    })),
    debug: Debug.attention(), // a debugger that stops while the app is away
  };
}

// ---------------------------------------------------------------- router

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean); // e.g. ['api','sessions',id,'events']
  const method = req.method;

  if (method === 'GET' && url.pathname === '/api/health') {
    const out = { ok: true, name: 'pocket-bridge', version: VERSION };
    const nonce = url.searchParams.get('nonce');
    if (nonce && /^[A-Za-z0-9_-]{16,128}$/.test(nonce)) out.proof = serverProof(nonce);
    return sendJson(res, 200, out);
  }
  if (method === 'GET' && (url.pathname === '/' || parts[0] === 'ui')) return serveUi(res, url.pathname === '/' ? 'index.html' : parts.slice(1).join('/'));
  if (parts[0] !== 'api') return sendJson(res, 404, { error: 'not found' });
  const isEvents = method === 'GET' && parts[1] === 'sessions' && parts[3] === 'events' && parts.length === 4;
  const isTermStream = method === 'GET' && parts[1] === 'term' && parts[3] === 'stream' && parts.length === 4;
  const isDebugStream = method === 'GET' && parts[1] === 'debug' && parts[3] === 'events' && parts.length === 4;
  const ok = isEvents && !req.headers.authorization ? useTicket(url.searchParams.get('ticket'), parts[2])
    : isTermStream && !req.headers.authorization ? useTicket(url.searchParams.get('ticket'), 'term:' + parts[2])
      : isDebugStream && !req.headers.authorization ? useTicket(url.searchParams.get('ticket'), 'debug:' + parts[2])
        : authorized(req);
  if (!ok) return sendJson(res, 401, { error: 'unauthorized' });

  // --- info
  if (method === 'GET' && url.pathname === '/api/info') {
    return sendJson(res, 200, {
      version: VERSION, claude: CLAUDE_VERSION, roots: ROOTS, defaultCwd: CONFIG.defaultCwd, inbox: CONFIG.inbox, ext: Ext.load().length,
      permissionMode: CONFIG.permissionMode, idleMinutes: CONFIG.idleMinutes, node: process.version,
      // choice: the phone, where a session may run as the normal user or as root.
      runAs: { choice: Boolean(CLAUDE_USER), user: CLAUDE_USER ? CLAUDE_USER.name : null, default: CLAUDE_USER ? CONFIG.runAs : (BRIDGE_IS_ROOT ? 'root' : 'user') },
      promptSuggestions: PREFS.promptSuggestions,
    });
  }
  if (method === 'POST' && url.pathname === '/api/prefs') return sendJson(res, 200, setPrefs(await readJson(req)));

  // --- update (version.json of the install repo)
  if (method === 'GET' && url.pathname === '/api/update') return sendJson(res, 200, await Update.updateCheck());

  // --- app notifications (polled while the app is in the background) and the 상태 점검 sheet
  if (method === 'GET' && url.pathname === '/api/attention') return sendJson(res, 200, attention());
  if (method === 'GET' && url.pathname === '/api/doctor') return sendJson(res, 200, await Doctor.doctor());
  if (method === 'POST' && url.pathname === '/api/update/bridge') return sendJson(res, 200, await Update.updateBridge(Boolean((await readJson(req)).force)));

  // --- language servers (completion, hover, errors in the editor)
  if (parts[1] === 'lsp' && parts.length === 3) return sendJson(res, 200, await Lsp.handleLsp(method, parts[2], method === 'POST' ? await readJson(req) : {}));

  // --- shutdown (pocket-bridge stop, for a bridge its pgrep cannot see: one started
  // through adb run-as lives in another security context than the Termux app)
  if (method === 'POST' && url.pathname === '/api/shutdown') {
    sendJson(res, 202, { ok: true });
    log('shutdown requested over the API');
    setImmediate(shutdown);
    return;
  }

  // --- sessions
  if (parts[1] === 'sessions') {
    if (parts.length === 2 && method === 'GET') return sendJson(res, 200, { sessions: [...sessions.values()].map((s) => s.summary()) });

    if (parts.length === 2 && method === 'POST') {
      const b = await readJson(req);
      const cwd = await safePath(b.cwd || CONFIG.defaultCwd);
      if (!(await fsp.stat(cwd)).isDirectory()) throw new HttpError(400, 'cwd is not a directory');
      if (b.permissionMode && !PERMISSION_MODES.has(b.permissionMode)) throw new HttpError(400, 'bad permissionMode');
      if (b.resume != null && !/^[0-9a-f-]{36}$/.test(b.resume)) throw new HttpError(400, 'resume must be a session id');
      if (b.model != null && !MODEL_RE.test(b.model)) throw new HttpError(400, 'bad model');
      if (b.effort != null && !EFFORTS.has(b.effort)) throw new HttpError(400, 'bad effort');
      if (b.runAs != null && b.runAs !== 'user' && b.runAs !== 'root') throw new HttpError(400, 'runAs must be user or root');
      if (b.resume && restorePending.has(b.resume)) throw new HttpError(503, 'this session is being restored after a restart', { restoring: true });
      const existing = b.resume && sessions.get(b.resume);
      if (existing && existing.status !== 'exited') return sendJson(res, 200, existing.summary());
      const live = [...sessions.values()].filter((x) => x.status !== 'exited').length;
      if (live >= CONFIG.maxLiveSessions) throw new HttpError(429, `too many live sessions (max ${CONFIG.maxLiveSessions}); close one first`);
      const s = new Session({ cwd, resume: b.resume, model: b.model, effort: b.effort, permissionMode: b.permissionMode, previous: existing || null, runAs: b.runAs || (existing && existing.runAs) });
      if (s.rootBypass) throw new HttpError(400, 'skipping all permission checks needs the normal user, not root');
      // Snapshot the earlier turns before the CLI starts appending new ones, so
      // history and live events never overlap.
      if (b.resume) {
        s.history = await History.readTranscript(b.resume).catch((e) => ({ found: false, total: 0, items: [], error: e.message }));
        const first = s.history.items.find((it) => it.t === 'user');
        if (first) s.title = first.text.slice(0, 120);
      }
      const raced = sessions.get(s.id); // the same session opened meanwhile (two taps)
      if (raced && raced.status !== 'exited') return sendJson(res, 200, raced.summary());
      sessions.set(s.id, s);
      s.start();
      saveLive();
      log('session', s.id, s.resumed ? 'resumed' : 'started', 'in', cwd);
      return sendJson(res, 201, s.summary());
    }

    const s = getSession(parts[2]);
    if (parts.length === 3 && method === 'GET') return sendJson(res, 200, s.summary());
    if (parts.length === 3 && method === 'DELETE') { s.close(); return sendJson(res, 200, { ok: true }); }

    if (parts[3] === 'events' && method === 'GET') {
      const since = Number(url.searchParams.get('since') || req.headers['last-event-id'] || 0);
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write('retry: 2000\n\n');
      for (const e of s.events) if (e.seq > since) res.write(e.frame);
      s.clients.add(res);
      const hb = setInterval(() => res.write(': ping\n\n'), 15000);
      req.on('close', () => { clearInterval(hb); s.clients.delete(res); });
      return;
    }
    if (parts[3] === 'ticket' && method === 'POST') return sendJson(res, 201, { ticket: issueTicket(s.id), ttlMs: TICKET_TTL_MS });
    if (parts[3] === 'history' && method === 'GET') return sendJson(res, 200, s.history || { found: false, total: 0, items: [] });
    if (parts[3] === 'settings' && parts.length === 4 && method === 'POST') return sendJson(res, 200, await s.applySettings(await readJson(req)));
    if (parts[3] === 'mcp' && parts.length === 4 && method === 'POST') return sendJson(res, 200, await s.mcpAction(await readJson(req)));
    if (parts[3] === 'messages' && method === 'POST') {
      const b = await readJson(req, CONFIG.maxMessageBytes);
      s.sendUser(b.text, b.images, b.attachId);
      return sendJson(res, 202, { ok: true, seq: s.seq });
    }
    if (parts[3] === 'permissions' && parts[4] && method === 'POST') { s.answer(parts[4], await readJson(req)); return sendJson(res, 200, { ok: true }); }
    if (parts[3] === 'interrupt' && method === 'POST') { s.interrupt(); return sendJson(res, 202, { ok: true }); }
    if (parts[3] === 'changes' && parts.length === 4 && method === 'GET') return sendJson(res, 200, await Changes.sessionChanges(s));
    if (parts[3] === 'changes' && parts[4] === 'file' && parts.length === 5 && method === 'GET') return sendJson(res, 200, await Changes.changeFile(s, url.searchParams.get('path')));
    if (parts[3] === 'changes' && parts[4] === 'revert' && parts.length === 5 && method === 'POST') return sendJson(res, 200, await Changes.revertFile(s, (await readJson(req)).path));
    if (parts[3] === 'rewind' && parts.length === 4 && method === 'POST') { const b = await readJson(req); return sendJson(res, 200, await Changes.rewindTo(s, b.id, Boolean(b.dryRun))); }
    if (parts[3] === 'procs' && parts.length === 4 && method === 'GET') return sendJson(res, 200, { procs: sessionProcs(s) });
    if (parts[3] === 'procs' && parts[4] === 'kill' && method === 'POST') {
      const n = killProcs(s);
      if (n) s.push({ kind: 'procs_killed', count: n, reason: 'user' });
      return sendJson(res, 200, { killed: n });
    }
    return sendJson(res, 404, { error: 'not found' });
  }

  // --- terminals
  if (parts[1] === 'term') {
    if (parts.length === 2 && method === 'GET') return sendJson(res, 200, { terminals: [...Terminals.terms.values()].map((t) => t.summary()), max: Terminals.TERM_MAX });
    if (parts.length === 2 && method === 'POST') return sendJson(res, 201, (await Terminals.createTerm(await readJson(req))).summary());
    const t = Terminals.getTerm(parts[2]);
    if (parts.length === 3 && method === 'GET') return sendJson(res, 200, t.summary());
    if (parts.length === 3 && method === 'DELETE') { t.close(); return sendJson(res, 200, { ok: true }); }
    if (parts[3] === 'ticket' && parts.length === 4 && method === 'POST') return sendJson(res, 201, { ticket: issueTicket('term:' + t.id), ttlMs: TICKET_TTL_MS });
    if (parts[3] === 'stream' && parts.length === 4 && method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write('retry: 2000\n\n');
      t.flush();
      t.replay(res, Number(url.searchParams.get('since') || 0));
      t.clients.add(res);
      const hb = setInterval(() => res.write(': ping\n\n'), 15000);
      req.on('close', () => { clearInterval(hb); t.clients.delete(res); });
      return;
    }
    if (parts[3] === 'input' && parts.length === 4 && method === 'POST') { t.input((await readJson(req)).data); return sendJson(res, 200, { ok: true }); }
    if (parts[3] === 'resize' && parts.length === 4 && method === 'POST') { const b = await readJson(req); return sendJson(res, 200, t.resize(b.cols, b.rows)); }
    return sendJson(res, 404, { error: 'not found' });
  }

  // --- debugger
  if (parts[1] === 'debug') {
    if (parts[3] === 'ticket' && parts.length === 4 && method === 'POST') {
      const d = Debug.getSession(parts[2]);
      return sendJson(res, 201, { ticket: issueTicket('debug:' + d.id), ttlMs: TICKET_TTL_MS });
    }
    if (isDebugStream) {
      const d = Debug.getSession(parts[2]);
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write('retry: 2000\n\n');
      d.replay(res, Number(url.searchParams.get('since') || 0));
      if (d.state === 'ended') { res.end(); return; } // nothing more will come
      d.clients.add(res);
      const hb = setInterval(() => res.write(': ping\n\n'), 15000);
      req.on('close', () => { clearInterval(hb); d.clients.delete(res); });
      return;
    }
    const b = method === 'POST' ? await readJson(req) : Object.fromEntries(url.searchParams);
    return sendJson(res, method === 'POST' && parts.length === 2 ? 201 : 200, await Debug.handle(method, parts, b));
  }

  // --- SQL
  if (parts[1] === 'ext') return sendJson(res, 200, await Ext.handle(method, parts, method === 'POST' ? await readJson(req) : {}));
  if (parts[1] === 'sql') {
    const b = method === 'POST' ? await readJson(req) : Object.fromEntries(url.searchParams);
    return sendJson(res, 200, await Sql.handle(method, parts, b));
  }

  // --- models and plan usage
  if (method === 'GET' && url.pathname === '/api/models') return sendJson(res, 200, { models: Models.MODELS });
  if (method === 'GET' && url.pathname === '/api/commands') return sendJson(res, 200, { commands: COMMANDS });
  if (method === 'GET' && url.pathname === '/api/usage') return sendJson(res, 200, await Models.readUsage(url.searchParams.get('session')));
  if (method === 'GET' && url.pathname === '/api/mcp') return sendJson(res, 200, await Models.readMcp(url.searchParams.get('session')));

  // --- Claude account
  if (parts[1] === 'auth') {
    if (parts.length === 2 && method === 'GET') {
      const fresh = url.searchParams.get('fresh') === '1';
      return sendJson(res, 200, { ...(await Account.authStatus(fresh)), login: Account.loginPublic() });
    }
    if (parts[2] === 'login' && parts.length === 3 && method === 'POST') return sendJson(res, 200, await Account.startLogin((await readJson(req)).method));
    if (parts[2] === 'code' && parts.length === 3 && method === 'POST') return sendJson(res, 200, Account.sendLoginCode((await readJson(req)).code));
    if (parts[2] === 'cancel' && parts.length === 3 && method === 'POST') { Account.stopLogin('cancelled'); return sendJson(res, 200, Account.loginPublic()); }
    return sendJson(res, 404, { error: 'not found' });
  }

  // --- read-only transcript of any past session (view without resuming)
  if (method === 'GET' && parts[1] === 'transcript' && parts.length === 3) {
    return sendJson(res, 200, await History.readTranscript(parts[2]));
  }

  // --- history
  if (method === 'GET' && url.pathname === '/api/history/search') {
    const cwdParam = url.searchParams.get('cwd');
    const cwd = cwdParam ? await safePath(cwdParam) : null;
    return sendJson(res, 200, await History.searchHistory(url.searchParams.get('q'), cwd, Math.min(Number(url.searchParams.get('limit')) || 30, 100)));
  }

  if (method === 'GET' && url.pathname === '/api/history') {
    const cwd = await safePath(url.searchParams.get('cwd') || CONFIG.defaultCwd);
    return sendJson(res, 200, { cwd, sessions: await History.listHistory(cwd, Math.min(Number(url.searchParams.get('limit')) || 50, 200)) });
  }

  // A past conversation taken off the list: its transcript (and the CLI's folder of the same
  // name, if any) goes to the bridge trash, kept 30 days. Never one that is running.
  if (method === 'DELETE' && parts[1] === 'history' && parts.length === 3) {
    const id = parts[2];
    if (!Changes.UUID_RE.test(id)) throw new HttpError(400, 'bad id');
    const live = sessions.get(id) || [...sessions.values()].find((x) => x.info && x.info.claudeSessionId === id);
    if (live && live.status !== 'exited') throw new HttpError(409, 'session is running; end it first', { live: true });
    const f = await History.findTranscript(id);
    if (!f) throw new HttpError(404, 'no such conversation');
    const trash = await Changes.toTrash(f);
    const side = f.slice(0, -6);
    try { if ((await fsp.lstat(side)).isDirectory()) await Changes.toTrash(side); } catch { /* none */ }
    if (convNames.delete(id)) saveNames();
    return sendJson(res, 200, { ok: true, trash });
  }

  // Rename a conversation (running or past); an empty name gives back the default title.
  if (method === 'PUT' && parts[1] === 'names' && parts.length === 3) {
    const id = parts[2];
    if (!Changes.UUID_RE.test(id)) throw new HttpError(400, 'bad id');
    const name = cleanName((await readJson(req)).name);
    const live = sessions.get(id);
    if (!live && !(await History.findTranscript(id))) throw new HttpError(404, 'no such conversation');
    if (name) convNames.set(id, name); else convNames.delete(id);
    saveNames();
    if (live) live.push({ kind: 'renamed', name: name || null, title: name || live.title });
    return sendJson(res, 200, { ok: true, name: name || null });
  }

  // --- files
  if (parts[1] === 'fs') {
    const p = url.searchParams.get('path');
    switch (`${method} ${parts[2] || ''}`) {
      case 'GET roots': return sendJson(res, 200, { roots: ROOTS });
      case 'GET list': return sendJson(res, 200, await Files.fsList(p || CONFIG.defaultCwd));
      case 'GET read': return Files.fsRead(res, p, url.searchParams.get('raw') === '1');
      case 'GET stat': return sendJson(res, 200, await Files.fsStat(p));
      case 'GET doctext': return sendJson(res, 200, await DocText.docText(p));
      case 'PUT write': return sendJson(res, 200, await Files.fsWrite(await readJson(req)));
      case 'POST upload': return sendJson(res, 201, await Files.fsUpload(req, p, url.searchParams.get('overwrite') === '1'));
      case 'POST mkdir': return sendJson(res, 201, await Files.fsMkdir((await readJson(req)).path));
      case 'GET search': {
        const root = await safePath(p || CONFIG.defaultCwd);
        const sp = url.searchParams;
        const mode = ['name', 'files'].includes(sp.get('mode')) ? sp.get('mode') : 'content';
        const globs = (sp.get('glob') || '').split(',').map((g) => g.trim()).filter(Boolean);
        if (globs.length > 20 || globs.some((g) => g.length > 200 || /[\x00-\x1f]/.test(g))) throw new HttpError(400, 'bad glob');
        const opt = { caseSensitive: sp.get('case') === '1', word: sp.get('word') === '1', regex: sp.get('regex') === '1', globs,
          perFile: Math.min(Math.max(Number(sp.get('perFile')) || 20, 1), 1000) };
        return sendJson(res, 200, await Files.fsSearch(root, sp.get('q'), mode, Math.min(Number(sp.get('limit')) || 200, 1000), opt));
      }
      default: return sendJson(res, 404, { error: 'not found' });
    }
  }

  return sendJson(res, 404, { error: 'not found' });
}

// ---------------------------------------------------------------- start

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    const status = e instanceof HttpError ? e.status : (e.code === 'ENOENT' ? 404 : e.code === 'EACCES' ? 403 : e.code === 'EEXIST' ? 409 : 500);
    if (status === 500) log('error', req.method, req.url.split('?')[0], e.stack || e);
    if (!res.headersSent) sendJson(res, status, { ...(e.extra || {}), error: e.message });
    else res.end();
  });
});

function shutdown() {
  if (shuttingDown) return;
  log('shutting down');
  saveLiveNow(); // before the closes below, which must not empty it
  shuttingDown = true;
  for (const s of sessions.values()) s.close();
  for (const t of [...Terminals.terms.values()]) t.close();
  Debug.stopAll();
  Sql.closeAll().catch(() => {}); // open transactions are rolled back
  // Before the exit below: a JDT LS left running would hold its workspace lock (and 1GB).
  for (const l of [...Lsp.lspServers.values()]) l.stop(1500);
  Account.stopLogin('cancelled');
  server.close();
  setTimeout(() => process.exit(0), 3500).unref();
}
// The updater runs the downloaded server this way: everything loaded, nothing started.
if (SELF_CHECK) { console.log(`self-check ok ${VERSION}`); process.exit(0); }

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

initRoots().then(() => {
  if (!ROOTS.length) { log('no usable roots in', CONFIG.roots.join(':')); process.exit(1); }
  try { fs.mkdirSync(CONFIG.inbox, { recursive: true }); } catch (e) { log('inbox:', e.message); }
  server.listen(CONFIG.port, CONFIG.host, () => {
    log(`pocket-bridge ${VERSION} listening on http://${CONFIG.host}:${CONFIG.port}`);
    log('roots:', ROOTS.join(', '), '| token file:', TOKEN_FILE);
    if (CONFIG.restore) restoreSessions().catch((e) => log('restore:', e.message));
  });
});

Object.defineProperty(module.exports, 'CLAUDE_VERSION', { get: () => CLAUDE_VERSION, enumerable: true }); // set later
module.exports.VERSION = VERSION;
module.exports.sessions = sessions;
