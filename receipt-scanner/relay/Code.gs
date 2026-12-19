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
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
// 登録できる事業者フォルダの名前（「孫の手ツールボックス（A社）」の形）。提出先のアカウントのほかのフォルダには書き込ませない
const WORKSPACE_NAME = /^孫の手ツールボックス\s*[（(].+[）)]\s*$/;
// 誰でも取れるメールのドメイン。スタッフを「@ドメイン」で指定するときに使えない（世界中の利用者がスタッフになってしまう）
const FREE_MAIL = ['gmail.com', 'googlemail.com', 'yahoo.co.jp', 'yahoo.com', 'ymail.com', 'outlook.com', 'outlook.jp', 'hotmail.com', 'hotmail.co.jp',
  'live.com', 'live.jp', 'msn.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com', 'docomo.ne.jp', 'ezweb.ne.jp',
  'au.com', 'softbank.ne.jp', 'i.softbank.jp', 'ymobile.ne.jp', 'nifty.com', 'biglobe.ne.jp', 'ocn.ne.jp', 'so-net.ne.jp', 'zoho.com', 'gmx.com', 'mail.com'];
const isFreeDomain_ = (s) => s.charAt(0) === '@' && FREE_MAIL.indexOf(s.slice(1)) >= 0;

function doGet() {
  checkOwner_();
  const o = office_();
  // 設置したアカウントも返す（アプリの確認画面に出し、偽の提出先と見分けられるようにする）
  return out_({ ok: true, app: 'magonote-relay', tool: 'receipt-scanner', version: 4, office: o.name, configured: Boolean(o.name), owner: ownerEmail_(), issues: setupIssues_() });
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
function roleOn_(folderId, user) {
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
  if (it.hasNext()) return it.next();
  return create ? root.createFolder(TOOL_FOLDER) : null;
}
function openWorkspace_(id, user, needEdit) {
  if (registry_().indexOf(id) < 0) fail_('登録されていない事業者です', 'not-found');
  const role = roleOn_(id, user);
  if (!role || (needEdit !== false && role !== 'editor')) fail_('この事業者フォルダを使う権限がありません（フォルダの共有相手ではありません）', 'forbidden');
  const root = getFolder_(id);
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
      out.push({ id: id, folderName: root.getName(), settings: tool ? readSettings_(tool) : defaultSettings_(root) });
    } catch (e) { /* 共有が外れた・削除されたフォルダは一覧に出さない */ }
  });
  return out;
}

function register_(req, user) {
  const id = folderIdFrom_(req.folder);
  const root = getFolder_(id);
  if (!WORKSPACE_NAME.test(root.getName())) fail_('登録できるのは「孫の手ツールボックス（事業者名）」という名前のフォルダだけです。フォルダの名前を確認してください（いまの名前：' + root.getName() + '）', 'bad-request');
  if (roleOn_(id, user) !== 'editor') fail_('このフォルダの編集者ではないため登録できません', 'forbidden');
  return lock_(function () {
    const tool = toolFolder_(root, true);
    let s = readSettings_(tool);
    const existed = Boolean(s.updatedAt); // ほかの事務所・人がすでに設定済みなら、その設定を引き継ぐ
    if (!existed) {
      s = cleanSettings_(Object.assign(defaultSettings_(root), req.settings || {}));
      s.updatedAt = Date.now(); s.updatedBy = user.email;
      writeSettings_(tool, s);
    }
    const ids = registry_();
    if (ids.indexOf(id) < 0) { ids.push(id); setRegistry_(ids); }
    return { id: id, folderName: root.getName(), settings: s, existed: existed };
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
function readSettings_(tool) {
  const it = tool.getFilesByName(SETTINGS_FILE);
  if (!it.hasNext()) return defaultSettings_(null);
  try { return cleanSettings_(JSON.parse(it.next().getBlob().getDataAsString('UTF-8'))); } catch (e) { return defaultSettings_(null); }
}
function writeSettings_(tool, s) {
  const text = JSON.stringify(s, null, 2);
  const it = tool.getFilesByName(SETTINGS_FILE);
  if (it.hasNext()) it.next().setContent(text);
  else tool.createFile(SETTINGS_FILE, text, 'application/json');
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
      return { id: String(n.id || Utilities.getUuid()).slice(0, 64), name: cleanName_(n.name, 60) || '_', children: tree(n.children, depth + 1) };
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
    s.updatedAt = Math.max(Date.now(), cur.updatedAt + 1); s.updatedBy = user.email;
    writeSettings_(ws.tool, s);
    return s;
  });
}

// ================================================================ 画像の保存
// 保存先：事業者フォルダ / レシートスキャナー / 年月 / 未処理 / 分類… / ファイル
function upload_(req, user) {
  const ws = openWorkspace_(req.ws, user);
  if (!/^\d{4}-\d{2}$/.test(String(req.ym))) fail_('年月の形式が正しくありません', 'bad-request');
  const segs = [req.ym, '未処理'].concat((Array.isArray(req.path) ? req.path : []).slice(0, 12).map(function (s) { return cleanName_(s, 60) || '_'; }));
  let name = cleanName_(req.name, 120);
  if (!/\.jpe?g$/i.test(name)) name += '.jpg';
  const bytes = Utilities.base64Decode(String(req.data || ''));
  if (!bytes.length) fail_('画像が空です', 'bad-request');
  if (bytes.length > MAX_UPLOAD_BYTES) fail_('画像が大きすぎます', 'bad-request');
  return lock_(function () {
    // 同時に保存しても同じ名前のフォルダが二重にならないよう、フォルダ作りとファイル名の決定は順番に行う
    let folder = ws.tool;
    segs.forEach(function (s) {
      const it = folder.getFoldersByName(s);
      folder = it.hasNext() ? it.next() : folder.createFolder(s);
    });
    if (!req.keepName) {
      while (folder.getFilesByName(name).hasNext()) name = bumpSeq_(name);
    }
    const file = folder.createFile(Utilities.newBlob(bytes, req.mime || 'image/jpeg', name));
    const taken = req.takenAt ? Utilities.formatDate(new Date(Number(req.takenAt)), 'Asia/Tokyo', 'yyyy/MM/dd HH:mm:ss') : '';
    file.setDescription('撮影者: ' + user.email + (taken ? '\n撮影日時: ' + taken : '') + '\nレシートスキャナー（孫の手ツールボックス）で保存');
    return { id: file.getId(), name: name, path: [TOOL_FOLDER].concat(segs).join('/') };
  });
}
// 「…_001.jpg」→「…_002.jpg」（「_元画像」付きも同様）。連番がなければ末尾に付ける
function bumpSeq_(name) {
  const m = name.match(/^(.*_)(\d{3,})((?:_元画像)?\.jpe?g)$/i);
  if (m) return m[1] + String(Number(m[2]) + 1).padStart(m[2].length, '0') + m[3];
  return name.replace(/(\.jpe?g)$/i, '_2$1');
}
