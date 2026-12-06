// Pocket Code web UI: File browser.
// One of several classic scripts (ui/js/, order in index.html) sharing one global scope.
'use strict';

// ------------------------------------------------------------------ files

function rootOf(p) { return state.info.roots.filter((r) => p === r || p.startsWith(r + '/')).sort((a, b) => b.length - a.length)[0]; }

let openDirSeq = 0;
async function openDir(p) {
  const seq = ++openDirSeq; // only the latest request may draw (start and connect can race)
  try {
    const r = await api('GET', '/api/fs/list?' + q({ path: p }));
    if (seq !== openDirSeq) return;
    state.filesPath = r.path;
    $('#btn-up').disabled = !r.parent;
    $('#btn-up').onclick = () => r.parent && openDir(r.parent);
    const root = rootOf(r.path);
    $('#root-select').value = root;
    const crumbs = $('#crumbs'); crumbs.replaceChildren();
    let acc = root;
    crumbs.append(h('a', { href: '#', onclick: (e) => { e.preventDefault(); openDir(root); } }, root));
    for (const seg of r.path.slice(root.length).split('/').filter(Boolean)) {
      acc += '/' + seg; const target = acc;
      crumbs.append(' / ', h('a', { href: '#', onclick: (e) => { e.preventDefault(); openDir(target); } }, seg));
    }
    $('#file-list').replaceChildren(...r.entries.map((e) => {
      const isDir = e.type === 'dir' || e.type === 'dir-link';
      const full = r.path.replace(/\/$/, '') + '/' + e.name;
      return h('div', { class: 'entry', onclick: () => (isDir ? openDir(full) : openFile(full, e.size)) },
        h('span', { class: 'icon' }, isDir ? '📁' : '📄'),
        h('span', { class: 'name' }, e.name + (e.type.endsWith('link') ? ' ↪' : '')),
        h('span', { class: 'meta' }, isDir ? '' : fmtSize(e.size), h('br'), e.mtime ? fmtTime(e.mtime) : ''));
    }));
    if (!r.entries.length) $('#file-list').append(h('div', { class: 'sys' }, '빈 폴더'));
  } catch (e) { toast('열기 실패: ' + e.message); }
}

const IMG = /\.(png|jpe?g|gif|webp|bmp|avif|ico|svg)$/i; // svg as <img> runs no script
const VIDEO = /\.(mp4|webm|m4v|mov|3gp)$/i;
const AUDIO = /\.(mp3|m4a|aac|wav|ogg|oga|opus|flac)$/i;
// Formats the viewer cannot show: go straight to "open in another app".
const OTHER_APP = /\.(pdf|docx?|xlsx?|pptx?|hwpx?|odt|ods|odp|rtf|zip|7z|rar|tar|gz|tgz|apk|jar|war|ear|class|exe|dll|so|mkv|avi)$/i;
const DOC_TEXT = /\.hwpx?$/i; // the bridge reads their text (lib/doctext.js)
const MAX_MEDIA_BYTES = 80 * 1024 * 1024; // media and images are loaded whole into memory
const MAX_DOWNLOAD_BYTES = 300 * 1024 * 1024;

// Raw bytes of a file, or null when the bridge says it is bigger than max (the body is dropped unread).
async function fetchRaw(p, max) {
  const r = await api('GET', '/api/fs/read?' + q({ path: p, raw: 1 }), undefined, { raw: true });
  const len = Number(r.headers.get('content-length'));
  if (len > max) { r.body && r.body.cancel().catch(() => {}); return null; }
  return r.blob();
}

// In the app: the phone opens the file with its own viewer app. In a browser: a download.
async function openExternal(p) {
  if (NATIVE && NATIVE.openExternal) { toast('여는 중…'); NATIVE.openExternal(p); return; }
  try {
    const blob = await fetchRaw(p, MAX_DOWNLOAD_BYTES);
    if (!blob) { toast('파일이 너무 큽니다 (300MB 초과)'); return; }
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: baseName(p) }); document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (e) { toast('내려받기 실패: ' + e.message); }
}
window.pocketOnOpened = (r) => { if (r && !r.ok) toast('열지 못했습니다: ' + (r.error || '')); };

// A file an add-on module can convert: convert, then hand the copy to the phone's apps.
const extOutputs = new Set(); // converted copies: opened as they are, never offered for conversion again
function extNote(m, p, plain) {
  const box = h('div', { class: 'note open-note' });
  const draw = (...kids) => box.replaceChildren(...kids.filter(Boolean));
  let done = null; // one conversion per note (a promise: two quick taps share it)
  const go = async (btn, asText) => {
    const was = btn.textContent;
    btn.disabled = true; btn.textContent = '변환 중…';
    try {
      if (!done) { done = api('POST', '/api/ext/convert', { path: p }); done.catch(() => { done = null; }); }
      const r = await done;
      extOutputs.add(r.path);
      const readable = DOC_TEXT.test(r.path);
      if (asText && readable) { btn.disabled = false; btn.textContent = was; openFile(r.path, r.bytes); return; }
      if (asText) toast('변환한 파일은 글자로 볼 수 없는 형식이라 앱으로 엽니다');
      draw(h('div', null, `${r.label || '변환한 파일'} (${fmtSize(r.bytes)})`),
        r.steps && r.steps.length ? h('div', { class: 'sub' }, r.steps.join(' → ')) : null,
        h('div', { class: 'sub mono' }, r.path),
        h('button', { class: 'btn primary', onclick: () => openExternal(r.path) }, NATIVE ? '휴대폰 앱으로 열기' : '내려받기'),
        readable ? h('button', { class: 'btn', onclick: () => openFile(r.path, r.bytes) }, '글자로 보기') : null,
        h('button', { class: 'btn', onclick: () => { openFiles(true); openDir(r.path.replace(/\/[^/]*$/, '')); } }, '폴더 보기'));
      openExternal(r.path);
    } catch (e) { btn.disabled = false; btn.textContent = was; toast(e.message); }
  };
  const btn = h('button', { class: 'btn primary', onclick: () => go(btn) }, '변환해서 열기');
  const txt = h('button', { class: 'btn', onclick: () => go(txt, true) }, '글자로 보기');
  draw(h('div', null, `${m.label} (${fmtSize(m.size)})`), h('div', { class: 'sub' }, `추가 모듈 "${m.module}"로 열 수 있습니다. 변환한 사본은 받은 파일 폴더의 converted에 7일 동안 둡니다.`), btn, txt,
    h('button', { class: 'btn', onclick: () => openExternal(p) }, NATIVE ? '원본을 다른 앱으로' : '원본 내려받기'),
    plain ? h('button', { class: 'btn', onclick: plain }, '그냥 열기') : null);
  return box;
}

function otherAppNote(text, p) {
  return h('div', { class: 'note open-note' }, h('div', null, text),
    h('button', { class: 'btn primary', onclick: () => openExternal(p) }, NATIVE ? '휴대폰 앱으로 열기' : '내려받기'));
}
