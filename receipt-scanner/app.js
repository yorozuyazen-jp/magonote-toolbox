'use strict';
/*
 * レシートスキャナー（孫の手ツールボックス）試作版 v4
 * 流れ：関与先を選ぶ → 保存先（分類の階層）を選ぶ → 撮影 → 確認 → 保存
 * - 関与先ごとに保存先（Googleドライブ / PCのフォルダ / 共有シート / ZIP）と分類の階層を持つ
 * - 撮影した画像は「関与先・分類・年月」を付けて端末内(IndexedDB)に一時保存し、保存に成功したら消す
 * - 画像とトークンは保存先以外の外部へ送らない。Googleのトークンはメモリのみに保持
 */

const CFG = window.APP_CONFIG || {};
const $ = (sel) => document.querySelector(sel);
const el = (tag, props = {}, ...kids) => { const e = document.createElement(tag); Object.assign(e, props); e.append(...kids); return e; };

// ================================================================ 共通
function uid() { return crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2); }
function pad(n, w = 2) { return String(n).padStart(w, '0'); }
function currentYm() { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; }
function stamp(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
function safeCode(code) { return (code || '').replace(/[^A-Za-z0-9-]/g, '') || 'X'; }
// フォルダ名・ファイル名に使えない文字を置き換える
function safeSeg(s) { return (s || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '_').trim().slice(0, 60) || '_'; }
const origName = (name) => name.replace(/\.jpg$/, '_元画像.jpg');
// 1枚の写真から保存するファイル（切り出した画像＋設定により元画像）
const filesOf = (p, name) => (p.original ? [[name, p.blob], [origName(name), p.original]] : [[name, p.blob]]);
function fileNameFor(photo, code, seq, extra = '') { return `${stamp(photo.takenAt)}_${safeCode(code)}${extra ? `_${extra}` : ''}_${pad(seq, 3)}.jpg`; }

let toastTimer = null;
function toast(msg, ms = 3000) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}

// ================================================================ 設定（端末内）
// 孫の手ツールボックスの各ツールは同じサイト（github.io）の保存領域を共有するので、名前の頭にツール名を付けて分ける
const SETTINGS_KEY = 'magonote.receipt-scanner.settings.v1';
const COLORS = ['#2f7d6a', '#2b5fa8', '#b3382c', '#c06a00', '#6b4fa0', '#1f8a9c', '#a8326e', '#5b6b2a', '#4a4a4a', '#8a5a2b'];
const DEFAULTS = { clients: [], maxEdge: 2400, quality: 0.85, autoShutter: false, autoCrop: true, keepOriginal: false };
function normalizeClient(c, i) {
  return {
    id: c.id || uid(), code: c.code || 'X', name: c.name || '', color: c.color || COLORS[i % COLORS.length],
    dest: Object.assign({ type: 'download' }, c.dest || {}), tree: Array.isArray(c.tree) ? c.tree : [],
  };
}
function loadSettings() {
  let s;
  try { s = Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}')); } catch { s = { ...DEFAULTS }; }
  s.clients = (s.clients || []).map(normalizeClient);
  delete s.currentClientId;
  return s;
}
let settings = loadSettings();
function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { toast('設定を端末に保存できませんでした'); }
}
const clientById = (id) => settings.clients.find((c) => c.id === id) || null;
const DEST_LABEL = { gdrive: 'Googleドライブ', local: 'PCのフォルダ', share: '共有シート', download: '端末に保存（ZIP）' };
function destText(client) {
  if (!client) return '-';
  const d = client.dest;
  if (d.type === 'gdrive') return `Googleドライブ「${d.folderName || '未選択'}」${d.account ? `（${d.account}）` : ''}`;
  if (d.type === 'local') return `PCのフォルダ「${d.folderName || '未選択'}」`;
  return DEST_LABEL[d.type];
}
function applyClientColor(node, client) {
  node.style.setProperty('--client', client?.color || '');
  node.style.setProperty('--client-soft', client ? `${client.color}cc` : '');
}

// ================================================================ 分類ツリー
// node = { id, name, children: [node...] }。子のない node が選べる保存先。
function findPath(nodes, id, trail = []) {
  for (const n of nodes) {
    const t = [...trail, n];
    if (n.id === id) return t;
    const r = findPath(n.children || [], id, t);
    if (r) return r;
  }
  return null;
}
// 写真や選択の nodeId → フォルダ名の配列。分類なし（null）は []、消えた分類は ['分類なし']
function pathNames(client, nodeId) {
  if (!nodeId) return [];
  const p = findPath(client.tree, nodeId);
  return p ? p.map((n) => n.name) : ['分類なし'];
}
function pathLabel(client, nodeId) { const p = pathNames(client, nodeId); return p.length ? p.join(' › ') : '（分類なし）'; }
function leaves(client) {
  const out = [];
  const walk = (nodes) => nodes.forEach((n) => (n.children?.length ? walk(n.children) : out.push(n)));
  walk(client.tree);
  return out;
}
function subtreeIds(node) { const ids = [node.id]; (node.children || []).forEach((c) => ids.push(...subtreeIds(c))); return ids; }
function cloneTree(nodes) { return nodes.map((n) => ({ id: uid(), name: n.name, children: cloneTree(n.children || []) })); }

// ================================================================ 一時保存（IndexedDB）
const DB_NAME = 'magonote-receipt-scanner';
const STORE = 'photos';
const HANDLES = 'handles'; // PCのフォルダの指定（関与先ID → フォルダのハンドル）
const dbReady = new Promise((resolve, reject) => {
  const req = indexedDB.open(DB_NAME, 2);
  req.onupgradeneeded = () => {
    const db = req.result;
    if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' }).createIndex('byClientYm', ['clientId', 'ym']);
    if (!db.objectStoreNames.contains(HANDLES)) db.createObjectStore(HANDLES);
  };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});
const txDone = (t) => new Promise((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); });
const reqResult = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
async function putPhoto(p) { const db = await dbReady; const t = db.transaction(STORE, 'readwrite'); t.objectStore(STORE).put(p); return txDone(t); }
async function deletePhoto(id) { const db = await dbReady; const t = db.transaction(STORE, 'readwrite'); t.objectStore(STORE).delete(id); return txDone(t); }
async function listPhotos(clientId, ym) {
  const db = await dbReady;
  const rows = await reqResult(db.transaction(STORE).objectStore(STORE).index('byClientYm').getAll([clientId, ym]));
  rows.forEach((r) => { if (r.nodeId === undefined) r.nodeId = null; });
  return rows.sort((a, b) => a.takenAt - b.takenAt);
}
async function allPhotosMeta() {
  // 件数の集計用（画像本体は使わない）
  const db = await dbReady;
  const rows = await reqResult(db.transaction(STORE).objectStore(STORE).getAll());
  return rows.map((r) => ({ id: r.id, clientId: r.clientId, ym: r.ym, nodeId: r.nodeId ?? null }));
}
async function deletePhotosOfClient(clientId) {
  const db = await dbReady; const t = db.transaction(STORE, 'readwrite'); const st = t.objectStore(STORE);
  (await reqResult(st.getAll())).filter((p) => p.clientId === clientId).forEach((p) => st.delete(p.id));
  return txDone(t);
}
async function getHandle(clientId) { const db = await dbReady; return reqResult(db.transaction(HANDLES).objectStore(HANDLES).get(clientId)); }
async function setHandle(clientId, h) { const db = await dbReady; const t = db.transaction(HANDLES, 'readwrite'); t.objectStore(HANDLES).put(h, clientId); return txDone(t); }
async function deleteHandle(clientId) { const db = await dbReady; const t = db.transaction(HANDLES, 'readwrite'); t.objectStore(HANDLES).delete(clientId); return txDone(t); }

// ================================================================ 画面切り替え
const screens = ['home', 'dest', 'camera', 'review', 'progress', 'settings', 'client'];
let currentScreen = 'home';
function show(name) {
  if (currentScreen === 'camera' && name !== 'camera') stopCamera();
  screens.forEach((s) => $(`#screen-${s}`).classList.toggle('hidden', s !== name));
  currentScreen = name;
  window.scrollTo(0, 0);
  ({ home: renderHome, dest: renderDest, review: renderReview, settings: renderSettings, camera: startCamera })[name]?.();
}

// いま選んでいる関与先・分類・年月
const sel = { clientId: null, nodeId: null, stack: [] }; // stack = 保存先選択画面で開いている分類のID列
let ym = currentYm();
const selClient = () => clientById(sel.clientId);

// ================================================================ 1. 関与先を選ぶ
async function renderHome() {
  const has = settings.clients.length > 0;
  $('#home-empty').classList.toggle('hidden', has);
  $('#inp-ym').value = ym;
  const meta = await allPhotosMeta();
  $('#client-cards').replaceChildren(...settings.clients.map((c) => {
    const n = meta.filter((p) => p.clientId === c.id && p.ym === ym).length;
    const b = el('button', {},
      el('div', { className: 'c-main' }, el('div', { className: 'c-title', textContent: `${c.code}　${c.name}` }), el('div', { className: 'c-sub', textContent: destText(c) })),
      ...(n ? [el('span', { className: 'badge', textContent: `未保存 ${n}` })] : []),
      el('span', { className: 'chev', textContent: '›' }));
    applyClientColor(b, c);
    b.addEventListener('click', () => chooseClient(c.id));
    return el('li', {}, b);
  }));
}
function chooseClient(id) {
  const c = clientById(id);
  if (!c) return;
  sel.clientId = id; sel.nodeId = null; sel.stack = [];
  if (c.tree.length === 0) show('camera'); else show('dest');
}

// ================================================================ 2. 保存先（分類）を選ぶ
let destBusy = false; // 画面の切り替え中は一覧のタップを受け付けない
async function renderDest() {
  const c = selClient();
  if (!c) { show('home'); return; }
  // 開いていた分類が消えていたら、いちばん上に戻す
  if (sel.stack.length && !findPath(c.tree, sel.stack[sel.stack.length - 1])) sel.stack = [];
  const trail = sel.stack.length ? findPath(c.tree, sel.stack[sel.stack.length - 1]) : [];
  const nodes = trail.length ? trail[trail.length - 1].children : c.tree;
  // 見出しと一覧を同時に切り替える（古い一覧を押し間違えないように、先に件数を読む）
  const meta = (await allPhotosMeta()).filter((p) => p.clientId === c.id && p.ym === ym);
  applyClientColor($('#dest-bar'), c);
  $('#dest-client').textContent = `${c.code}　${c.name}`;
  $('#dest-path').textContent = trail.length ? trail.map((n) => n.name).join(' › ') : `${ym}　保存先を選ぶ`;
  $('#dest-guide').textContent = trail.length ? `「${trail[trail.length - 1].name}」の中から選んでください` : '保存先を選んでください';
  renderCrumbs(c, trail);
  $('#dest-count').textContent = meta.length;
  $('#node-list').replaceChildren(...nodes.map((n) => {
    const ids = new Set(subtreeIds(n));
    const count = meta.filter((p) => ids.has(p.nodeId)).length;
    const hasKids = n.children?.length > 0;
    const b = el('button', {},
      el('div', { className: 'c-main' }, el('div', { className: 'c-title', textContent: n.name }),
        el('div', { className: 'c-sub', textContent: hasKids ? `${n.children.length}個の分類` : 'ここに撮影' })),
      ...(count ? [el('span', { className: 'badge', textContent: `未保存 ${count}` })] : []),
      el('span', { className: 'chev', textContent: hasKids ? '›' : '📷' }));
    applyClientColor(b, c);
    b.addEventListener('click', () => {
      if (destBusy) return;
      if (hasKids) { sel.stack.push(n.id); destBusy = true; renderDest().finally(() => { destBusy = false; }); window.scrollTo(0, 0); } else { sel.nodeId = n.id; show('camera'); }
    });
    return el('li', {}, b);
  }));
}
// 階層リンク：関与先一覧 › 関与先（いちばん上） › 分類 › … 。いまいる階層以外は1回のタップでそこへ移る
function renderCrumbs(c, trail) {
  const items = [
    { label: '関与先一覧', go: () => show('home') },
    { label: c.code, go: () => goToLevel([]) },
    ...trail.map((n, i) => ({ label: n.name, go: () => goToLevel(trail.slice(0, i + 1).map((x) => x.id)) })),
  ];
  const nav = $('#crumbs');
  nav.replaceChildren(...items.flatMap((it, i) => {
    const last = i === items.length - 1;
    const b = el('button', { type: 'button', textContent: it.label, className: last ? 'current' : '' });
    if (last) b.setAttribute('aria-current', 'page'); else b.addEventListener('click', it.go);
    return i ? [el('span', { className: 'sep', textContent: '›' }), b] : [b];
  }));
  applyClientColor(nav, c);
  nav.scrollLeft = nav.scrollWidth; // 深い階層でも、いまいる場所が見えるように右端へ
}
function goToLevel(stack) {
  if (destBusy) return;
  sel.stack = stack;
  destBusy = true;
  renderDest().finally(() => { destBusy = false; });
  window.scrollTo(0, 0);
}
function destBack() {
  if (sel.stack.length) { sel.stack.pop(); renderDest(); } else show('home');
}

// ================================================================ 3. 撮影
let stream = null;
let busy = false;
let shotCount = 0;
let thumbUrl = null;
let wakeLock = null;
let splashTimer = null;

function renderCamBanner() {
  const c = selClient();
  applyClientColor($('#screen-camera'), c);
  $('#cam-client').textContent = c ? `${c.code}　${c.name}` : '';
  $('#cam-path').textContent = c ? `${pathLabel(c, sel.nodeId)}　/　${ym}` : '';
}
function showSplash() {
  const c = selClient();
  const s = $('#splash');
  $('#splash-client').textContent = `${c.code}　${c.name}`;
  $('#splash-path').textContent = pathLabel(c, sel.nodeId);
  $('#splash-ym').textContent = `${ym.replace('-', '年')}月分`;
  s.classList.remove('hidden', 'fade');
  clearTimeout(splashTimer);
  splashTimer = setTimeout(() => { s.classList.add('fade'); splashTimer = setTimeout(() => s.classList.add('hidden'), 400); }, 1600);
}
async function startCamera() {
  const c = selClient();
  if (!c) { show('home'); return; }
  renderCamBanner();
  showSplash();
  $('#cam-error').classList.add('hidden');
  $('#cam-thumb-img').removeAttribute('src');
  shotCount = (await allPhotosMeta()).filter((p) => p.clientId === c.id && p.ym === ym && p.nodeId === sel.nodeId).length;
  $('#cam-count').textContent = shotCount;
  if (!navigator.mediaDevices?.getUserMedia) { showCamError('このブラウザではカメラを使えません。HTTPSのページで開いているか確認してください。'); return; }
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 4096 }, height: { ideal: 4096 } } });
    if (currentScreen !== 'camera') { stopCamera(); return; }
    const video = $('#video');
    video.srcObject = stream;
    await video.play().catch(() => {});
    const track = stream.getVideoTracks()[0];
    const caps = track.getCapabilities ? track.getCapabilities() : {};
    $('#btn-torch').classList.toggle('hidden', !caps.torch);
    try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* 任意 */ }
    resetLive();
    renderAutoButton();
    startLive();
    const hint = $('#tap-hint');
    hint.classList.remove('fade');
    setTimeout(() => hint.classList.add('fade'), 3500);
  } catch (e) {
    showCamError(e.name === 'NotAllowedError' ? 'カメラの使用が許可されていません。ブラウザの設定でカメラを許可してください。' : `カメラを起動できませんでした（${e.name || e.message}）`);
  }
}
function showCamError(msg) { const e = $('#cam-error'); e.textContent = msg; e.classList.remove('hidden'); }
function stopCamera() {
  stopLive();
  if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
  $('#video').srcObject = null;
  torchOn = false;
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
}
let torchOn = false;
async function toggleTorch() {
  const track = stream?.getVideoTracks()[0];
  if (!track) return;
  try { torchOn = !torchOn; await track.applyConstraints({ advanced: [{ torch: torchOn }] }); } catch { toast('ライトを切り替えられませんでした'); }
}
function splashShowing() { const s = $('#splash'); return !s.classList.contains('hidden') && !s.classList.contains('fade'); }
let lastCrop = null; // 直近の切り出し結果（設定画面に表示。うまくいかないときの調査用）
async function capture() {
  const video = $('#video');
  const c = selClient();
  if (busy || !stream || !video.videoWidth || !c || splashShowing()) return;
  busy = true;
  // 手動で撮ったときも「直前に撮った画面」として覚え、自動シャッターが同じレシートを撮り直さないようにする
  markShot();
  try {
    // 切り出しのため、高めの解像度で取り込む（長辺3200pxまで。iPhoneのメモリ上限対策）
    const scale = Math.min(1, 3200 / Math.max(video.videoWidth, video.videoHeight));
    const canvas = $('#canvas');
    canvas.width = Math.round(video.videoWidth * scale); canvas.height = Math.round(video.videoHeight * scale);
    canvas.getContext('2d', { willReadFrequently: true }).drawImage(video, 0, 0, canvas.width, canvas.height);
    const flash = $('#flash');
    flash.classList.add('on');
    requestAnimationFrame(() => requestAnimationFrame(() => flash.classList.remove('on')));
    navigator.vibrate?.(30);
    await new Promise((r) => setTimeout(r, 30)); // 光る演出を先に出す
    const q = Number(settings.quality);
    const toJpeg = (cv) => new Promise((r) => cv.toBlob(r, 'image/jpeg', q));
    let out = { canvas: null, ok: false };
    let cropTried = false; let cropError = '';
    const t0 = performance.now();
    if (settings.autoCrop) {
      cropTried = true;
      try { out = ReceiptCrop.cropLargest(canvas, settings.maxEdge); } catch (e) { cropError = e?.message || String(e); console.warn(e); }
    }
    if (!out.canvas) out.canvas = ReceiptCrop.downscale(canvas, settings.maxEdge);
    lastCrop = { at: new Date().toLocaleTimeString(), result: !cropTried ? 'オフ' : out.ok ? '成功' : cropError ? `エラー：${cropError}` : '見つからず',
      ms: Math.round(performance.now() - t0), cam: `${video.videoWidth}×${video.videoHeight}`, out: `${out.canvas.width}×${out.canvas.height}`, sep: window.__cropDebug?.sep };
    const blob = await toJpeg(out.canvas);
    if (!blob) throw new Error('画像を作れませんでした');
    const original = settings.keepOriginal && out.ok ? await toJpeg(ReceiptCrop.downscale(canvas, settings.maxEdge)) : null;
    await putPhoto({ id: uid(), clientId: c.id, nodeId: sel.nodeId, ym, takenAt: Date.now(), blob, original, cropped: out.ok, w: out.canvas.width, h: out.canvas.height });
    if (cropError) toast(`切り出し中にエラーが起きたので、写真全体を保存しました（${cropError}）`, 5000);
    else if (cropTried && !out.ok) toast('レシートを見つけられなかったので、写真全体を保存しました', 2500);
    if (out.canvas !== canvas) { out.canvas.width = 0; out.canvas.height = 0; } // メモリを早めに解放
    shotCount += 1;
    $('#cam-count').textContent = shotCount;
    if (thumbUrl) URL.revokeObjectURL(thumbUrl);
    thumbUrl = URL.createObjectURL(blob);
    $('#cam-thumb-img').src = thumbUrl;
  } catch (e) {
    toast(`保存に失敗しました：${e.message}`);
  } finally {
    busy = false;
  }
}
function camClose() { const c = selClient(); show(c && c.tree.length ? 'dest' : 'home'); }

// ================================================================ ライブ認識と自動シャッター
// カメラ映像を 0.15 秒ごとに小さく取り込み、レシートの四隅を探して画面に描く。
// 自動シャッターは、次の3つがそろったら撮影する。
//  1) レシートが見つかっている
//  2) 四隅の位置が一定時間ほぼ動いていない（手持ちの細かな揺れは許す）
//  3) 前に撮ったレシートとは別のもの（いったん取り除いたか、別のレシートに替えた）
const AUTO = {
  intervalMs: 150,
  previewSize: 360,  // 認識に使う縮小サイズ（長辺）
  stableMs: 700,     // 止まってから撮るまでの時間
  moveTol: 0.04,     // 四隅のずれの許容（レシートの対角線に対する割合）
  changeMin: 16,     // 前に撮ったレシートとの見た目の違い。これ以上なら別のレシート
  goneTicks: 2,      // 何回続けて見えなければ「取り除いた」とみなすか
  cooldownMs: 1200,  // 撮影後、次を撮るまで最低限あける時間
};
const previewCanvas = document.createElement('canvas');
let liveTimer = null; let liveQuad = null; let liveK = 1; let liveHist = [];
let lastSig = null; let armed = true; let goneCount = 0; let lastShotAt = -Infinity;
window.__autoDebug = null;

const liveOn = () => settings.autoShutter || settings.autoCrop;
function grabPreview() {
  const v = $('#video');
  if (!v.videoWidth) return false;
  liveK = Math.min(1, AUTO.previewSize / Math.max(v.videoWidth, v.videoHeight));
  previewCanvas.width = Math.round(v.videoWidth * liveK); previewCanvas.height = Math.round(v.videoHeight * liveK);
  previewCanvas.getContext('2d', { willReadFrequently: true }).drawImage(v, 0, 0, previewCanvas.width, previewCanvas.height);
  return true;
}
// レシートの見た目の要約（16×32の白黒・明るさをそろえる）。別のレシートに替えたかの判定に使う
const sigCanvas = document.createElement('canvas'); sigCanvas.width = 16; sigCanvas.height = 32;
function signature(quad) {
  const small = ReceiptCrop.warpQuad(previewCanvas, quad, 64);
  const x = sigCanvas.getContext('2d', { willReadFrequently: true });
  x.setTransform(1, 0, 0, 1, 0, 0);
  if (small.width > small.height) { x.translate(16, 0); x.rotate(Math.PI / 2); x.drawImage(small, 0, 0, 32, 16); } else x.drawImage(small, 0, 0, 16, 32);
  const d = x.getImageData(0, 0, 16, 32).data; const g = new Float32Array(512); let m = 0;
  for (let i = 0; i < 512; i++) { g[i] = d[i * 4] * 0.299 + d[i * 4 + 1] * 0.587 + d[i * 4 + 2] * 0.114; m += g[i]; }
  m /= 512; for (let i = 0; i < 512; i++) g[i] -= m;
  return g;
}
const sigDiff = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };
const quadDiag = (q) => Math.hypot(q[0][0] - q[2][0], q[0][1] - q[2][1]);
const quadShift = (a, b) => Math.max(...a.map((p, i) => Math.hypot(p[0] - b[i][0], p[1] - b[i][1])));

const LIVE_TEXT = {
  none: 'レシートを黒い下敷きの上に置いてください',
  moving: 'レシートを認識しました。手を止めてください',
  steady: 'そのまま…',
  shot: '撮影しました',
  same: '撮影済みです。次のレシートに替えてください',
};
function liveTick() {
  liveTimer = null;
  if (currentScreen !== 'camera' || !stream || !liveOn()) { drawOverlay(null); return; }
  if (!splashShowing() && grabPreview()) {
    const now = performance.now();
    let q = null;
    try { q = ReceiptCrop.detect(previewCanvas, AUTO.previewSize)[0]?.quad || null; } catch (e) { console.warn(e); }
    liveQuad = q;
    let stableFor = 0; let diff = null;
    if (!q) {
      goneCount += 1; liveHist = [];
      if (goneCount >= AUTO.goneTicks) armed = true; // レシートを取り除いた
    } else {
      goneCount = 0;
      liveHist.push({ t: now, q });
      while (liveHist.length && now - liveHist[0].t > AUTO.stableMs * 2) liveHist.shift();
      // 四隅が許容範囲に収まり続けている時間
      const tol = Math.max(AUTO.moveTol * quadDiag(q), 3);
      let since = now;
      for (let i = liveHist.length - 1; i >= 0; i--) { if (quadShift(liveHist[i].q, q) > tol) break; since = liveHist[i].t; }
      stableFor = now - since;
      if (!armed && lastSig) { diff = sigDiff(signature(q), lastSig); if (diff >= AUTO.changeMin) armed = true; } // 別のレシートに替えた
    }
    const cooled = now - lastShotAt >= AUTO.cooldownMs;
    const progress = q && armed && cooled ? Math.min(1, stableFor / AUTO.stableMs) : 0;
    const state = !cooled ? 'shot' : !q ? 'none' : !armed ? 'same' : stableFor < 150 ? 'moving' : 'steady';
    window.__autoDebug = { found: Boolean(q), armed, stableFor: Math.round(stableFor), diff: diff == null ? null : Math.round(diff), state };
    if (settings.autoShutter) {
      $('#auto-text').textContent = LIVE_TEXT[state];
      $('#auto-bar').style.width = `${Math.round(progress * 100)}%`;
    }
    drawOverlay(q, state, progress);
    if (settings.autoShutter && progress >= 1 && !busy) capture();
  }
  liveTimer = setTimeout(liveTick, AUTO.intervalMs);
}
// 認識したレシートの四隅を、映像の上に描く（video は object-fit: cover）
function drawOverlay(q, state, progress) {
  const ov = $('#overlay'); const v = $('#video');
  const cw = ov.clientWidth; const ch = ov.clientHeight; const dpr = window.devicePixelRatio || 1;
  if (ov.width !== Math.round(cw * dpr) || ov.height !== Math.round(ch * dpr)) { ov.width = Math.round(cw * dpr); ov.height = Math.round(ch * dpr); }
  const x = ov.getContext('2d');
  x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, cw, ch);
  if (!q || !v.videoWidth) return;
  const s = Math.max(cw / v.videoWidth, ch / v.videoHeight);
  const dx = (cw - v.videoWidth * s) / 2; const dy = (ch - v.videoHeight * s) / 2;
  const pts = q.map((p) => [(p[0] / liveK) * s + dx, (p[1] / liveK) * s + dy]);
  const color = { steady: '#f2c744', shot: '#4cd07d', same: 'rgba(255,255,255,.55)', moving: '#ffffff' }[state] || '#ffffff';
  x.beginPath(); pts.forEach((p, i) => (i ? x.lineTo(p[0], p[1]) : x.moveTo(p[0], p[1]))); x.closePath();
  x.fillStyle = state === 'steady' ? `rgba(242,199,68,${0.12 + 0.25 * (progress || 0)})` : state === 'shot' ? 'rgba(76,208,125,.25)' : 'rgba(255,255,255,.08)';
  x.fill();
  x.lineWidth = 4; x.lineJoin = 'round'; x.strokeStyle = color; x.setLineDash(state === 'same' ? [10, 8] : []); x.stroke();
}
// 撮影した瞬間に呼ぶ：いま写っているレシートを「撮影済み」として覚える
function markShot() {
  lastShotAt = performance.now(); liveHist = [];
  lastSig = liveQuad ? signature(liveQuad) : null;
  armed = !lastSig; // 見た目を覚えられなかったときは、次もすぐ撮れるようにする
}
function resetLive() { liveHist = []; liveQuad = null; lastSig = null; armed = true; goneCount = 0; lastShotAt = -Infinity; }
function startLive() {
  $('#auto-status').classList.toggle('hidden', !settings.autoShutter);
  $('#guide').classList.toggle('hidden', liveOn());
  if (liveOn() && !liveTimer) liveTimer = setTimeout(liveTick, AUTO.intervalMs);
}
function stopLive() { if (liveTimer) { clearTimeout(liveTimer); liveTimer = null; } $('#auto-status').classList.add('hidden'); drawOverlay(null); }
function renderAutoButton() { const b = $('#btn-auto'); b.textContent = settings.autoShutter ? '自動 ON' : '自動 OFF'; b.setAttribute('aria-pressed', String(settings.autoShutter)); }
function toggleAuto() {
  settings.autoShutter = !settings.autoShutter; saveSettings(); renderAutoButton();
  liveHist = [];
  if (stream) { stopLive(); startLive(); }
}

// ================================================================ 4. 確認
let reviewUrls = [];
let viewerPhoto = null;
async function renderReview() {
  const c = selClient();
  if (!c) { show('home'); return; }
  applyClientColor($('#review-bar'), c);
  $('#review-client').textContent = `${c.code}　${c.name}`;
  $('#review-sub').textContent = `${ym}　→ ${destText(c)}`;
  reviewUrls.forEach((u) => URL.revokeObjectURL(u)); reviewUrls = [];
  const photos = await listPhotos(c.id, ym);
  $('#review-empty').classList.toggle('hidden', photos.length > 0);
  $('#btn-save').disabled = photos.length === 0;
  $('#btn-save').textContent = photos.length ? `${photos.length}枚を保存する` : '保存する';
  // 分類ごとにまとめる（分類の並び順。分類なし・消えた分類は最後）
  const order = [...leaves(c).map((n) => n.id), null];
  const groups = new Map();
  photos.forEach((p) => { const k = p.nodeId; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(p); });
  const keys = [...groups.keys()].sort((a, b) => (order.indexOf(a) === -1 ? 999 : order.indexOf(a)) - (order.indexOf(b) === -1 ? 999 : order.indexOf(b)));
  let n = 0;
  $('#review-groups').replaceChildren(...keys.map((k) => {
    const list = groups.get(k);
    const head = el('h3', { textContent: pathLabel(c, k) }, el('small', { textContent: `${list.length}枚${k === sel.nodeId ? '・いま撮影中' : ''}` }));
    applyClientColor(head, c);
    const grid = el('div', { className: 'grid' }, ...list.map((p) => {
      n += 1;
      const url = URL.createObjectURL(p.blob); reviewUrls.push(url);
      const b = el('button', {}, el('img', { src: url, alt: `${n}枚目`, loading: 'lazy' }), el('span', { textContent: n }),
        ...(p.cropped === false ? [el('em', { className: 'nocrop', textContent: '未切り出し' })] : []));
      b.addEventListener('click', () => openViewer(p, url));
      return b;
    }));
    return el('div', { className: `group${k === sel.nodeId ? ' current' : ''}` }, head, grid);
  }));
}
function openViewer(photo, url) {
  viewerPhoto = photo;
  $('#viewer-img').src = url;
  // 付け替え先：すべての関与先の、選べる保存先
  const s = $('#sel-move');
  s.replaceChildren(...settings.clients.map((c) => {
    const g = el('optgroup', { label: `${c.code} ${c.name}` });
    const opts = c.tree.length ? leaves(c).map((n) => [n.id, pathLabel(c, n.id)]) : [[null, '（分類なし）']];
    opts.forEach(([id, label]) => g.append(el('option', { value: `${c.id}|${id || ''}`, textContent: `${c.code}：${label}` })));
    return g;
  }));
  const cur = `${photo.clientId}|${photo.nodeId || ''}`;
  if (![...s.options].some((o) => o.value === cur)) s.prepend(el('option', { value: cur, textContent: `（いまの分類：${pathLabel(selClient(), photo.nodeId)}）` }));
  s.value = cur;
  $('#viewer').classList.remove('hidden');
}
// 確認画面で90度ずつ回転（右回り）。上下逆さ・横向きに切り出されたとき用
let rotating = false;
async function rotateViewerPhoto() {
  if (!viewerPhoto || rotating) return; // 連打しても1回ずつ順番に回す
  rotating = true;
  try { await rotateOnce(); } finally { rotating = false; }
}
async function rotateOnce() {
  const rot = async (blob) => {
    const bmp = await createImageBitmap(blob);
    const cv = el('canvas', { width: bmp.height, height: bmp.width });
    const ctx = cv.getContext('2d');
    ctx.translate(cv.width, 0); ctx.rotate(Math.PI / 2); ctx.drawImage(bmp, 0, 0);
    return new Promise((r) => cv.toBlob(r, 'image/jpeg', Number(settings.quality)));
  };
  viewerPhoto.blob = await rot(viewerPhoto.blob);
  if (viewerPhoto.original) viewerPhoto.original = await rot(viewerPhoto.original);
  await putPhoto(viewerPhoto);
  await renderReview(); // 一覧を作り直してから、拡大表示用の画像を付け直す
  if (viewerUrl) URL.revokeObjectURL(viewerUrl);
  viewerUrl = URL.createObjectURL(viewerPhoto.blob);
  $('#viewer-img').src = viewerUrl;
}
let viewerUrl = null; // 回転後の拡大表示用（一覧の作り直しで消されないよう別に持つ）
function closeViewer() { if (viewerUrl) { URL.revokeObjectURL(viewerUrl); viewerUrl = null; } viewerPhoto = null; $('#viewer').classList.add('hidden'); $('#viewer-img').removeAttribute('src'); }
async function movePhoto(value) {
  if (!viewerPhoto) return;
  const [clientId, nodeId] = value.split('|');
  const c = clientById(clientId);
  viewerPhoto.clientId = clientId; viewerPhoto.nodeId = nodeId || null;
  await putPhoto(viewerPhoto);
  toast(`${c.code} ${c.name}：${pathLabel(c, viewerPhoto.nodeId)} に移しました`);
  closeViewer();
  renderReview();
}

// ================================================================ Google（認証・Picker・Drive）
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const scriptCache = {};
function loadScript(src) {
  if (!scriptCache[src]) {
    scriptCache[src] = new Promise((res, rej) => {
      const s = document.createElement('script'); s.src = src; s.async = true;
      s.onload = () => res(); s.onerror = () => { delete scriptCache[src]; rej(new Error(`読み込みに失敗しました: ${src}`)); };
      document.head.appendChild(s);
    });
  }
  return scriptCache[src];
}
function googleConfigured() { return Boolean(CFG.googleClientId && CFG.googleApiKey && CFG.googleAppId); }
// 関与先ごとに別のGoogleアカウントを使えるよう、トークンは関与先IDごとにメモリで持つ
const gTokens = new Map();
const tokenValid = (key) => { const t = gTokens.get(key); return t && Date.now() < t.exp - 60_000; };
// ボタンを押した直後に同期的に呼ぶこと（ログイン画面がブロックされないように）
function getToken(key, account) {
  if (tokenValid(key)) return Promise.resolve(gTokens.get(key).token);
  if (!googleConfigured()) return Promise.reject(new Error('Googleドライブの設定（config.js）が入っていません'));
  const go = () => new Promise((resolve, reject) => {
    const client = google.accounts.oauth2.initTokenClient({
      client_id: CFG.googleClientId,
      scope: SCOPE,
      hint: account || undefined,
      prompt: account ? '' : 'select_account',
      callback: (r) => {
        if (r.error) { reject(new Error(r.error_description || r.error)); return; }
        gTokens.set(key, { token: r.access_token, exp: Date.now() + (Number(r.expires_in) || 3600) * 1000 });
        updateGoogleStatus();
        resolve(r.access_token);
      },
      error_callback: (e) => reject(new Error(e.type === 'popup_closed' ? 'Googleのログインが閉じられました' : (e.message || 'Googleのログインに失敗しました'))),
    });
    client.requestAccessToken();
  });
  return window.google?.accounts?.oauth2 ? go() : loadScript('https://accounts.google.com/gsi/client').then(go);
}
function googleLogout() {
  if (window.google?.accounts?.oauth2) gTokens.forEach((t) => google.accounts.oauth2.revoke(t.token, () => {}));
  gTokens.clear(); folderCache.clear(); updateGoogleStatus();
  toast('Googleの接続をすべて解除しました');
}
function updateGoogleStatus() {
  const e = $('#google-status');
  if (!googleConfigured()) e.textContent = 'config.js が未設定のため、Googleドライブは使えません。';
  else {
    const n = [...gTokens.keys()].filter(tokenValid).length;
    e.textContent = n ? `${n}件の関与先でGoogleに接続中（アプリを閉じると解除されます）` : '未接続（保存時にログインを求めます）';
  }
}
async function pickFolder(key, account) {
  const token = await getToken(key, account);
  await loadScript('https://apis.google.com/js/api.js');
  await new Promise((res, rej) => gapi.load('picker', { callback: res, onerror: () => rej(new Error('Pickerを読み込めませんでした')) }));
  return new Promise((resolve) => {
    const P = google.picker;
    const mine = new P.DocsView(P.ViewId.FOLDERS).setIncludeFolders(true).setSelectFolderEnabled(true).setMimeTypes('application/vnd.google-apps.folder');
    const shared = new P.DocsView(P.ViewId.FOLDERS).setIncludeFolders(true).setSelectFolderEnabled(true).setEnableDrives(true).setMimeTypes('application/vnd.google-apps.folder');
    new P.PickerBuilder().addView(mine).addView(shared).enableFeature(P.Feature.SUPPORT_DRIVES)
      .setOAuthToken(token).setDeveloperKey(CFG.googleApiKey).setAppId(CFG.googleAppId)
      .setLocale('ja').setTitle('保存先フォルダを選んでください')
      .setCallback((data) => {
        const action = data[P.Response.ACTION];
        if (action === P.Action.PICKED) { const d = data[P.Response.DOCUMENTS][0]; resolve({ id: d[P.Document.ID], name: d[P.Document.NAME] }); } else if (action === P.Action.CANCEL) resolve(null);
      })
      .build().setVisible(true);
  });
}
async function gfetch(token, url, opts = {}) {
  const r = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: `Bearer ${token}` } });
  if (r.status === 401) throw Object.assign(new Error('Googleの接続が切れました。もう一度「保存」を押してください'), { fatal: true, expired: true });
  if (!r.ok) {
    let msg = `HTTP ${r.status}`;
    try { const j = await r.json(); msg = j.error?.message || msg; } catch { /* 本文なし */ }
    throw Object.assign(new Error(`Googleドライブ: ${msg}`), { fatal: r.status === 403 || r.status === 404 });
  }
  return r.json();
}
const DRIVE = 'https://www.googleapis.com/drive/v3/files';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const qEsc = (s) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
async function findChild(token, parentId, name, mime) {
  const q = `name = '${qEsc(name)}' and '${qEsc(parentId)}' in parents and trashed = false${mime ? ` and mimeType = '${mime}'` : ''}`;
  const params = new URLSearchParams({ q, fields: 'files(id,name)', pageSize: '1', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true' });
  return (await gfetch(token, `${DRIVE}?${params}`)).files?.[0] || null;
}
const folderCache = new Map();
async function ensureFolder(token, parentId, name) {
  const key = `${parentId}/${name}`;
  if (folderCache.has(key)) return folderCache.get(key);
  let f = await findChild(token, parentId, name, FOLDER_MIME);
  if (!f) {
    f = await gfetch(token, `${DRIVE}?supportsAllDrives=true&fields=id,name`, {
      method: 'POST', headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] }),
    });
  }
  folderCache.set(key, f.id);
  return f.id;
}
async function uploadFile(token, folderId, name, blob) {
  const boundary = `receiptapp${Math.random().toString(36).slice(2)}`;
  const meta = JSON.stringify({ name, parents: [folderId], mimeType: 'image/jpeg' });
  const body = new Blob([`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n`, `--${boundary}\r\nContent-Type: image/jpeg\r\n\r\n`, blob, `\r\n--${boundary}--`]);
  return gfetch(token, 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name', {
    method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body,
  });
}

// ================================================================ PCのフォルダ（File System Access API）
const localSupported = () => 'showDirectoryPicker' in window;
// ボタンを押した直後に呼ぶこと（許可の確認画面を出すため）
async function ensureLocalPermission(clientId) {
  const h = await getHandle(clientId);
  if (!h) throw new Error('PCのフォルダが選ばれていません（設定 → 関与先）');
  const opts = { mode: 'readwrite' };
  if ((await h.queryPermission?.(opts)) === 'granted') return h;
  if ((await h.requestPermission?.(opts)) === 'granted') return h;
  throw new Error('PCのフォルダへの書き込みが許可されませんでした');
}
async function localDir(root, segs) { let d = root; for (const s of segs) d = await d.getDirectoryHandle(s, { create: true }); return d; }
async function localExists(dir, name) { try { await dir.getFileHandle(name); return true; } catch { return false; } }
async function localWrite(dir, name, blob) { const fh = await dir.getFileHandle(name, { create: true }); const w = await fh.createWritable(); await w.write(blob); await w.close(); }

// ================================================================ ZIP（無圧縮・外部ライブラリなし）
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(bytes) { let c = 0xffffffff; for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function dosTime(ms) { const d = new Date(ms); return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2), date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() }; }
async function makeZip(entries) {
  const enc = new TextEncoder(); const parts = []; const central = []; let offset = 0;
  for (const e of entries) {
    const data = new Uint8Array(await e.blob.arrayBuffer()); const name = enc.encode(e.name); const crc = crc32(data); const { time, date } = dosTime(e.date);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true);
    lh.setUint16(10, time, true); lh.setUint16(12, date, true); lh.setUint32(14, crc, true);
    lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true); lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
    parts.push(lh.buffer, name, data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true);
    ch.setUint16(10, 0, true); ch.setUint16(12, time, true); ch.setUint16(14, date, true); ch.setUint32(16, crc, true);
    ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true); ch.setUint16(28, name.length, true); ch.setUint32(42, offset, true);
    central.push(ch.buffer, name);
    offset += 30 + name.length + data.length;
  }
  const cdSize = central.reduce((s, b) => s + b.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true); end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
}

// ================================================================ 保存先アダプタ
// 保存先の中の構成：レシート / 年月 / 未処理 / 分類… / ファイル
const baseSegs = (ym) => ['レシート', ym, '未処理'];
const photoSegs = (c, p) => pathNames(c, p.nodeId).map(safeSeg);
const adapters = {
  gdrive: {
    async save(c, ym, photos, ui, prep) {
      if (!c.dest.folderId) throw new Error('Googleドライブのフォルダが選ばれていません（設定 → 関与先）');
      const token = prep;
      const seqs = new Map();
      for (const p of photos) {
        try {
          let folder = c.dest.folderId;
          for (const s of [...baseSegs(ym), ...photoSegs(c, p)]) folder = await ensureFolder(token, folder, s);
          let seq = seqs.get(folder) || 1;
          let name = fileNameFor(p, c.code, seq);
          while (await findChild(token, folder, name)) { seq += 1; name = fileNameFor(p, c.code, seq); }
          for (const [n, b] of filesOf(p, name)) await uploadFile(token, folder, n, b);
          seqs.set(folder, seq + 1);
          await deletePhoto(p.id); ui.done(p);
        } catch (e) {
          if (e.expired) gTokens.delete(c.id);
          ui.fail(p, e); if (e.fatal) return;
        }
      }
    },
  },
  local: {
    async save(c, ym, photos, ui, prep) {
      const root = prep;
      const seqs = new Map();
      for (const p of photos) {
        try {
          const segs = [...baseSegs(ym), ...photoSegs(c, p)];
          const dir = await localDir(root, segs);
          const key = segs.join('/');
          let seq = seqs.get(key) || 1;
          let name = fileNameFor(p, c.code, seq);
          while (await localExists(dir, name)) { seq += 1; name = fileNameFor(p, c.code, seq); }
          for (const [n, b] of filesOf(p, name)) await localWrite(dir, n, b);
          seqs.set(key, seq + 1);
          await deletePhoto(p.id); ui.done(p);
        } catch (e) {
          ui.fail(p, e); if (e.name === 'NotAllowedError' || e.name === 'NotFoundError') return;
        }
      }
    },
  },
  share: {
    async save(c, ym, photos, ui) {
      // 共有シートではフォルダを作れないので、分類をファイル名に入れる
      const files = photos.flatMap((p, i) => filesOf(p, fileNameFor(p, c.code, i + 1, photoSegs(c, p).join('-'))).map(([n, b]) => new File([b], n, { type: 'image/jpeg', lastModified: p.takenAt })));
      if (!navigator.canShare || !navigator.canShare({ files })) throw new Error('この端末・ブラウザでは共有シートで画像を送れません。保存先を「端末に保存」にしてください');
      await ui.action(`${files.length}枚の画像を送る準備ができました。送り先のアプリ（ファイル、OneDrive、Dropboxなど）を選んでください。ファイル名に分類が入っています。`, '共有シートを開く');
      try { await navigator.share({ files, title: `${c.name} レシート ${ym}` }); } catch (e) {
        if (e.name === 'AbortError') throw new Error('共有がキャンセルされました。画像は端末に残っています');
        throw e;
      }
      for (const p of photos) { await deletePhoto(p.id); ui.done(p); }
    },
  },
  download: {
    async save(c, ym, photos, ui) {
      const seqs = new Map();
      const entries = photos.map((p) => {
        const dir = [`${safeCode(c.code)}_${safeSeg(c.name)}`, ...baseSegs(ym), ...photoSegs(c, p)].join('/');
        const seq = seqs.get(dir) || 1; seqs.set(dir, seq + 1);
        return filesOf(p, `${dir}/${fileNameFor(p, c.code, seq)}`).map(([name, blob]) => ({ name, blob, date: p.takenAt }));
      }).flat();
      const zip = await makeZip(entries);
      const url = URL.createObjectURL(zip);
      const a = el('a', { href: url, download: `${safeCode(c.code)}_${ym}_receipts.zip` });
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      await ui.action('ZIPファイルをダウンロードしました。端末の「ダウンロード」に保存されたのを確かめてから、端末内の一時データを消してください。', 'ダウンロードを確認したので消す');
      for (const p of photos) { await deletePhoto(p.id); ui.done(p); }
    },
  },
};

// ================================================================ 5. 保存の実行
let saving = false;
async function startSave() {
  if (saving) return;
  const c = selClient();
  if (!c) return;
  // ログイン・許可の画面はタップ直後に開く必要があるので、最初に呼ぶ
  let prepPromise = null;
  if (c.dest.type === 'gdrive') prepPromise = getToken(c.id, c.dest.account);
  if (c.dest.type === 'local') prepPromise = localSupported() ? ensureLocalPermission(c.id) : Promise.reject(new Error('この端末では「PCのフォルダ」に保存できません。PCのChrome・Edgeで開くか、保存先を変えてください'));
  saving = true;
  show('progress');
  applyClientColor($('#prog-bar-head'), c);
  $('#prog-client').textContent = `${c.code}　${c.name}`;
  $('#prog-dest').textContent = `${ym}　→ ${destText(c)}`;
  $('#prog-errors').replaceChildren();
  $('#prog-text').textContent = '準備中…';
  $('#prog-bar').style.width = '0';
  $('#btn-retry').classList.add('hidden');
  $('#prog-action').classList.add('hidden');
  $('#btn-prog-home').disabled = true;
  let ok = 0; let ng = 0; let total = 0;
  const update = () => { $('#prog-bar').style.width = total ? `${Math.round(((ok + ng) / total) * 100)}%` : '0'; $('#prog-text').textContent = `${ok + ng} / ${total} 枚（成功 ${ok}・失敗 ${ng}）`; };
  const addError = (msg) => $('#prog-errors').append(el('li', { textContent: msg }));
  const ui = {
    done: () => { ok += 1; update(); },
    fail: (p, e) => { ng += 1; update(); addError(`${pathLabel(c, p.nodeId)} ${stamp(p.takenAt)}：${e.message}`); },
    action: (msg, label) => new Promise((resolve) => {
      $('#prog-action-msg').textContent = msg;
      const btn = $('#btn-prog-action'); btn.textContent = label;
      $('#prog-action').classList.remove('hidden');
      btn.onclick = () => { btn.onclick = null; $('#prog-action').classList.add('hidden'); resolve(); };
    }),
  };
  try {
    const prep = prepPromise ? await prepPromise : null;
    const photos = await listPhotos(c.id, ym);
    total = photos.length; update();
    if (!total) { $('#prog-text').textContent = '保存する画像がありません'; return; }
    await adapters[c.dest.type].save(c, ym, photos, ui, prep);
  } catch (e) {
    addError(e.message);
  } finally {
    saving = false;
    $('#btn-prog-home').disabled = false;
    const left = (await listPhotos(c.id, ym)).length;
    $('#btn-retry').classList.toggle('hidden', left === 0);
    if (left === 0 && total > 0) $('#prog-text').textContent = `${total}枚すべて保存しました`;
    else if (left > 0) $('#prog-text').textContent += `　未保存 ${left} 枚は端末に残っています`;
  }
}

// ================================================================ 設定
function renderSettings() {
  $('#client-list').replaceChildren(...settings.clients.map((c) => {
    const info = el('div', {}, el('span', { textContent: `${c.code} ${c.name}` }), el('small', { textContent: `${destText(c)}／分類 ${leaves(c).length}件` }));
    info.style.borderLeft = `6px solid ${c.color}`; info.style.paddingLeft = '8px';
    const b = el('button', { className: 'btn', textContent: '編集' });
    b.addEventListener('click', () => openClient(c.id));
    return el('li', {}, info, b);
  }));
  $('#sel-maxedge').value = String(settings.maxEdge);
  $('#sel-quality').value = String(settings.quality);
  $('#chk-crop').checked = settings.autoCrop;
  $('#chk-original').checked = settings.keepOriginal;
  $('#chk-original').disabled = !settings.autoCrop;
  $('#crop-status').textContent = lastCrop
    ? `直近の切り出し（${lastCrop.at}）：${lastCrop.result}／${lastCrop.ms}ms／カメラ ${lastCrop.cam}／保存 ${lastCrop.out}${lastCrop.sep != null ? `／明暗差 ${lastCrop.sep}` : ''}`
    : '直近の切り出し：まだ撮影していません';
  updateGoogleStatus();
}
function exportSettings() {
  const data = { app: 'magonote-receipt-scanner', version: 4, exportedAt: new Date().toISOString(),
    clients: settings.clients.map((c) => ({ ...c, dest: c.dest.type === 'local' ? { type: 'local' } : c.dest })) };
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const a = el('a', { href: url, download: `receipt-scanner-settings_${stamp(Date.now())}.json` });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
async function importSettings(file) {
  try {
    const data = JSON.parse(await file.text());
    if (!['magonote-receipt-scanner', 'receipt-app'].includes(data.app) || !Array.isArray(data.clients)) throw new Error('このアプリの設定ファイルではありません');
    const incoming = data.clients.map(normalizeClient);
    const replace = settings.clients.length === 0 || confirm(`${incoming.length}件の関与先を読み込みます。\n同じ関与先コードは上書きし、それ以外は追加します。よろしいですか？`);
    if (!replace) return;
    incoming.forEach((c) => {
      const i = settings.clients.findIndex((x) => x.code === c.code);
      if (i >= 0) { c.id = settings.clients[i].id; settings.clients[i] = c; } else settings.clients.push(c);
    });
    saveSettings(); renderSettings();
    toast(`${incoming.length}件の関与先を読み込みました。「PCのフォルダ」の関与先は、この端末でフォルダを選び直してください`, 5000);
  } catch (e) { toast(`読み込めませんでした：${e.message}`, 5000); }
}

// ---------------------------------------------------------------- 関与先の編集
let editing = null;      // 編集中の関与先（コピー）
let editingHandle;       // 新しく選んだPCのフォルダ（undefined = 変更なし）
function openClient(id) {
  const src = clientById(id);
  editing = src ? JSON.parse(JSON.stringify(src)) : normalizeClient({ dest: { type: 'gdrive' } }, settings.clients.length);
  editing.isNew = !src;
  editingHandle = undefined;
  $('#client-title').textContent = editing.isNew ? '関与先を追加' : '関与先を編集';
  $('#inp-code').value = src ? editing.code : '';
  $('#inp-name').value = editing.name;
  $('#inp-account').value = editing.dest.account || '';
  document.querySelectorAll('input[name=dest]').forEach((r) => { r.checked = r.value === editing.dest.type; });
  $('#btn-client-delete').classList.toggle('hidden', editing.isNew);
  const others = settings.clients.filter((c) => c.id !== editing.id && c.tree.length);
  $('#sel-copy-tree').replaceChildren(el('option', { value: '', textContent: others.length ? '選んでください' : '（コピーできる関与先がありません）' }),
    ...others.map((c) => el('option', { value: c.id, textContent: `${c.code} ${c.name}（分類 ${leaves(c).length}件）` })));
  renderSwatches(); renderDestBox(); renderTree();
  show('client');
}
function renderSwatches() {
  $('#swatches').replaceChildren(...COLORS.map((col) => {
    const b = el('button', { type: 'button', ariaLabel: col });
    b.style.background = col;
    b.setAttribute('aria-pressed', String(editing.color === col));
    b.addEventListener('click', () => { editing.color = col; renderSwatches(); });
    return b;
  }));
}
function renderDestBox() {
  const t = editing.dest.type;
  $('#gdrive-box').classList.toggle('hidden', t !== 'gdrive');
  $('#local-box').classList.toggle('hidden', t !== 'local');
  $('#gdrive-folder').textContent = editing.dest.folderName && t === 'gdrive' ? editing.dest.folderName : '未選択';
  $('#local-folder').textContent = (editingHandle?.name || (t === 'local' && editing.dest.folderName)) || '未選択';
  $('#gdrive-unconfigured').classList.toggle('hidden', googleConfigured());
  $('#btn-pick-folder').disabled = !googleConfigured();
  const ls = localSupported();
  $('#radio-local').querySelector('input').disabled = !ls;
  $('#radio-local').style.opacity = ls ? '' : '.45';
  $('#local-unsupported').classList.toggle('hidden', ls);
}
function renderTree() {
  const build = (nodes, parent) => nodes.map((n, i) => {
    const row = el('div', { className: 'row' }, el('span', { className: 'name', textContent: n.name }));
    const btn = (label, title, fn) => { const b = el('button', { type: 'button', textContent: label, title, ariaLabel: title }); b.addEventListener('click', fn); row.append(b); };
    btn('＋', `「${n.name}」の中に分類を追加`, () => addNode(n));
    btn('✎', '名前を変える', () => { const v = prompt('分類の名前', n.name); if (v && v.trim()) { n.name = v.trim(); renderTree(); } });
    btn('↑', '上へ', () => { if (i > 0) { [nodes[i - 1], nodes[i]] = [nodes[i], nodes[i - 1]]; renderTree(); } });
    btn('↓', '下へ', () => { if (i < nodes.length - 1) { [nodes[i + 1], nodes[i]] = [nodes[i], nodes[i + 1]]; renderTree(); } });
    btn('✕', '削除', () => removeNode(nodes, i));
    const li = el('li', {}, row);
    if (n.children?.length) li.append(el('ul', {}, ...build(n.children, n)));
    return li;
  });
  $('#tree-editor').replaceChildren(...build(editing.tree, null));
}
function addNode(parent) {
  const v = prompt(parent ? `「${parent.name}」の中に作る分類の名前\n（カンマ区切りで複数まとめて追加できます）` : '分類の名前\n（カンマ区切りで複数まとめて追加できます）', '');
  if (!v) return;
  const names = v.split(/[,、，]/).map((s) => s.trim()).filter(Boolean);
  const target = parent ? (parent.children ||= []) : editing.tree;
  names.forEach((name) => target.push({ id: uid(), name, children: [] }));
  renderTree();
}
async function removeNode(nodes, i) {
  const n = nodes[i];
  const ids = new Set(subtreeIds(n));
  const pending = (await allPhotosMeta()).filter((p) => p.clientId === editing.id && ids.has(p.nodeId)).length;
  const msg = `「${n.name}」${n.children?.length ? 'とその中の分類' : ''}を削除しますか？${pending ? `\nこの分類の未保存の画像 ${pending} 枚は「分類なし」になります。` : ''}`;
  if (!confirm(msg)) return;
  nodes.splice(i, 1); renderTree();
}
function copyTreeFrom(id) {
  const src = clientById(id);
  if (!src) return;
  if (editing.tree.length && !confirm(`いまの分類を消して、${src.code} ${src.name} の分類に置き換えますか？`)) { $('#sel-copy-tree').value = ''; return; }
  editing.tree = cloneTree(src.tree); renderTree(); $('#sel-copy-tree').value = '';
  toast(`${src.code} の分類をコピーしました`);
}
async function saveClient() {
  const code = $('#inp-code').value.trim().toUpperCase();
  const name = $('#inp-name').value.trim();
  if (!/^[A-Z0-9-]{1,10}$/.test(code)) { toast('関与先コードは英数字・ハイフンで10文字までにしてください'); return; }
  if (!name) { toast('関与先名を入れてください'); return; }
  if (settings.clients.some((c) => c.code === code && c.id !== editing.id)) { toast('同じ関与先コードがすでにあります'); return; }
  const t = editing.dest.type;
  if (t === 'gdrive' && !editing.dest.folderId) { toast('Googleドライブのフォルダを選んでください'); return; }
  if (t === 'local' && !editingHandle && !(await getHandle(editing.id))) { toast('PCのフォルダを選んでください'); return; }
  editing.code = code; editing.name = name;
  editing.dest.account = t === 'gdrive' ? ($('#inp-account').value.trim() || undefined) : undefined;
  if (t !== 'gdrive') { delete editing.dest.folderId; if (t !== 'local') delete editing.dest.folderName; }
  if (t === 'local' && editingHandle) { await setHandle(editing.id, editingHandle); editing.dest.folderName = editingHandle.name; }
  if (t !== 'local') await deleteHandle(editing.id);
  const isNew = editing.isNew; delete editing.isNew;
  const i = settings.clients.findIndex((c) => c.id === editing.id);
  if (i >= 0) settings.clients[i] = editing; else settings.clients.push(editing);
  saveSettings();
  toast(isNew ? `${code} ${name} を追加しました` : `${code} ${name} を保存しました`);
  editing = null;
  show('settings');
}
async function deleteClient() {
  const n = (await allPhotosMeta()).filter((p) => p.clientId === editing.id).length;
  const msg = n > 0 ? `この関与先には未保存の画像が ${n} 枚あります。画像も消えます。削除しますか？` : 'この関与先を削除しますか？（保存済みのファイルは消えません）';
  if (!confirm(msg)) return;
  await deletePhotosOfClient(editing.id);
  await deleteHandle(editing.id);
  settings.clients = settings.clients.filter((c) => c.id !== editing.id);
  saveSettings(); editing = null; show('settings');
}

// ================================================================ イベント
function bind() {
  $('#btn-open-settings').addEventListener('click', () => show('settings'));
  $('#btn-first-client').addEventListener('click', () => openClient(null));
  $('#inp-ym').addEventListener('change', (e) => { if (/^\d{4}-\d{2}$/.test(e.target.value)) { ym = e.target.value; renderHome(); } });

  $('#btn-dest-back').addEventListener('click', destBack);
  $('#btn-dest-review').addEventListener('click', () => { sel.nodeId = null; show('review'); });

  $('#btn-shutter').addEventListener('click', capture);
  $('#tap-layer').addEventListener('click', capture);
  $('#btn-cam-close').addEventListener('click', camClose);
  $('#btn-cam-done').addEventListener('click', () => show('review'));
  $('#cam-thumb').addEventListener('click', () => show('review'));
  $('#btn-torch').addEventListener('click', toggleTorch);
  $('#btn-auto').addEventListener('click', toggleAuto);
  $('#splash').addEventListener('click', () => { clearTimeout(splashTimer); $('#splash').classList.add('hidden'); });
  document.addEventListener('keydown', (e) => { if (currentScreen === 'camera' && (e.key === ' ' || e.key === 'Enter' || e.key === 'AudioVolumeUp')) { e.preventDefault(); capture(); } });
  document.addEventListener('visibilitychange', () => { if (currentScreen !== 'camera') return; if (document.hidden) stopCamera(); else startCamera(); });

  $('#btn-review-back').addEventListener('click', () => { const c = selClient(); show(c && c.tree.length ? 'dest' : 'home'); });
  $('#btn-review-camera').addEventListener('click', () => { const c = selClient(); if (c?.tree.length && !sel.nodeId) show('dest'); else show('camera'); });
  $('#btn-save').addEventListener('click', startSave);
  $('#btn-viewer-close').addEventListener('click', closeViewer);
  $('#btn-viewer-delete').addEventListener('click', async () => { if (!viewerPhoto) return; await deletePhoto(viewerPhoto.id); closeViewer(); renderReview(); });
  $('#btn-viewer-retake').addEventListener('click', async () => {
    if (!viewerPhoto) return;
    sel.nodeId = viewerPhoto.nodeId; // 撮り直しは同じ分類で
    await deletePhoto(viewerPhoto.id); closeViewer(); show('camera');
  });
  $('#sel-move').addEventListener('change', (e) => movePhoto(e.target.value));

  $('#btn-retry').addEventListener('click', startSave);
  $('#btn-prog-home').addEventListener('click', () => show('home'));

  $('#btn-settings-back').addEventListener('click', () => show('home'));
  $('#btn-add-client').addEventListener('click', () => openClient(null));
  $('#sel-maxedge').addEventListener('change', (e) => { settings.maxEdge = Number(e.target.value); saveSettings(); });
  $('#sel-quality').addEventListener('change', (e) => { settings.quality = Number(e.target.value); saveSettings(); });
  $('#btn-google-logout').addEventListener('click', googleLogout);
  $('#chk-crop').addEventListener('change', (e) => { settings.autoCrop = e.target.checked; saveSettings(); renderSettings(); });
  $('#chk-original').addEventListener('change', (e) => { settings.keepOriginal = e.target.checked; saveSettings(); });
  $('#btn-viewer-rotate').addEventListener('click', rotateViewerPhoto);
  $('#btn-export').addEventListener('click', exportSettings);
  $('#btn-import').addEventListener('click', () => $('#inp-import').click());
  $('#inp-import').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) importSettings(f); });

  $('#btn-client-back').addEventListener('click', () => { editing = null; show('settings'); });
  document.querySelectorAll('input[name=dest]').forEach((r) => r.addEventListener('change', () => { editing.dest.type = r.value; renderDestBox(); }));
  $('#btn-pick-folder').addEventListener('click', async () => {
    try {
      const f = await pickFolder(editing.id, $('#inp-account').value.trim());
      if (f) { editing.dest.folderId = f.id; editing.dest.folderName = f.name; renderDestBox(); }
    } catch (e) { toast(e.message); }
  });
  $('#btn-pick-local').addEventListener('click', async () => {
    try {
      const h = await window.showDirectoryPicker({ id: `receipt-${safeCode(editing.code || 'new')}`, mode: 'readwrite' });
      editingHandle = h; renderDestBox();
    } catch (e) { if (e.name !== 'AbortError') toast(`フォルダを選べませんでした：${e.message}`); }
  });
  $('#btn-add-root').addEventListener('click', () => addNode(null));
  $('#sel-copy-tree').addEventListener('change', (e) => { if (e.target.value) copyTreeFrom(e.target.value); });
  $('#btn-client-save').addEventListener('click', saveClient);
  $('#btn-client-delete').addEventListener('click', deleteClient);
}

// ================================================================ 起動
bind();
show('home');
if (googleConfigured()) loadScript('https://accounts.google.com/gsi/client').catch(() => {});
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
dbReady.catch(() => toast('端末内の保存領域を開けませんでした（プライベートブラウズでは使えない場合があります）', 6000));
