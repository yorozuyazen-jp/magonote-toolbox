/**
 * 孫の手ツールボックス 提出先（レシートスキャナー用）  v2
 *
 * 導入する事務所（会社）のGoogleアカウントで「ウェブアプリ」として公開して使います。
 * アプリ（スマホ）はGoogleドライブに直接さわらず、この提出先に画像を渡します。
 * 提出先は、ログインした人が誰かをGoogleに確かめ、使ってよい人なら事務所の権限で保存します。
 *
 * ▼ このファイルは書き換えずに、そのまま貼り付けて使います。
 *   公開したら、アプリで提出先のURLを貼ってログインし、
 *   初期設定の画面で事務所名とスタッフを入れます（設置した人は自動でスタッフになります）。
 *   アプリのクライアントIDは、公開しているアプリの config.js から自動で読み取ります。
 */
// アプリの設定ファイル（ここから googleClientId を読み取る）
const APP_CONFIG_URL = 'https://yorozuyazen-jp.github.io/magonote-toolbox/receipt-scanner/config.js';
const CONFIG = {
  // （任意）クライアントIDを直接決めたいときだけ入れる。ふだんは空のまま（上の config.js から読み取る）
  CLIENT_ID: '',
  // （任意）初期設定画面を使わずに決めたいときだけ入れる。ふだんは空のまま
  OFFICE_NAME: '',
  STAFF: [],
};

// ---- ここから下は書き換えない ----
const TOOL_FOLDER = 'レシートスキャナー';
const SETTINGS_FILE = '設定.json';
// レシートスキャナーフォルダの中の決まった構成
const SETTINGS_DIR = '設定ファイル（削除NG）'; // 設定.json・番号.json・説明書
const TRIAL_DIR = 'お試しスキャン';           // 分類を選ばずに撮ったもの（分類が未定のものの一時置き場）
const DATA_DIR = 'スキャンデータ';            // 分類 › 年月 の順に保存
const NO_MONTH = '月指定なし';                // 対象月を選ばずに撮ったもの（あとで月ごとに分ける）
const README_FILE = 'はじめにお読みください.txt';
const README_TEXT = [
  'このフォルダは、レシートスキャナー（孫の手ツールボックス）が使っています。',
  '',
  '■ フォルダの役割',
  '・設定ファイル（削除NG）：事業者コード・名前・分類（設定.json）と、ファイル名の通し番号（番号.json）が入っています。消したり名前を変えたりしないでください。',
  '・お試しスキャン：分類を選ばずに撮った画像が入ります。分類が決まっていないものの一時置き場としても使えます。',
  '・スキャンデータ：アプリで作った分類ごとに、「分類 › 年月」の順で画像が入ります。対象月を選ばずに撮ったものは「月指定なし」に入ります。',
  '・取り消し：アプリで取り消した画像が入ります（取り消したときだけできます）。',
  '',
  '■ ファイル名',
  '「事業者コード_対象月_種類の英字＋通し番号」（例：T001_202612_R0115.jpg）。英字は R＝レシート、B＝通帳、C＝カード明細、D＝書類です。何ページかの書類は1つのPDF、取り込んだファイルは元の形式のまま保存します。対象月は撮るときに選んだ「何月分か」で、通し番号は事業者ごと・対象月ごと・種類ごとに数えます。月指定なしは T001_202600_R0001.jpg のように、撮影した年＋00 になります。',
  '撮影者と撮影日時は、画像の「説明」欄に記録しています。',
  '',
  '■ お願い',
  '・分類のフォルダは、アプリの設定から作ってください（ドライブで作ったフォルダは、アプリの分類には出てきません）。アプリで分類の名前を変えると、ここのフォルダ名も自動で変わります。',
  '・画像の整理（移動・削除）は自由にしてかまいませんが、「設定ファイル（削除NG）」の中身は触らないでください。',
].join('\n');
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
// 書類の種類 → ファイル名の英字（R=レシート、B=通帳、C=カード明細、D=書類）
const KIND_LETTERS = ['R', 'B', 'C', 'D'];
// 保存できる形式（取り込んだファイルも、元の形式のまま保存する）
const FILE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'application/pdf': 'pdf', 'text/csv': 'csv' };
// 1人が1日に送れる枚数（知らない人に容量を使われないための上限。日本時間で日付が変わると戻る）
const DAILY_LIMIT = 500;        // 1人1日に送れる件数（お客様など）
const STAFF_DAILY_LIMIT = 3000; // 事務所スタッフの上限（月初のまとめ撮りなど）
const DAILY_BYTES = 500 * 1024 * 1024;        // 1人1日に送れる大きさ（お客様など）：500MB
const STAFF_DAILY_BYTES = 3 * 1024 * 1024 * 1024; // 事務所スタッフ：3GB
// 以前の方式の事業者フォルダの名前（「孫の手ツールボックス（A社）」）。これは今もそのまま使える
const WORKSPACE_NAME = /^孫の手ツールボックス\s*[（(].+[）)]\s*$/;
// 今の方式：共有フォルダ（名前は自由）の中に、提出先が「mgnt_tbox_事業者コード_事業者名」フォルダを作り、印を付ける。
// 提出先が書き込むのは、この印の付いたフォルダ（または以前の方式のフォルダ）の中だけ
const BOX_PREFIX = 'mgnt_tbox_';
const BOX_MARK = { key: 'mgnt_tbox', value: 'box' };
const CANCEL_FOLDER = '取り消し';
const CANCEL_HOURS = 24;
// 誰でも取れるメールのドメイン。スタッフを「@ドメイン」で指定するときに使えない（世界中の利用者がスタッフになってしまう）
const FREE_MAIL = ['gmail.com', 'googlemail.com', 'yahoo.co.jp', 'yahoo.com', 'ymail.com', 'outlook.com', 'outlook.jp', 'hotmail.com', 'hotmail.co.jp',
  'live.com', 'live.jp', 'msn.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com', 'docomo.ne.jp', 'ezweb.ne.jp',
  'au.com', 'softbank.ne.jp', 'i.softbank.jp', 'ymobile.ne.jp', 'nifty.com', 'biglobe.ne.jp', 'ocn.ne.jp', 'so-net.ne.jp', 'zoho.com', 'gmx.com', 'mail.com'];
const isFreeDomain_ = (s) => s.charAt(0) === '@' && FREE_MAIL.indexOf(s.slice(1)) >= 0;

function doGet() {
  checkOwner_();
  const o = office_();
  // 設置したアカウントも返す（アプリの確認画面に出し、偽の提出先と見分けられるようにする）
  return out_({ ok: true, app: 'magonote-relay', tool: 'receipt-scanner', version: 13, office: o.name, configured: Boolean(o.name), owner: ownerEmail_(), issues: setupIssues_() });
}

function doPost(e) {
  try {
    checkOwner_();
    const req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const user = verifyUser_(req.token);
    const handler = ACTIONS[req.action];
    if (!handler) fail_('知らない操作です: ' + req.action, 'bad-request');
    return out_(Object.assign({ ok: true }, handler(req, user)));
  } catch (err) {
    return out_({ ok: false, error: String((err && err.message) || err), code: (err && err.code) || 'error', data: (err && err.data) || null });
  }
}

const ACTIONS = {
  whoami: (req, user) => {
    const o = office_();
    const isOwner = user.email === ownerEmail_();
    return { email: user.email, staff: user.staff, owner: isOwner, office: o.name, configured: Boolean(o.name), officeStaff: isOwner ? o.staff : undefined, issues: setupIssues_() };
  },
  setupOffice: (req, user) => ({ office: setupOffice_(req, user) }),
  list: (req, user) => ({ workspaces: listWorkspaces_(user) }),
  register: (req, user) => ({ workspace: register_(req, user) }),
  unregister: (req, user) => unregister_(req, user),
  getSettings: (req, user) => { const ws = openWorkspace_(req.ws, user); return { settings: readSettings_(ws.tool) }; },
  saveSettings: (req, user) => ({ settings: saveSettings_(req, user) }),
  upload: (req, user) => upload_(req, user),
  inspect: (req, user) => inspect_(req, user),
  cancel: (req, user) => cancel_(req, user),
};

// ================================================================ 共通
function out_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
function fail_(message, code, data) {
  const e = new Error(message); e.code = code; e.data = data || null; throw e;
}
function hash_(s) {
  return Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s));
}
function cache_() { return CacheService.getScriptCache(); }
function lock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try { return fn(); } finally { lock.releaseLock(); }
}

// ================================================================ 本人確認
// アプリがGoogleから受け取ったログイン情報（アクセストークン）をGoogleに照会し、
// このアプリ用に発行されたものか・メールアドレスが確認済みかを確かめる。
function verifyUser_(token) {
  const cid = clientId_();
  if (!cid) fail_('アプリのクライアントIDを読み取れませんでした（' + APP_CONFIG_URL + '）', 'setup');
  if (!token || typeof token !== 'string') fail_('ログインが必要です', 'auth');
  const h = hash_(token);
  const key = 'tok:' + h;
  const hit = cache_().get(key);
  let email = hit;
  if (!email) {
    // 不正なログイン情報を何度も送られても、Googleへの照会（1日の上限あり）を使い切らないようにする
    if (cache_().get('bad:' + h)) fail_('ログインの有効期限が切れました。もう一度ログインしてください', 'auth');
    const bad = (msg) => { cache_().put('bad:' + h, '1', 600); fail_(msg, 'auth'); };
    const res = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?access_token=' + encodeURIComponent(token), { muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) bad('ログインの有効期限が切れました。もう一度ログインしてください');
    const info = JSON.parse(res.getContentText());
    if (info.aud !== cid && info.azp !== cid) bad('このアプリ用のログインではありません');
    if (!info.email || String(info.email_verified) !== 'true') bad('メールアドレスを確認できませんでした');
    email = String(info.email).toLowerCase();
    cache_().put(key, email, Math.max(30, Math.min(600, Number(info.expires_in) || 300)));
  }
  return { email: email, staff: isStaff_(email) };
}
// 提出先を設置したアカウント（このスクリプトを公開した人）のメールアドレス。
// Session で取れない環境があるので、取れなければ「マイドライブの持ち主」から調べる
function ownerEmail_() {
  let e = '';
  try { e = String(Session.getEffectiveUser().getEmail() || ''); } catch (err) { e = ''; }
  if (!e) {
    const hit = cache_().get('owner-email');
    if (hit) return hit;
    try { e = String(DriveApp.getRootFolder().getOwner().getEmail() || ''); } catch (err) { e = ''; }
    if (e) cache_().put('owner-email', e.toLowerCase(), 21600);
  }
  return e.toLowerCase();
}
// アプリのクライアントID：CONFIG にあればそれを、なければ公開中のアプリの config.js から読み取る（6時間覚えておく）
function clientId_() {
  if (CONFIG.CLIENT_ID) return CONFIG.CLIENT_ID;
  const hit = cache_().get('client-id');
  if (hit) return hit;
  try {
    const res = UrlFetchApp.fetch(APP_CONFIG_URL, { muteHttpExceptions: true });
    const m = res.getResponseCode() === 200 && res.getContentText().match(/googleClientId["']?\s*:\s*["']([\w.-]+\.apps\.googleusercontent\.com)["']/);
    if (m) { cache_().put('client-id', m[1], 21600); return m[1]; }
  } catch (e) { /* 読めなければ空 */ }
  return '';
}
// 設置のしかたに問題がないか（アプリに知らせて、分かりやすく表示してもらう）
function setupIssues_() {
  const out = [];
  if (!clientId_()) out.push('client-id');
  if (typeof Drive === 'undefined' || !Drive.Permissions) out.push('drive-service');
  if (!ownerEmail_()) out.push('owner');
  return out;
}
function isStaff_(email) {
  if (email && email === ownerEmail_()) return true;
  return (CONFIG.STAFF || []).concat(office_().staff).some(function (s) {
    s = String(s).trim().toLowerCase();
    if (!s || isFreeDomain_(s)) return false;
    return s.charAt(0) === '@' ? email.slice(-s.length) === s : email === s;
  });
}

// ================================================================ 事務所の設定（事務所名・スタッフ）
// アプリの初期設定画面から、設置した人（このスクリプトを公開したアカウント）だけが変えられる
function office_() {
  let o = {};
  try { o = JSON.parse(PropertiesService.getScriptProperties().getProperty('office') || '{}'); } catch (e) { o = {}; }
  return { name: String(o.name || CONFIG.OFFICE_NAME || ''), staff: Array.isArray(o.staff) ? o.staff : [] };
}
function cleanStaff_(list) {
  const out = [];
  (Array.isArray(list) ? list : String(list || '').split(/[\s,、，;]+/)).forEach(function (s) {
    s = String(s || '').trim().toLowerCase();
    if (!s) return;
    if (!/^([\w.+-]+)?@[\w-]+(\.[\w-]+)+$/.test(s)) fail_('スタッフのメールアドレスの形が正しくありません: ' + s, 'bad-request');
    if (isFreeDomain_(s)) fail_(s + ' のようにフリーメールのドメインごとは指定できません（世界中の利用者がスタッフになってしまいます）。1人ずつメールアドレスで入れてください', 'bad-request');
    if (out.indexOf(s) < 0) out.push(s);
  });
  return out.slice(0, 200);
}
function setupOffice_(req, user) {
  if (user.email !== ownerEmail_()) fail_('事務所の設定は、提出先を設置した人（' + ownerEmail_() + '）だけが変えられます', 'forbidden');
  const name = cleanName_(req.name, 40);
  if (!name) fail_('事務所名を入れてください', 'bad-request');
  const o = { name: name, staff: cleanStaff_(req.staff) };
  PropertiesService.getScriptProperties().setProperty('office', JSON.stringify(o));
  return o;
}
// コピーしたスクリプトに、コピー元の事務所の設定や登録簿が残っていても使わない（持ち主が変わったら消す）
function checkOwner_() {
  const me = ownerEmail_();
  if (!me) return;
  const p = PropertiesService.getScriptProperties();
  const was = p.getProperty('owner');
  if (was === me) return;
  if (was) p.deleteAllProperties();
  p.setProperty('owner', me);
}

// ================================================================ 利用できるか（事業者フォルダの共有メンバーか）
// 戻り値：'editor'（使える）/ 'viewer'（見るだけ）/ ''（使えない）
function roleOn_(folderId, user, depth) {
  if (user.staff) return 'editor';
  const key = 'role:' + folderId + ':' + user.email;
  const hit = cache_().get(key);
  if (hit !== null && hit !== undefined) return hit;
  let role = '';
  let pageToken = null;
  const domain = user.email.split('@')[1];
  do {
    const res = Drive.Permissions.list(folderId, { supportsAllDrives: true, pageSize: 100, pageToken: pageToken, fields: 'nextPageToken,permissions(type,role,emailAddress,domain)' });
    (res.permissions || []).forEach(function (p) {
      const match = (p.type === 'user' && String(p.emailAddress || '').toLowerCase() === user.email) || (p.type === 'domain' && p.domain === domain);
      if (!match) return;
      if (['owner', 'organizer', 'fileOrganizer', 'writer'].indexOf(p.role) >= 0) role = 'editor';
      else if (!role) role = 'viewer';
    });
    pageToken = res.nextPageToken;
  } while (pageToken);
  // 箱（mgnt_tbox_…）は提出先が作るので、持ち主は提出先。共有フォルダ側の持ち主・共有相手も使えるよう、1つ上も見る
  if (role !== 'editor' && !depth) {
    try {
      const it = DriveApp.getFolderById(folderId).getParents();
      while (it.hasNext()) { const r = roleOn_(it.next().getId(), user, 1); if (r === 'editor') { role = r; break; } if (r && !role) role = r; }
    } catch (e) { /* 上のフォルダが見えなければそのまま */ }
  }
  cache_().put(key, role, 300);
  return role;
}

// ================================================================ 事業者フォルダの登録簿（提出先の中に保存）
function registry_() {
  try { return JSON.parse(PropertiesService.getScriptProperties().getProperty('workspaces') || '[]'); } catch (e) { return []; }
}
function setRegistry_(ids) { PropertiesService.getScriptProperties().setProperty('workspaces', JSON.stringify(ids)); }

function folderIdFrom_(text) {
  text = String(text || '').trim();
  const m = text.match(/\/folders\/([\w-]{10,})/) || text.match(/[?&]id=([\w-]{10,})/) || text.match(/^([\w-]{10,})$/);
  if (!m) fail_('フォルダのURLを読み取れませんでした。Googleドライブでフォルダを右クリック →「リンクをコピー」したURLを貼り付けてください', 'bad-request');
  return m[1];
}
function getFolder_(id) {
  try {
    const f = DriveApp.getFolderById(id);
    if (f.isTrashed()) fail_('フォルダがゴミ箱に入っています', 'not-found');
    return f;
  } catch (e) {
    if (e.code) throw e;
    fail_('フォルダが見つかりません。事務所のアカウントに「編集者」で共有されているか確認してください', 'not-found');
  }
}
function toolFolder_(root, create) {
  const it = root.getFoldersByName(TOOL_FOLDER);
  const tool = it.hasNext() ? it.next() : (create ? root.createFolder(TOOL_FOLDER) : null);
  if (tool && create) ensureLayout_(tool);
  return tool;
}
function childFolder_(parent, name, create) {
  const it = parent.getFoldersByName(name);
  if (it.hasNext()) return it.next();
  return create ? parent.createFolder(name) : null;
}
function folderPath_(parent, segs) {
  let f = parent;
  segs.forEach(function (s) { f = childFolder_(f, s, true); });
  return f;
}
// 決まった構成にそろえる。以前の構成（レシートスキャナー直下に 設定.json と「2026-12/未処理/分類…」）は、消さずに新しい場所へ移す
function ensureLayout_(tool) {
  const props = PropertiesService.getScriptProperties();
  const key = 'layout:' + tool.getId();
  if (props.getProperty(key) === '2') return;
  const sdir = childFolder_(tool, SETTINGS_DIR, true);
  const trial = childFolder_(tool, TRIAL_DIR, true);
  const data = childFolder_(tool, DATA_DIR, true);
  [SETTINGS_FILE, SERIAL_FILE].forEach(function (n) { const it = tool.getFilesByName(n); while (it.hasNext()) it.next().moveTo(sdir); });
  const olds = []; const fs = tool.getFolders();
  while (fs.hasNext()) { const f = fs.next(); if (/^\d{4}-\d{2}$/.test(f.getName())) olds.push(f); }
  olds.forEach(function (m) { moveOld_(m, m.getName(), [], trial, data); });
  if (!sdir.getFilesByName(README_FILE).hasNext()) sdir.createFile(README_FILE, README_TEXT, 'text/plain');
  props.setProperty(key, '2');
}
function moveOld_(folder, ym, segs, trial, data) {
  const status = segs[0]; const cats = segs.slice(1);
  const done = status === '処理済' ? ['処理済'] : [];
  let dest = null; let moved = 0;
  const files = folder.getFiles();
  while (files.hasNext()) {
    const f = files.next();
    if (!dest) dest = cats.length ? folderPath_(data, cats.concat([ym], done)) : folderPath_(trial, done);
    f.moveTo(dest); moved += 1;
  }
  const subs = []; const it = folder.getFolders();
  while (it.hasNext()) subs.push(it.next());
  subs.forEach(function (d) { moveOld_(d, ym, segs.concat([d.getName()]), trial, data); });
  // 空になった古いフォルダはごみ箱へ（30日間は戻せる）
  if (!folder.getFiles().hasNext() && !folder.getFolders().hasNext()) folder.setTrashed(true);
}
function openWorkspace_(id, user, needEdit) {
  if (registry_().indexOf(id) < 0) fail_('登録されていない事業者です', 'not-found');
  const role = roleOn_(id, user);
  if (!role || (needEdit !== false && role !== 'editor')) fail_('この事業者フォルダを使う権限がありません（フォルダの共有相手ではありません）', 'forbidden');
  const root = getFolder_(id);
  if (!isBox_(root)) fail_('この事業者フォルダは使えません（提出先が作ったフォルダではありません）', 'forbidden');
  const tool = lock_(function () { return toolFolder_(root, true); });
  return { id: id, root: root, tool: tool, role: role };
}

function listWorkspaces_(user) {
  const out = [];
  registry_().forEach(function (id) {
    try {
      const role = roleOn_(id, user);
      if (role !== 'editor') return;
      const root = getFolder_(id);
      const tool = toolFolder_(root, false);
      out.push({ id: id, folderName: root.getName(), settings: tool ? readSettings_(tool) : defaultSettings_(root), linkShared: linkShared_(id) });
    } catch (e) { /* 共有が外れた・削除されたフォルダは一覧に出さない */ }
  });
  return out;
}

// ---- 事業者フォルダ（箱）の見分け方
function isBox_(folder) {
  const id = folder.getId();
  const hit = cache_().get('box:' + id);
  if (hit) return hit === '1';
  let ok = WORKSPACE_NAME.test(folder.getName());
  if (!ok) {
    try { const f = Drive.Files.get(id, { fields: 'properties', supportsAllDrives: true }); ok = Boolean(f.properties && f.properties[BOX_MARK.key] === BOX_MARK.value); } catch (e) { ok = false; }
  }
  cache_().put('box:' + id, ok ? '1' : '0', 21600);
  return ok;
}
// 共有フォルダの中にある、印の付いた箱を探す
function findBoxIn_(parentId) {
  const q = "'" + parentId + "' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false and properties has { key='" + BOX_MARK.key + "' and value='" + BOX_MARK.value + "' }";
  const res = Drive.Files.list({ q: q, fields: 'files(id,name)', supportsAllDrives: true, includeItemsFromAllDrives: true, pageSize: 10 });
  return (res.files || [])[0] || null;
}
function boxName_(s) {
  return cleanName_(BOX_PREFIX + (s.code || 'NOCODE') + '_' + (s.name || ''), 120);
}
// 「リンクを知っている全員」が見られる共有になっているか
function linkShared_(id, depth) {
  const key = 'anyone:' + id;
  const hit = cache_().get(key);
  if (hit) return hit === '1';
  let any = false;
  try {
    let pageToken = null;
    do {
      const res = Drive.Permissions.list(id, { supportsAllDrives: true, pageSize: 100, pageToken: pageToken, fields: 'nextPageToken,permissions(type)' });
      (res.permissions || []).forEach(function (p) { if (p.type === 'anyone') any = true; });
      pageToken = res.nextPageToken;
    } while (pageToken && !any);
    // 箱の1つ上（共有フォルダ）がリンク共有なら、中のレシートも同じように見られる
    if (!any && !depth) { const it = DriveApp.getFolderById(id).getParents(); while (it.hasNext() && !any) any = linkShared_(it.next().getId(), 1); }
  } catch (e) { any = false; }
  cache_().put(key, any ? '1' : '0', 300);
  return any;
}
function ownerOf_(folder) {
  try { const o = folder.getOwner(); return o ? o.getEmail() : ''; } catch (e) { return ''; }
}
// 登録の前に、選んだフォルダがどう扱われるかを調べる（アプリの確認画面に出す）
const STAFF_ONLY_REGISTER = '事業者の登録は、事務所のスタッフが行います。フォルダを事務所のアカウントに共有したら、事務所に連絡してください';
function inspect_(req, user) {
  if (!user.staff) fail_(STAFF_ONLY_REGISTER, 'forbidden');
  const id = folderIdFrom_(req.folder);
  const f = getFolder_(id);
  if (roleOn_(id, user) !== 'editor') fail_('このフォルダの編集者ではないため登録できません', 'forbidden');
  const info = { folderName: f.getName(), owner: ownerOf_(f), linkShared: linkShared_(id) };
  if (isBox_(f)) return Object.assign(info, { mode: 'box', boxName: f.getName() });
  const box = findBoxIn_(id);
  if (box) return Object.assign(info, { mode: 'existing', boxName: box.name });
  return Object.assign(info, { mode: 'new', boxName: boxName_(cleanSettings_(req.settings || {})) });
}
function register_(req, user) {
  if (!user.staff) fail_(STAFF_ONLY_REGISTER, 'forbidden');
  const id = folderIdFrom_(req.folder);
  const picked = getFolder_(id);
  if (roleOn_(id, user) !== 'editor') fail_('このフォルダの編集者ではないため登録できません', 'forbidden');
  return lock_(function () {
    // 選んだフォルダが箱そのものならそれを、そうでなければ中の箱（なければ作る）を使う
    let root = picked;
    if (!isBox_(picked)) {
      const found = findBoxIn_(id);
      if (found) root = DriveApp.getFolderById(found.id);
      else {
        const s0 = cleanSettings_(req.settings || {});
        root = picked.createFolder(boxName_(s0));
        Drive.Files.update({ properties: { mgnt_tbox: BOX_MARK.value } }, root.getId(), null, { supportsAllDrives: true });
        cache_().put('box:' + root.getId(), '1', 21600);
      }
    }
    const boxId = root.getId();
    const tool = toolFolder_(root, true);
    let s = readSettings_(tool);
    const existed = Boolean(s.updatedAt); // ほかの事務所・人がすでに設定済みなら、その設定を引き継ぐ
    if (!existed) {
      s = cleanSettings_(Object.assign(defaultSettings_(root), req.settings || {}));
      s.updatedAt = Date.now(); s.updatedBy = user.email;
      writeSettings_(tool, s);
    }
    const ids = registry_();
    if (ids.indexOf(boxId) < 0) { ids.push(boxId); setRegistry_(ids); }
    return { id: boxId, folderName: root.getName(), settings: s, existed: existed, linkShared: linkShared_(boxId) };
  });
}
function unregister_(req, user) {
  if (!user.staff) fail_('登録の解除は事務所のスタッフだけができます', 'forbidden');
  lock_(function () { setRegistry_(registry_().filter(function (x) { return x !== req.ws; })); });
  return { removed: req.ws };
}

// ================================================================ 設定（事業者コード・名前・色・分類の階層）
function defaultSettings_(root) {
  return { app: 'magonote-receipt-scanner', kind: 'workspace', version: 1, code: '', name: root ? root.getName().replace(/^孫の手ツールボックス[（(]?|[）)]$/g, '') : '', color: '', tree: [], updatedAt: 0 };
}
// 設定は「設定ファイル（削除NG）/設定.json」。提出先の側にも控えを持ち、ファイルが消されていたら控えから戻す
function readSettings_(tool) {
  const sdir = childFolder_(tool, SETTINGS_DIR, false);
  const it = sdir ? sdir.getFilesByName(SETTINGS_FILE) : tool.getFilesByName(SETTINGS_FILE);
  if (it.hasNext()) {
    try {
      const s = cleanSettings_(JSON.parse(it.next().getBlob().getDataAsString('UTF-8')));
      backupSettings_(tool, s); // 控えがまだなければ作っておく
      return s;
    } catch (e) { /* 壊れていたら控えを使う */ }
  }
  const bk = PropertiesService.getScriptProperties().getProperty('bk:' + tool.getId());
  if (bk) {
    try { const s = cleanSettings_(JSON.parse(bk)); writeSettings_(tool, s); return s; } catch (e) { /* 控えも使えない */ }
  }
  return defaultSettings_(null);
}
function writeSettings_(tool, s) {
  const text = JSON.stringify(s, null, 2);
  const sdir = childFolder_(tool, SETTINGS_DIR, true);
  if (!sdir.getFilesByName(README_FILE).hasNext()) sdir.createFile(README_FILE, README_TEXT, 'text/plain');
  const it = sdir.getFilesByName(SETTINGS_FILE);
  if (it.hasNext()) it.next().setContent(text);
  else sdir.createFile(SETTINGS_FILE, text, 'application/json');
  backupSettings_(tool, s);
}
function backupSettings_(tool, s) {
  const compact = JSON.stringify(s);
  if (compact.length >= 8500) return; // 大きすぎる設定は控えない
  const p = PropertiesService.getScriptProperties(); const key = 'bk:' + tool.getId();
  if (p.getProperty(key) !== compact) p.setProperty(key, compact);
}
function cleanName_(s, max) {
  return String(s == null ? '' : s).replace(/[\\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '_').trim().slice(0, max);
}
function cleanSettings_(s) {
  let count = 0;
  const tree = function (nodes, depth) {
    if (!Array.isArray(nodes) || depth > 12) return [];
    return nodes.slice(0, 200).map(function (n) {
      count += 1; if (count > 1000) return null;
      const node = { id: String(n.id || Utilities.getUuid()).slice(0, 64), name: cleanName_(n.name, 60) || '_', children: tree(n.children, depth + 1) };
      if (['bank', 'card', 'doc'].indexOf(n.kind) >= 0) node.kind = n.kind; // 書類の種類（なしはレシート）
      return node;
    }).filter(Boolean);
  };
  return {
    app: 'magonote-receipt-scanner', kind: 'workspace', version: 1,
    code: String(s.code || '').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 10),
    name: cleanName_(s.name, 40),
    color: /^#[0-9a-fA-F]{6}$/.test(s.color || '') ? s.color : '',
    tree: tree(s.tree, 0),
    updatedAt: Number(s.updatedAt) || 0,
    updatedBy: s.updatedBy ? String(s.updatedBy).slice(0, 200) : undefined,
  };
}
function saveSettings_(req, user) {
  const ws = openWorkspace_(req.ws, user);
  return lock_(function () {
    const cur = readSettings_(ws.tool);
    // ほかの人が先に変更していたら、上書きせずに知らせる
    if (cur.updatedAt && Number(req.baseUpdatedAt || 0) !== cur.updatedAt) fail_('ほかの人が先にこの事業者の設定を変更しました。最新の設定を読み込みます', 'conflict', { settings: cur });
    const s = cleanSettings_(req.settings || {});
    // 事業者コード・名前を変えられるのは事務所スタッフだけ（色・分類は事業者の人も変えられる）
    if (!user.staff && cur.updatedAt && (s.code !== cur.code || s.name !== cur.name)) fail_('事業者コードと事業者名は、事務所のスタッフだけが変えられます', 'forbidden');
    s.updatedAt = Math.max(Date.now(), cur.updatedAt + 1); s.updatedBy = user.email;
    // 分類の名前を変えた・別の分類の中へ移したときは、ドライブのフォルダも同じように付け直す（削除したときはフォルダを残す）
    const notes = syncCategoryFolders_(ws.tool, cur.tree || [], s.tree || []);
    writeSettings_(ws.tool, s);
    if (notes.length) s.folderNotes = notes;
    // 今の方式の箱は、事業者コード・名前が変わったらフォルダ名も付け直す
    const nm = boxName_(s);
    if (ws.root.getName().indexOf(BOX_PREFIX) === 0 && ws.root.getName() !== nm) { try { ws.root.setName(nm); } catch (e) { /* 名前を変えられなくても保存は続ける */ } }
    return s;
  });
}

// 分類の木から、各分類の「名前」「親」「上からの名前の並び」を作る
function treeIndex_(tree) {
  const idx = {};
  (function walk(nodes, parent, path) {
    (nodes || []).forEach(function (n) {
      const p = path.concat([cleanName_(n.name, 60) || '_']);
      idx[n.id] = { name: p[p.length - 1], parent: parent, path: p };
      walk(n.children, n.id, p);
    });
  })(tree, null, []);
  return idx;
}
function findPath_(base, segs) {
  let f = base;
  for (let i = 0; i < segs.length; i++) { f = childFolder_(f, segs[i], false); if (!f) return null; }
  return f;
}
function syncCategoryFolders_(tool, oldTree, newTree) {
  const notes = [];
  const data = childFolder_(tool, DATA_DIR, false);
  if (!data) return notes;
  const before = treeIndex_(oldTree); const after = treeIndex_(newTree);
  // 変える前に、各分類のフォルダをつかんでおく（フォルダはIDで扱うので、親の名前が変わっても見失わない）
  const folders = {};
  Object.keys(before).forEach(function (id) { folders[id] = findPath_(data, before[id].path); });
  const changed = Object.keys(after).filter(function (id) {
    const o = before[id]; const n = after[id];
    return o && folders[id] && (o.name !== n.name || o.parent !== n.parent);
  }).sort(function (a, b) { return after[a].path.length - after[b].path.length; });
  // 新しく作った分類と同じ名前のフォルダが、すでにドライブに残っていないか（前に消した分類のフォルダに画像が混ざらないように）
  Object.keys(after).forEach(function (id) {
    if (before[id]) return;
    const n = after[id];
    const parentFolder = !n.parent ? data : (before[n.parent] && after[n.parent] && before[n.parent].path.join('/') === after[n.parent].path.join('/') ? folders[n.parent] : null);
    if (parentFolder && childFolder_(parentFolder, n.name, false)) fail_('ドライブの「スキャンデータ › ' + n.path.join(' › ') + '」に、同じ名前のフォルダがすでにあります（前に消した分類のフォルダなど）。中の画像が混ざらないよう、別の名前にするか、ドライブで古いフォルダの名前を変えてから、もう一度保存してください', 'bad-request');
  });
  if (!changed.length) return notes;
  // 0) 付け直し先に、分類と関係ない同じ名前のフォルダ（前に消した分類のフォルダなど）があれば、何も変えずに知らせる
  const moving = {}; changed.forEach(function (id) { moving[folders[id].getId()] = true; });
  changed.forEach(function (id) {
    const n = after[id];
    const parentChanged = n.parent && changed.indexOf(n.parent) >= 0;
    const destParent = !n.parent ? data : (!parentChanged ? folders[n.parent] : null);
    if (!destParent) return;
    const clash = childFolder_(destParent, n.name, false);
    if (clash && !moving[clash.getId()]) fail_('ドライブの「スキャンデータ › ' + n.path.join(' › ') + '」に、同じ名前のフォルダがすでにあります（前に消した分類のフォルダなど）。中の画像が混ざらないよう、別の名前にするか、ドライブで古いフォルダの名前を変えてから、もう一度保存してください', 'bad-request');
  });
  // 1) いったん仮の名前にする（「現金」と「カード」の入れ替えなど、名前がぶつからないように）
  changed.forEach(function (id) { try { folders[id].setName('__付け直し中_' + id); } catch (e) { /* 次で扱う */ } });
  // 2) 上の階層から順に、新しい場所・新しい名前にする
  changed.forEach(function (id) {
    const o = before[id]; const n = after[id]; const f = folders[id];
    try {
      const destParent = n.parent ? (folders[n.parent] || folderPath_(data, after[n.parent].path)) : data;
      if (!folders[n.parent] && n.parent) folders[n.parent] = destParent;
      const clash = childFolder_(destParent, n.name, false);
      if (clash && clash.getId() !== f.getId()) {
        // 同じ名前のフォルダがすでにある：混ざらないよう、元の場所・元の名前（使えなければ印付き）に戻す
        notes.push('ドライブに「' + n.path.join(' › ') + '」という名前のフォルダがすでにあるため、「' + o.path.join(' › ') + '」のフォルダは付け直していません');
        const back = childFolder_(f.getParents().next(), o.name, false) ? o.name + '（旧）' : o.name;
        f.setName(back);
        return;
      }
      if (o.parent !== n.parent) f.moveTo(destParent);
      f.setName(n.name);
    } catch (e) { notes.push('「' + o.path.join(' › ') + '」のフォルダを付け直せませんでした'); }
  });
  return notes;
}

// ================================================================ 画像の保存
// 保存先：事業者フォルダ / レシートスキャナー / 年月 / 未処理 / 分類… / ファイル
function upload_(req, user) {
  const ws = openWorkspace_(req.ws, user);
  // 対象月：'2026-11' の形、または 'none'（月指定なし）
  const noMonth = String(req.ym) === 'none';
  if (!noMonth && !/^\d{4}-\d{2}$/.test(String(req.ym))) fail_('年月の形式が正しくありません', 'bad-request');
  const ymFolder = noMonth ? NO_MONTH : String(req.ym);
  // 分類なし → お試しスキャン／分類あり → スキャンデータ › 分類… › 年月
  const cats = (Array.isArray(req.path) ? req.path : []).slice(0, 12).map(function (s) { return cleanName_(s, 60) || '_'; });
  const segs = cats.length ? [DATA_DIR].concat(cats, [ymFolder]) : [TRIAL_DIR];
  const mime = FILE_TYPES[req.mime] ? req.mime : (req.mime ? fail_('この形式のファイルは保存できません（JPEG・PNG・PDF・CSVのみ）', 'bad-request') : 'image/jpeg');
  const ext = FILE_TYPES[mime];
  const kind = KIND_LETTERS.indexOf(String(req.kind)) >= 0 ? String(req.kind) : 'R';
  let name = cleanName_(req.name, 120);
  if (!new RegExp('\\.' + ext + '$', 'i').test(name) && !(ext === 'jpg' && /\.jpeg$/i.test(name))) name += '.' + ext;
  const bytes = Utilities.base64Decode(String(req.data || ''));
  if (!bytes.length) fail_('ファイルが空です', 'bad-request');
  if (bytes.length > MAX_UPLOAD_BYTES) fail_('ファイルが大きすぎます（1つ15MBまで）', 'bad-request');
  // 名前だけでなく中身も、本当にその形式かを確かめる（別のファイルを .pdf などと偽って入れられないように）
  if (!looksLike_(bytes, mime)) fail_('ファイルの中身が' + ext.toUpperCase() + 'ではないため、保存できません', 'bad-request');
  // 二重保存の防止：同じ画像（アプリが付けた番号）がすでに保存済みなら、保存し直さずに前の結果を返す
  const pid = String(req.pid || '').slice(0, 80);
  const dupKey = pid ? 'up:' + hash_(ws.id + ':' + pid) : '';
  const prev = dupKey && cache_().get(dupKey);
  if (prev) {
    try { const r = JSON.parse(prev); if (!DriveApp.getFileById(r.id).isTrashed()) return Object.assign(r, { dup: true }); } catch (e) { /* 消えていたら保存し直す */ }
  }
  return lock_(function () {
    const again = dupKey && cache_().get(dupKey); // 待っている間に、同じ画像の保存が終わっていた
    if (again) { try { const r = JSON.parse(again); if (!DriveApp.getFileById(r.id).isTrashed()) return Object.assign(r, { dup: true }); } catch (e) { /* 保存し直す */ } }
    // 1日の上限（元画像は数えない）
    const staff = isStaff_(user.email);
    const quota = dailyCount_(user.email);
    const limit = staff ? STAFF_DAILY_LIMIT : DAILY_LIMIT;
    const byteLimit = staff ? STAFF_DAILY_BYTES : DAILY_BYTES;
    if (!req.keepName && quota.count >= limit) fail_('今日送れる件数の上限（' + limit + '件）に達しました。撮った画像はスマホに残っているので、明日もう一度「保存する」を押してください', 'quota');
    if (quota.bytes + bytes.length > byteLimit) fail_('今日送れる大きさの上限（' + mb_(byteLimit) + '）に達しました。撮った画像はスマホに残っているので、明日もう一度「保存する」を押してください', 'quota');
    // 同時に保存しても同じ名前のフォルダが二重にならないよう、フォルダ作りとファイル名の決定は順番に行う
    let folder = ws.tool;
    segs.forEach(function (s) {
      const it = folder.getFoldersByName(s);
      folder = it.hasNext() ? it.next() : folder.createFolder(s);
    });
    if (req.serial && !req.keepName) {
      // 事業者ごと・月ごと・種類ごとの通し番号で名前を付ける（例：T001_202612_R0115.jpg）
      const code = safeCode_(readSettings_(ws.tool).code || req.code);
      // 月指定なしは「撮影した年＋00」（例：202600）。通し番号もその年ごとに数える
      const year = String(new Date((req.takenAt ? Number(req.takenAt) : Date.now()) + 9 * 3600 * 1000).getUTCFullYear()); // 日本時間の年
      const ymc = noMonth ? year + '00' : String(req.ym).replace('-', '');
      do { name = code + '_' + ymc + '_' + kind + String(nextSerial_(ws.tool, ymc, kind)).padStart(4, '0') + '.' + ext; } while (folder.getFilesByName(name).hasNext());
    } else if (!req.keepName) {
      while (folder.getFilesByName(name).hasNext()) name = bumpSeq_(name);
    }
    const file = folder.createFile(Utilities.newBlob(bytes, mime, name));
    const taken = req.takenAt ? Utilities.formatDate(new Date(Number(req.takenAt)), 'Asia/Tokyo', 'yyyy/MM/dd HH:mm:ss') : '';
    const orig = req.imported ? cleanName_(req.origName, 200) : '';
    file.setDescription((req.imported ? '取り込んだ人: ' + user.email + (orig ? '\n元のファイル名: ' + orig : '') + (taken ? '\n取り込み日時: ' + taken : '')
      : '撮影者: ' + user.email + (taken ? '\n撮影日時: ' + taken : '') + (Number(req.pages) > 1 ? '\nページ数: ' + Number(req.pages) : ''))
      + '\nレシートスキャナー（孫の手ツールボックス）で保存');
    const result = { id: file.getId(), name: name, path: [TOOL_FOLDER].concat(segs).join('/'), at: Date.now() };
    quota.add(req.keepName ? 0 : 1, bytes.length);
    if (!req.keepName) { result.remaining = limit - quota.count - 1; result.limit = limit; }
    if (dupKey) cache_().put(dupKey, JSON.stringify(result), 21600);
    return result;
  });
}

// ================================================================ 1日に送れる枚数
function dailyCount_(email) {
  const p = PropertiesService.getScriptProperties();
  const day = String(new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10)); // 日本時間の日付
  // 日付が変わったら、前の日の記録を片付ける
  if (p.getProperty('q-day') !== day) {
    p.getKeys().forEach(function (k) { if (k.indexOf('q:') === 0 || k.indexOf('qb:') === 0) p.deleteProperty(k); });
    p.setProperty('q-day', day);
  }
  const key = 'q:' + email; const bkey = 'qb:' + email;
  const count = Number(p.getProperty(key) || 0);
  const bytes = Number(p.getProperty(bkey) || 0);
  return { count: count, bytes: bytes, add: function (n, b) { if (n) p.setProperty(key, String(count + n)); p.setProperty(bkey, String(bytes + b)); } };
}
function mb_(n) { return n >= 1024 * 1024 * 1024 ? Math.round(n / 1024 / 1024 / 1024) + 'GB' : Math.round(n / 1024 / 1024) + 'MB'; }

// ================================================================ ファイルの中身の確認
// ファイルの先頭の数バイト（形式ごとに決まった印）を見て、名前どおりの形式かを確かめる
function looksLike_(bytes, mime) {
  const b = function (i) { return i < bytes.length ? (bytes[i] & 0xff) : -1; }; // Apps Script のバイトは符号付きなので 0〜255 に直す
  const starts = function (sig) { for (let i = 0; i < sig.length; i++) if (b(i) !== sig[i]) return false; return true; };
  if (mime === 'image/jpeg') return starts([0xff, 0xd8, 0xff]);
  if (mime === 'image/png') return starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (mime === 'application/pdf') { // 「%PDF-」が先頭1KB以内にある
    const n = Math.min(bytes.length, 1024) - 5;
    for (let i = 0; i <= n; i++) if (b(i) === 0x25 && b(i + 1) === 0x50 && b(i + 2) === 0x44 && b(i + 3) === 0x46 && b(i + 4) === 0x2d) return true;
    return false;
  }
  if (mime === 'text/csv') { // 文字だけのファイル（途中に 0 のバイトがない。ZIP・実行ファイル・PDFの印で始まらない）
    if (starts([0x50, 0x4b]) || starts([0x4d, 0x5a]) || starts([0x25, 0x50, 0x44, 0x46]) || starts([0x7f, 0x45, 0x4c, 0x46])) return false;
    const n = Math.min(bytes.length, 65536);
    for (let i = 0; i < n; i++) if (b(i) === 0) return false;
    return true;
  }
  return false;
}

// ================================================================ 通し番号（事業者ごと・撮影した月ごと）
// 番号は事業者フォルダの「番号.json」に月・種類ごとに覚えておく（例：{"202612R": 118, "202612D": 3}）。取り消した番号は使い回さない
// 以前の版の記録（{"202612": 115}、英字なしのファイル名）はレシートの番号として続きから数える
const SERIAL_FILE = '番号.json';
function safeCode_(c) { return String(c || 'NOCODE').replace(/[^\w-]/g, '').slice(0, 20) || 'NOCODE'; }
function nextSerial_(tool, ymc, kind) {
  kind = kind || 'R';
  const key = ymc + kind;
  const sdir = childFolder_(tool, SETTINGS_DIR, true);
  const it = sdir.getFilesByName(SERIAL_FILE);
  const file = it.hasNext() ? it.next() : null;
  let data = {};
  if (file) { try { data = JSON.parse(file.getBlob().getDataAsString('UTF-8')) || {}; } catch (e) { data = {}; } }
  // 番号の記録がない月（初めての月、または番号.jsonが消された）は、すでにある画像から一番大きい番号を探す
  if (!data[key]) data[key] = Math.max(kind === 'R' ? Number(data[ymc] || 0) : 0, maxSerialIn_(tool, ymc, kind));
  data[key] = Number(data[key] || 0) + 1;
  const text = JSON.stringify(data, null, 1);
  if (file) file.setContent(text); else sdir.createFile(SERIAL_FILE, text, 'application/json');
  return data[key];
}
function maxSerialIn_(tool, ymc, kind) {
  kind = kind || 'R';
  const re = new RegExp('_' + ymc + '_' + (kind === 'R' ? 'R?' : kind) + '(\\d{4,})(?:_元画像)?\\.\\w+$', 'i');
  let max = 0;
  const walk = function (folder, depth) {
    const fs = folder.getFiles();
    while (fs.hasNext()) { const m = fs.next().getName().match(re); if (m) max = Math.max(max, Number(m[1])); }
    if (depth > 14) return;
    const ds = folder.getFolders();
    while (ds.hasNext()) walk(ds.next(), depth + 1);
  };
  [TRIAL_DIR, DATA_DIR, CANCEL_FOLDER].forEach(function (n) { const it = tool.getFoldersByName(n); if (it.hasNext()) walk(it.next(), 0); });
  return max;
}

// ================================================================ 取り消し（送ってから24時間以内）
// 消さずに「取り消し」フォルダへ移し、誰がいつ取り消したかを書き残す。取り消せるのは送った本人と事務所のスタッフ
function cancel_(req, user) {
  const ws = openWorkspace_(req.ws, user);
  const ids = (Array.isArray(req.ids) ? req.ids : []).slice(0, 20);
  const toolId = ws.tool.getId();
  const moved = [];
  lock_(function () {
    const it = ws.tool.getFoldersByName(CANCEL_FOLDER);
    const dest = it.hasNext() ? it.next() : ws.tool.createFolder(CANCEL_FOLDER);
    ids.forEach(function (id) {
      let f;
      try { f = DriveApp.getFileById(String(id)); } catch (e) { fail_('取り消すファイルが見つかりません', 'not-found'); }
      if (!isUnder_(f, toolId)) fail_('この事業者のファイルではありません', 'forbidden');
      const desc = f.getDescription() || '';
      if (!user.staff && desc.indexOf('撮影者: ' + user.email) < 0) fail_('自分が送った画像だけ取り消せます', 'forbidden');
      if (Date.now() - f.getDateCreated().getTime() > CANCEL_HOURS * 3600 * 1000) fail_('送ってから' + CANCEL_HOURS + '時間を過ぎたので、アプリからは取り消せません。Googleドライブで整理してください', 'forbidden');
      if (desc.indexOf('取り消し: ') >= 0) { moved.push(id); return; }
      f.moveTo(dest);
      f.setDescription(desc + '\n取り消し: ' + user.email + ' ' + Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd HH:mm:ss'));
      moved.push(id);
    });
  });
  return { moved: moved };
}
// ファイルが、あるフォルダの下（何階層でも）にあるか
function isUnder_(file, folderId) {
  let level = [file.getParents()];
  for (let depth = 0; depth < 16 && level.length; depth++) {
    const next = [];
    for (const it of level) {
      while (it.hasNext()) {
        const p = it.next();
        if (p.getId() === folderId) return true;
        next.push(p.getParents());
      }
    }
    level = next;
  }
  return false;
}
// 「…_001.jpg」→「…_002.jpg」（「_元画像」付きも同様）。連番がなければ末尾に付ける
function bumpSeq_(name) {
  const m = name.match(/^(.*_)(\d{3,})((?:_元画像)?\.jpe?g)$/i);
  if (m) return m[1] + String(Number(m[2]) + 1).padStart(m[2].length, '0') + m[3];
  return name.replace(/(\.jpe?g)$/i, '_2$1');
}
