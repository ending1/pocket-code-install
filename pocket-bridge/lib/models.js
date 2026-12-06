// pocket-bridge: Models, plan usage and connected services (MCP), as the CLI reports them.
'use strict';

const fs = require('fs');
const path = require('path');
const {
  CONFIG
} = require('./core');
const Server = require('../server');

// ---------------------------------------------------------------- models and usage

// The model list comes from the CLI's initialize answer. It is kept on disk so the
// app can show it before any session runs.
const MODELS_FILE = path.join(CONFIG.stateDir, 'models.json');
let MODELS = [];
try { MODELS = JSON.parse(fs.readFileSync(MODELS_FILE, 'utf8')); if (!Array.isArray(MODELS)) MODELS = []; } catch { MODELS = []; }

function saveModels(list) {
  MODELS = list.filter((m) => m && typeof m.value === 'string').map((m) => ({
    value: m.value, resolvedModel: m.resolvedModel || m.value, displayName: m.displayName || m.value,
    description: m.description || '', overflow: Boolean(m.overflow), supportsEffort: Boolean(m.supportsEffort),
    supportedEffortLevels: Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels : [],
  }));
  fs.writeFile(MODELS_FILE, JSON.stringify(MODELS), { mode: 0o600 }, () => {});
}

// Plan limits (5-hour window, weekly). Needs a running CLI; the last answer is kept.
let USAGE = null; // { at, data }

function slimUsage(r) {
  const rl = r.rate_limits || {};
  const limits = Array.isArray(rl.limits) ? rl.limits.map((l) => ({
    kind: l.kind, group: l.group, percent: l.percent_precise ?? l.percent ?? 0,
    severity: l.severity || null, resetsAt: l.resets_at || null, active: Boolean(l.is_active),
  })) : [];
  if (!limits.length) { // older answer shape
    if (rl.five_hour) limits.push({ kind: 'session', group: 'session', percent: rl.five_hour.utilization ?? 0, resetsAt: rl.five_hour.resets_at || null });
    if (rl.seven_day) limits.push({ kind: 'weekly_all', group: 'weekly', percent: rl.seven_day.utilization ?? 0, resetsAt: rl.seven_day.resets_at || null });
  }
  return { plan: r.subscription_type || null, available: r.rate_limits_available !== false, limits,
    sessionCostUsd: r.session ? r.session.total_cost_usd : null };
}

async function readUsage(preferId) {
  const live = [...Server.sessions.values()].filter((s) => s.alive() && s.status !== 'starting');
  const s = (preferId && live.find((x) => x.id === preferId)) || live[0];
  if (!s) return USAGE ? { ...USAGE, stale: true } : { at: null, data: null, stale: true };
  const r = await s.controlP({ subtype: 'get_usage', detached: true, skip_behaviors: true });
  USAGE = { at: Date.now(), data: slimUsage(r) };
  return { ...USAGE, stale: false };
}

// Connected services: the MCP servers a session sees (claude.ai connectors and the
// user's own). Read from a running CLI; the last answer is kept like USAGE.
let MCP = null; // { at, sessionId, servers }
const MCP_ACTIONS = new Set(['reconnect', 'enable', 'disable']);
const MCP_RECONNECT_TIMEOUT_MS = 60000;

// Only the host: a URL may carry a key in its user part, query or even its path
// (some MCP services put the secret in the path).
function urlHost(u) {
  if (typeof u !== 'string' || !u) return null;
  try { return new URL(u).host || null; } catch { return null; }
}

// Error texts can quote the URL or command line: keep hosts, mask anything key-like.
function redactText(t) {
  return String(t)
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"<>]+/gi, (m) => { const hst = urlHost(m); return hst ? '<' + hst + '>' : '<url>'; })
    .replace(/\b(bearer|basic|token)\s+[^\s'",]+/gi, '$1 ***')
    .replace(/\b([\w-]*(?:key|token|secret|password|passwd|pwd|auth)[\w-]*)\s*[=:]\s*[^\s'",&]+/gi, '$1=***')
    .replace(/[A-Za-z0-9_+/=-]{24,}/g, '***')
    .slice(0, 300);
}

// Commands, args, env, headers and full URLs of the user's own servers can hold secrets: never sent.
function slimMcp(list) {
  return (Array.isArray(list) ? list : []).filter((s) => s && typeof s.name === 'string').map((s) => {
    const cfg = s.config || {};
    return {
      name: s.name,
      status: typeof s.status === 'string' ? s.status : 'unknown',
      source: s.source || s.scope || null,
      transport: s.transport || cfg.type || 'stdio',
      host: urlHost(cfg.url),
      title: (s.serverInfo && typeof s.serverInfo.name === 'string') ? s.serverInfo.name : null,
      tools: Array.isArray(s.tools) ? s.tools.map((t) => t && t.name).filter((n) => typeof n === 'string') : [],
      error: s.error ? redactText(s.error) : null,
    };
  });
}

async function mcpStatusOf(s) {
  const r = await s.controlP({ subtype: 'mcp_status' });
  MCP = { at: Date.now(), sessionId: s.id, servers: slimMcp(r.mcpServers) };
  return { ...MCP, stale: false };
}

async function readMcp(preferId) {
  const live = [...Server.sessions.values()].filter((s) => s.alive() && s.status !== 'starting');
  const s = (preferId && live.find((x) => x.id === preferId)) || live[0];
  if (!s) return MCP ? { ...MCP, stale: true } : { at: null, sessionId: null, servers: [], stale: true };
  return mcpStatusOf(s);
}

module.exports.MCP_ACTIONS = MCP_ACTIONS;
module.exports.MCP_RECONNECT_TIMEOUT_MS = MCP_RECONNECT_TIMEOUT_MS;
Object.defineProperty(module.exports, 'MODELS', { get: () => MODELS, enumerable: true }); // reassigned here
module.exports.mcpStatusOf = mcpStatusOf;
module.exports.readMcp = readMcp;
module.exports.readUsage = readUsage;
module.exports.redactText = redactText;
module.exports.saveModels = saveModels;
