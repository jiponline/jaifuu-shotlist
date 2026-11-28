/**
 * JAIFUU Shot List · backend (Google Apps Script web app + Google Sheet)
 *
 * ตั้งค่า: Project Settings → Script Properties → เพิ่ม LINE_CHANNEL_ID = Channel ID ของ LINE Login channel
 * (SESSION_SECRET ระบบสร้างให้เองตอนใช้งานครั้งแรก ห้ามแชร์)
 *
 * GET  ?action=state&event=<slug>        → สถานะช็อตของงาน + รายชื่อสมาชิก (อ่านอย่างเดียว)
 * GET  ?action=current                    → รหัสงานที่ Event list ขยับล่าสุด (ไฟแทลลี่ใช้ตามงาน)
 * GET  ?action=ping                      → เช็กว่า deploy แล้ว
 * POST {action:'join', event, idToken|session}
 * POST {action:'ops',  event, idToken|session, ops:[{opId, event, shotId, type:'done'|'takes'|'assign', value, at}]}
 *
 * ความปลอดภัย
 * - ชื่อ/userId ของคนแก้ไข มาจากผลตรวจ ID token กับ LINE เท่านั้น ไม่เชื่อชื่อที่หน้าเว็บส่งมา
 * - ID token ของ LIFF หมดอายุราว 1 ชม. และ SDK ไม่ต่อให้เอง เมื่อตรวจ token ผ่าน ระบบจะออก session token
 *   (ลงลายเซ็น HMAC ด้วย SESSION_SECRET อายุ SESSION_HOURS) ให้ใช้เขียนต่อได้ตลอดวันงาน
 * - ใช้ LockService ตอนเขียน กันสองคนติ๊กพร้อมกัน
 * - opId ซ้ำ (ส่งซ้ำตอนเน็ตหลุด) จะไม่ถูกบันทึกซ้ำ
 */

const VERSION = '1.0.0';
const SESSION_HOURS = 20;
const MAX_OPS = 100;
const STATE_CACHE_SEC = 5;
const TABS = {
  ticks: ['event', 'shotId', 'done', 'takes', 'assignee_userId', 'assignee_name', 'by_userId', 'by_name', 'by_picture', 'updatedAt', 'doneAt'],
  members: ['event', 'userId', 'name', 'picture', 'firstSeen', 'lastSeen'],
  log: ['time', 'opId', 'event', 'shotId', 'action', 'detail', 'userId', 'name', 'clientTime'],
  marks: ['event', 'markId', 'time', 'num', 'note', 'kind', 'by_userId', 'by_name', 'createdAt', 'updatedAt', 'deleted'],
  // Event list: คิวโชว์ (ทีมพิมพ์เองในแท็บนี้ เรียงตามแถว) · หน้าที่ · คิวปัจจุบัน · คำสั่งล่าสุดของแต่ละกล้อง
  rundown: ['event', 'seg', 'cue', 'cam', 'size', 'move', 'note', 'at', 'pgm'],
  roles: ['event', 'userId', 'name', 'role', 'updatedAt', 'by_name'],
  show: ['event', 'cur', 'updatedAt', 'by_name', 'live'],
  calls: ['event', 'cam', 'id', 'size', 'move', 'note', 'urgent', 'cue', 'label', 'at', 'ack', 'by_name'],
};
const SIZE_SET = { '': 1, WS: 1, MS: 1, CU: 1, ECU: 1, DET: 1, LOW: 1, FULL: 1, GTR: 1, BASS: 1, PNO: 1, BV: 1 };
const MOVE_SET = { '': 1, PL: 1, PR: 1, TU: 1, TD: 1, ZI: 1, ZO: 1 };
const ROLE_RE = /^(dir|insert|cam([1-9]|1[0-9]|20))?$/;
const SAMPLE_RUNDOWN = [
  ['เปิดงาน', 'ไฟดับ รอเปิด', 1, 'WS', '', 'ค้างนิ่ง รอไฟขึ้น'],
  ['เปิดงาน', 'ไฟดับ รอเปิด', 5, 'MS', '', 'ยืนรอซ้ายเวที จับพิธีกร'],
  ['เปิดงาน', 'พิธีกรขึ้นเวที', 5, 'MS', 'PL', 'ตามพิธีกรขึ้นทางซ้าย'],
  ['เปิดงาน', 'พิธีกรขึ้นเวที', 2, 'WS', '', 'เห็นเวทีทั้งหมด'],
  ['เพลง 1', 'อินโทร', 3, 'CU', '', 'มือกับระฆัง'],
  ['เพลง 1', 'อินโทร', 1, 'WS', '', ''],
  ['เพลง 1', 'ท่อนกลาง', 2, 'WS', 'ZO', 'ซูมออก เห็นทั้งวง'],
  ['เพลง 1', 'ท่อนกลาง', 4, 'MS', '', 'วาทยกร'],
  ['เพลง 1', 'จบเพลง', 1, 'WS', '', 'ค้างจนเสียงปรบมือเงียบ'],
  ['เพลง 1', 'จบเพลง', 5, 'MS', '', 'เตรียมจับพิธีกร ขึ้นทางซ้าย'],
];
const TEXT_COLS = { marks: ['D:E'], rundown: ['B:C', 'E:G'] }; // เลข/โน้ต เก็บเป็นข้อความ (เลข 012 ไม่หายศูนย์)
const DATE_COLS = { ticks: ['J:K'], members: ['E:F'], log: ['A:A', 'I:I'], marks: ['C:C', 'I:J'], roles: ['E:E'], show: ['C:C'], calls: ['J:K'] }; // แสดงวันที่ + เวลา
const DATE_FMT = 'dd/MM/yyyy HH:mm:ss';
const MARK_TYPES = { mark: 1, markEdit: 1, markDel: 1 };
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SHOT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;
const OPID_RE = /^[A-Za-z0-9_-]{6,64}$/;

/* ---------- entry points ---------- */
function doGet(e) {
  try {
    const p = (e && e.parameter) || {};
    const action = p.action || 'state';
    if (action === 'ping') return out_({ ok: true, version: VERSION });
    if (action === 'state') {
      const ev = slug_(p.event);
      if (!ev) return out_({ ok: false, error: 'bad_request', message: 'event ไม่ถูกต้อง' });
      return out_(stateCached_(ev));
    }
    if (action === 'current') {
      // งานที่มีความเคลื่อนไหวใน Event list ล่าสุด (ไฟแทลลี่ใช้ตามงานเอง)
      let best = null;
      rows_(sheet_('show'), 'show').forEach(r => { const at = ms_(r[2]) || 0; if (r[0] && (!best || at > best.at)) best = { event: String(r[0]), at: at }; });
      return out_({ ok: true, event: best ? best.event : '', at: best ? best.at : null });
    }
    return out_({ ok: false, error: 'bad_request', message: 'ไม่รู้จัก action' });
  } catch (err) {
    return out_({ ok: false, error: 'server', message: String((err && err.message) || err) });
  }
}

function doPost(e) {
  let body;
  try { body = JSON.parse(e.postData.contents); } catch (x) { return out_({ ok: false, error: 'bad_request', message: 'JSON ไม่ถูกต้อง' }); }
  try {
    const auth = authenticate_(body);
    if (!auth.ok) return out_({ ok: false, error: 'auth', message: auth.message });
    const event = slug_(body.event);
    if (!event) return out_({ ok: false, error: 'bad_request', message: 'event ไม่ถูกต้อง' });
    let res;
    if (body.action === 'join') res = withLock_(() => join_(auth.user, event));
    else if (body.action === 'ops') res = withLock_(() => applyOps_(auth.user, body.ops, event));
    else if (body.action === 'show') res = withLock_(() => showOp_(auth.user, event, body));
    else res = { ok: false, error: 'bad_request', message: 'ไม่รู้จัก action' };
    if (res.ok && auth.session) res.session = auth.session;
    return out_(res);
  } catch (err) {
    return out_({ ok: false, error: 'server', message: String((err && err.message) || err) });
  }
}

/** รันครั้งแรกจาก editor (เลือก setup แล้วกด Run) เพื่อสร้างแท็บและอนุญาตสิทธิ์ */
function setup() {
  Object.keys(TABS).forEach(name => {
    const sh = sheet_(name);
    (DATE_COLS[name] || []).forEach(a => sh.getRange(a).setNumberFormat(DATE_FMT));
    sh.getRange(1, 1, 1, TABS[name].length).setNumberFormat('@');
  });
  const id = PropertiesService.getScriptProperties().getProperty('LINE_CHANNEL_ID');
  secret_();
  UrlFetchApp.fetch('https://api.line.me/oauth2/v2.1/verify', { method: 'post', payload: { id_token: 'x', client_id: id || '0' }, muteHttpExceptions: true });
  Logger.log(id ? 'พร้อมใช้งาน LINE_CHANNEL_ID = ' + id : 'ยังไม่ได้ตั้ง LINE_CHANNEL_ID ใน Script Properties');
}

/* ---------- auth ---------- */
function authenticate_(body) {
  // Mac ห้องคอนโทรล (ไฟแทลลี่) ส่ง "รับทราบ" แทนตากล้องได้อย่างเดียว ด้วยรหัสลับใน Script Properties: MAC_KEY
  if (body.macKey) {
    const key = PropertiesService.getScriptProperties().getProperty('MAC_KEY');
    if (key && String(body.macKey) === key && body.action === 'show' && body.op === 'ack') {
      return { ok: true, user: { userId: 'tally-mac', name: 'กล้อง ' + Number(body.cam) + ' (ไฟแทลลี่)', picture: '' } };
    }
    return { ok: false, message: 'รหัส Mac ไม่ถูกต้อง' };
  }
  if (body.idToken) {
    const r = verifyIdToken_(String(body.idToken));
    if (r.ok) return { ok: true, user: r.user, session: issueSession_(r.user) };
    if (!body.session) return r;
  }
  if (body.session) {
    const u = verifySession_(String(body.session));
    if (u) return { ok: true, user: u };
    return { ok: false, message: 'session ไม่ถูกต้องหรือหมดอายุ' };
  }
  return { ok: false, message: 'ไม่มี token' };
}

function verifyIdToken_(tok) {
  const channelId = PropertiesService.getScriptProperties().getProperty('LINE_CHANNEL_ID');
  if (!channelId) throw new Error('ยังไม่ได้ตั้ง LINE_CHANNEL_ID ใน Script Properties');
  if (tok.length > 4096 || tok.split('.').length !== 3) return { ok: false, message: 'token ไม่ถูกต้อง' };
  const cache = CacheService.getScriptCache();
  const key = 'idt:' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, tok));
  const hit = cache.get(key);
  if (hit) { const u = JSON.parse(hit); if (u.exp * 1000 > Date.now()) return { ok: true, user: u }; }
  const res = UrlFetchApp.fetch('https://api.line.me/oauth2/v2.1/verify', {
    method: 'post', payload: { id_token: tok, client_id: channelId }, muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) {
    let m = 'token ไม่ถูกต้อง';
    try { m = JSON.parse(res.getContentText()).error_description || m; } catch (x) { /* keep */ }
    return { ok: false, message: m };
  }
  const j = JSON.parse(res.getContentText());
  if (String(j.aud) !== String(channelId) || !j.sub || j.iss !== 'https://access.line.me') return { ok: false, message: 'token ไม่ใช่ของ channel นี้' };
  const u = { userId: String(j.sub), name: String(j.name || 'ผู้ใช้ LINE').slice(0, 100), picture: /^https:\/\//.test(j.picture || '') ? String(j.picture).slice(0, 500) : '', exp: j.exp };
  const ttl = Math.min(21600, Math.floor(j.exp - Date.now() / 1000));
  if (ttl > 5) cache.put(key, JSON.stringify(u), ttl);
  return { ok: true, user: u };
}

function secret_() {
  const p = PropertiesService.getScriptProperties();
  let s = p.getProperty('SESSION_SECRET');
  if (!s) { s = Utilities.getUuid() + Utilities.getUuid(); p.setProperty('SESSION_SECRET', s); }
  return s;
}
function sign_(payload) {
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(payload, secret_())).replace(/=+$/, '');
}
function issueSession_(u) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_HOURS * 3600;
  const payload = Utilities.base64EncodeWebSafe(JSON.stringify({ sub: u.userId, name: u.name, picture: u.picture, exp: exp }), Utilities.Charset.UTF_8).replace(/=+$/, '');
  return { token: payload + '.' + sign_(payload), exp: exp, sub: u.userId };
}
function verifySession_(tok) {
  const parts = tok.split('.');
  if (parts.length !== 2 || tok.length > 2048) return null;
  if (sign_(parts[0]) !== parts[1]) return null;
  try {
    const pad = parts[0] + '==='.slice((parts[0].length + 3) % 4);
    const j = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(pad)).getDataAsString('UTF-8'));
    if (!j.sub || j.exp * 1000 < Date.now()) return null;
    return { userId: j.sub, name: j.name, picture: j.picture || '' };
  } catch (x) { return null; }
}

/* ---------- actions ---------- */
function join_(user, event) {
  const sh = sheet_('members'), data = rows_(sh, 'members'), now = new Date();
  const i = data.findIndex(r => r[0] === event && r[1] === user.userId);
  if (i >= 0) {
    sh.getRange(i + 2, 3, 1, 4).setValues([[safe_(user.name), safe_(user.picture), data[i][4] || now, now]]);
  } else {
    sh.appendRow([event, user.userId, safe_(user.name), safe_(user.picture), now, now].map(v => typeof v === 'string' ? safe_(v) : v));
  }
  SpreadsheetApp.flush();
  return { ok: true, state: freshState_(event) };
}

function applyOps_(user, ops, event) {
  if (!Array.isArray(ops) || ops.length > MAX_OPS) return { ok: false, error: 'bad_request', message: 'ops ไม่ถูกต้อง' };
  const now = new Date();
  const tsh = sheet_('ticks'), lsh = sheet_('log'), memSh = sheet_('members');
  const ticks = rows_(tsh, 'ticks');
  const index = {};
  ticks.forEach((r, i) => { index[r[0] + '|' + r[1]] = i; });
  const seen = new Set(lsh.getLastRow() > 1 ? lsh.getRange(2, 2, lsh.getLastRow() - 1, 1).getValues().map(r => String(r[0])) : []);
  const mem = rows_(memSh, 'members');
  const applied = [], rejected = [], logRows = [], dirty = new Set(), touched = new Set([event]);
  const origLen = ticks.length;
  // แท็บ marks (จดเวลา) อ่านเฉพาะเมื่อมีรายการจดเวลา
  let msh = null, marks = null, mindex = null, mOrigLen = 0;
  const mDirty = new Set();
  const tz = Session.getScriptTimeZone() || 'Asia/Bangkok';

  ops.forEach(op => {
    op = op || {};
    const opId = String(op.opId || '');
    if (!OPID_RE.test(opId)) { rejected.push({ opId: opId, reason: 'opId ไม่ถูกต้อง' }); return; }
    if (seen.has(opId)) { applied.push(opId); return; } // ส่งซ้ำ: ถือว่าบันทึกแล้ว

    if (MARK_TYPES[op.type]) {
      const ev = slug_(op.event), v = op.value || {}, mid = String(v.markId || '');
      if (!ev || !OPID_RE.test(mid)) { rejected.push({ opId: opId, reason: 'รายการจดเวลาไม่ถูกต้อง' }); return; }
      if (!msh) {
        msh = sheet_('marks'); marks = rows_(msh, 'marks'); mOrigLen = marks.length; mindex = {};
        marks.forEach((r, i) => { mindex[r[0] + '|' + r[1]] = i; });
      }
      const mk = ev + '|' + mid;
      let mi = mindex[mk], action;
      const num = String(v.num == null ? '' : v.num).slice(0, 20), note = String(v.note == null ? '' : v.note).slice(0, 200);
      const kind = v.kind === 'start' ? 'start' : 'mark';
      if (op.type === 'mark') {
        action = 'จดเวลา';
        if (mi === undefined) {
          const t = Number(v.time);
          const time = t > 0 && Math.abs(t - now.getTime()) < 2 * 86400000 ? new Date(t) : now; // เวลาจากมือถือ (= เวลาในกล้อง)
          mi = marks.length; marks.push([ev, mid, time, num, note, kind, user.userId, user.name, now, now, false]); mindex[mk] = mi;
        } else action = 'จดเวลา (มีอยู่แล้ว)';
      } else {
        if (mi === undefined) { rejected.push({ opId: opId, reason: 'ไม่พบเวลาที่จดไว้' }); return; }
        const row = marks[mi].slice();
        if (op.type === 'markEdit') { row[3] = num; row[4] = note; row[5] = kind; action = 'แก้เวลาที่จด'; }
        else { row[10] = true; action = 'ลบเวลาที่จด'; }
        row[9] = now; marks[mi] = row;
      }
      mDirty.add(mi);
      const r = marks[mi];
      const detail = [Utilities.formatDate(r[2] instanceof Date ? r[2] : new Date(r[2]), tz, 'HH:mm:ss'), r[5] === 'start' ? 'เริ่มไลฟ์' : '', r[3] ? '#' + r[3] : '', r[4]].filter(String).join(' ');
      logRows.push([now, opId, ev, mid, action, detail, user.userId, user.name, Number(op.at) > 0 ? new Date(Number(op.at)) : '']);
      touched.add(ev); seen.add(opId); applied.push(opId);
      return;
    }
    const ev = slug_(op.event), sid = String(op.shotId || '');
    if (!ev || !SHOT_RE.test(sid)) { rejected.push({ opId: opId, reason: 'รหัสงาน/ช็อตไม่ถูกต้อง' }); return; }
    const key = ev + '|' + sid;
    let idx = index[key];
    const blank = [ev, sid, false, 0, '', '', '', '', '', '', ''];
    const row = idx === undefined ? blank.slice() : ticks[idx].slice();
    let action, detail = '';

    if (op.type === 'done') {
      const v = op.value === true;
      const was = row[2] === true || row[2] === 'TRUE';
      action = v ? 'ติ๊กถ่ายแล้ว' : 'ยกเลิกติ๊ก';
      if (was !== v) {
        row[2] = v; row[6] = user.userId; row[7] = user.name; row[8] = user.picture; row[10] = v ? now : '';
      } else detail = 'ไม่เปลี่ยน (สถานะเดิม)';
      if (!v && was && ticks[idx] && ticks[idx][7]) detail = 'เดิมติ๊กโดย ' + ticks[idx][7];
    } else if (op.type === 'takes') {
      const d = Math.max(-20, Math.min(20, parseInt(op.value, 10) || 0));
      const before = Number(row[3]) || 0;
      row[3] = Math.max(0, Math.min(999, before + d));
      action = 'เทค ' + (d >= 0 ? '+' + d : d); detail = before + ' → ' + row[3];
    } else if (op.type === 'assign') {
      const target = String(op.value || '');
      if (target) {
        const m = mem.find(r => r[0] === ev && r[1] === target);
        if (!m) { rejected.push({ opId: opId, reason: 'ไม่พบสมาชิกที่จะมอบให้' }); return; }
        row[4] = target; row[5] = m[2]; action = 'มอบให้'; detail = String(m[2]);
      } else { detail = row[5] ? 'เดิมมอบให้ ' + row[5] : ''; row[4] = ''; row[5] = ''; action = 'ยกเลิกการมอบ'; }
    } else { rejected.push({ opId: opId, reason: 'ประเภทไม่ถูกต้อง' }); return; }

    row[9] = now;
    if (idx === undefined) { idx = ticks.length; ticks.push(row); index[key] = idx; } else ticks[idx] = row;
    dirty.add(idx); touched.add(ev);
    const at = Number(op.at);
    logRows.push([now, opId, ev, sid, action, detail, user.userId, user.name, at > 0 ? new Date(at) : '']);
    seen.add(opId); applied.push(opId);
  });

  const width = TABS.ticks.length;
  dirty.forEach(i => { if (i < origLen) tsh.getRange(i + 2, 1, 1, width).setValues([safeRow_(ticks[i])]); });
  const added = ticks.slice(origLen).map(safeRow_);
  if (added.length) tsh.getRange(origLen + 2, 1, added.length, width).setValues(added);
  if (msh) {
    const mw = TABS.marks.length;
    mDirty.forEach(i => { if (i < mOrigLen) msh.getRange(i + 2, 1, 1, mw).setValues([safeRow_(marks[i])]); });
    const mAdded = marks.slice(mOrigLen).map(safeRow_);
    if (mAdded.length) msh.getRange(mOrigLen + 2, 1, mAdded.length, mw).setValues(mAdded);
  }
  if (logRows.length) lsh.getRange(lsh.getLastRow() + 1, 1, logRows.length, TABS.log.length).setValues(logRows.map(safeRow_));
  SpreadsheetApp.flush();
  touched.forEach(ev => { if (ev !== event) CacheService.getScriptCache().remove('state:' + ev); });
  return { ok: true, applied: applied, rejected: rejected, state: freshState_(event) };
}

/* ---------- Event list ---------- */
const ms_ = v => (v instanceof Date ? v.getTime() : (v ? Number(v) || null : null));

function readEvent_(event) {
  const rundown = rows_(sheet_('rundown'), 'rundown').map((r, i) => [r, i]).filter(([r]) => r[0] === event && (r[1] || r[2] || r[6]))
    .map(([r, i]) => {
      const o = { seg: String(r[1]), cue: String(r[2]), cam: Number(r[3]) || 0, size: SIZE_SET[String(r[4]).toUpperCase()] ? String(r[4]).toUpperCase() : '',
        move: MOVE_SET[String(r[5]).toUpperCase()] ? String(r[5]).toUpperCase() : '', note: String(r[6]), at: r[7] === '' || isNaN(Number(r[7])) ? null : Number(r[7]) };
      // ภาพออก: "3" = ตัดไปกล้อง 3, "3 mix" = ค่อยๆ เปลี่ยน (คอมที่ต่อ ATEM สลับให้ถ้าเปิดไว้)
      const pm = String(r[8]).trim().match(/^(\d{1,2})\s*(m|mix)?$/i);
      if (pm && +pm[1] >= 1 && +pm[1] <= 20) { o.pgm = +pm[1]; o.mix = !!pm[2]; }
      Object.defineProperty(o, '_i', { value: i }); // แถวใน Sheet (ไม่ส่งออก)
      return o;
    });
  const roles = {}, roleRow = {};
  rows_(sheet_('roles'), 'roles').forEach((r, i) => { if (r[0] === event) { roleRow[String(r[1])] = i; if (r[3]) roles[String(r[1])] = String(r[3]); } });
  const showRows = rows_(sheet_('show'), 'show');
  const showRow = showRows.findIndex(r => r[0] === event);
  const calls = {}, callRow = {};
  const callRows = rows_(sheet_('calls'), 'calls');
  callRows.forEach((r, i) => {
    if (r[0] !== event) return;
    callRow[String(r[1])] = i;
    calls[String(r[1])] = { cam: Number(r[1]), id: Number(r[2]), size: String(r[3]), move: String(r[4]), note: String(r[5]),
      urgent: r[6] === true || r[6] === 'TRUE', cue: r[7] === '' ? null : Number(r[7]), label: String(r[8]), at: ms_(r[9]), ack: ms_(r[10]), by: String(r[11]) };
  });
  // ตำแหน่งแถว (เริ่ม 0) และจำนวนแถว ใช้เขียนกลับโดยไม่ต้องอ่านซ้ำ
  const meta = { roleRow: roleRow, showRow: showRow, showLen: showRows.length, callRow: callRow, callLen: callRows.length };
  return { rundown: rundown, roles: roles, cur: showRow >= 0 ? Number(showRows[showRow][1]) : -1, calls: calls,
    live: showRow >= 0 ? String(showRows[showRow][4] || '') : '', _m: meta };
}

function cueGroups_(rows) {
  const out = [];
  rows.forEach(r => {
    const g = out[out.length - 1];
    if (!g || g.seg !== r.seg || g.cue !== r.cue) out.push({ seg: r.seg, cue: r.cue, rows: [r] });
    else g.rows.push(r);
  });
  return out;
}

/** คำสั่งของ Event list: อ่าน 4 แท็บครั้งเดียว เขียนเฉพาะแถวที่เปลี่ยน แล้วอัปเดตสถานะในแคช (ไม่อ่าน Sheet ซ้ำ) */
function showOp_(user, event, body) {
  const now = new Date(), op = String(body.op || '');
  const ev = readEvent_(event), m = ev._m;
  const dirs = Object.keys(ev.roles).filter(k => ev.roles[k] === 'dir');
  const isDir = ev.roles[user.userId] === 'dir' || dirs.length === 0; // ยังไม่มีผู้กำกับ: ทุกคนตั้งค่าได้
  const logRows = [];
  const log = (action, detail) => logRows.push([now, 'show-' + now.getTime() + '-' + logRows.length, event, '', action, detail, user.userId, user.name, '']);
  const callsSh = sheet_('calls');
  const writeCall = c => {
    const row = [event, c.cam, c.id, c.size, c.move, c.note, !!c.urgent, c.cue === null ? '' : c.cue, c.label, new Date(c.at), c.ack ? new Date(c.ack) : '', c.by];
    let i = m.callRow[String(c.cam)];
    if (i === undefined) { i = m.callLen++; m.callRow[String(c.cam)] = i; }
    callsSh.getRange(i + 2, 1, 1, TABS.calls.length).setValues([safeRow_(row)]);
  };
  const send = (cam, size, move, note, urgent, cue, label, i) => {
    const c = { cam: cam, id: now.getTime() * 100 + (i || 0), size: size, move: move, note: note, urgent: !!urgent, cue: cue, label: label, at: now.getTime(), ack: null, by: user.name };
    ev.calls[String(cam)] = c; writeCall(c);
  };
  const writeShow = () => {
    const row = safeRow_([event, ev.cur, now, user.name, ev.live]), sh = sheet_('show');
    if (m.showRow < 0) { m.showRow = m.showLen++; }
    if (!sh.getRange(1, 5).getValue()) sh.getRange(1, 5).setValue('live').setFontWeight('bold'); // Sheet เดิมยังไม่มีหัวคอลัมน์นี้
    sh.getRange(m.showRow + 2, 1, 1, TABS.show.length).setValues([row]);
  };
  const setCur = cur => { ev.cur = cur; writeShow(); };
  const needDir = () => { if (!isDir) throw new Error('เฉพาะผู้กำกับ'); };
  try {
    if (op === 'role') {
      const target = String(body.userId || ''), role = String(body.role || '');
      if (!ROLE_RE.test(role)) return { ok: false, error: 'bad_request', message: 'หน้าที่ไม่ถูกต้อง' };
      if (target !== user.userId) needDir();
      const mem = rows_(sheet_('members'), 'members').find(r => r[0] === event && r[1] === target);
      if (!mem) return { ok: false, error: 'bad_request', message: 'ไม่พบคนนี้ในงาน' };
      const rsh = sheet_('roles'), row = safeRow_([event, target, mem[2], role, now, user.name]);
      const i = m.roleRow[target];
      if (i !== undefined) rsh.getRange(i + 2, 1, 1, TABS.roles.length).setValues([row]);
      else rsh.appendRow(row);
      if (role) ev.roles[target] = role; else delete ev.roles[target];
      writeShow(); // ให้งานนี้เป็นงานล่าสุด ไฟแทลลี่จะตามมาที่งานนี้
      log('ตั้งหน้าที่', mem[2] + ' → ' + (role || '-'));
    } else if (op === 'go') {
      needDir();
      const gs = cueGroups_(ev.rundown);
      if (ev.cur >= gs.length - 1) return { ok: false, error: 'bad_request', message: 'จบคิวแล้ว' };
      const cur = ev.cur + 1, g = gs[cur], label = g.seg + ' · ' + g.cue;
      g.rows.forEach((r, i) => send(r.cam, r.size, r.move, r.note, false, cur, label, i));
      setCur(cur);
      log('คิว ' + (cur + 1), label + ' → กล้อง ' + g.rows.map(r => r.cam).join(', '));
    } else if (op === 'back') {
      needDir();
      setCur(Math.max(-1, ev.cur - 1));
      log('ย้อนคิว', String(ev.cur + 1));
    } else if (op === 'reset') {
      needDir();
      setCur(-1);
      const idx = Object.keys(m.callRow).map(k => m.callRow[k]).sort((a, b) => b - a);
      idx.forEach(i => callsSh.deleteRow(i + 2));
      ev.calls = {};
      log('เริ่มคิวใหม่', '');
    } else if (op === 'call') {
      needDir();
      const cams = (body.cams || []).map(Number).filter(c => c >= 1 && c <= 20);
      if (!cams.length) return { ok: false, error: 'bad_request', message: 'ยังไม่ได้เลือกกล้อง' };
      const size = SIZE_SET[body.size] ? String(body.size) : '', move = MOVE_SET[body.move] ? String(body.move) : '';
      const note = String(body.note || '').slice(0, 120);
      cams.forEach((c, i) => send(c, size, move, note, body.urgent, null, '', i));
      log('สั่งกล้อง', cams.join(', ') + ' ' + [size, move, note].filter(String).join(' '));
    } else if (op === 'ack') {
      const c = ev.calls[String(body.cam)];
      if (!c || c.id !== Number(body.id)) return { ok: false, error: 'bad_request', message: 'คำสั่งนี้เก่าแล้ว' };
      if (!c.ack) {
        c.ack = now.getTime();
        callsSh.getRange(m.callRow[String(body.cam)] + 2, 11).setValue(now);
        log('รับทราบ', 'กล้อง ' + body.cam + ' ' + ((now.getTime() - c.at) / 1000).toFixed(1) + ' วิ');
      }
    } else if (op === 'live') {
      needDir();
      // ที่อยู่ไฟแทลลี่ เช่น 192.168.1.50 → http://192.168.1.50:8080 (ว่าง = ใช้ค่าจากไฟล์งาน)
      let u = String(body.url || '').trim().replace(/\/+$/, '');
      if (u && !/^https?:\/\//i.test(u)) u = 'http://' + u;
      if (u && !/^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/i.test(u)) return { ok: false, error: 'bad_request', message: 'ที่อยู่ไม่ถูกต้อง ใส่แบบ 192.168.1.50' };
      if (/^http:\/\/[^:]+$/i.test(u)) u += ':8080';
      ev.live = u; writeShow();
      log('ตั้งที่อยู่ไฟแทลลี่', u || '(ใช้ค่าเดิม)');
    } else if (op === 'times') {
      // เวลาของแต่ละคิวในเพลง (วินาทีนับจากต้นเพลง) จากการจับเวลาตอนซ้อม
      needDir();
      const gs = cueGroups_(ev.rundown), from = Math.floor(Number(body.from));
      const times = (Array.isArray(body.times) ? body.times : []).slice(0, 200).map(Number);
      if (!(from >= 0) || !times.length || from + times.length > gs.length || times.some(x => !(x >= 0 && x < 36000))) return { ok: false, error: 'bad_request', message: 'เวลาไม่ถูกต้อง' };
      const rsh = sheet_('rundown');
      if (!rsh.getRange(1, 8).getValue()) rsh.getRange(1, 8).setValue('at').setFontWeight('bold');
      times.forEach((x, k) => gs[from + k].rows.forEach(r => { r.at = Math.round(x * 10) / 10; rsh.getRange(r._i + 2, 8).setValue(r.at); }));
      log('จับเวลาคิว', gs[from].seg + ' ' + times.length + ' คิว');
    } else if (op === 'seed') {
      needDir();
      if (ev.rundown.length) return { ok: false, error: 'bad_request', message: 'มีคิวอยู่แล้ว' };
      const rsh = sheet_('rundown');
      rsh.getRange(rsh.getLastRow() + 1, 1, SAMPLE_RUNDOWN.length, 7).setValues(SAMPLE_RUNDOWN.map(r => [event].concat(r)));
      ev.rundown = SAMPLE_RUNDOWN.map(r => ({ seg: r[0], cue: r[1], cam: r[2], size: r[3], move: r[4], note: r[5] }));
      log('ใส่คิวตัวอย่าง', SAMPLE_RUNDOWN.length + ' แถว');
    } else {
      return { ok: false, error: 'bad_request', message: 'ไม่รู้จักคำสั่ง' };
    }
  } catch (err) {
    return { ok: false, error: 'forbidden', message: String(err.message || err) };
  }
  if (logRows.length) { const lsh = sheet_('log'); lsh.getRange(lsh.getLastRow() + 1, 1, logRows.length, TABS.log.length).setValues(logRows.map(safeRow_)); }
  SpreadsheetApp.flush();
  // สถานะใหม่ = สถานะล่าสุดในแคช + ส่วน Event list ที่เพิ่งเปลี่ยน
  const hit = CacheService.getScriptCache().get('state:' + event);
  const st = hit ? JSON.parse(hit) : readState_(event);
  st.rundown = ev.rundown; st.roles = ev.roles; st.cur = ev.cur; st.calls = ev.calls; st.live = ev.live; st.serverTime = now.toISOString();
  putCache_('state:' + event, st);
  return { ok: true, state: st };
}

/* ---------- state ---------- */
function readState_(event) {
  const ticks = {};
  rows_(sheet_('ticks'), 'ticks').forEach(r => {
    if (r[0] !== event) return;
    ticks[r[1]] = {
      done: r[2] === true || r[2] === 'TRUE',
      takes: Number(r[3]) || 0,
      assignee: r[4] ? { userId: String(r[4]), name: String(r[5]) } : null,
      by: r[6] ? { userId: String(r[6]), name: String(r[7]), picture: String(r[8] || '') } : null,
      updatedAt: iso_(r[9]), doneAt: iso_(r[10]),
    };
  });
  const members = rows_(sheet_('members'), 'members').filter(r => r[0] === event)
    .map(r => ({ userId: String(r[1]), name: String(r[2]), picture: String(r[3] || '') }));
  const marks = rows_(sheet_('marks'), 'marks')
    .filter(r => r[0] === event && r[10] !== true && r[10] !== 'TRUE')
    .map(r => ({ markId: String(r[1]), time: iso_(r[2]), num: String(r[3]), note: String(r[4]), kind: r[5] === 'start' ? 'start' : 'mark', by: { userId: String(r[6]), name: String(r[7]) } }))
    .sort((a, b) => (a.time < b.time ? -1 : 1));
  const ev = readEvent_(event); // _m (ตำแหน่งแถว) ไม่ส่งออก
  return { ok: true, event: event, ticks: ticks, members: members, marks: marks,
    rundown: ev.rundown, roles: ev.roles, cur: ev.cur, calls: ev.calls, live: ev.live, serverTime: new Date().toISOString() };
}
function freshState_(event) {
  const s = readState_(event);
  putCache_('state:' + event, s);
  return s;
}
function stateCached_(event) {
  const hit = CacheService.getScriptCache().get('state:' + event);
  if (hit) return JSON.parse(hit);
  return freshState_(event);
}
function putCache_(key, obj) {
  const s = JSON.stringify(obj);
  if (s.length < 95000) CacheService.getScriptCache().put(key, s, STATE_CACHE_SEC);
}

/* ---------- utils ---------- */
function withLock_(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) return { ok: false, error: 'busy', message: 'ระบบกำลังบันทึกของคนอื่น ลองใหม่อีกครั้ง' };
  try { return fn(); } finally { lock.releaseLock(); }
}
function sheet_(name) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, TABS[name].length).setValues([TABS[name]]).setFontWeight('bold');
    sh.setFrozenRows(1);
    (TEXT_COLS[name] || []).forEach(a => sh.getRange(a).setNumberFormat('@'));
    (DATE_COLS[name] || []).forEach(a => sh.getRange(a).setNumberFormat(DATE_FMT));
  }
  return sh;
}
function rows_(sh, name) {
  const n = sh.getLastRow() - 1;
  return n < 1 ? [] : sh.getRange(2, 1, n, TABS[name].length).getValues();
}
function slug_(s) { s = String(s || '').trim().toLowerCase(); return SLUG_RE.test(s) ? s : ''; }
function iso_(v) { return v instanceof Date ? v.toISOString() : (v ? String(v) : null); }
/** กันสูตรแฝง: ข้อความที่ขึ้นต้นด้วย = + - @ จะถูกบันทึกเป็นข้อความธรรมดา */
function safe_(v) { v = String(v == null ? '' : v); return /^[=+\-@]/.test(v) ? "'" + v : v; }
function safeRow_(r) { return r.map(v => typeof v === 'string' ? safe_(v) : v); }
function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
