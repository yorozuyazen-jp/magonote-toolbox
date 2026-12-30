'use strict';
/*
 * レシートスキャナー（孫の手ツールボックス）試作版 v4
 * 流れ：事業者を選ぶ → 保存先（分類の階層）を選ぶ → 撮影 → 確認 → 保存
 * - 事業者ごとに保存先（Googleドライブ / PCのフォルダ / 共有シート / ZIP）と分類の階層を持つ
 * - 撮影した画像は「事業者・分類・年月」を付けて端末内(IndexedDB)に一時保存し、保存に成功したら消す
 * - 画像とトークンは保存先以外の外部へ送らない。Googleのトークンはメモリのみに保持
 */

// 画面（index.html）とプログラム（app.js）の版がずれていたら（古いキャッシュが残っていたとき）、キャッシュを消して読み込み直す
const BUILD = '36'; // index.html の data-build と sw.js の版とそろえる
if (document.body.dataset.build !== BUILD) {
  let tried = false; try { tried = sessionStorage.getItem('magonote.rs.reload') === BUILD; sessionStorage.setItem('magonote.rs.reload', BUILD); } catch { /* 続ける */ }
  if (!tried) {
    const wipe = 'caches' in window ? caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith('magonote-receipt-scanner-')).map((k) => caches.delete(k)))) : Promise.resolve();
    wipe.finally(() => location.reload());
  } else {
    document.body.insertAdjacentHTML('afterbegin', '<p style="margin:0;padding:12px 14px;background:#8e3a2e;color:#fff;font-size:15px">アプリの更新を読み込みきれませんでした。数分おいてから、アプリを閉じて開き直してください。</p>');
  }
  throw new Error('app version mismatch');
}
const CFG = window.APP_CONFIG || {};
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];
const el = (tag, props = {}, ...kids) => { const e = document.createElement(tag); Object.assign(e, props); e.append(...kids); return e; };

// ================================================================ 共通
function uid() { return crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2); }
function pad(n, w = 2) { return String(n).padStart(w, '0'); }
function currentYm() { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; }
// 対象月。'none' は「月指定なし」（いろいろな月のレシートをまとめて撮り、あとで分ける）
const NO_MONTH = 'none';
const NO_MONTH_LABEL = '月指定なし';
function ymLabel(v) { return v === NO_MONTH ? NO_MONTH_LABEL : `${Number(v.slice(0, 4))}年${Number(v.slice(5))}月`; }
function ymText(v) { return v === NO_MONTH ? NO_MONTH_LABEL : `${ymLabel(v)}分`; }
function ymFolder(v) { return v === NO_MONTH ? NO_MONTH_LABEL : v; }
// 選べる対象月：今月から24か月前まで＋月指定なし
function ymChoices() {
  const out = []; const d = new Date(); d.setDate(1);
  for (let i = 0; i < 24; i++) { out.push(`${d.getFullYear()}-${pad(d.getMonth() + 1)}`); d.setMonth(d.getMonth() - 1); }
  return out;
}
function fillYmSelect(sel, value) {
  const cur = currentYm();
  const opts = ymChoices().map((v) => el('option', { value: v, textContent: v === cur ? `${ymLabel(v)}（今月）` : ymLabel(v) }));
  if (value !== NO_MONTH && !ymChoices().includes(value)) opts.push(el('option', { value, textContent: ymLabel(value) }));
  opts.push(el('option', { value: NO_MONTH, textContent: `${NO_MONTH_LABEL}（あとで月ごとに分ける）` }));
  sel.replaceChildren(...opts); sel.value = value;
}
function setYm(v) { ym = v; document.body.classList.toggle('ym-other', ym !== currentYm()); }
function stamp(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
function safeCode(code) { return (code || '').replace(/[^A-Za-z0-9-]/g, '') || 'X'; }
// フォルダ名・ファイル名に使えない文字を置き換える
function safeSeg(s) { return (s || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '_').trim().slice(0, 60) || '_'; }
const origName = (name) => name.replace(/\.jpg$/, '_元画像.jpg');
// 1枚の写真から保存するファイル（切り出した画像＋設定により元画像）
// 書類の種類。分類ごとに「ふだんの種類」を決め、撮影画面でレシート｜書類を切り替えられる
const KINDS = {
  receipt: { letter: 'R', label: 'レシート' },
  bank: { letter: 'B', label: '通帳' },
  card: { letter: 'C', label: 'カード明細' },
  doc: { letter: 'D', label: '書類' },
};
const KIND_ORDER = ['receipt', 'bank', 'card', 'doc'];
const kindOf = (k) => (KINDS[k] ? k : 'receipt');
const isPaged = (k) => k === 'card' || k === 'doc'; // 何ページか撮って1つのPDFにまとめる
const DOC_EDGE = 3000; // 通帳・明細・書類は細かい字が読めるよう、長辺をこの大きさ以上で保存する（A4を200dpi相当以上に）
const HQ_EDGE = 4000;  // 高画質で撮った写真を処理するときの長辺の上限（スマホのメモリ対策）
// 保存できる形式と拡張子
const FILE_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'application/pdf': 'pdf', 'text/csv': 'csv' };
const filesOf = (p, name) => (p.original ? [[name, p.blob], [origName(name), p.original]] : [[name, p.blob]]);
function fileNameFor(photo, code, seq, extra = '') { return `${stamp(photo.takenAt)}_${safeCode(code)}${extra ? `_${extra}` : ''}_${pad(seq, 3)}.jpg`; }
// 事業者ごと・対象月ごと・種類ごとの通し番号の名前（例：T001_202612_R0115.jpg）
// ファイル名の年月の部分：対象月なら 202611、月指定なしなら「撮影した年＋00」（202600）
function ymKey(ym, p) { return ym === NO_MONTH ? `${new Date(p?.takenAt || Date.now()).getFullYear()}00` : String(ym).replace('-', ''); }
function serialName(code, key, n, extra = '', letter = 'R', ext = 'jpg') { return `${safeCode(code)}_${key}_${letter}${pad(n, 4)}${extra ? `_${extra}` : ''}.${ext}`; }
// ログインせずに使うとき（端末から直接保存）の通し番号は、この端末で数える
function nextLocalSerial(clientId, ym) {
  settings.serials = settings.serials || {};
  const k = `${clientId}:${ym}`;
  settings.serials[k] = (settings.serials[k] || 0) + 1;
  persist();
  return settings.serials[k];
}

let toastTimer = null;
function toast(msg, ms = 3000) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}

// ================================================================ 設定（端末内）
// 孫の手ツールボックスの各ツールは同じサイト（github.io）の保存領域を共有するので、名前の頭にツール名を付けて分ける
const SETTINGS_KEY = 'magonote.receipt-scanner.settings.v1';
// 事業者の色（取り違え防止用）。落ち着いた伝統色から：藍・弁柄・若竹・山吹茶・江戸紫・錆浅葱・蘇芳・鼠・焦茶・墨
const COLORS = ['#1e4a73', '#8e3a2e', '#3b7a57', '#9a6a12', '#5f4b8b', '#3f7680', '#8f2e4b', '#5a5a5a', '#6e4a2c', '#2b2b2b'];
const DEFAULTS = { docLive: false, clients: [], maxEdge: 2400, quality: 0.85, autoShutter: false, autoCrop: true, multiCrop: true, autoRotate: true, sideRotate: 270, keepOriginal: false };
function normalizeClient(c, i) {
  return {
    id: c.id || uid(), code: c.code || 'X', name: c.name || '', color: c.color || COLORS[i % COLORS.length],
    dest: Object.assign({ type: 'download' }, c.dest || {}), tree: Array.isArray(c.tree) ? c.tree : [],
    updatedAt: c.updatedAt || 0, linkShared: Boolean(c.linkShared),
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
// 端末に書くだけ（同期の印は変えない）
function persist() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { toast('設定を端末に保存できませんでした'); }
}
// 設定を変えたとき：変更時刻と「未同期」の印を付けて保存し、ログイン中ならGoogleドライブへの同期を予約する
function saveSettings() {
  settings.updatedAt = Date.now();
  persist();
}
const clientById = (id) => settings.clients.find((c) => c.id === id) || null;
const DEST_LABEL = { gdrive: 'Googleドライブ', local: 'PCのフォルダ', share: '共有シート', download: '端末に保存（ZIP）' };
function destText(client) {
  if (!client) return '-';
  const d = client.dest;
  if (d.type === 'gdrive') return `Googleドライブ「${d.folderName || '未選択'}」${d.account ? `（${d.account}）` : ''}`;
  if (d.type === 'local') return `PCのフォルダ「${d.folderName || '未選択'}」`;
  if (d.type === 'relay') return `共有フォルダ「${d.folderName || ''}」`;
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
// 写真や選択の nodeId → フォルダ名の配列。分類なし（null）と、あとから消された分類は []（お試しスキャンへ）
function pathNames(client, nodeId) {
  if (!nodeId) return [];
  const p = findPath(client.tree, nodeId);
  return p ? p.map((n) => n.name) : [];
}
function pathLabel(client, nodeId) { const p = pathNames(client, nodeId); return p.length ? p.join(' › ') : 'お試しスキャン'; }
function nodeKind(client, nodeId) { const t = nodeId && client ? findPath(client.tree, nodeId) : null; return kindOf(t ? t[t.length - 1].kind : null); }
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
const HANDLES = 'handles'; // PCのフォルダの指定（事業者ID → フォルダのハンドル）
const SENT = 'sent';       // 送信履歴（提出先に保存できたもの。小さな見本画像つき、7日間）
const dbReady = new Promise((resolve, reject) => {
  const req = indexedDB.open(DB_NAME, 3);
  req.onupgradeneeded = () => {
    const db = req.result;
    if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' }).createIndex('byClientYm', ['clientId', 'ym']);
    if (!db.objectStoreNames.contains(HANDLES)) db.createObjectStore(HANDLES);
    if (!db.objectStoreNames.contains(SENT)) db.createObjectStore(SENT, { keyPath: 'fileId' });
  };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});
const txDone = (t) => new Promise((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); });
const reqResult = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
async function putSent(r) { const db = await dbReady; const t = db.transaction(SENT, 'readwrite'); t.objectStore(SENT).put(r); return txDone(t); }
async function listSent() {
  const db = await dbReady; const all = await reqResult(db.transaction(SENT).objectStore(SENT).getAll());
  const old = all.filter((r) => Date.now() - r.sentAt > 7 * 86400e3);
  if (old.length) { const t = db.transaction(SENT, 'readwrite'); old.forEach((r) => t.objectStore(SENT).delete(r.fileId)); await txDone(t); }
  return all.filter((r) => Date.now() - r.sentAt <= 7 * 86400e3).filter(mineRelay).sort((a, b) => b.sentAt - a.sentAt);
}
async function clearSent() { const db = await dbReady; const t = db.transaction(SENT, 'readwrite'); t.objectStore(SENT).clear(); return txDone(t); }
async function putPhoto(p) { const db = await dbReady; const t = db.transaction(STORE, 'readwrite'); t.objectStore(STORE).put(p); return txDone(t); }
async function deletePhoto(id) { const db = await dbReady; const t = db.transaction(STORE, 'readwrite'); t.objectStore(STORE).delete(id); return txDone(t); }
// いまの提出先（ログインせずに使うときは ''）。写真と送信履歴は、撮った・送ったときの提出先の分だけを見せる
const activeRelayKey = () => (isRelayMode() ? settings.relayUrl : '');
const mineRelay = (x) => (x.relay ? x.relay === activeRelayKey() : true);
async function listPhotos(clientId, ym) {
  const db = await dbReady;
  const rows = await reqResult(db.transaction(STORE).objectStore(STORE).index('byClientYm').getAll([clientId, ym]));
  rows.forEach((r) => { if (r.nodeId === undefined) r.nodeId = null; });
  return rows.filter(mineRelay).sort((a, b) => a.takenAt - b.takenAt);
}
async function allPhotosMeta() {
  // 件数の集計用（画像本体は使わない）
  const db = await dbReady;
  const rows = await reqResult(db.transaction(STORE).objectStore(STORE).getAll());
  return rows.filter(mineRelay).map((r) => ({ id: r.id, clientId: r.clientId, ym: r.ym, nodeId: r.nodeId ?? null }));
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
const screens = ['history', 'login', 'office', 'home', 'pick', 'dest', 'camera', 'review', 'progress', 'settings', 'client'];
let currentScreen = 'home';
function show(name) {
  if (currentScreen === 'camera' && name !== 'camera') stopCamera();
  screens.forEach((s) => $(`#screen-${s}`).classList.toggle('hidden', s !== name));
  currentScreen = name;
  window.scrollTo(0, 0);
  ({ history: renderHistory, login: renderLogin, office: renderOffice, home: renderHome, pick: renderPick, dest: renderDest, review: renderReview, settings: renderSettings, camera: startCamera })[name]?.();
}

// いま選んでいる事業者・分類・年月
const sel = { clientId: null, nodeId: null, stack: [] }; // stack = 保存先選択画面で開いている分類のID列
let ym = currentYm();
const selClient = () => clientById(sel.clientId);

// ================================================================ 1. 事業者を選ぶ
async function renderHome() {
  renderAccountBar();
  $('#btn-history').classList.toggle('hidden', !isRelayMode());
  if (isRelayMode()) {
    const sent = await listSent(); const today = new Date().toDateString();
    const nToday = sent.filter((r) => r.status === 'sent' && new Date(r.sentAt).toDateString() === today).length;
    $('#btn-history').textContent = nToday ? `送信履歴（今日 ${nToday}枚 保存済み）` : '送信履歴';
  }
  const has = settings.clients.length > 0;
  $('#home-empty').classList.toggle('hidden', has);
  $('#btn-first-client').classList.toggle('hidden', isRelayMode() && !settings.account?.staff);
  $('#home-empty-text').textContent = isRelayMode() && !settings.account?.staff
    ? 'あなたが使える事業者がまだありません。事業者の登録は事務所が行います。事業者フォルダを事務所のアカウントに共有したら、事務所に連絡してください。'
    : isRelayMode()
    ? 'あなたが使える事業者がまだありません。事業者フォルダのURLを登録するか、事務所や事業者からフォルダを共有してもらってから「一覧を更新」を押してください。'
    : 'まず事業者を登録してください。';
  fillYmSelect($('#inp-ym'), ym);
  const meta = await allPhotosMeta();
  const unsaved = (c) => meta.filter((p) => p.clientId === c.id && p.ym === ym).length;
  const last = clientById(lastClientId());
  const others = sortedClients().filter((c) => c !== last && unsaved(c));
  $('#home-pick-box').classList.toggle('hidden', !has);
  $('#home-last-label').classList.toggle('hidden', !last);
  $('#home-last').replaceChildren(...(last ? [clientCard(last, unsaved(last))] : []));
  $('#home-unsaved-label').classList.toggle('hidden', !others.length);
  $('#home-unsaved').replaceChildren(...others.map((c) => clientCard(c, unsaved(c))));
  $('#btn-pick-client').textContent = `事業者を選択（${settings.clients.length}社）`;
}
// 事業者の並び：コード順（T2 < T10 のように数字は数として比べる）
const sortedClients = () => [...settings.clients].sort((a, b) => String(a.code).localeCompare(String(b.code), 'ja', { numeric: true, sensitivity: 'base' }) || String(a.name).localeCompare(String(b.name), 'ja'));
// 検索用に文字をそろえる（全角・半角、大文字・小文字、カタカナ・ひらがな、空白を区別しない）
const normQ = (t) => String(t || '').normalize('NFKC').toLowerCase().replace(/[\u30a1-\u30f6]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60)).replace(/\s+/g, '');
function matchClients(q) {
  const words = String(q || '').normalize('NFKC').split(/\s+/).map(normQ).filter(Boolean);
  return sortedClients().filter((c) => { const hay = normQ(`${c.code} ${c.name}`); return words.every((w) => hay.includes(w)); });
}
// 前回の事業者（提出先ごとに覚える）
const lastKey = () => `magonote.receipt-scanner.last.${isRelayMode() ? relayUrl() : 'local'}`;
function lastClientId() { try { return localStorage.getItem(lastKey()); } catch { return null; } }
function setLastClient(id) { try { localStorage.setItem(lastKey(), id); } catch { /* 覚えられなくても続ける */ } }
function clientCard(c, n, onPick) {
  const b = el('button', {},
    el('div', { className: 'c-main' }, el('div', { className: 'c-title', textContent: `${c.code}　${c.name}` }), el('div', { className: 'c-sub', textContent: destText(c) })),
    ...(c.linkShared ? [el('span', { className: 'badge warn', textContent: '⚠ リンク共有' })] : []),
    ...(n ? [el('span', { className: 'badge', textContent: `未保存 ${n}` })] : []),
    el('span', { className: 'chev', textContent: '›' }));
  applyClientColor(b, c);
  b.addEventListener('click', () => (onPick || chooseClient)(c.id));
  return el('li', {}, b);
}
// ================================================================ 事業者を選択（一覧・検索）
let pickMeta = [];
let pickMode = 'shoot'; // shoot＝撮影へ進む／edit＝設定で編集する
function openPick(mode) { pickMode = mode; show('pick'); }
async function renderPick() {
  $('#pick-title').textContent = pickMode === 'edit' ? '編集する事業者を選択' : '事業者を選択';
  pickMeta = await allPhotosMeta();
  const q = $('#inp-pick-q'); q.value = '';
  renderPickList();
  if (settings.clients.length > 8) setTimeout(() => q.focus(), 50);
}
function renderPickList() {
  const q = $('#inp-pick-q').value.trim();
  const list = matchClients(q);
  $('#pick-count').textContent = q ? `${list.length}件 見つかりました（全${settings.clients.length}社）` : `全${settings.clients.length}社（コード順）`;
  const edit = pickMode === 'edit';
  $('#pick-list').replaceChildren(...list.map((c) => clientCard(c, edit ? 0 : pickMeta.filter((p) => p.clientId === c.id && p.ym === ym).length, edit ? openClient : null)));
  if (q && !list.length) $('#pick-list').append(el('li', { className: 'muted', textContent: '当てはまる事業者がありません。' }));
}
const linkWarned = new Set();
function chooseClient(id) {
  const c = clientById(id);
  if (!c) return;
  if (c.linkShared && !linkWarned.has(id)) {
    linkWarned.add(id);
    alert(`「${c.name}」の事業者フォルダは「リンクを知っている全員」が見られる共有になっています。\nレシート画像が第三者に見られるおそれがあるので、Googleドライブで共有の設定（一般的なアクセス）を「制限付き」に変えてください。`);
  }
  sel.clientId = id; sel.nodeId = null; sel.stack = []; setLastClient(id);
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
  $('#dest-path').textContent = trail.length ? trail.map((n) => n.name).join(' › ') : `${ymText(ym)}　保存先を選ぶ`;
  fillYmSelect($('#dest-ym'), ym);
  $('#dest-guide').textContent = trail.length ? `「${trail[trail.length - 1].name}」の中から選んでください` : '保存先を選んでください';
  renderCrumbs(c, trail);
  $('#dest-count').textContent = meta.length;
  // いちばん上の階層には、分類を選ばずに撮る「お試しスキャン」を出す
  const trial = [];
  if (!trail.length) {
    const count = meta.filter((p) => !p.nodeId).length;
    const b = el('button', { className: 'trial' },
      el('div', { className: 'c-main' }, el('div', { className: 'c-title', textContent: 'お試しスキャン（分類未定）' }),
        el('div', { className: 'c-sub', textContent: '分類を選ばずに撮る。分類が決まっていないものの一時置き場' })),
      ...(count ? [el('span', { className: 'badge', textContent: `未保存 ${count}` })] : []),
      el('span', { className: 'chev', textContent: '📷' }));
    b.addEventListener('click', () => { if (destBusy) return; sel.nodeId = null; show('camera'); });
    trial.push(el('li', {}, b));
  }
  $('#node-list').replaceChildren(...trial, ...nodes.map((n) => {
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
// 階層リンク：事業者一覧 › 事業者（いちばん上） › 分類 › … 。いまいる階層以外は1回のタップでそこへ移る
function renderCrumbs(c, trail) {
  const items = [
    { label: '事業者', go: () => show('home') },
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

// いまの撮影の種類と、撮っている途中の書類（ページをまとめる組）
let camKind = 'receipt';
let curDoc = null; // { id, pages }
function endDoc() { curDoc = null; renderKindBar(); }
function setCamKind(k) {
  if (k === camKind) return;
  camKind = k; endDoc(); applyCamMode();
  toast(k === 'receipt' ? 'レシートとして撮ります' : `${KINDS[k].label}として撮ります（何ページでも続けて撮れます）`, 2200);
}
function renderKindBar() {
  const base = nodeKind(selClient(), sel.nodeId);
  const switchable = base === 'receipt' || base === 'doc';
  $('#kind-switch').classList.toggle('hidden', !switchable);
  $('#kind-fixed').classList.toggle('hidden', switchable);
  $('#kind-fixed').textContent = KINDS[camKind].label;
  $$('#kind-switch button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.kind === camKind)));
  const paged = isPaged(camKind) && curDoc && curDoc.pages > 0;
  $('#doc-status').classList.toggle('hidden', !paged);
  if (paged) $('#doc-pages').textContent = `この${KINDS[camKind].label}：${curDoc.pages}ページ`;
}
function renderCamBanner() {
  const c = selClient();
  applyClientColor($('#screen-camera'), c);
  $('#cam-client').textContent = c ? `${c.code}　${c.name}` : '';
  $('#cam-path').textContent = c ? `${pathLabel(c, sel.nodeId)}　/　${ymText(ym)}` : '';
}
function showSplash() {
  const c = selClient();
  const s = $('#splash');
  $('#splash-client').textContent = `${c.code}　${c.name}`;
  $('#splash-path').textContent = pathLabel(c, sel.nodeId);
  $('#splash-ym').textContent = ymText(ym);
  s.classList.remove('hidden', 'fade');
  clearTimeout(splashTimer);
  splashTimer = setTimeout(() => { s.classList.add('fade'); splashTimer = setTimeout(() => s.classList.add('hidden'), 400); }, 1600);
}
async function startCamera() {
  const c = selClient();
  if (!c) { show('home'); return; }
  renderCamBanner();
  camKind = nodeKind(c, sel.nodeId); curDoc = null; renderKindBar();
  showSplash();
  $('#cam-error').classList.add('hidden');
  $('#cam-thumb-img').removeAttribute('src');
  shotCount = (await allPhotosMeta()).filter((p) => p.clientId === c.id && p.ym === ym && p.nodeId === sel.nodeId).length;
  $('#cam-count').textContent = shotCount;
  applyCamMode();
}
// 書類・通帳・カード明細は、ふだんはスマホ本来のカメラで高画質に撮る（シャッター音あり）。
// 「無音（画質制限）」にすると、この画面のカメラの映像から撮る（音は鳴らないが、画質は機種しだい）
const hqMode = () => camKind !== 'receipt' && !settings.docLive;
function applyCamMode() {
  const hq = hqMode();
  $('#screen-camera').classList.toggle('hq', hq);
  $('#hq-panel').classList.toggle('hidden', !hq);
  $('#mode-switch').classList.toggle('hidden', camKind === 'receipt');
  $$('#mode-switch button').forEach((b) => b.setAttribute('aria-pressed', String((b.dataset.mode === 'quiet') === Boolean(settings.docLive))));
  renderQuietNote();
  if (hq) { if (stream) stopCamera(); $('#cam-error').classList.add('hidden'); }
  else if (!stream && currentScreen === 'camera') startStream();
}
// 無音で書類を撮るとき、この端末のカメラの映像で細かい字まで読めるかを一言で知らせる
// 目安：A4を200dpi相当（長辺2,338画素）で残すには、紙が画面の85%ほどに写るとして、映像の長辺がおよそ2,750画素以上要る
const QUIET_OK_EDGE = 2750;
function renderQuietNote() {
  const n = $('#quiet-note');
  const v = $('#video');
  const show = camKind !== 'receipt' && settings.docLive && stream && v.videoWidth;
  n.classList.toggle('hidden', !show);
  if (!show) return;
  const ok = Math.max(v.videoWidth, v.videoHeight) >= QUIET_OK_EDGE;
  n.classList.toggle('ok', ok);
  n.textContent = ok ? 'この端末なら、無音でも細かい字まで読めます' : 'この端末では、細かい字が読みにくいことがあります。明細や通帳は「高画質」がおすすめです';
}
async function startStream() {
  if (!navigator.mediaDevices?.getUserMedia) { showCamError('このブラウザではカメラを使えません。ファイルの取り込みはできます。'); return; }
  try {
    const st = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 4096 }, height: { ideal: 4096 } } });
    if (currentScreen !== 'camera' || hqMode() || stream) { st.getTracks().forEach((t) => t.stop()); return; }
    stream = st;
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
    renderQuietNote();
    const hint = $('#tap-hint');
    hint.classList.remove('fade');
    setTimeout(() => hint.classList.add('fade'), 3500);
  } catch (e) {
    showCamError(e.name === 'NotAllowedError' ? 'カメラの使用が許可されていません。撮影するときは、ブラウザの設定でカメラを許可してください。ファイルの取り込みはできます。'
      : ['NotFoundError', 'OverconstrainedError', 'DevicesNotFoundError'].includes(e.name) ? 'この端末にはカメラが見つかりません。すでにあるファイルを取り込んで保存できます。'
      : `カメラを起動できませんでした（${e.name || e.message}）。ファイルの取り込みはできます。`);
  }
}
// カメラが使えないとき（カメラのないパソコンなど）は、ファイルの取り込みを大きく案内する
function showCamError(msg) { $('#cam-error-text').textContent = msg; $('#cam-error').classList.remove('hidden'); $('#tap-hint').classList.add('fade'); }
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
    await shootCanvas(canvas, c, `${video.videoWidth}×${video.videoHeight}`);
  } catch (e) {
    toast(`保存に失敗しました：${e.message}`);
  } finally {
    busy = false;
  }
}
// 高画質で撮る：スマホ本来のカメラで撮った写真を受け取り、同じ切り出しにかける
async function captureHq(file) {
  const c = selClient();
  if (!file || !c || busy) return;
  busy = true;
  try {
    let bmp;
    try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { bmp = await createImageBitmap(file); }
    const scale = Math.min(1, HQ_EDGE / Math.max(bmp.width, bmp.height));
    const canvas = $('#canvas');
    canvas.width = Math.round(bmp.width * scale); canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d', { willReadFrequently: true }).drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const size = `${bmp.width}×${bmp.height}`; bmp.close?.();
    await shootCanvas(canvas, c, size);
    canvas.width = 1; canvas.height = 1; // メモリを早めに解放
  } catch (e) {
    toast(`写真を読み込めませんでした：${e.message}`, 5000);
  } finally {
    busy = false;
  }
}
// 撮った画像（キャンバス）から切り出して、端末に一時保存する。動画の1コマでも、高画質で撮った写真でも同じ
async function shootCanvas(canvas, c, camSize) {
  const kind = camKind;
  const receipt = kind === 'receipt';
  const q = receipt ? Number(settings.quality) : Math.max(Number(settings.quality), 0.85);
  const edge = receipt ? settings.maxEdge : Math.max(Number(settings.maxEdge), DOC_EDGE);
  const toJpeg = (cv) => new Promise((r) => cv.toBlob(r, 'image/jpeg', q));
  let quads = []; let rot = 0;
  let cropTried = false; let cropError = '';
  const t0 = performance.now();
  if (settings.autoCrop) {
    cropTried = true;
    try {
      // 複数枚モードなら見つかったレシートをすべて、そうでなければ一番大きい1枚（通帳・明細・書類はいつも1枚）
      const found = receipt && settings.multiCrop ? ReceiptCrop.pickAll(ReceiptCrop.detect(canvas)) : ReceiptCrop.detect(canvas).slice(0, 1);
      rot = receipt ? sideRot(found) : 0; // 横長の書類もあるので、書類は自動で回さない（確認画面で回せる）
      quads = ReceiptCrop.orderFound(found, rot, canvas.width, canvas.height).map((f) => f.quad); // 縦向きに直したあとの読む順
    } catch (e) { cropError = e?.message || String(e); console.warn(e); }
  }
  const takenAt = Date.now();
  const groupId = quads.length > 1 ? uid() : null; // 1枚の写真から切り出したものの組
  const pieces = quads.length ? quads : [null];
  // 撮った写真全体（縮小）を端末に残しておく：あとで四隅を手で直せるように。送るのは「元画像を残す」設定のときだけ
  const srcCv = ReceiptCrop.downscale(canvas, edge);
  const k = srcCv.width / canvas.width; const srcW = srcCv.width; const srcH = srcCv.height;
  const src = await toJpeg(srcCv);
  if (srcCv !== canvas) { srcCv.width = 0; srcCv.height = 0; }
  // 元画像は組の最初の1枚にだけ付ける（同じ写真を何度も保存しない）
  const original = receipt && settings.keepOriginal && quads.length ? src : null;
  // 書類は、撮っている途中の書類の次のページにする
  let docId = null; let page = 0;
  if (isPaged(kind)) { if (!curDoc) curDoc = { id: uid(), pages: 0 }; curDoc.pages += 1; docId = curDoc.id; page = curDoc.pages; }
  let lastBlob = null; let outSize = '';
  for (let i = 0; i < pieces.length; i++) {
    let cv;
    try {
      cv = pieces[i] ? ReceiptCrop.warpQuad(canvas, pieces[i], edge) : ReceiptCrop.downscale(canvas, edge);
      if (rot && pieces[i]) { const r = ReceiptCrop.rotateCanvas(cv, rot); cv.width = 0; cv.height = 0; cv = r; }
    } catch (e) { cropError = e?.message || String(e); console.warn(e); continue; }
    const blob = await toJpeg(cv);
    if (!blob) throw new Error('画像を作れませんでした');
    await putPhoto({ id: uid(), relay: activeRelayKey(), clientId: c.id, nodeId: sel.nodeId, ym, takenAt: takenAt + i, blob, original: i === 0 ? original : null, cropped: Boolean(pieces[i]),
      kind, docId, page: docId ? page : undefined, mime: 'image/jpeg',
      groupId, part: groupId ? i + 1 : undefined, parts: groupId ? pieces.length : undefined, autoRot: pieces[i] && rot ? rot : 0, userRot: 0, outRot: pieces[i] && rot ? rot : 0,
      src, srcW, srcH, quad: pieces[i] ? pieces[i].map((pt) => [pt[0] * k, pt[1] * k]) : null, w: cv.width, h: cv.height });
    outSize = outSize || `${cv.width}×${cv.height}`;
    if (cv !== canvas) { cv.width = 0; cv.height = 0; } // メモリを早めに解放
    lastBlob = blob; shotCount += 1;
  }
  lastCrop = { at: new Date().toLocaleTimeString(), result: !cropTried ? 'オフ' : quads.length > 1 ? `成功（${quads.length}枚）` : quads.length ? '成功' : cropError ? `エラー：${cropError}` : '見つからず',
    ms: Math.round(performance.now() - t0), cam: camSize, out: outSize, sep: window.__cropDebug?.sep };
  if (!lastBlob) throw new Error(cropError || '画像を作れませんでした');
  if (docId) renderKindBar();
  if (cropError) toast(`切り出し中にエラーが起きました（${cropError}）`, 5000);
  else if (docId) toast(`${page}ページ目を撮りました${quads.length ? '' : '（紙のふちを見つけられなかったので、写真全体を保存しました）'}`, 2000);
  else if (quads.length > 1) toast(`${quads.length}枚のレシートを切り出しました${rot ? '（縦向きに直しました）' : ''}`, 2500);
  else if (rot) toast('横向きだったので、縦向きに直しました', 2000);
  else if (cropTried && !quads.length) toast(`${receipt ? 'レシート' : '紙のふち'}を見つけられなかったので、写真全体を保存しました`, 2500);
  $('#cam-count').textContent = shotCount;
  if (thumbUrl) URL.revokeObjectURL(thumbUrl);
  thumbUrl = URL.createObjectURL(lastBlob);
  $('#cam-thumb-img').src = thumbUrl;
}
// スマホにあるファイル（PDF・CSV・画像）を取り込む。元の形式のまま保存し、元の名前はドライブの説明欄に残す
const IMPORT_MAX = 15 * 1024 * 1024;
function importMime(f) {
  const ext = (f.name.match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();
  if (f.type === 'application/pdf' || ext === 'pdf') return 'application/pdf';
  if (ext === 'csv' || f.type === 'text/csv') return 'text/csv';
  if (f.type === 'image/jpeg' || ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (f.type === 'image/png' || ext === 'png') return 'image/png';
  return '';
}
// 中身が名前どおりの形式か（提出先でも同じ確認をする。先にここで知らせる）
function looksLike(bytes, mime) {
  const st = (sig) => sig.every((v, i) => bytes[i] === v);
  if (mime === 'image/jpeg') return st([0xff, 0xd8, 0xff]);
  if (mime === 'image/png') return st([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (mime === 'application/pdf') { for (let i = 0; i + 5 <= Math.min(bytes.length, 1024); i++) if (bytes[i] === 0x25 && bytes[i + 1] === 0x50 && bytes[i + 2] === 0x44 && bytes[i + 3] === 0x46 && bytes[i + 4] === 0x2d) return true; return false; }
  if (mime === 'text/csv') return !(st([0x50, 0x4b]) || st([0x4d, 0x5a]) || st([0x25, 0x50, 0x44, 0x46]) || st([0x7f, 0x45, 0x4c, 0x46])) && !bytes.subarray(0, 65536).includes(0);
  return false;
}
async function importFiles(files) {
  const c = selClient();
  if (!c || !files.length) return;
  endDoc();
  let ok = 0; const bad = [];
  for (const f of files) {
    const mime = importMime(f);
    if (!mime) { bad.push(`${f.name}（PDF・CSV・JPEG・PNGのみ取り込めます）`); continue; }
    if (f.size > IMPORT_MAX) { bad.push(`${f.name}（15MBまで）`); continue; }
    if (!f.size) { bad.push(`${f.name}（空のファイル）`); continue; }
    const buf = await f.arrayBuffer();
    if (!looksLike(new Uint8Array(buf), mime)) { bad.push(`${f.name}（中身が${FILE_EXT[mime].toUpperCase()}の形式ではありません）`); continue; }
    const blob = new Blob([buf], { type: mime });
    await putPhoto({ id: uid(), relay: activeRelayKey(), clientId: c.id, nodeId: sel.nodeId, ym, takenAt: Date.now() + ok, blob, original: null, cropped: true,
      kind: camKind, mime, imported: true, origName: f.name.slice(0, 200), autoRot: 0, userRot: 0, outRot: 0 });
    ok += 1; shotCount += 1;
  }
  $('#cam-count').textContent = shotCount;
  if (bad.length) alert(`取り込めなかったファイルがあります。\n\n${bad.join('\n')}`);
  if (ok) toast(`${ok}件のファイルを${KINDS[camKind].label}として取り込みました`, 2500);
}
// 横向きに写っているか（多数決）。横向きなら、縦向きに直すための回転角（右回り）を返す
function sideRot(found) {
  if (!settings.autoRotate || !found.length) return 0;
  const n = found.filter((f) => ReceiptCrop.isSideways(f.quad)).length;
  return n * 2 > found.length ? (settings.sideRotate === 90 ? 90 : 270) : 0;
}
function camCloseInner() { const c = selClient(); show(c && c.tree.length ? 'dest' : 'home'); }
function camClose() { curDoc = null; camCloseInner(); }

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
let lastSig = null; let armed = true; let goneCount = 0; let lastShotAt = -Infinity; let changeTicks = 0;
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
    let q = null; let all = [];
    try {
      const found = ReceiptCrop.detect(previewCanvas, AUTO.previewSize);
      q = found[0]?.quad || null; // 撮影のタイミングは一番大きいレシートで判断する
      if (settings.autoCrop && settings.multiCrop) {
        const picked = ReceiptCrop.pickAll(found);
        all = ReceiptCrop.orderFound(picked, sideRot(picked), previewCanvas.width, previewCanvas.height).map((f) => f.quad);
      } else all = q ? [q] : [];
    } catch (e) { console.warn(e); }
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
      if (!armed && lastSig) { diff = sigDiff(signature(q), lastSig); changeTicks = diff >= AUTO.changeMin ? changeTicks + 1 : 0; if (changeTicks >= 2) armed = true; } // 別のレシートに替えた（手ぶれで一瞬違って見えただけでは撮り直さない）
    }
    const cooled = now - lastShotAt >= AUTO.cooldownMs;
    const progress = q && armed && cooled ? Math.min(1, stableFor / AUTO.stableMs) : 0;
    const state = !cooled ? 'shot' : !q ? 'none' : !armed ? 'same' : stableFor < 150 ? 'moving' : 'steady';
    window.__autoDebug = { found: Boolean(q), armed, stableFor: Math.round(stableFor), diff: diff == null ? null : Math.round(diff), state };
    if (settings.autoShutter) {
      $('#auto-text').textContent = all.length > 1 && (state === 'moving' || state === 'steady') ? `${all.length}枚のレシートを認識しました。${state === 'steady' ? 'そのまま…' : '手を止めてください'}` : LIVE_TEXT[state];
      $('#auto-bar').style.width = `${Math.round(progress * 100)}%`;
    }
    drawOverlay(all, state, progress);
    if (settings.autoShutter && progress >= 1 && !busy) capture();
  }
  liveTimer = setTimeout(liveTick, AUTO.intervalMs);
}
// 認識したレシートの四隅を、映像の上に描く（video は object-fit: cover）
function drawOverlay(qs, state, progress) {
  const ov = $('#overlay'); const v = $('#video');
  const cw = ov.clientWidth; const ch = ov.clientHeight; const dpr = window.devicePixelRatio || 1;
  if (ov.width !== Math.round(cw * dpr) || ov.height !== Math.round(ch * dpr)) { ov.width = Math.round(cw * dpr); ov.height = Math.round(ch * dpr); }
  const x = ov.getContext('2d');
  x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, cw, ch);
  if (!qs || !qs.length || !v.videoWidth) return;
  const s = Math.max(cw / v.videoWidth, ch / v.videoHeight);
  const dx = (cw - v.videoWidth * s) / 2; const dy = (ch - v.videoHeight * s) / 2;
  const color = { steady: '#9fc0e3', shot: '#ffffff', same: 'rgba(255,255,255,.55)', moving: '#ffffff' }[state] || '#ffffff';
  qs.forEach((q, n) => {
    const pts = q.map((p) => [(p[0] / liveK) * s + dx, (p[1] / liveK) * s + dy]);
    x.beginPath(); pts.forEach((p, i) => (i ? x.lineTo(p[0], p[1]) : x.moveTo(p[0], p[1]))); x.closePath();
    x.fillStyle = state === 'steady' ? `rgba(159,192,227,${0.14 + 0.28 * (progress || 0)})` : state === 'shot' ? 'rgba(255,255,255,.3)' : 'rgba(255,255,255,.08)';
    x.fill();
    x.lineWidth = 4; x.lineJoin = 'round'; x.strokeStyle = color; x.setLineDash(state === 'same' ? [10, 8] : []); x.stroke();
    if (qs.length > 1) { // 保存される順番を表示
      const cx = pts.reduce((a, p) => a + p[0], 0) / 4; const cy = pts.reduce((a, p) => a + p[1], 0) / 4;
      x.setLineDash([]); x.fillStyle = 'rgba(0,0,0,.6)'; x.beginPath(); x.arc(cx, cy, 16, 0, Math.PI * 2); x.fill();
      x.fillStyle = '#fff'; x.font = 'bold 18px system-ui, sans-serif'; x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillText(String(n + 1), cx, cy + 1);
    }
  });
}
// 撮影した瞬間に呼ぶ：いま写っているレシートを「撮影済み」として覚える
function markShot() {
  lastShotAt = performance.now(); liveHist = [];
  lastSig = liveQuad ? signature(liveQuad) : null; changeTicks = 0;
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
  $('#review-sub').textContent = `${ymText(ym)}　→ ${destText(c)}`;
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
    const docPages = {}; list.forEach((p) => { if (p.docId) docPages[p.docId] = (docPages[p.docId] || 0) + 1; });
    const grid = el('div', { className: 'grid' }, ...list.map((p) => {
      n += 1;
      const isImg = !p.mime || p.mime.startsWith('image/');
      const url = isImg ? URL.createObjectURL(p.blob) : ''; if (url) reviewUrls.push(url);
      const k = kindOf(p.kind);
      const tag = p.docId ? `${KINDS[k].label} ${p.page}/${docPages[p.docId]}ページ` : p.imported ? `取り込み・${KINDS[k].label}` : k !== 'receipt' ? KINDS[k].label : '';
      const b = el('button', {}, isImg ? el('img', { src: url, alt: `${n}枚目`, loading: 'lazy' }) : el('div', { className: 'filetile' }, el('b', { textContent: FILE_EXT[p.mime]?.toUpperCase() || 'FILE' }), el('small', { textContent: p.origName || '' })),
        el('span', { textContent: n }),
        ...(p.cropped === false ? [el('em', { className: 'nocrop', textContent: '未切り出し' })] : p.groupId ? [el('em', { className: 'multi', textContent: `まとめ撮り ${p.part}/${p.parts}` })] : tag ? [el('em', { className: 'kindtag', textContent: tag })] : []));
      b.addEventListener('click', () => openViewer(p, url));
      return b;
    }));
    return el('div', { className: `group${k === sel.nodeId ? ' current' : ''}` }, head, grid);
  }));
}
function openViewer(photo, url) {
  viewerPhoto = photo;
  const isImg = Boolean(url);
  $('#btn-viewer-adjust').classList.toggle('hidden', !photo.src);
  $('#btn-viewer-rotate').classList.toggle('hidden', !isImg);
  $('#btn-viewer-rotate-l').classList.toggle('hidden', !isImg);
  $('#viewer-img').classList.toggle('hidden', !isImg);
  $('#viewer-file').classList.toggle('hidden', isImg);
  $('#viewer-file').textContent = isImg ? '' : `取り込んだファイル：${photo.origName || ''}（${FILE_EXT[photo.mime]?.toUpperCase() || ''}）`;
  $('#viewer-doc').classList.toggle('hidden', !photo.docId);
  $('#viewer-group').classList.toggle('hidden', !photo.groupId);
  if (photo.groupId) { $('#chk-viewer-group').checked = true; $('#viewer-group-text').textContent = `まとめ撮りの${photo.parts}枚を一緒に回す`; }
  if (isImg) $('#viewer-img').src = url; else $('#viewer-img').removeAttribute('src');
  // 付け替え先：すべての事業者の、選べる保存先
  const s = $('#sel-move');
  s.replaceChildren(...settings.clients.map((c) => {
    const g = el('optgroup', { label: `${c.code} ${c.name}` });
    const opts = [[null, 'お試しスキャン（分類未定）'], ...leaves(c).map((n) => [n.id, pathLabel(c, n.id)])];
    opts.forEach(([id, label]) => g.append(el('option', { value: `${c.id}|${id || ''}`, textContent: `${c.code}：${label}` })));
    return g;
  }));
  const cur = `${photo.clientId}|${photo.nodeId || ''}`;
  if (![...s.options].some((o) => o.value === cur)) s.prepend(el('option', { value: cur, textContent: `（いまの分類：${pathLabel(selClient(), photo.nodeId)}）` }));
  s.value = cur;
  fillYmSelect($('#sel-move-ym'), photo.ym);
  $('#viewer').classList.remove('hidden');
}
// 確認画面で90度ずつ回転（右回り）。上下逆さ・横向きに切り出されたとき用
let rotating = false;
async function rotateViewerPhoto(deg = 90) {
  if (!viewerPhoto || rotating) return; // 連打しても1回ずつ順番に回す
  rotating = true;
  try { await rotateOnce(deg); } finally { rotating = false; }
}
async function rotateBlob(blob, deg) {
  const bmp = await createImageBitmap(blob);
  const src = el('canvas', { width: bmp.width, height: bmp.height }); src.getContext('2d').drawImage(bmp, 0, 0); bmp.close?.();
  const cv = ReceiptCrop.rotateCanvas(src, deg);
  const out = await new Promise((r) => cv.toBlob(r, 'image/jpeg', Number(settings.quality)));
  src.width = 0; cv.width = 0;
  return out;
}
async function rotatePhoto(p, deg) {
  p.blob = await rotateBlob(p.blob, deg);
  if (p.original) p.original = await rotateBlob(p.original, deg);
  p.userRot = ((p.userRot || 0) + deg) % 360;
  p.outRot = ((p.outRot || 0) + deg) % 360;
  await putPhoto(p);
}
// まとめ撮りの組の写真（いまの写真を含む）
async function groupPhotos(p) {
  if (!p.groupId) return [p];
  const all = await listPhotos(p.clientId, p.ym);
  return [p, ...all.filter((x) => x.groupId === p.groupId && x.id !== p.id)];
}
async function rotateOnce(deg) {
  const together = viewerPhoto.groupId && $('#chk-viewer-group').checked;
  const targets = together ? await groupPhotos(viewerPhoto) : [viewerPhoto];
  for (const p of targets) await rotatePhoto(p, deg);
  // 自動で縦向きに直した写真を、上下逆さに直した → 次からは逆向きに回す
  if (viewerPhoto.autoRot && viewerPhoto.userRot === 180) {
    settings.sideRotate = settings.sideRotate === 90 ? 270 : 90; saveSettings();
    targets.forEach((p) => { p.autoRot = 0; }); await Promise.all(targets.map(putPhoto));
    toast('次からは、横向きのレシートを逆の向きに回して直します', 3500);
  }
  await renderReview(); // 一覧を作り直してから、拡大表示用の画像を付け直す
  if (viewerUrl) URL.revokeObjectURL(viewerUrl);
  viewerUrl = URL.createObjectURL(viewerPhoto.blob);
  $('#viewer-img').src = viewerUrl;
}
let viewerUrl = null; // 回転後の拡大表示用（一覧の作り直しで消されないよう別に持つ）

// ================================================================ 四隅を手で直す
const adj = { photo: null, img: null, quad: null, auto: null, drag: -1, fit: null };
async function openAdjust() {
  const p = viewerPhoto; if (!p || !p.src) return;
  const bmp = await createImageBitmap(p.src);
  const W = bmp.width; const H = bmp.height;
  const inset = (r) => [[W * r, H * r], [W * (1 - r), H * r], [W * (1 - r), H * (1 - r)], [W * r, H * (1 - r)]];
  adj.photo = p; adj.img = bmp;
  adj.auto = p.quad ? p.quad.map((q) => q.slice()) : null;
  adj.quad = (p.quad || inset(0.08)).map((q) => q.slice());
  $('#btn-adj-auto').classList.toggle('hidden', !adj.auto);
  $('#adjust').classList.remove('hidden');
  drawAdjust();
}
function closeAdjust() {
  $('#adjust').classList.add('hidden');
  adj.img?.close?.(); adj.img = null; adj.photo = null;
}
function adjustLayout() {
  const cv = $('#adjust-canvas'); const box = cv.parentElement.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  cv.width = Math.round(box.width * dpr); cv.height = Math.round(box.height * dpr);
  const s = Math.min(cv.width / adj.img.width, cv.height / adj.img.height) * 0.92;
  adj.fit = { s, ox: (cv.width - adj.img.width * s) / 2, oy: (cv.height - adj.img.height * s) / 2, dpr };
}
function drawAdjust(mag) {
  if (!adj.img) return;
  adjustLayout();
  const cv = $('#adjust-canvas'); const x = cv.getContext('2d'); const { s, ox, oy, dpr } = adj.fit;
  x.fillStyle = '#111'; x.fillRect(0, 0, cv.width, cv.height);
  x.drawImage(adj.img, ox, oy, adj.img.width * s, adj.img.height * s);
  const pts = adj.quad.map((q) => [ox + q[0] * s, oy + q[1] * s]);
  // 切り出す範囲の外を暗くする
  x.save(); x.beginPath(); x.rect(0, 0, cv.width, cv.height); pts.forEach((p, i) => (i ? x.lineTo(...p) : x.moveTo(...p))); x.closePath();
  x.fillStyle = 'rgba(0,0,0,.5)'; x.fill('evenodd'); x.restore();
  x.beginPath(); pts.forEach((p, i) => (i ? x.lineTo(...p) : x.moveTo(...p))); x.closePath();
  x.lineWidth = 3 * dpr; x.strokeStyle = '#9fc0e3'; x.stroke();
  pts.forEach((p, i) => {
    x.beginPath(); x.arc(p[0], p[1], 14 * dpr, 0, Math.PI * 2);
    x.fillStyle = i === adj.drag ? 'rgba(159,192,227,.95)' : 'rgba(255,255,255,.88)'; x.fill();
    x.lineWidth = 2 * dpr; x.strokeStyle = '#1e4a73'; x.stroke();
  });
  // ドラッグ中は、指で隠れる所を拡大して上に出す
  if (adj.drag >= 0) {
    const q = adj.quad[adj.drag]; const R = 60 * dpr; const z = 3;
    const cx = pts[adj.drag][0] < cv.width / 2 ? cv.width - R - 12 * dpr : R + 12 * dpr; const cy = R + 12 * dpr;
    x.save(); x.beginPath(); x.arc(cx, cy, R, 0, Math.PI * 2); x.clip();
    const sz = (2 * R) / (s * z);
    x.drawImage(adj.img, q[0] - sz / 2, q[1] - sz / 2, sz, sz, cx - R, cy - R, 2 * R, 2 * R);
    x.restore();
    x.beginPath(); x.arc(cx, cy, R, 0, Math.PI * 2); x.lineWidth = 3 * dpr; x.strokeStyle = '#fff'; x.stroke();
    x.beginPath(); x.moveTo(cx - 10 * dpr, cy); x.lineTo(cx + 10 * dpr, cy); x.moveTo(cx, cy - 10 * dpr); x.lineTo(cx, cy + 10 * dpr); x.strokeStyle = '#9fc0e3'; x.lineWidth = 2 * dpr; x.stroke();
  }
}
function adjPoint(e) {
  const cv = $('#adjust-canvas'); const r = cv.getBoundingClientRect(); const { s, ox, oy, dpr } = adj.fit;
  return [((e.clientX - r.left) * dpr - ox) / s, ((e.clientY - r.top) * dpr - oy) / s];
}
function adjDown(e) {
  if (!adj.img) return;
  const p = adjPoint(e); const { s, dpr } = adj.fit; const reach = (36 * dpr) / s;
  let best = -1; let bd = Infinity;
  adj.quad.forEach((q, i) => { const d = Math.hypot(q[0] - p[0], q[1] - p[1]); if (d < bd) { bd = d; best = i; } });
  if (bd > reach) return;
  adj.drag = best; adj.off = [adj.quad[best][0] - p[0], adj.quad[best][1] - p[1]];
  e.target.setPointerCapture?.(e.pointerId); e.preventDefault(); drawAdjust();
}
function adjMove(e) {
  if (adj.drag < 0) return;
  const p = adjPoint(e); const W = adj.img.width; const H = adj.img.height;
  adj.quad[adj.drag] = [Math.min(W, Math.max(0, p[0] + adj.off[0])), Math.min(H, Math.max(0, p[1] + adj.off[1]))];
  e.preventDefault(); drawAdjust();
}
function adjUp() { if (adj.drag < 0) return; adj.drag = -1; drawAdjust(); }
async function applyAdjust() {
  const p = adj.photo; if (!p) return;
  const btn = $('#btn-adj-ok'); btn.disabled = true;
  try {
    const src = el('canvas', { width: adj.img.width, height: adj.img.height }); src.getContext('2d').drawImage(adj.img, 0, 0);
    let cv = ReceiptCrop.warpQuad(src, adj.quad, settings.maxEdge);
    src.width = 0;
    if (p.outRot) { const r = ReceiptCrop.rotateCanvas(cv, p.outRot); cv.width = 0; cv = r; }
    const blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', Number(settings.quality)));
    p.blob = blob; p.quad = adj.quad.map((q) => q.slice()); p.cropped = true; p.w = cv.width; p.h = cv.height; p.manual = true;
    cv.width = 0;
    await putPhoto(p);
    closeAdjust();
    await renderReview();
    if (viewerUrl) URL.revokeObjectURL(viewerUrl);
    viewerUrl = URL.createObjectURL(p.blob); $('#viewer-img').src = viewerUrl;
    toast('切り出し直しました', 1800);
  } catch (e) { toast(`切り出し直せませんでした（${e.message}）`, 4000); } finally { btn.disabled = false; }
}
function closeViewer() { if (viewerUrl) { URL.revokeObjectURL(viewerUrl); viewerUrl = null; } viewerPhoto = null; $('#viewer').classList.add('hidden'); $('#viewer-img').removeAttribute('src'); }
// 書類のページ（いまのページを含む）。付け替えは書類ごとまとめて行う
async function docPagesOf(p) {
  if (!p.docId) return [p];
  const all = await listPhotos(p.clientId, p.ym);
  return [p, ...all.filter((x) => x.docId === p.docId && x.id !== p.id)];
}
async function movePhotoYm(v) {
  if (!viewerPhoto || v === viewerPhoto.ym) return;
  for (const x of await docPagesOf(viewerPhoto)) { x.ym = v; await putPhoto(x); }
  toast(`${ymText(v)}に移しました（確認画面の上の「対象月」を切り替えると見られます）`, 3500);
  closeViewer(); renderReview();
}
async function movePhoto(value) {
  if (!viewerPhoto) return;
  const [clientId, nodeId] = value.split('|');
  const c = clientById(clientId);
  for (const x of await docPagesOf(viewerPhoto)) { x.clientId = clientId; x.nodeId = nodeId || null; await putPhoto(x); }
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
// 事業者ごとに別のGoogleアカウントを使えるよう、トークンは事業者IDごとにメモリで持つ
const gTokens = new Map();
const tokenValid = (key) => { const t = gTokens.get(key); return t && Date.now() < t.exp - 60_000; };
// ボタンを押した直後に同期的に呼ぶこと（ログイン画面がブロックされないように）
function getToken(key, account, scope = SCOPE) {
  if (tokenValid(key)) return Promise.resolve(gTokens.get(key).token);
  if (!CFG.googleClientId) return Promise.reject(new Error('Googleの設定（config.js の googleClientId）が入っていません'));
  const go = () => new Promise((resolve, reject) => {
    const client = google.accounts.oauth2.initTokenClient({
      client_id: CFG.googleClientId,
      scope,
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
// 「Googleドライブ（直接保存）」の事業者で使うトークンの鍵（ログインせずに使うとき用）
function tokenKeyFor(clientId, account) { return [clientId, account]; }
function revokeAll() {
  if (window.google?.accounts?.oauth2) gTokens.forEach((t) => google.accounts.oauth2.revoke(t.token, () => {}));
  gTokens.clear(); folderCache.clear();
}

// ================================================================ 提出先（事務所のGoogleアカウントで動くGoogle Apps Script）
// ログインした人が誰かだけをGoogleで確かめ（ドライブの権限は求めない）、事業者の一覧・設定・画像の保存は提出先に頼む。
const RELAY = 'relay';
const RELAY_SCOPE = 'openid email';
// 提出先のURLは端末ごとに持つ（招待リンクやログイン画面で設定）。config.js の relayUrl は初期値
const relayUrl = () => settings.relayUrl || CFG.relayUrl || '';
const relayOn = () => Boolean(relayUrl() && CFG.googleClientId);
// 提出先として受け付けるのは Google Apps Script のウェブアプリだけ（なりすましの提出先に誘導されないように）
function validRelayUrl(u) {
  if (/^https:\/\/script\.google\.com\/(a\/[\w.-]+\/)?macros\/s\/[\w-]+\/exec$/.test(u)) return true;
  return location.hostname === 'localhost' && /^http:\/\/localhost:\d+\/exec$/.test(u); // 開発・試験用
}
async function relayInfo(u) {
  let j;
  try { j = await (await fetch(u)).json(); } catch { throw new Error('提出先に接続できませんでした。URLと電波の状態を確認してください'); }
  if (!j || j.app !== 'magonote-relay') throw new Error('孫の手ツールボックスの提出先のURLではありません');
  return j;
}
// 提出先の置き方に問題があるときの説明（提出先が知らせてくる）
const ISSUE_TEXT = {
  'client-id': 'Code.gs の CLIENT_ID が空です。アプリの googleClientId と同じ値を入れて、公開し直してください。',
  'drive-service': 'appsscript.json が差し替えられていません（ドライブの拡張サービスが無効です）。relay/appsscript.json の中身に置き換えて、公開し直してください。',
  owner: '提出先を置いたアカウントを確認できません。appsscript.json が relay/appsscript.json と同じか確かめ、「デプロイを管理」→「新バージョン」で公開し直して、出てきた許可の画面で許可してください。',
};
function issuesMessage(list) {
  if (!list || !list.length) return '';
  return '提出先の設置に問題があります（設置した人が直してください）：\n' + list.map((k) => '・' + (ISSUE_TEXT[k] || k)).join('\n');
}
// 提出先を設定する（招待リンク・ログイン画面から）。ほかの事務所から切り替えるときは端末の一覧を消す
// 1台のスマホで複数の提出先を使う：提出先ごとに、事務所名・ログインしたアカウント・事業者一覧を分けて覚える
const PROFILE_KEYS = ['relayUrl', 'officeName', 'relayOwner', 'account', 'clients', 'relayAt', 'mode'];
function saveProfile() {
  if (!settings.relayUrl) return;
  settings.profiles = settings.profiles || {};
  const snap = {}; PROFILE_KEYS.forEach((k) => { snap[k] = settings[k]; });
  settings.profiles[settings.relayUrl] = snap;
}
function profileList() { saveProfile(); return Object.values(settings.profiles || {}).sort((a, b) => (a.officeName || '').localeCompare(b.officeName || '', 'ja')); }
// 提出先を切り替える（覚えている提出先なら、一覧もアカウントもそのまま戻る）
function activateProfile(url, info) {
  saveProfile();
  const p = (settings.profiles || {})[url];
  PROFILE_KEYS.forEach((k) => { settings[k] = p ? p[k] : undefined; });
  settings.relayUrl = url;
  if (!p) { settings.clients = []; settings.account = null; settings.mode = undefined; settings.relayAt = 0; } // 新しい提出先は、ログインしてから使う
  if (info) { settings.officeName = info.office || settings.officeName || ''; settings.relayOwner = info.owner || settings.relayOwner || ''; }
  settings.clients = settings.clients || [];
  gTokens.delete(RELAY); // ログインの続きは、切り替えた提出先のアカウントで
  sel.clientId = null; sel.nodeId = null; sel.stack = [];
  saveProfile(); persist();
}
async function setRelay(u) {
  u = String(u || '').trim();
  if (!validRelayUrl(u)) throw new Error('提出先のURLは「https://script.google.com/macros/s/…/exec」の形です。事務所から届いた招待リンクかURLを確認してください');
  if (u === settings.relayUrl) return true;
  const known = (settings.profiles || {})[u];
  if (known) { // 覚えている提出先：そのまま切り替える
    if (!confirm(`提出先を「${known.officeName || '事務所'}」に切り替えますか？\nいまの提出先の一覧と未保存の画像は、この端末に残ります。`)) return false;
    activateProfile(u); return true;
  }
  const info = await relayInfo(u);
  if (info.issues && info.issues.length) toast(issuesMessage(info.issues), 9000);
  const office = info.office || '（まだ事務所名が決まっていない提出先）';
  const msg = [`提出先「${office}」を追加します。`];
  if (info.owner) msg.push(`設置したアカウント：${info.owner}`);
  msg.push('', '撮影した画像は、この提出先を通して事業者フォルダに保存されます。', '※ 事務所から直接届いた招待リンクか確かめてください。心当たりのない提出先にはつながないでください。');
  if (settings.relayUrl) msg.push(`\n※ いまの提出先（${settings.officeName || '事務所'}）の一覧と未保存の画像は、この端末に残ります。あとで切り替えて使えます。`);
  if (!confirm(msg.join('\n') + '\n\nよろしいですか？')) return false;
  activateProfile(u, info);
  return true;
}
const isRelayMode = () => settings.mode === 'relay' && relayOn();
let relayBusy = false;
// ボタンを押した直後に同期的に呼ぶこと（ログイン画面がブロックされないように）
function relayToken() {
  if (tokenValid(RELAY)) return Promise.resolve(gTokens.get(RELAY).token);
  return getToken(RELAY, settings.account?.email, RELAY_SCOPE);
}
async function relayCall(action, params, token) {
  let r;
  try {
    // text/plain で送る（Apps Script はこの形式なら別サイトからでも受け取れる）
    r = await fetch(relayUrl(), { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ action, token, ...params }) });
  } catch { throw new Error('提出先に接続できませんでした。電波の状態を確認してください'); }
  let j;
  try { j = await r.json(); } catch { throw new Error(`提出先から正しい返事がありませんでした（${r.status}）`); }
  if (!j.ok) {
    if (j.code === 'auth') gTokens.delete(RELAY);
    throw Object.assign(new Error(j.error || '提出先でエラーが起きました'), { code: j.code, data: j.data });
  }
  return j;
}
// 通信の失敗（電波が悪いなど）なら、少し待って送り直す。提出先は同じ画像を二重に保存しない
async function relayCallRetry(action, params, token, onWait) {
  const waits = [1500, 4000, 9000];
  for (let i = 0; ; i++) {
    try { return await relayCall(action, params, token); } catch (e) {
      if (e.code || i >= waits.length) throw e; // 提出先が断った（権限など）ときは送り直さない
      onWait?.(i + 1);
      await new Promise((r) => setTimeout(r, waits[i]));
    }
  }
}
async function thumbOf(blob) {
  try {
    const bmp = await createImageBitmap(blob); const s = Math.min(1, 220 / Math.max(bmp.width, bmp.height));
    const c = el('canvas', { width: Math.round(bmp.width * s), height: Math.round(bmp.height * s) });
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height); bmp.close?.();
    return await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.7));
  } catch { return null; }
}
function wsToClient(w, i) {
  const s = w.settings || {};
  return normalizeClient({ id: w.id, code: s.code || '----', name: s.name || w.folderName, color: s.color || COLORS[i % COLORS.length],
    tree: s.tree || [], updatedAt: s.updatedAt || 0, linkShared: Boolean(w.linkShared), dest: { type: 'relay', folderName: w.folderName } }, i);
}
async function refreshWorkspaces(token) {
  const j = await relayCall('list', {}, token);
  settings.clients = j.workspaces.map(wsToClient);
  settings.relayAt = Date.now();
  saveProfile(); persist();
}
// 事業者の一覧を提出先から読み直す（ボタンから）
function refreshFlow() {
  if (relayBusy) return;
  const tp = relayToken();
  relayBusy = true; renderAccountBar();
  tp.then(refreshWorkspaces)
    .then(() => { if (['home', 'settings', 'dest'].includes(currentScreen)) show(currentScreen); toast('事業者の一覧を更新しました'); })
    .catch((e) => toast(e.message, 5000))
    .finally(() => { relayBusy = false; renderAccountBar(); if (currentScreen === 'settings') updateGoogleStatus(); });
}
function relayText() {
  if (relayBusy) return '更新中…';
  if (!settings.relayAt) return 'まだ一覧を読み込んでいません';
  const d = new Date(settings.relayAt);
  return `一覧の更新：${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function updateGoogleStatus() {
  const e = $('#google-status');
  const on = isRelayMode() && settings.account;
  $('#btn-sync-now').classList.toggle('hidden', !on);
  $('#btn-logout').classList.toggle('hidden', !on);
  $('#btn-login-settings').classList.toggle('hidden', Boolean(on) || !relayOn());
  $('#btn-invite').classList.toggle('hidden', !(on && settings.account.staff));
  $('#btn-office-setup').classList.toggle('hidden', !(on && settings.account.owner));
  $('#btn-switch-office').classList.toggle('hidden', !relayOn());
  $('#office-status').textContent = relayOn() ? `提出先：${settings.officeName || '事務所'}${settings.relayOwner ? `（設置：${settings.relayOwner}）` : ''}` : '';
  if (!relayOn()) e.textContent = '事務所の提出先が設定されていないため、事業者はこの端末だけに保存されます。';
  else if (!on) e.textContent = 'ログインしていません。事業者はこの端末だけに保存されています。ログインすると、事務所の提出先に登録された事業者を、共有している人全員で使えます。';
  else e.textContent = `${settings.account.email} でログイン中${settings.account.staff ? '（事務所スタッフ）' : ''}。${relayText()}`;
  renderAccountBar();
}
// 事業者選択画面の上のアカウント表示
function renderAccountBar() {
  const bar = $('#account-bar');
  if (!bar) return;
  const btn = (label, fn) => { const b = el('button', { type: 'button', className: 'mini', textContent: label }); b.addEventListener('click', fn); return b; };
  if (isRelayMode() && settings.account) {
    const many = profileList().length > 1;
    bar.replaceChildren(
      el('div', { className: 'acc' }, el('strong', { textContent: `提出先：${settings.officeName || '事務所'}` }), el('small', { textContent: `${settings.account.email}　${relayText()}` })),
      ...(many ? [btn('提出先を切替', switchOffice)] : []),
      btn(relayBusy ? '更新中…' : '一覧を更新', refreshFlow));
  } else {
    bar.replaceChildren(el('div', { className: 'acc' }, el('small', { textContent: 'この端末だけに保存しています' })),
      ...(CFG.googleClientId ? [btn('ログイン', loginFlow)] : []));
  }
}
// ログイン画面：どの事務所の提出先につながるかを表示（未設定ならURLを入れてもらう）
function renderLogin() {
  const has = relayOn();
  const list = profileList().filter((p) => p.relayUrl !== settings.relayUrl);
  $('#profile-box').classList.toggle('hidden', !list.length);
  $('#profile-list').replaceChildren(...list.map((p) => {
    const go = el('button', { className: 'btn', textContent: `提出先：${p.officeName || '事務所'}${p.account ? `（${p.account.email}）` : ''} に切り替える` });
    go.addEventListener('click', () => switchToProfile(p.relayUrl));
    const rm = el('button', { className: 'mini', textContent: 'この端末から外す' });
    rm.addEventListener('click', () => forgetProfile(p.relayUrl));
    return el('li', {}, go, rm);
  }));
  $('#office-name').textContent = has ? `提出先：${settings.officeName || CFG.officeName || '（初期設定前）'}` : 'まず、事務所の提出先を設定してください';
  $('#relay-input').classList.toggle('hidden', has && !relayEditing);
  $('#btn-change-relay').classList.toggle('hidden', !has || relayEditing);
  $('#btn-login').disabled = !has;
  if (!has || relayEditing) $('#inp-relay-url').value = '';
}
let relayEditing = false;
function setRelayFromInput() {
  const btn = $('#btn-set-relay'); btn.disabled = true;
  setRelay($('#inp-relay-url').value)
    .then((ok) => { if (ok) { relayEditing = false; renderLogin(); toast(`提出先：${settings.officeName || '事務所'} に設定しました。ログインしてください`); } })
    .catch((e) => toast(e.message, 6000)).finally(() => { btn.disabled = false; });
}
// 招待リンク：開くとこの事務所の提出先が設定された状態でアプリが開く
function inviteLink() { return `${location.origin}${location.pathname}?relay=${encodeURIComponent(relayUrl())}`; }
async function copyInvite() {
  const link = inviteLink();
  try { await navigator.clipboard.writeText(link); toast('招待リンクをコピーしました。スタッフや事業者に送ってください', 4000); } catch { prompt('この招待リンクをコピーして送ってください', link); }
}
function switchOffice() { relayEditing = false; show('login'); }
// 覚えている提出先に切り替える（ログイン画面・事業者選択画面から）
function switchToProfile(url) {
  if (url === settings.relayUrl) { show(settings.account ? 'home' : 'login'); return; }
  activateProfile(url);
  toast(`提出先：${settings.officeName || '事務所'} に切り替えました`);
  show(settings.account ? 'home' : 'login');
}
// この端末から提出先を外す（その提出先の未保存の画像と送信履歴も消す）
async function forgetProfile(url) {
  const p = (settings.profiles || {})[url]; if (!p) return;
  const db = await dbReady;
  const photos = (await reqResult(db.transaction(STORE).objectStore(STORE).getAll())).filter((x) => x.relay === url);
  if (!confirm(`提出先「${p.officeName || '事務所'}」をこの端末から外します。${photos.length ? `\n※ この提出先のまだ保存していない画像 ${photos.length} 枚も消えます。` : ''}\n（事業者フォルダと保存済みの画像はそのまま残ります）`)) return;
  const t = db.transaction([STORE, SENT], 'readwrite');
  photos.forEach((x) => t.objectStore(STORE).delete(x.id));
  (await reqResult(t.objectStore(SENT).getAll())).filter((x) => x.relay === url).forEach((x) => t.objectStore(SENT).delete(x.fileId));
  await txDone(t);
  delete settings.profiles[url];
  if (settings.relayUrl === url) { PROFILE_KEYS.forEach((k) => { settings[k] = undefined; }); settings.clients = []; settings.mode = 'local'; }
  persist(); renderLogin();
  toast('この端末から外しました');
}
// 起動時：招待リンク（?relay=…）で開かれたら提出先を設定する
async function applyInviteFromUrl() {
  const q = new URLSearchParams(location.search).get('relay');
  if (!q) return;
  history.replaceState(null, '', location.pathname);
  try { await setRelay(q); } catch (e) { toast(e.message, 6000); }
}
// ログイン（ボタンを押した直後に呼ぶ）
function loginFlow() {
  if (!relayOn()) { show('login'); return; }
  const tp = getToken(RELAY, settings.account?.email, RELAY_SCOPE); // ここは同期的に呼ぶ
  const msg = $('#login-msg');
  msg.textContent = 'Googleのログイン画面を開いています…';
  tp.then(async (token) => {
    msg.textContent = '提出先に確認しています…';
    const me = await relayCall('whoami', {}, token);
    if (!me.email) throw new Error('提出先から正しい返事がありませんでした。提出先のURLと、提出先が最新のものか確かめてください');
    if (me.issues && me.issues.length && !me.configured) throw new Error(issuesMessage(me.issues));
    if (settings.account && settings.account.email !== me.email) {
      if (!confirm(`別のアカウント（${me.email}）でログインしました。\nこの提出先での ${settings.account.email} を ${me.email} に切り替えますか？（未保存の画像は残ります）`)) { gTokens.delete(RELAY); msg.textContent = ''; return; }
    } else if (settings.mode !== 'relay' && settings.clients.length) {
      if (!confirm('ログインすると、事業者の一覧は事務所の提出先に登録されたものに切り替わります。\nこの端末だけで登録していた事業者は使えなくなります（先に「設定を書き出す」で残せます）。続けますか？')) { gTokens.delete(RELAY); msg.textContent = ''; return; }
    }
    if (!me.configured && !me.owner) throw new Error('この提出先は、まだ初期設定が済んでいません。提出先を設置した人がログインして、事務所名を設定するまでお待ちください');
    settings.account = { email: me.email, staff: Boolean(me.staff), owner: Boolean(me.owner) };
    settings.mode = 'relay';
    if (me.office) settings.officeName = me.office;
    saveProfile();
    officeStaff = me.officeStaff || [];
    await refreshWorkspaces(token);
    msg.textContent = '';
    if (!me.configured) { officeFirst = true; show('office'); toast('最初に、事務所の設定をしてください', 4000); return; }
    show('home');
    toast(`${me.email} でログインしました`);
  }).catch((e) => { msg.textContent = e.message; toast(e.message, 5000); });
}
// ================================================================ 事務所の設定（提出先を設置した人だけ）
let officeStaff = [];
let officeFirst = false; // 初期設定（まだ事務所名が決まっていない）か
function renderOffice() {
  $('#office-lead').textContent = officeFirst
    ? 'この提出先は、まだ事務所名が決まっていません。事務所名と、スタッフのメールアドレスを入れて保存してください。'
    : '事務所名とスタッフを変更できます。';
  $('#inp-office-name').value = officeFirst ? '' : (settings.officeName || '');
  $('#inp-office-staff').value = officeStaff.join('\n');
  $('#office-me').textContent = `あなた（${settings.account?.email || ''}）は提出先を設置した人なので、ここに入れなくても自動でスタッフになります。`;
  $('#btn-save-office').textContent = officeFirst ? '保存して始める' : '保存';
  $('#btn-office-back').classList.toggle('hidden', officeFirst);
}
// 設定画面から開く：いまの設定を提出先から読み直してから表示する
function openOfficeSetup() {
  const tp = relayToken();
  tp.then((token) => relayCall('whoami', {}, token)).then((me) => {
    if (!me.owner) throw new Error('事務所の設定は、提出先を設置した人だけが変えられます');
    officeStaff = me.officeStaff || []; settings.officeName = me.office || settings.officeName;
    officeFirst = !me.configured; show('office');
  }).catch((e) => toast(e.message, 5000));
}
function saveOffice() {
  const name = $('#inp-office-name').value.trim();
  if (!name) { toast('事務所名を入れてください'); return; }
  const staff = $('#inp-office-staff').value.split(/[\s,、，;]+/).map((x) => x.trim()).filter(Boolean);
  const btn = $('#btn-save-office'); btn.disabled = true;
  const tp = relayToken();
  tp.then((token) => relayCall('setupOffice', { name, staff }, token)).then((j) => {
    settings.officeName = j.office.name; officeStaff = j.office.staff; persist();
    const first = officeFirst; officeFirst = false;
    show(first ? 'home' : 'settings');
    toast(first ? `提出先：${j.office.name} の準備ができました。事業者を追加してください` : '事務所の設定を保存しました', 4000);
  }).catch((e) => toast(e.message, 6000)).finally(() => { btn.disabled = false; });
}

async function clearDeviceData() {
  const db = await dbReady;
  const t = db.transaction([STORE, HANDLES, SENT], 'readwrite'); t.objectStore(STORE).clear(); t.objectStore(HANDLES).clear(); t.objectStore(SENT).clear();
  await txDone(t);
  try { localStorage.removeItem(SETTINGS_KEY); } catch { /* なし */ }
  settings = loadSettings();
}
async function logout() {
  const url = settings.relayUrl;
  const db = await dbReady;
  const photos = (await reqResult(db.transaction(STORE).objectStore(STORE).getAll())).filter((x) => x.relay === url || (!x.relay && isRelayMode()));
  const msg = ['ログアウトします。', `この端末から、提出先「${settings.officeName || '事務所'}」の事業者の一覧と送信履歴を消します（事業者フォルダと保存済みの画像はそのまま残ります）。`];
  if (photos.length) msg.push(`※ まだ保存していない画像 ${photos.length} 枚も消えます。`);
  if (!confirm(msg.join('\n'))) return;
  revokeAll();
  const t = db.transaction([STORE, SENT], 'readwrite');
  photos.forEach((x) => t.objectStore(STORE).delete(x.id));
  (await reqResult(t.objectStore(SENT).getAll())).filter((x) => x.relay === url).forEach((x) => t.objectStore(SENT).delete(x.fileId));
  await txDone(t);
  settings.account = null; settings.clients = []; settings.relayAt = 0;
  saveProfile(); persist();
  show('login');
  toast('ログアウトしました');
}
const blobToBase64 = (blob) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] || ''); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });

async function pickFolder(key, account) {
  if (!googleConfigured()) throw new Error('Googleドライブの設定（config.js）が入っていません');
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
  if (!h) throw new Error('PCのフォルダが選ばれていません（設定 → 事業者）');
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

// ================================================================ 保存する単位（書類のページは1つのPDFにまとめる）
// item = { p: 代表の写真, members: [写真…], blob, mime, ext, letter, pages, pid }
async function bundleItems(photos) {
  const items = []; const docs = new Map();
  for (const p of photos) {
    if (p.docId) { if (!docs.has(p.docId)) { const it = { p, members: [] }; docs.set(p.docId, it); items.push(it); } docs.get(p.docId).members.push(p); continue; }
    const mime = FILE_EXT[p.mime] ? p.mime : 'image/jpeg';
    items.push({ p, members: [p], blob: p.blob, mime, ext: FILE_EXT[mime], letter: KINDS[kindOf(p.kind)].letter, pages: 1, pid: p.id, original: p.original || null });
  }
  for (const it of docs.values()) {
    it.members.sort((a, b) => (a.page || 0) - (b.page || 0) || a.takenAt - b.takenAt);
    const letter = KINDS[kindOf(it.p.kind)].letter;
    Object.assign(it, { letter, pages: it.members.length, pid: `doc:${it.p.docId}:${it.members.length}`, original: null });
    if (it.members.length === 1) Object.assign(it, { blob: it.members[0].blob, mime: 'image/jpeg', ext: 'jpg' });
    else Object.assign(it, { blob: await makePdf(it.members.map((m) => m.blob)), mime: 'application/pdf', ext: 'pdf' });
  }
  return items;
}
// JPEGをそのまま1ページずつ貼ったPDFを作る（外部ライブラリなし）。ページの幅はそろえ、縦は画像の比率のまま（紙の大きさは問わない）
async function makePdf(jpegs) {
  const enc = new TextEncoder(); const parts = []; const offsets = []; let pos = 0;
  const push = (x) => { const b = typeof x === 'string' ? enc.encode(x) : x; parts.push(b); pos += b.length; };
  const obj = (n, body) => { offsets[n] = pos; push(`${n} 0 obj\n`); body(); push('\nendobj\n'); };
  push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  const n = jpegs.length; const pageIds = [];
  const imgs = [];
  for (const j of jpegs) { const bmp = await createImageBitmap(j); imgs.push({ w: bmp.width, h: bmp.height, data: new Uint8Array(await j.arrayBuffer()) }); bmp.close?.(); }
  // 1:カタログ 2:ページ一覧 その後 1ページにつき 3つ（ページ・画像・描画）
  for (let i = 0; i < n; i++) pageIds.push(3 + i * 3);
  obj(1, () => push('<< /Type /Catalog /Pages 2 0 R >>'));
  obj(2, () => push(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${n} >>`));
  imgs.forEach((im, i) => {
    const pid = 3 + i * 3; const iid = pid + 1; const cid = pid + 2;
    const pw = 595.28; const ph = Math.round((pw * im.h / im.w) * 100) / 100; // 幅をそろえ、縦は画像の比率のまま
    const draw = `q ${pw} 0 0 ${ph} 0 0 cm /Im0 Do Q`;
    obj(pid, () => push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] /Resources << /XObject << /Im0 ${iid} 0 R >> >> /Contents ${cid} 0 R >>`));
    obj(iid, () => { push(`<< /Type /XObject /Subtype /Image /Width ${im.w} /Height ${im.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${im.data.length} >>\nstream\n`); push(im.data); push('\nendstream'); });
    obj(cid, () => push(`<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`));
  });
  const total = 3 + n * 3; const xref = pos;
  push(`xref\n0 ${total}\n0000000000 65535 f \n`);
  for (let i = 1; i < total; i++) push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  push(`trailer\n<< /Size ${total} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(parts, { type: 'application/pdf' });
}
const itemFiles = (it, name) => (it.original ? [[name, it.blob], [origName(name), it.original]] : [[name, it.blob]]);
const itemName = (c, ym, it, extra = '') => { const key = ymKey(ym, it.p); return serialName(c.code, key, nextLocalSerial(c.id, `${key}${it.letter === 'R' ? '' : it.letter}`), extra, it.letter, it.ext); };
async function deleteItem(it) { for (const m of it.members) await deletePhoto(m.id); }

// ================================================================ 保存先アダプタ
// 保存先の中の構成：レシート / 年月 / 未処理 / 分類… / ファイル
const photoSegs = (c, p) => pathNames(c, p.nodeId).map(safeSeg);
// 保存するフォルダ：分類なし → レシートスキャナー/お試しスキャン、分類あり → レシートスキャナー/スキャンデータ/分類…/年月（提出先と同じ構成）
const destSegs = (c, p, ym) => { const cats = photoSegs(c, p); return cats.length ? ['レシートスキャナー', 'スキャンデータ', ...cats, ymFolder(ym)] : ['レシートスキャナー', 'お試しスキャン']; };
const adapters = {
  gdrive: {
    async save(c, ym, photos, ui, prep) {
      if (!c.dest.folderId) throw new Error('Googleドライブのフォルダが選ばれていません（設定 → 事業者）');
      const token = prep;
      for (const it of photos) {
        const p = it.p;
        try {
          let folder = c.dest.folderId;
          for (const s of destSegs(c, p, ym)) folder = await ensureFolder(token, folder, s);
          let name = itemName(c, ym, it);
          while (await findChild(token, folder, name)) name = itemName(c, ym, it);
          for (const [n, b] of itemFiles(it, name)) await uploadFile(token, folder, n, b);
          await deleteItem(it); ui.done(p);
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
      for (const it of photos) {
        const p = it.p;
        try {
          const segs = destSegs(c, p, ym);
          const dir = await localDir(root, segs);
          let name = itemName(c, ym, it);
          while (await localExists(dir, name)) name = itemName(c, ym, it);
          for (const [n, b] of itemFiles(it, name)) await localWrite(dir, n, b);
          await deleteItem(it); ui.done(p);
        } catch (e) {
          ui.fail(p, e); if (e.name === 'NotAllowedError' || e.name === 'NotFoundError') return;
        }
      }
    },
  },
  share: {
    async save(c, ym, photos, ui) {
      // 共有シートではフォルダを作れないので、分類をファイル名に入れる
      const files = photos.flatMap((it) => itemFiles(it, itemName(c, ym, it, photoSegs(c, it.p).join('-'))).map(([n, b]) => new File([b], n, { type: b.type || it.mime, lastModified: it.p.takenAt })));
      if (!navigator.canShare || !navigator.canShare({ files })) throw new Error('この端末・ブラウザでは共有シートで画像を送れません。保存先を「端末に保存」にしてください');
      await ui.action(`${files.length}枚の画像を送る準備ができました。送り先のアプリ（ファイル、OneDrive、Dropboxなど）を選んでください。ファイル名に分類が入っています。`, '共有シートを開く');
      try { await navigator.share({ files, title: `${c.name} レシート ${ymLabel(ym)}` }); } catch (e) {
        if (e.name === 'AbortError') throw new Error('共有がキャンセルされました。画像は端末に残っています');
        throw e;
      }
      for (const it of photos) { await deleteItem(it); ui.done(it.p); }
    },
  },
  relay: {
    async save(c, ym, photos, ui, prep) {
      const token = prep;
      for (const it of photos) {
        const p = it.p;
        try {
          const path = pathNames(c, p.nodeId); // フォルダ名の整え方は提出先が行う
          const wait = (n) => ui.note(`電波が不安定なため、送り直しています（${n}回目）…`);
          // 名前の通し番号は提出先が付ける（serial）。古い提出先のときは、送った名前がそのまま使われる
          const main = await relayCallRetry('upload', { ws: c.id, ym, path, name: fileNameFor(p, c.code, 1).replace(/\.jpg$/, `.${it.ext}`), serial: true, code: c.code, mime: it.mime, kind: it.letter, pages: it.pages,
            imported: Boolean(p.imported), origName: p.origName || '', takenAt: p.takenAt, pid: it.pid, data: await blobToBase64(it.blob) }, token, wait);
          let orig = null;
          if (it.original) orig = await relayCallRetry('upload', { ws: c.id, ym, path, name: origName(main.name), keepName: true, mime: 'image/jpeg', takenAt: p.takenAt, pid: `${p.id}:orig`, data: await blobToBase64(p.original) }, token, wait);
          // 送信履歴に残す（保存できたかの確認と、24時間以内の取り消し用）
          if (typeof main.remaining === 'number' && main.remaining <= 50) ui.note(`今日はあと ${main.remaining} 枚送れます（1日 ${main.limit || 500} 枚まで）`);
          await putSent({ fileId: main.id, origId: orig?.id || null, relay: settings.relayUrl, ws: c.id, code: c.code, clientName: c.name, place: pathLabel(c, p.nodeId), ym,
            name: main.name, path: main.path, sentAt: Date.now(), takenAt: p.takenAt, thumb: (!p.mime || p.mime.startsWith('image/')) ? await thumbOf(p.blob) : null, status: 'sent', by: settings.account?.email || '' });
          await deleteItem(it); ui.done(p);
        } catch (e) {
          ui.fail(p, e);
          if (['auth', 'forbidden', 'not-found', 'setup', 'quota'].includes(e.code)) return;
        }
      }
    },
  },
  download: {
    async save(c, ym, photos, ui) {
      const entries = photos.map((it) => {
        const dir = [`${safeCode(c.code)}_${safeSeg(c.name)}`, ...destSegs(c, it.p, ym)].join('/');
        return itemFiles(it, `${dir}/${itemName(c, ym, it)}`).map(([name, blob]) => ({ name, blob, date: it.p.takenAt }));
      }).flat();
      const zip = await makeZip(entries);
      const url = URL.createObjectURL(zip);
      const a = el('a', { href: url, download: `${safeCode(c.code)}_${ym}_receipts.zip` });
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      await ui.action('ZIPファイルをダウンロードしました。端末の「ダウンロード」に保存されたのを確かめてから、端末内の一時データを消してください。', 'ダウンロードを確認したので消す');
      for (const it of photos) { await deleteItem(it); ui.done(it.p); }
    },
  },
};

// ================================================================ 送信履歴（この端末から提出先へ送ったもの）と取り消し
const CANCEL_MS = 24 * 3600e3;
let historyUrls = [];
async function renderHistory() {
  historyUrls.forEach((u) => URL.revokeObjectURL(u)); historyUrls = [];
  const list = await listSent();
  $('#history-empty').classList.toggle('hidden', list.length > 0);
  let lastDay = '';
  const items = [];
  for (const r of list) {
    const day = new Date(r.sentAt).toLocaleDateString('ja-JP', { month: 'long', day: 'numeric', weekday: 'short' });
    if (day !== lastDay) { items.push(el('li', { className: 'h-day', textContent: day })); lastDay = day; }
    const url = r.thumb ? URL.createObjectURL(r.thumb) : ''; if (url) historyUrls.push(url);
    const canCancel = r.status === 'sent' && Date.now() - r.sentAt < CANCEL_MS && isRelayMode();
    const time = new Date(r.sentAt).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
    const btn = canCancel ? el('button', { className: 'btn small', textContent: '取り消す' }) : null;
    btn?.addEventListener('click', () => cancelSent(r));
    items.push(el('li', { className: `h-item ${r.status}` },
      url ? el('img', { src: url, alt: '' }) : el('div', { className: 'h-noimg' }),
      el('div', { className: 'h-main' },
        el('div', { className: 'h-title', textContent: `${r.code}　${r.clientName}` }),
        el('div', { className: 'h-sub', textContent: `${r.place}　${time}` }),
        el('div', { className: 'h-status', textContent: r.status === 'canceled' ? '取り消し済み（「取り消し」フォルダへ移しました）' : '✓ 保存済み' })),
      ...(btn ? [btn] : [])));
  }
  $('#history-list').replaceChildren(...items);
}
function cancelSent(r) {
  if (!confirm(`この画像の保存を取り消します。\n${r.code} ${r.clientName}　${r.place}\n\n画像は消さずに、事業者フォルダの「取り消し」フォルダへ移します（誰がいつ取り消したかも記録されます）。`)) return;
  const tp = relayToken();
  tp.then((token) => relayCallRetry('cancel', { ws: r.ws, ids: [r.fileId, r.origId].filter(Boolean) }, token))
    .then(async () => { r.status = 'canceled'; await putSent(r); toast('取り消しました', 2000); renderHistory(); })
    .catch((e) => toast(e.message, 6000));
}

// ================================================================ 5. 保存の実行
let saving = false;
async function startSave() {
  if (saving) return;
  const c = selClient();
  if (!c) return;
  // ログイン・許可の画面はタップ直後に開く必要があるので、最初に呼ぶ
  let prepPromise = null;
  if (c.dest.type === 'gdrive') prepPromise = getToken(...tokenKeyFor(c.id, c.dest.account));
  if (c.dest.type === 'relay') prepPromise = relayToken();
  if (c.dest.type === 'local') prepPromise = localSupported() ? ensureLocalPermission(c.id) : Promise.reject(new Error('この端末では「PCのフォルダ」に保存できません。PCのChrome・Edgeで開くか、保存先を変えてください'));
  saving = true;
  show('progress');
  applyClientColor($('#prog-bar-head'), c);
  $('#prog-client').textContent = `${c.code}　${c.name}`;
  $('#prog-dest').textContent = `${ymText(ym)}　→ ${destText(c)}`;
  $('#prog-errors').replaceChildren();
  $('#prog-text').textContent = '準備中…';
  $('#prog-bar').style.width = '0';
  $('#btn-retry').classList.add('hidden');
  $('#btn-prog-history').classList.add('hidden');
  $('#prog-action').classList.add('hidden');
  $('#btn-prog-home').disabled = true;
  let ok = 0; let ng = 0; let total = 0;
  const update = () => { $('#prog-bar').style.width = total ? `${Math.round(((ok + ng) / total) * 100)}%` : '0'; $('#prog-text').textContent = `${ok + ng} / ${total} 件（成功 ${ok}・失敗 ${ng}）`; };
  const addError = (msg) => $('#prog-errors').append(el('li', { textContent: msg }));
  const ui = {
    done: () => { ok += 1; update(); },
    fail: (p, e) => { ng += 1; update(); addError(`${pathLabel(c, p.nodeId)} ${stamp(p.takenAt)}：${e.message}`); },
    note: (msg) => { $('#prog-text').textContent = msg; },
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
    if (!photos.length) { $('#prog-text').textContent = '保存する画像がありません'; return; }
    $('#prog-text').textContent = photos.some((p) => p.docId) ? '書類のページをPDFにまとめています…' : '準備中…';
    const items = await bundleItems(photos);
    total = items.length; update();
    await adapters[c.dest.type].save(c, ym, items, ui, prep);
  } catch (e) {
    addError(e.message);
  } finally {
    saving = false;
    $('#btn-prog-home').disabled = false;
    const left = (await listPhotos(c.id, ym)).length;
    $('#btn-retry').classList.toggle('hidden', left === 0);
    if (left === 0 && total > 0) $('#prog-text').textContent = `${total}件すべて保存しました`;
    else if (left > 0) $('#prog-text').textContent += `　未保存 ${left} 枚は端末に残っています`;
    $('#btn-prog-history').classList.toggle('hidden', c.dest.type !== 'relay');
  }
}

// ================================================================ 設定
function renderSettings() {
  $('#btn-add-client').classList.toggle('hidden', isRelayMode() && !settings.account?.staff);
  $('#add-client-note').classList.toggle('hidden', !(isRelayMode() && !settings.account?.staff));
  const nc = settings.clients.length;
  $('#settings-client-empty').classList.toggle('hidden', nc > 0);
  $('#btn-edit-client').classList.toggle('hidden', nc === 0);
  $('#btn-edit-client').textContent = `事業者を選択して編集（${nc}社）`;
  $('#sel-maxedge').value = String(settings.maxEdge);
  $('#sel-quality').value = String(settings.quality);
  $('#io-section').classList.toggle('hidden', isRelayMode());
  $('#chk-crop').checked = settings.autoCrop;
  $('#chk-original').checked = settings.keepOriginal;
  $('#chk-multi').checked = settings.multiCrop !== false;
  $('#chk-rotate').checked = settings.autoRotate !== false;
  $('#chk-rotate').disabled = !settings.autoCrop;
  $('#chk-multi').disabled = !settings.autoCrop;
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
    const replace = settings.clients.length === 0 || confirm(`${incoming.length}件の事業者を読み込みます。\n同じ事業者コードは上書きし、それ以外は追加します。よろしいですか？`);
    if (!replace) return;
    incoming.forEach((c) => {
      const i = settings.clients.findIndex((x) => x.code === c.code);
      if (i >= 0) { c.id = settings.clients[i].id; settings.clients[i] = c; } else settings.clients.push(c);
    });
    saveSettings(); renderSettings();
    toast(`${incoming.length}件の事業者を読み込みました。「PCのフォルダ」の事業者は、この端末でフォルダを選び直してください`, 5000);
  } catch (e) { toast(`読み込めませんでした：${e.message}`, 5000); }
}

// ---------------------------------------------------------------- 事業者の編集
let editing = null;      // 編集中の事業者（コピー）
let editingHandle;       // 新しく選んだPCのフォルダ（undefined = 変更なし）
function openClient(id) {
  const src = clientById(id);
  editing = src ? JSON.parse(JSON.stringify(src)) : normalizeClient({ dest: { type: isRelayMode() ? 'relay' : 'gdrive' } }, settings.clients.length);
  editing.isNew = !src;
  editingHandle = undefined;
  $('#client-title').textContent = editing.isNew ? '事業者を追加' : '事業者を編集';
  $('#inp-code').value = src ? editing.code : '';
  $('#inp-name').value = editing.name;
  $('#inp-account').value = editing.dest.account || '';
  document.querySelectorAll('input[name=dest]').forEach((r) => { r.checked = r.value === editing.dest.type; });
  const relay = isRelayMode();
  $('#dest-section').classList.toggle('hidden', relay);
  $('#relay-box').classList.toggle('hidden', !relay);
  $('#relay-url-field').classList.toggle('hidden', !editing.isNew);
  $('#inp-folder-url').value = '';
  $('#relay-folder').classList.toggle('hidden', editing.isNew);
  $('#relay-folder').textContent = `保存先：共有フォルダ「${editing.dest.folderName || ''}」の中の「レシートスキャナー」フォルダ`;
  $('#btn-client-delete').textContent = relay ? '登録を解除' : '削除';
  $('#btn-client-delete').classList.toggle('hidden', editing.isNew || (relay && !settings.account?.staff));
  $('#btn-client-save').textContent = relay && editing.isNew ? '登録' : '保存';
  // 事業者コード・名前を変えられるのは事務所スタッフだけ（色・分類は事業者の人も変えられる）
  const lockName = relay && !editing.isNew && !settings.account?.staff;
  $('#inp-code').disabled = lockName; $('#inp-name').disabled = lockName;
  $('#name-lock-note').classList.toggle('hidden', !lockName);
  const others = settings.clients.filter((c) => c.id !== editing.id && c.tree.length);
  $('#sel-copy-tree').replaceChildren(el('option', { value: '', textContent: others.length ? '選んでください' : '（コピーできる事業者がありません）' }),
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
    const kb = el('button', { type: 'button', className: `kind-chip k-${kindOf(n.kind)}`, textContent: KINDS[kindOf(n.kind)].label, title: '書類の種類（押すと切り替わります）', ariaLabel: `書類の種類：${KINDS[kindOf(n.kind)].label}（押すと切り替わります）` });
    kb.addEventListener('click', () => { const k = KIND_ORDER[(KIND_ORDER.indexOf(kindOf(n.kind)) + 1) % KIND_ORDER.length]; if (k === 'receipt') delete n.kind; else n.kind = k; renderTree(); });
    const row = el('div', { className: 'row' }, el('span', { className: 'name', textContent: n.name }), kb);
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
  // 中に作る分類は、親の種類を引き継ぐ（例：「通帳」の中の「みずほ銀行」も通帳）
  names.forEach((name) => target.push({ id: uid(), name, ...(parent?.kind ? { kind: parent.kind } : {}), children: [] }));
  renderTree();
}
async function removeNode(nodes, i) {
  const n = nodes[i];
  const ids = new Set(subtreeIds(n));
  const pending = (await allPhotosMeta()).filter((p) => p.clientId === editing.id && ids.has(p.nodeId)).length;
  const msg = `「${n.name}」${n.children?.length ? 'とその中の分類' : ''}を削除しますか？${pending ? `\nこの分類の未保存の画像 ${pending} 枚は「お試しスキャン」に保存されます。` : ''}`;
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
// 事業者コードを変えるときの確認（保存済みの画像の名前は古いコードのまま。付け直しは仕訳の段階で行う）
function confirmCodeChange(code) {
  const old = editing && !editing.isNew ? clientById(editing.id)?.code : '';
  if (!old || old === code) return true;
  return confirm(`事業者コードを ${old} から ${code} に変えます。\n\n・これから保存する画像は ${code}_年月_R番号.jpg のような名前になります\n・保存済みの画像は ${old} のままの名前で残ります（消えたり移動したりはしません）\n・通し番号は今までの続きから数えます\n・アプリ用のフォルダの名前も mgnt_tbox_${code}_… に変わります\n\nよろしいですか？`);
}
async function saveClient() {
  const code = $('#inp-code').value.trim().toUpperCase();
  const name = $('#inp-name').value.trim();
  if (!/^[A-Z0-9-]{1,10}$/.test(code)) { toast('事業者コードは英数字・ハイフンで10文字までにしてください'); return; }
  if (!name) { toast('事業者名を入れてください'); return; }
  if (settings.clients.some((c) => c.code === code && c.id !== editing.id)) { toast('同じ事業者コードがすでにあります'); return; }
  if (isRelayMode()) { saveRelayClient(code, name); return; }
  if (!confirmCodeChange(code)) return;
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
// 提出先モード：事業者フォルダの登録・設定の保存は提出先に頼む（共有している全員に反映される）
function saveRelayClient(code, name) {
  const url = $('#inp-folder-url').value.trim();
  if (editing.isNew && !url) { toast('事業者フォルダのURLを貼り付けてください'); return; }
  const tp = relayToken(); // ログイン画面が出る場合があるので先に呼ぶ
  if (!confirmCodeChange(code)) { tp.catch(() => {}); return; }
  const payload = { code, name, color: editing.color, tree: editing.tree };
  const btn = $('#btn-client-save'); btn.disabled = true;
  const isNew = editing.isNew; const id = editing.id; const base = editing.updatedAt || 0;
  tp.then(async (token) => {
    if (isNew) {
      // 登録の前に、選んだフォルダの中に何を作るかを確かめてもらう
      const info = await relayCall('inspect', { folder: url, settings: payload }, token);
      const owner = info.owner ? `（持ち主：${info.owner}）` : '';
      const lines = info.mode === 'new'
        ? [`「${info.folderName}」${owner}の中に、レシートスキャナー用のフォルダ「${info.boxName}」を作って登録します。`]
        : info.mode === 'existing'
          ? [`「${info.folderName}」${owner}の中にある「${info.boxName}」を使って登録します（前の設定を引き継ぎます）。`]
          : [`「${info.folderName}」${owner}をそのまま使って登録します。`];
      if (info.linkShared) lines.unshift('⚠ このフォルダは「リンクを知っている全員」が見られる共有になっています。レシート画像が第三者に見られるおそれがあります。Googleドライブで一般的なアクセスを「制限付き」に変えることをおすすめします。', '');
      if (!confirm(lines.concat('', 'よろしいですか？').join('\n'))) return;
      const r = await relayCall('register', { folder: url, settings: payload }, token);
      await refreshWorkspaces(token);
      const w = r.workspace.settings;
      if (r.workspace.existed) alert(`このフォルダにはすでに設定があったので、その設定（${w.code} ${w.name}）を引き継ぎました。`);
      else toast(`${code} ${name} を登録しました`);
    } else {
      try {
        const r = await relayCall('saveSettings', { ws: id, settings: payload, baseUpdatedAt: base }, token);
        const notes = r.settings?.folderNotes || [];
        if (notes.length) alert(`${code} ${name} を保存しました。\n\n${notes.join('\n')}`);
        else toast(`${code} ${name} を保存しました（共有している全員に反映されます。分類の名前を変えたときは、ドライブのフォルダ名も付け直しています）`, 4500);
      } catch (e) {
        if (e.code !== 'conflict') throw e;
        alert(`${e.message}\n（いま入力した内容は保存されていません。最新の設定を確認してから、もう一度変更してください）`);
      }
      await refreshWorkspaces(token);
    }
    editing = null; show('settings');
  }).catch((e) => { if (e.message.length > 60) alert(e.message); else toast(e.message, 6000); }).finally(() => { btn.disabled = false; });
}
async function deleteClient() {
  if (isRelayMode()) {
    if (!confirm(`「${editing.code} ${editing.name}」の登録を解除します。\n事務所の全員の一覧から消えます。事業者フォルダと保存済みの画像はそのまま残ります。`)) return;
    const tp = relayToken(); const id = editing.id;
    tp.then(async (token) => { await relayCall('unregister', { ws: id }, token); await deletePhotosOfClient(id); await refreshWorkspaces(token); editing = null; show('settings'); toast('登録を解除しました'); })
      .catch((e) => toast(e.message, 6000));
    return;
  }
  const n = (await allPhotosMeta()).filter((p) => p.clientId === editing.id).length;
  const msg = n > 0 ? `この事業者には未保存の画像が ${n} 枚あります。画像も消えます。削除しますか？` : 'この事業者を削除しますか？（保存済みのファイルは消えません）';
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
  $('#inp-ym').addEventListener('change', (e) => { setYm(e.target.value); renderHome(); });
  $('#dest-ym').addEventListener('change', (e) => { setYm(e.target.value); renderDest(); });
  setYm(ym);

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
  $('#btn-history').addEventListener('click', () => show('history'));
  $('#btn-history-back').addEventListener('click', () => show('home'));
  $('#btn-pick-client').addEventListener('click', () => openPick('shoot'));
  $$('#kind-switch button').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); setCamKind(b.dataset.kind); }));
  $('#btn-doc-next').addEventListener('click', (e) => { e.stopPropagation(); if (curDoc) toast(`${curDoc.pages}ページの${KINDS[camKind].label}を1つにまとめました。次の書類を撮れます`, 2500); endDoc(); });
  $('#btn-import').addEventListener('click', (e) => { e.stopPropagation(); $('#inp-import').click(); });
  $('#btn-hq-shoot').addEventListener('click', (e) => { e.stopPropagation(); $('#inp-photo').click(); });
  $('#inp-photo').addEventListener('change', async (e) => { const f = e.target.files?.[0]; e.target.value = ''; await captureHq(f); });
  $$('#mode-switch button').forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation();
    const quiet = b.dataset.mode === 'quiet';
    if (quiet === Boolean(settings.docLive)) return;
    settings.docLive = quiet; saveSettings(); applyCamMode();
    toast(quiet ? '無音で撮ります（この画面のまま、ボタンかタップで1枚ずつ）' : '高画質で撮ります（スマホのカメラが開き、シャッター音が鳴ります）', 3000);
  }));
  $('#btn-import-big').addEventListener('click', (e) => { e.stopPropagation(); $('#inp-import').click(); });
  // パソコンでは、撮影画面にファイルをドラッグして取り込める
  let dragDepth = 0;
  const cam = $('#screen-camera');
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  cam.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth += 1; $('#drop-zone').classList.remove('hidden'); });
  cam.addEventListener('dragover', (e) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  cam.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('#drop-zone').classList.add('hidden'); });
  cam.addEventListener('drop', async (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth = 0; $('#drop-zone').classList.add('hidden'); await importFiles([...e.dataTransfer.files]); });
  // 撮影画面の外に落としたファイルを、ブラウザが開いてしまわないようにする
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('drop', (e) => { if (hasFiles(e)) e.preventDefault(); });
  $('#inp-import').addEventListener('change', async (e) => { const fs = [...e.target.files]; e.target.value = ''; await importFiles(fs); });
  $('#btn-pick-back').addEventListener('click', () => show(pickMode === 'edit' ? 'settings' : 'home'));
  $('#btn-edit-client').addEventListener('click', () => openPick('edit'));
  $('#inp-pick-q').addEventListener('input', renderPickList);
  $('#inp-pick-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); const m = matchClients(e.target.value); if (m.length === 1) (pickMode === 'edit' ? openClient : chooseClient)(m[0].id); else e.target.blur(); } });
  $('#btn-prog-history').addEventListener('click', () => show('history'));
  $('#btn-viewer-adjust').addEventListener('click', openAdjust);
  $('#btn-adj-cancel').addEventListener('click', closeAdjust);
  $('#btn-adj-ok').addEventListener('click', applyAdjust);
  $('#btn-adj-auto').addEventListener('click', () => { if (adj.auto) { adj.quad = adj.auto.map((q) => q.slice()); drawAdjust(); } });
  $('#btn-adj-all').addEventListener('click', () => { const W = adj.img.width; const H = adj.img.height; adj.quad = [[0, 0], [W, 0], [W, H], [0, H]]; drawAdjust(); });
  const ac = $('#adjust-canvas');
  ac.addEventListener('pointerdown', adjDown); ac.addEventListener('pointermove', adjMove);
  ac.addEventListener('pointerup', adjUp); ac.addEventListener('pointercancel', adjUp);
  window.addEventListener('resize', () => { if (adj.img) drawAdjust(); });
  $('#btn-viewer-delete').addEventListener('click', async () => { if (!viewerPhoto) return; await deletePhoto(viewerPhoto.id); closeViewer(); renderReview(); });
  $('#btn-viewer-retake').addEventListener('click', async () => {
    if (!viewerPhoto) return;
    sel.nodeId = viewerPhoto.nodeId; // 撮り直しは同じ分類で
    await deletePhoto(viewerPhoto.id); closeViewer(); show('camera');
  });
  $('#sel-move').addEventListener('change', (e) => movePhoto(e.target.value));
  $('#sel-move-ym').addEventListener('change', (e) => movePhotoYm(e.target.value));

  $('#btn-retry').addEventListener('click', startSave);
  $('#btn-prog-home').addEventListener('click', () => show('home'));

  $('#btn-settings-back').addEventListener('click', () => show('home'));
  $('#btn-add-client').addEventListener('click', () => openClient(null));
  $('#sel-maxedge').addEventListener('change', (e) => { settings.maxEdge = Number(e.target.value); saveSettings(); });
  $('#sel-quality').addEventListener('change', (e) => { settings.quality = Number(e.target.value); saveSettings(); });
  $('#btn-login').addEventListener('click', loginFlow);
  $('#btn-set-relay').addEventListener('click', setRelayFromInput);
  $('#btn-change-relay').addEventListener('click', () => { relayEditing = true; renderLogin(); });
  $('#btn-invite').addEventListener('click', copyInvite);
  $('#btn-office-setup').addEventListener('click', openOfficeSetup);
  $('#btn-save-office').addEventListener('click', saveOffice);
  $('#btn-office-back').addEventListener('click', () => show('settings'));
  $('#btn-switch-office').addEventListener('click', switchOffice);
  $('#btn-login-settings').addEventListener('click', loginFlow);
  $('#btn-local').addEventListener('click', () => { settings.mode = 'local'; persist(); show('home'); });
  $('#btn-sync-now').addEventListener('click', refreshFlow);
  $('#btn-logout').addEventListener('click', logout);
  $('#chk-crop').addEventListener('change', (e) => { settings.autoCrop = e.target.checked; saveSettings(); renderSettings(); });
  $('#chk-multi').addEventListener('change', (e) => { settings.multiCrop = e.target.checked; saveSettings(); });
  $('#chk-original').addEventListener('change', (e) => { settings.keepOriginal = e.target.checked; saveSettings(); });
  $('#btn-viewer-rotate').addEventListener('click', () => rotateViewerPhoto(90));
  $('#btn-viewer-rotate-l').addEventListener('click', () => rotateViewerPhoto(270));
  $('#chk-rotate').addEventListener('change', (e) => { settings.autoRotate = e.target.checked; saveSettings(); });
  $('#btn-export').addEventListener('click', exportSettings);
  $('#btn-import').addEventListener('click', () => $('#inp-import').click());
  $('#inp-import').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) importSettings(f); });

  $('#btn-client-back').addEventListener('click', () => { editing = null; show('settings'); });
  document.querySelectorAll('input[name=dest]').forEach((r) => r.addEventListener('change', () => { editing.dest.type = r.value; renderDestBox(); }));
  $('#btn-pick-folder').addEventListener('click', async () => {
    try {
      const f = await pickFolder(...tokenKeyFor(editing.id, $('#inp-account').value.trim()));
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
// 招待リンクで開かれたら提出先を設定し、まだ使い方を選んでいなければログインの画面から始める
// 以前の版で設定した提出先は、設置したアカウントをまだ覚えていないので確かめておく
if (relayOn() && !settings.relayOwner) relayInfo(relayUrl()).then((i) => { if (i.owner) { settings.relayOwner = i.owner; persist(); } }).catch(() => {});
applyInviteFromUrl().finally(() => {
  show(CFG.googleClientId && !['local', 'relay'].includes(settings.mode) ? 'login' : 'home');
});
if (googleConfigured()) loadScript('https://accounts.google.com/gsi/client').catch(() => {});
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
dbReady.catch(() => toast('端末内の保存領域を開けませんでした（プライベートブラウズでは使えない場合があります）', 6000));
