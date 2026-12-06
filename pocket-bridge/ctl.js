// pocket-bridge control helper. Runs inside proot Ubuntu, next to server.js:
//   node ctl.js check   -> prints ours | other | none   (exit 0 | 2 | 1)
//   node ctl.js stop    -> prints stopped | other | none | still running
// "ours" means the program on the port proved it knows our token (HMAC over a
// fresh nonce), so it is our bridge even when pgrep cannot see the process, e.g.
// one started through adb run-as, which Android keeps out of the Termux app's view.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const cmd = process.argv[2];
const port = Number(process.env.POCKET_PORT) || 8765;
const stateDir = process.env.POCKET_STATE_DIR || path.join(os.homedir(), '.pocket-bridge');
const base = `http://127.0.0.1:${port}`;

let token = null;
try { token = fs.readFileSync(path.join(stateDir, 'token'), 'utf8').trim(); } catch { /* no bridge set up here */ }

// true: our bridge, false: something else answers, null: nothing answers
async function ours() {
  const nonce = crypto.randomBytes(16).toString('hex');
  let j;
  try {
    const r = await fetch(`${base}/api/health?nonce=${nonce}`, { signal: AbortSignal.timeout(3000) });
    j = await r.json();
  } catch { return null; }
  if (!token || !j || typeof j.proof !== 'string') return false;
  const want = crypto.createHmac('sha256', token).update('pocket-bridge-proof:' + nonce).digest('hex');
  return j.proof.length === want.length && crypto.timingSafeEqual(Buffer.from(j.proof), Buffer.from(want));
}

const label = (o) => (o === null ? 'none' : o ? 'ours' : 'other');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const o = await ours();
  if (cmd === 'check') { console.log(label(o)); process.exit(o ? 0 : o === null ? 1 : 2); }
  if (cmd === 'stop') {
    if (!o) { console.log(label(o)); process.exit(o === null ? 1 : 2); }
    await fetch(`${base}/api/shutdown`, { method: 'POST', headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(3000) }).catch(() => {});
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      if ((await ours()) === null) { console.log('stopped'); process.exit(0); }
    }
    console.log('still running'); process.exit(4);
  }
  if (cmd === 'update') { // pocket-bridge update: the running bridge downloads and installs the new files
    if (!o) { console.log(o === null ? 'bridge not running' : 'port used by another program'); process.exit(o === null ? 1 : 2); }
    let r; let j = {};
    try {
      r = await fetch(`${base}/api/update/bridge`, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: process.argv[3] === '--force' }), signal: AbortSignal.timeout(300000) });
      j = await r.json().catch(() => ({}));
    } catch (e) { console.log('update failed: ' + e.message); process.exit(5); }
    if (!r.ok) { console.log('update failed: ' + (j.error || 'HTTP ' + r.status)); process.exit(5); }
    console.log(j.updated ? 'installed ' + j.version : 'up to date ' + j.version);
    process.exit(j.updated ? 0 : 3);
  }
  console.log('usage: node ctl.js check|stop|update [--force]'); process.exit(64);
})();
