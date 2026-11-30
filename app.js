/* JAIFUU Shot List · LIFF app
   - ข้อมูลช็อตอ่านจาก events/<slug>.json (ทีมแก้บน GitHub ได้เอง)
   - สถานะติ๊ก/เทค/มอบงาน เก็บใน Google Sheet ผ่าน Apps Script (API_URL)
   - ทุกการแก้ไขเข้าคิวในเครื่องก่อน (ใช้ได้ตอนเน็ตไม่ดี) แล้วส่งเป็นชุด แต่ละรายการมี opId กันบันทึกซ้ำ
   - ถ้า config.js ยังไม่ได้ใส่ LIFF_ID / API_URL จะเป็นโหมดทดลอง เก็บในเครื่องนี้เท่านั้น */
(() => {
'use strict';

const CFG = window.SHOTLIST_CONFIG || {};
const DEMO = !CFG.LIFF_ID || !CFG.API_URL;
const POLL_MS = 10000;
const BATCH = 40;
const K = {
  queue: 'jfsl:queue:v1',
  session: 'jfsl:session:v1',
  relaunch: 'jfsl:relaunch',
  state: s => 'jfsl:state:' + s,
  event: s => 'jfsl:event:' + s,
  list: s => 'jfsl:list:' + s,
  filters: s => 'jfsl:filters:' + s,
  rules: s => 'jfsl:rules:' + s,
  demo: s => 'jfsl:demo:' + s,
};

/* ---------- helpers ---------- */
const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const jget = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } };
const jset = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage full or blocked */ } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
const HEX = /^#[0-9a-fA-F]{6}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SIZE = { WS: 'ภาพกว้าง', MS: 'ภาพกลาง', CU: 'ภาพใกล้', ECU: 'ใกล้มาก', DET: 'รายละเอียด', LOW: 'มุมต่ำ', AUD: 'เสียง' };
const PRI = { 1: 'ต้องมี', 2: 'ควรมี', 3: 'ถ้ามีโอกาส' };

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso); if (isNaN(d)) return '';
  const t = d.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? t : d.toLocaleDateString('th-TH', { day: 'numeric', month: 'short' }) + ' ' + t;
}
function fmtClock(ms) { return ms ? new Date(ms).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : ''; }
function fmtDate(s) { const d = new Date(s + 'T00:00:00'); return isNaN(d) ? s : d.toLocaleDateString('th-TH', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }); }
function mix(a, b, t) { // ผสมสี hex a กับ b สัดส่วน t ของ a
  const p = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
  const A = p(a), B = p(b);
  return '#' + A.map((v, i) => Math.round(v * t + B[i] * (1 - t)).toString(16).padStart(2, '0')).join('');
}
function avatar(u, cls = '') {
  const name = (u && u.name) || '?';
  const pic = u && u.picture && /^https:\/\//.test(u.picture) ? u.picture : '';
  if (pic) {
    const src = /line-scdn\.net/.test(pic) && !/\/(small|large)$/.test(pic) ? pic + '/small' : pic;
    return `<img class="av ${cls}" src="${esc(src)}" alt="" loading="lazy" referrerpolicy="no-referrer" data-i="${esc([...name][0] || '?')}">`;
  }
  return `<span class="av ${cls}" aria-hidden="true">${esc([...name][0] || '?')}</span>`;
}
document.addEventListener('error', e => { // รูปโปรไฟล์โหลดไม่ได้ → ใช้ตัวอักษรแรกแทน
  const img = e.target;
  if (img && img.tagName === 'IMG' && img.classList.contains('av')) {
    const s = document.createElement('span'); s.className = img.className; s.textContent = img.dataset.i || '?'; img.replaceWith(s);
  }
}, true);

/* ---------- app state ---------- */
const S = {
  slug: '', event: null, user: null,
  server: { ticks: {}, members: [] },
  queue: jget(K.queue, []),
  inflight: new Set(),
  filters: { mine: false, must: false, todo: false },
  lastSync: 0, net: 'unknown', authFail: false, joined: false,
  syncing: false, flushing: false, demoOffline: false,
  lastShotsHtml: '', lastPoll: 0, mode: '', evCallShown: 0,
};
const saveQueue = () => jset(K.queue, S.queue);

/* ---------- LIFF / auth ---------- */
const liffUrl = slug => `https://liff.line.me/${CFG.LIFF_ID}${slug ? '?e=' + encodeURIComponent(slug) : ''}${slug && isQuick(slug) && S.event && S.event.title ? '&t=' + encodeURIComponent(S.event.title) : ''}`;
const selfUrl = () => location.origin + location.pathname + (S.slug ? '?e=' + encodeURIComponent(S.slug) : '');
const inClient = () => !DEMO && liff.isInClient();

function freshIdToken() {
  if (DEMO) return 'demo';
  try {
    const t = liff.getIDToken(), d = liff.getDecodedIDToken();
    if (t && d && d.exp * 1000 > Date.now() + 60000) return t;
  } catch (e) { /* not ready */ }
  return null;
}
function validSession() {
  const s = jget(K.session, null);
  if (s && s.token && s.exp * 1000 > Date.now() + 60000 && S.user && s.sub === S.user.userId) return s.token;
  return null;
}
function saveSession(s) { if (s && s.token) jset(K.session, s); }
function authPayload() {
  if (DEMO) return { idToken: 'demo' };
  const idToken = freshIdToken(), session = validSession();
  if (!idToken && !session) return null;
  const p = {};
  if (idToken) p.idToken = idToken;
  if (session) p.session = session;
  return p;
}
function canRelaunch() {
  const last = +(sessionStorage.getItem(K.relaunch) || 0);
  return Date.now() - last > 3 * 60 * 1000;
}
function relogin() {
  try { sessionStorage.setItem(K.relaunch, String(Date.now())); } catch (e) { /* ignore */ }
  try { localStorage.removeItem(K.session); } catch (e) { /* ignore */ }
  if (DEMO) return location.reload();
  try { liff.logout(); } catch (e) { /* ignore */ }
  if (liff.isInClient()) location.href = liffUrl(S.slug); // เปิด LIFF ใหม่เพื่อรับ token ใหม่จากแอป LINE
  else liff.login({ redirectUri: selfUrl() });
}
function onAuthFail() {
  S.authFail = true;
  update();
  if (inClient() && canRelaunch()) {
    toast('กำลังต่ออายุการเข้าสู่ระบบ…');
    setTimeout(relogin, 800); // รายการที่รอส่งยังอยู่ในเครื่อง ส่งต่อหลังโหลดใหม่
  }
}

/* ---------- API ---------- */
async function http(url, opts = {}, ms = 20000) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, Object.assign({ redirect: 'follow', cache: 'no-store', signal: ctl.signal }, opts));
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}
const realApi = {
  state: slug => http(`${CFG.API_URL}?action=state&event=${encodeURIComponent(slug)}&_=${Date.now()}`),
  // text/plain = "simple request" ไม่มี CORS preflight ซึ่ง Apps Script ตอบไม่ได้
  post: body => http(CFG.API_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body) }),
};

/* โหมดทดลอง: จำลองเซิร์ฟเวอร์ใน localStorage ด้วยกติกาเดียวกับ Apps Script */
const DEMO_USER = { userId: 'Udemo-me', name: 'ฉัน (โหมดทดลอง)', picture: '' };
const DEMO_MATES = [{ userId: 'Udemo-a', name: 'ตากล้อง A', picture: '' }, { userId: 'Udemo-b', name: 'ตากล้อง B', picture: '' }];
const DEMO_RUNDOWN = [
  ['เปิดงาน', 'ไฟดับ รอเปิด', 1, 'WS', '', 'ค้างนิ่ง รอไฟขึ้น'], ['เปิดงาน', 'ไฟดับ รอเปิด', 5, 'MS', '', 'ยืนรอซ้ายเวที จับพิธีกร'],
  ['เปิดงาน', 'พิธีกรขึ้นเวที', 5, 'MS', 'PL', 'ตามพิธีกรขึ้นทางซ้าย'], ['เปิดงาน', 'พิธีกรขึ้นเวที', 2, 'WS', '', 'เห็นเวทีทั้งหมด'],
  ['เพลง 1', 'อินโทร', 3, 'CU', '', 'มือกับระฆัง'], ['เพลง 1', 'อินโทร', 1, 'WS', '', ''],
  ['เพลง 1', 'ท่อนกลาง', 2, 'WS', 'ZO', 'ซูมออก เห็นทั้งวง'], ['เพลง 1', 'ท่อนกลาง', 4, 'MS', '', 'วาทยกร'],
  ['เพลง 1', 'จบเพลง', 1, 'WS', '', 'ค้างจนเสียงปรบมือเงียบ'], ['เพลง 1', 'จบเพลง', 5, 'MS', '', 'เตรียมจับพิธีกร ขึ้นทางซ้าย'],
];
const demoApi = {
  load(slug) { return Object.assign({ ticks: {}, members: DEMO_MATES.slice(), seen: [], marks: [] }, jget(K.demo(slug), {})); },
  out(slug, db) {
    const marks = db.marks.filter(m => !m.deleted).sort((a, b) => (a.time < b.time ? -1 : 1));
    return { ok: true, event: slug, ticks: db.ticks, members: db.members, marks, rundown: db.rundown || [], roles: db.roles || {},
      cur: typeof db.cur === 'number' ? db.cur : -1, calls: db.calls || {}, live: db.live || '', store: db.store || null, serverTime: new Date().toISOString() };
  },
  async state(slug) {
    await sleep(120); if (S.demoOffline) throw new Error('offline');
    return this.out(slug, this.load(slug));
  },
  async post(body) {
    await sleep(250); if (S.demoOffline) throw new Error('offline');
    const user = DEMO_USER, now = new Date().toISOString();
    if (body.action === 'join') {
      const db = this.load(body.event);
      if (!db.members.some(m => m.userId === user.userId)) db.members.unshift(user);
      jset(K.demo(body.event), db);
      return { ok: true, state: this.out(body.event, db) };
    }
    if (body.action === 'show') {
      const db = this.load(body.event); db.rundown = db.rundown || []; db.roles = db.roles || {}; db.calls = db.calls || {};
      if (typeof db.cur !== 'number') db.cur = -1;
      const dirs = Object.keys(db.roles).filter(k => db.roles[k] === 'dir');
      const isDir = db.roles[user.userId] === 'dir' || !dirs.length, t = Date.now();
      const send = (cam, size, move, note, urgent, cue, label, i) => { db.calls[cam] = { cam, id: t * 100 + (i || 0), size, move, note, urgent: !!urgent, cue, label, at: t, ack: null, by: user.name }; };
      const op = body.op;
      if (op !== 'role' && op !== 'ack' && !isDir) return { ok: false, error: 'forbidden', message: 'เฉพาะผู้กำกับ' };
      if (op === 'role') db.roles[body.userId] = body.role;
      else if (op === 'go') {
        const gs = JF.groups(db.rundown); if (db.cur >= gs.length - 1) return { ok: false, message: 'จบคิวแล้ว' };
        db.cur++; const g = gs[db.cur]; g.rows.forEach((r, i) => send(r.cam, r.size, r.move, r.note, false, db.cur, g.seg + ' · ' + g.cue, i));
      } else if (op === 'back') db.cur = Math.max(-1, db.cur - 1);
      else if (op === 'reset') { db.cur = -1; db.calls = {}; }
      else if (op === 'call') (body.cams || []).forEach((c, i) => send(c, body.size || '', body.move || '', body.note || '', body.urgent, null, '', i));
      else if (op === 'ack') { const c = db.calls[body.cam]; if (!c || c.id !== body.id) return { ok: false, message: 'คำสั่งนี้เก่าแล้ว' }; c.ack = c.ack || t; }
      else if (op === 'store') { const folder = String(body.folder || '').trim().slice(0, 200), name = String(body.name || '').trim().slice(0, 120); db.store = folder || name ? { folder, name } : null; }
      else if (op === 'times') { const gs = JF.groups(db.rundown); (body.times || []).forEach((x, k) => { const g = gs[body.from + k]; if (g) g.rows.forEach(r => { r.at = Math.round(x * 10) / 10; }); }); }
      else if (op === 'live') { let u = String(body.url || '').trim().replace(/\/+$/, ''); if (u && !/^https?:\/\//i.test(u)) u = 'http://' + u; if (u && !/^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/i.test(u)) return { ok: false, message: 'ที่อยู่ไม่ถูกต้อง ใส่แบบ 192.168.1.50' }; if (/^http:\/\/[^:]+$/i.test(u)) u += ':8080'; db.live = u; }
      else if (op === 'seed') db.rundown = DEMO_RUNDOWN.map(r => ({ seg: r[0], cue: r[1], cam: r[2], size: r[3], move: r[4], note: r[5] }));
      jset(K.demo(body.event), db);
      return { ok: true, state: this.out(body.event, db) };
    }
    if (body.action === 'ops') {
      const applied = [], rejected = [];
      for (const op of body.ops || []) {
        const db = this.load(op.event);
        if (db.seen.includes(op.opId)) { applied.push(op.opId); continue; }
        if (op.type === 'mark' || op.type === 'markEdit' || op.type === 'markDel') {
          const v = op.value || {}; let m = db.marks.find(x => x.markId === v.markId);
          if (op.type === 'mark') { if (!m) db.marks.push({ markId: v.markId, time: new Date(v.time).toISOString(), num: v.num || '', note: v.note || '', kind: v.kind === 'start' ? 'start' : 'mark', by: { userId: user.userId, name: user.name } }); }
          else if (!m) { rejected.push({ opId: op.opId, reason: 'ไม่พบเวลาที่จดไว้' }); continue; }
          else if (op.type === 'markEdit') Object.assign(m, { num: v.num || '', note: v.note || '', kind: v.kind === 'start' ? 'start' : 'mark' });
          else m.deleted = true;
          db.seen.push(op.opId); jset(K.demo(op.event), db); applied.push(op.opId); continue;
        }
        const t = db.ticks[op.shotId] || { done: false, takes: 0, assignee: null, by: null, doneAt: null, updatedAt: null };
        if (op.type === 'done') { const v = !!op.value; if (t.done !== v) { t.done = v; t.by = { ...user }; t.doneAt = v ? now : null; } }
        else if (op.type === 'takes') t.takes = Math.max(0, (t.takes || 0) + (op.value | 0));
        else if (op.type === 'files') t.files = String(op.value || '').trim().slice(0, 300);
        else if (op.type === 'assign') {
          if (!op.value) t.assignee = null;
          else { const m = db.members.find(x => x.userId === op.value); if (!m) { rejected.push({ opId: op.opId, reason: 'ไม่พบสมาชิก' }); continue; } t.assignee = { userId: m.userId, name: m.name }; }
        }
        t.updatedAt = now; db.ticks[op.shotId] = t; db.seen.push(op.opId); jset(K.demo(op.event), db); applied.push(op.opId);
      }
      return { ok: true, applied, rejected, state: this.out(body.event, this.load(body.event)) };
    }
    return { ok: false, error: 'bad_request' };
  },
};
const api = DEMO ? demoApi : realApi;

/* ---------- view model: server state + pending queue ---------- */
const members = () => {
  const list = (S.server.members || []).slice();
  if (S.user && !list.some(m => m.userId === S.user.userId)) list.unshift(S.user);
  return list;
};
const memberOf = id => members().find(m => m.userId === id);

function viewOf(shotId) {
  const b = S.server.ticks[shotId] || {};
  const v = { done: !!b.done, takes: b.takes || 0, by: b.by || null, doneAt: b.doneAt || null, assignee: b.assignee || null, files: b.files || '', pending: false };
  for (const op of S.queue) {
    if (op.event !== S.slug || op.shotId !== shotId) continue;
    v.pending = true;
    if (op.type === 'done') { if (v.done !== op.value) { v.done = op.value; v.by = S.user; v.doneAt = new Date(op.at).toISOString(); } }
    else if (op.type === 'takes') v.takes = Math.max(0, v.takes + op.value);
    else if (op.type === 'assign') v.assignee = op.value ? (memberOf(op.value) || { userId: op.value, name: '…' }) : null;
    else if (op.type === 'files') v.files = op.value || '';
  }
  if (v.assignee) { const m = memberOf(v.assignee.userId); if (m) v.assignee = { ...v.assignee, picture: m.picture, name: v.assignee.name || m.name }; }
  return v;
}

/* เวลาที่จดไว้ (marks) = จากเซิร์ฟเวอร์ + ที่ยังรอส่ง */
function viewMarks() {
  const map = new Map((S.server.marks || []).map(m => [m.markId, Object.assign({}, m)]));
  for (const op of S.queue) {
    if (op.event !== S.slug) continue;
    const v = op.value || {};
    if (op.type === 'mark') { if (!map.has(v.markId)) map.set(v.markId, { markId: v.markId, time: new Date(v.time).toISOString(), num: v.num || '', note: v.note || '', kind: v.kind || 'mark', by: S.user, pending: true }); }
    else if (op.type === 'markEdit') { const m = map.get(v.markId); if (m) Object.assign(m, { num: v.num, note: v.note, kind: v.kind, pending: true }); }
    else if (op.type === 'markDel') map.delete(v.markId);
  }
  return [...map.values()].sort((a, b) => (a.time < b.time ? -1 : 1));
}
const opKey = o => o.shotId || (o.value && o.value.markId) || o.opId;

function enqueue(type, shotId, value) {
  const key = shotId || (value && value.markId);
  const waiting = o => o.event === S.slug && opKey(o) === key && !S.inflight.has(o.opId);
  if (type === 'markEdit') { // ยังไม่ได้ส่งตอนสร้าง → แก้ในรายการเดิมเลย
    const c = S.queue.find(o => o.type === 'mark' && waiting(o));
    if (c) { Object.assign(c.value, { num: value.num, note: value.note, kind: value.kind }); saveQueue(); update(); scheduleFlush(); return c; }
  }
  if (type === 'markDel' && S.queue.some(o => o.type === 'mark' && waiting(o))) { // ยังไม่เคยส่ง → ลบทิ้งในเครื่อง
    S.queue = S.queue.filter(o => !waiting(o)); saveQueue(); update(); return null;
  }
  // ค่า done/assign/markEdit เป็นค่าสุดท้าย (ไม่ใช่สลับ) จึงทับรายการเก่าที่ยังไม่ได้ส่งได้
  if (type !== 'takes' && type !== 'mark') S.queue = S.queue.filter(o => !(o.type === type && waiting(o)));
  const op = { opId: uid(), event: S.slug, shotId: shotId || undefined, type, value, at: Date.now() };
  S.queue.push(op); saveQueue(); update(); scheduleFlush();
  return op;
}

/* ---------- sync ---------- */
let flushTimer = 0;
function scheduleFlush() { clearTimeout(flushTimer); flushTimer = setTimeout(flush, 350); }

function applyServer(st) {
  if (!st || st.event !== S.slug) return;
  S.server = { ticks: st.ticks || {}, members: st.members || [], marks: st.marks || [],
    rundown: st.rundown || [], roles: st.roles || {}, cur: typeof st.cur === 'number' ? st.cur : -1, calls: st.calls || {}, live: st.live || '', store: st.store || null };
  jset(K.state(S.slug), S.server);
}

async function join() {
  const auth = authPayload(); if (!auth) { onAuthFail(); return; }
  try {
    const r = await api.post(Object.assign({ action: 'join', event: S.slug }, auth));
    if (r.ok) { S.joined = true; S.authFail = false; saveSession(r.session); applyServer(r.state); }
    else if (r.error === 'auth') onAuthFail();
  } catch (e) { S.net = 'down'; }
}

async function flush() {
  if (S.flushing || !S.queue.length) return;
  const auth = authPayload(); if (!auth) { onAuthFail(); return; }
  S.flushing = true;
  const batch = S.queue.slice(0, BATCH);
  batch.forEach(o => S.inflight.add(o.opId));
  let again = false;
  try {
    const r = await api.post(Object.assign({ action: 'ops', event: S.slug, ops: batch }, auth));
    saveSession(r.session);
    if (!r.ok) {
      if (r.error === 'auth') onAuthFail();
      else toast('ส่งไม่สำเร็จ: ' + (r.message || r.error));
    } else {
      S.authFail = false;
      const gone = new Set((r.applied || []).concat((r.rejected || []).map(x => x.opId)));
      S.queue = S.queue.filter(o => !gone.has(o.opId)); saveQueue();
      if (r.rejected && r.rejected.length) toast(`ระบบไม่รับ ${r.rejected.length} รายการ: ${r.rejected[0].reason || ''}`);
      applyServer(r.state);
      S.net = 'ok'; S.lastSync = Date.now();
      again = S.queue.length > 0;
    }
  } catch (e) { S.net = 'down'; }
  finally { batch.forEach(o => S.inflight.delete(o.opId)); S.flushing = false; update(); }
  if (again) return flush();
}

async function sync() {
  if (S.syncing || !S.slug) return;
  S.lastPoll = Date.now();
  S.syncing = true; update();
  try {
    if (!S.joined && !S.authFail) await join();
    await flush();
    if (!S.flushing) {
      const st = await api.state(S.slug);
      if (st.ok) { applyServer(st); S.lastSync = Date.now(); S.net = 'ok'; if (urlParam('export') === 'md' && !S.exported) { S.exported = true; setTimeout(() => { update(); exportMd(); }, 300); } }
    }
  } catch (e) { S.net = 'down'; }
  finally { S.syncing = false; update(); }
}

/* ---------- theme + icons ---------- */
/* สีเริ่มต้น = แบรนด์ใจฟู (Design System "JAIFUU") งานไหนใส่ theme ใน event JSON จะใช้สีของงานนั้นแทน */
const BRAND = { primary: '#14141f', accent: '#f2a900', accent2: '#ffc857', alert: '#b3261e', icon: 'bell' };
const TH = Object.assign({}, BRAND);
function applyTheme(t) {
  t = t || {};
  const root = document.documentElement, r = root.style;
  for (const k of ['primary', 'accent', 'accent2', 'alert']) TH[k] = HEX.test(t[k] || '') ? t[k] : BRAND[k];
  TH.icon = t.icon || BRAND.icon;
  const m = $('meta[name=theme-color]');
  if (!HEX.test(t.primary || '')) { // ไม่มีสีประจำงาน: ใช้สีแบรนด์จาก style.css ตรงๆ
    ['--primary', '--accent', '--accent2', '--alert', '--paper-l', '--line-l', '--done-l', '--bg-d', '--paper-d', '--line-d', '--done-d'].forEach(v => r.removeProperty(v));
    root.removeAttribute('data-themed');
    if (m) m.content = BRAND.primary;
    return;
  }
  const p = TH.primary;
  r.setProperty('--primary', p); r.setProperty('--accent', TH.accent); r.setProperty('--accent2', TH.accent2); r.setProperty('--alert', TH.alert);
  r.setProperty('--paper-l', mix(p, '#ffffff', .05)); r.setProperty('--line-l', mix(p, '#ffffff', .16)); r.setProperty('--done-l', mix(p, '#ffffff', .11));
  r.setProperty('--bg-d', mix(p, '#080808', .14)); r.setProperty('--paper-d', mix(p, '#141414', .24)); r.setProperty('--line-d', mix(p, '#262626', .32)); r.setProperty('--done-d', mix(p, '#121212', .42));
  root.setAttribute('data-themed', '');
  if (m) m.content = p;
}
/* รูปประจำหมวด: ชื่อรูปใส่ใน theme.icon หรือ sections[].icon ของ event JSON */
const ICONS = {
  bell: { d: 'M18 96 C18 52 28 22 50 20 C72 22 82 52 82 96 Z', top: 20, bot: 96,
    under: () => '<rect x="44" y="2" width="12" height="20" rx="4" fill="#8a6a1c"/>',
    over: (a, b) => `<ellipse cx="50" cy="98" rx="36" ry="8" fill="${a}"/><circle cx="50" cy="108" r="6" fill="${b}"/>` },
  star: { d: 'M50 10 L62 44 L97 44 L69 65 L80 100 L50 79 L20 100 L31 65 L3 44 L38 44 Z', top: 10, bot: 100 },
  heart: { d: 'M50 104 C20 82 6 64 6 44 C6 28 18 16 32 16 C40 16 46 20 50 27 C54 20 60 16 68 16 C82 16 94 28 94 44 C94 64 80 82 50 104 Z', top: 16, bot: 104 },
  circle: { d: 'M50 16 A44 44 0 1 1 49.99 16 Z', top: 16, bot: 104 },
  camera: { d: 'M8 44 Q8 36 16 36 L30 36 L37 24 L63 24 L70 36 L84 36 Q92 36 92 44 L92 94 Q92 102 84 102 L16 102 Q8 102 8 94 Z', top: 24, bot: 102,
    over: (a, b) => `<circle cx="50" cy="68" r="17" fill="none" stroke="${b}" stroke-width="4"/>` },
  mic: { d: 'M36 22 Q36 8 50 8 Q64 8 64 22 L64 62 Q64 76 50 76 Q36 76 36 62 Z', top: 8, bot: 76,
    over: a => `<path d="M26 56 Q26 90 50 90 Q74 90 74 56" fill="none" stroke="${a}" stroke-width="4"/><rect x="47" y="90" width="6" height="14" fill="${a}"/><rect x="34" y="104" width="32" height="6" rx="3" fill="${a}"/>` },
};
let svgSeq = 0;
function iconSvg(name, f) {
  const ic = ICONS[name] || ICONS.bell, h = Math.max(0, Math.min(1, f || 0));
  const y = ic.bot - h * (ic.bot - ic.top), id = 'ic' + (svgSeq++);
  return `<svg viewBox="0 0 100 120" aria-hidden="true"><defs><clipPath id="${id}"><rect x="0" y="${y.toFixed(1)}" width="100" height="${(120 - y).toFixed(1)}"/></clipPath></defs>${ic.under ? ic.under() : ''}<path d="${ic.d}" fill="rgba(255,255,255,.12)" stroke="${TH.accent}" stroke-width="3"/><path d="${ic.d}" fill="url(#gold)" clip-path="url(#${id})"/>${ic.over ? ic.over(TH.accent, TH.accent2) : ''}</svg>`;
}
const goldDefs = () => `<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs><linearGradient id="gold" x1="0" x2="1"><stop offset="0" stop-color="${TH.accent}"/><stop offset=".5" stop-color="${TH.accent2}"/><stop offset="1" stop-color="${mix(TH.accent, '#000000', .85)}"/></linearGradient></defs></svg>`;

function frame(sz) {
  const p = { WS: [44, 40, 7], MS: [42, 46, 14], CU: [42, 58, 26], ECU: [42, 70, 40], LOW: [42, 50, 16] }[sz];
  const F = c => `style="fill:var(--${c})"`;
  let g = '<rect x="1" y="1" width="82" height="58" rx="5" style="fill:var(--paper);stroke:var(--line)"/>';
  if (sz === 'DET' || sz === 'ECU') g += `<path d="M30 46 C30 30 34 20 42 18 C50 20 54 30 54 46 Z" ${F('accent')}/><rect x="39" y="10" width="6" height="9" rx="2" ${F('mute')}/><ellipse cx="42" cy="47" rx="14" ry="3" ${F('accent2')}/>`;
  else if (sz === 'AUD') g += `<rect x="34" y="14" width="16" height="24" rx="8" ${F('accent')}/><path d="M27 32 a15 15 0 0 0 30 0" style="stroke:var(--mute);fill:none" stroke-width="3"/><rect x="40" y="46" width="4" height="8" ${F('mute')}/>`;
  else if (p) {
    const [cx, by, r] = p, n = sz === 'WS' ? 5 : 1;
    for (let i = 0; i < n; i++) { const x = n > 1 ? 14 + i * 14 : cx; g += `<circle cx="${x}" cy="${by - r * 1.6}" r="${r * .55}" ${F('primary')}/><path d="M${x - r} 60 Q${x - r} ${by - r * .6} ${x} ${by - r * .7} Q${x + r} ${by - r * .6} ${x + r} 60 Z" ${F('primary')}/>`; }
    if (sz === 'LOW') g += '<path d="M8 6 L76 6" style="stroke:var(--accent2)" stroke-width="3"/>';
  }
  return `<svg class="frame" viewBox="0 0 84 60" aria-hidden="true">${g}</svg>`;
}

/* ---------- pages ---------- */
const app = $('#app');
function page(html) { app.innerHTML = html; S.lastShotsHtml = ''; }
function coverHtml(ev, extra = '') {
  return `<header class="cover band"><div class="wrap">
   <div class="topline"><a href="${esc(location.pathname)}">‹ งานทั้งหมด</a>${S.user ? `<span class="me">${avatar(S.user)}<span>${esc(S.user.name)}</span></span>` : ''}</div>
   <h1>${ev.quick ? 'Event list' : 'Shot List'} · ${esc(ev.title)}</h1>
   ${ev.intro ? `<p>${esc(ev.intro)}</p>` : ''}
   <div class="meta">${(ev.tags || [ev.client].filter(Boolean)).map(t => `<span>${esc(t)}</span>`).join('')}${ev.date ? `<span>${esc(fmtDate(ev.date))}</span>` : ''}</div>
   ${extra}</div></header>`;
}
function renderError(title, msg, retry) {
  page(`<header class="cover band"><div class="wrap"><h1>${esc(title)}</h1>${msg ? `<p>${esc(msg)}</p>` : ''}</div></header>
   <main class="band"><div class="wrap">${retry ? '<button class="btn" data-act="reload">ลองใหม่</button> ' : ''}<a class="btn" href="${esc(location.pathname)}">ไปหน้ารวมงาน</a></div></main>`);
}

async function showIndex() {
  applyTheme({});
  document.title = 'JAIFUU Shot List';
  let list = [];
  try { list = (await http('events/index.json', {}, 15000)).events || []; } catch (e) { return renderError('โหลดรายการงานไม่ได้', 'ตรวจสอบอินเทอร์เน็ต แล้วลองใหม่', true); }
  const today = new Date().toISOString().slice(0, 10);
  const up = list.filter(e => (e.date || '') >= today).sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  const past = list.filter(e => (e.date || '') < today).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  const card = (e, old) => SLUG.test(e.slug || '') ? `<a class="evcard${old ? ' past' : ''}" href="?e=${encodeURIComponent(e.slug)}"><i style="background:${HEX.test(e.color || '') ? e.color : TH.primary}"></i><span><b>${esc(e.title)}</b><small>${esc([e.client, e.date && fmtDate(e.date)].filter(Boolean).join(' · '))}</small></span></a>` : '';
  page(`<header class="cover band"><div class="wrap"><img class="brandlogo" src="assets/jaifuu_color-dark.svg" alt="ใจฟู" width="120" height="86"><h1>Shot List</h1><p>เลือกงานที่จะถ่าย ติ๊กช็อตที่ถ่ายแล้ว ทุกคนในทีมเห็นพร้อมกัน</p></div></header>
   ${DEMO ? demoBanner() : ''}
   <main class="band"><div class="wrap">
    <div class="card quickstart"><h2>เริ่มงานที่หน้างาน</h2><p>ไม่ต้องเตรียมไฟล์ล่วงหน้า ใช้ Event list สั่งกล้องอย่างเดียว เริ่มแล้วกด "ชวนทีมเข้างาน" ส่งลิงก์เข้ากลุ่ม</p>
     <label for="qs-name">ชื่องาน</label><input id="qs-name" maxlength="80" autocomplete="off" placeholder="เช่น นมัสการวันอาทิตย์">
     <button class="btn primary" data-act="quick">เริ่มงาน</button></div>
    <h2>งานที่กำลังจะถึง</h2><div class="events">${up.map(e => card(e)).join('') || '<p class="empty">ยังไม่มีงาน</p>'}</div>
    ${past.length ? `<h2 class="sec">งานที่ผ่านมา</h2><div class="events">${past.map(e => card(e, true)).join('')}</div>` : ''}
   </div></main>`);
}

function renderLogin() {
  page(`${coverHtml(S.event)}
   <main class="band"><div class="wrap"><div class="card">
    <h2>เข้าสู่ระบบก่อนใช้งาน</h2>
    <p>ใช้บัญชี LINE เพื่อให้ทีมเห็นว่าใครถ่ายช็อตไหนแล้ว ระบบใช้แค่ชื่อและรูปโปรไฟล์ LINE ของคุณ</p>
    <button class="btn line" data-act="login">เข้าสู่ระบบด้วย LINE</button>
   </div></div></main>`);
}

function demoBanner() {
  return `<div class="banner demo"><div class="wrap"><span><b>โหมดทดลอง</b> ยังไม่ได้ใส่ LIFF_ID / API_URL ใน config.js ข้อมูลเก็บในเครื่องนี้เท่านั้น</span>${S.slug ? `<button class="chip" data-act="demo-net" aria-pressed="${S.demoOffline}">จำลองเน็ตหลุด</button>` : ''}</div></div>`;
}

function renderEventShell() {
  const ev = S.event;
  document.title = (ev.quick ? 'Event list · ' : 'Shot List · ') + ev.title;
  document.body.classList.toggle('quick', !!ev.quick);
  S.filters = Object.assign(S.filters, jget(K.filters(S.slug), {}));
  const rulesOpen = jget(K.rules(S.slug), true);
  const lists = jget(K.list(S.slug), {});
  const listHtml = (arr, pre) => (arr || []).map((t, i) => `<label><input type="checkbox" data-list="${pre}${i}" ${lists[pre + i] ? 'checked' : ''}><span>${esc(t)}</span></label>`).join('');
  const n = Math.min((ev.sections || []).length || 1, 6);
  page(`${coverHtml(ev, `<div class="bells" id="bells" style="--n:${n}"></div>`)}
   <div id="banner"></div>
   <div class="bar"><div class="wrap">
    <div class="meter" aria-hidden="true"><i id="meter"></i></div>
    <span class="pct" id="pct"></span>
    <button class="share" data-act="share">${ev.quick ? 'ชวนทีมเข้างาน' : 'ส่งสรุปเข้ากลุ่ม'}</button>
    <div class="modes" role="tablist" aria-label="โหมด">
     <button class="mode" role="tab" data-mode="shots">Shot List</button>
     <button class="mode" role="tab" data-mode="event">Event list</button>
    </div>
    <div class="chips" role="group" aria-label="ตัวกรอง">
     <button class="chip" data-f="all">ทั้งหมด</button>
     <button class="chip" data-f="mine">ช็อตของฉัน</button>
     <button class="chip" data-f="must">ต้องมี</button>
     <button class="chip" data-f="todo">ยังไม่ได้ถ่าย</button>
    </div>
    <div class="status" id="status" aria-live="polite"></div>
   </div></div>
   <main class="band"><div class="wrap">
    <div id="eventview" class="ev"></div>
    <div id="shotsview">
    ${(ev.notes && ev.notes.length) || (ev.spec && ev.spec.length) ? `<details class="rulesbox" id="rules" ${rulesOpen ? 'open' : ''}><summary><h2>${esc(ev.notesTitle || 'กฎการถ่าย')}</h2></summary>
     ${ev.notesIntro ? `<p class="lead">${esc(ev.notesIntro)}</p>` : ''}
     <div class="rules">${(ev.notes || []).map(r => Array.isArray(r) ? `<div class="rule"><b>${esc(r[0])}</b><span>${esc(r[1] || '')}</span></div>` : `<div class="rule"><span>${esc(r)}</span></div>`).join('')}</div>
     ${ev.spec && ev.spec.length ? `<table class="spec">${ev.spec.map(r => `<tr><td>${esc(r[0])}</td><td>${esc(r[1])}</td></tr>`).join('')}</table>` : ''}
    </details>` : ''}
    <section class="storebox" id="storebox"></section>
    <div id="shots"></div>
    <section class="sec" id="sec-marks"><h2>เวลาที่จดไว้</h2>
     <p class="lead">กดปุ่ม "จดเวลา" มุมขวาล่างตอนมีจังหวะสำคัญ เวลามาจากนาฬิกามือถือ (ตั้งเวลากล้องให้ตรงกับมือถือไว้แล้ว) ถ้าจด "จุดเริ่มไลฟ์" ไว้ จะคำนวณเวลาในไฟล์ไลฟ์ให้ด้วย</p>
     <div id="marks"></div>
     <div class="row-btn"><button class="btn" data-act="mcopy">คัดลอกทั้งหมด</button><button class="btn" data-act="mshare">ส่งเข้ากลุ่ม</button></div>
    </section>
    ${ev.gear && ev.gear.length ? `<section class="sec" id="sec-gear"><h2>อุปกรณ์ก่อนออกจากบ้าน</h2><p class="lead">รายการนี้ติ๊กแยกของแต่ละคน เก็บในเครื่องนี้</p><div class="list">${listHtml(ev.gear, 'g')}</div></section>` : ''}
    ${ev.checkout && ev.checkout.length ? `<section class="sec" id="sec-out"><h2>ก่อนกลับจากงาน</h2><div class="list">${listHtml(ev.checkout, 'o')}</div></section>` : ''}
    <section class="sec foot">
     <span>ช็อตที่ติ๊กซิงก์กับ Google Sheet ของทีม ประวัติทุกการเปลี่ยนแปลงอยู่ในแท็บ log</span>
     <span><button class="btn primary" data-act="mdexport">Export .md</button> <button class="btn" data-act="mdcopy">คัดลอก .md</button> <button class="btn" data-act="sync">ซิงก์ตอนนี้</button>${!DEMO && !liff.isInClient() ? ' <button class="btn" data-act="logout">ออกจากระบบ</button>' : ''}</span>
    </section>
    </div>
   </div></main>
   <div id="evcall" class="evcall" hidden role="alertdialog" aria-live="assertive"></div>
   <button class="fab" data-act="mark" aria-label="จดเวลาตอนนี้"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="13" r="8" fill="none" stroke="currentColor" stroke-width="2.2"/><path d="M12 9v4l2.5 2.5M9.5 2.5h5" stroke="currentColor" stroke-width="2.2" fill="none" stroke-linecap="round"/></svg>จดเวลา</button>`);
}

/* ---------- จดเวลา ---------- */
const hms = iso => new Date(iso).toLocaleTimeString('en-GB', { hour12: false });
function dur(ms) {
  const s = Math.floor(Math.abs(ms) / 1000);
  return (ms < 0 ? '−' : '+') + Math.floor(s / 3600) + ':' + String(Math.floor(s / 60) % 60).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}
/** เวลาในไฟล์ไลฟ์ = นับจาก "จุดเริ่มไลฟ์" ล่าสุดที่อยู่ก่อนเวลานี้ */
function offsetOf(m, list) {
  if (m.kind === 'start') return '';
  const t = new Date(m.time).getTime();
  const st = list.filter(x => x.kind === 'start' && new Date(x.time).getTime() <= t).pop();
  return st ? dur(t - new Date(st.time).getTime()) : '';
}
function marksHtml() {
  const list = viewMarks();
  if (!list.length) return '<p class="empty">ยังไม่ได้จดเวลา</p>';
  return '<ol class="marks">' + list.slice().reverse().map(m => {
    const off = offsetOf(m, list);
    return `<li><button class="mrow${m.kind === 'start' ? ' start' : ''}" data-act="medit" data-mid="${esc(m.markId)}">
     <span class="mt">${esc(hms(m.time))}</span>
     <span class="mo">${m.kind === 'start' ? 'เริ่มไลฟ์' : esc(off)}</span>
     <span class="mn">${m.num ? '<b>#' + esc(m.num) + '</b> ' : ''}${esc(m.note)}</span>
     <small>${esc(m.by ? m.by.name : '')}${m.pending ? ' · <span class="wait">รอส่ง</span>' : ''}</small></button></li>`;
  }).join('') + '</ol>';
}
function marksText() {
  const list = viewMarks(), ev = S.event;
  const lines = [`เวลาที่จดไว้ · ${ev.title}${ev.date ? ' · ' + fmtDate(ev.date) : ''}`, '(เวลาตามนาฬิกามือถือ = เวลาในกล้อง · +ชม:นาที:วิ = เวลาในไฟล์ไลฟ์)', ''];
  list.forEach(m => {
    const off = offsetOf(m, list);
    lines.push([hms(m.time), m.kind === 'start' ? '▶ เริ่มไลฟ์' : off, m.num ? '#' + m.num : '', m.note, m.by ? `(${m.by.name})` : ''].filter(Boolean).join('  '));
  });
  return lines.join('\n');
}
const msheet = $('#msheet');
$('#fform').addEventListener('submit', e => { e.preventDefault(); saveFiles($('#f-files').value); });
$('#fsheet').addEventListener('click', e => {
  if (e.target === $('#fsheet')) return $('#fsheet').close();
  const b = e.target.closest('[data-fact]'); if (!b) return;
  if (b.dataset.fact === 'close') $('#fsheet').close();
  else if (b.dataset.fact === 'rule') { const s = S.event.shots.find(x => x.id === filesFor); const f = $('#f-files'); f.value = (f.value.trim() ? f.value.trim() + ', ' : '') + fileName(s); f.focus(); }
});
let editing = null;
function openMark(mid, fresh) {
  const m = viewMarks().find(x => x.markId === mid); if (!m) return;
  editing = mid;
  $('#m-time').textContent = hms(m.time);
  const off = offsetOf(m, viewMarks());
  $('#m-off').textContent = fresh ? 'บันทึกเวลาแล้ว ใส่เลขหรือโน้ตเพิ่มได้' + (off ? ` · ในไฟล์ไลฟ์ ${off}` : '') : (off ? `ในไฟล์ไลฟ์ ${off} · ` : '') + 'จดโดย ' + (m.by ? m.by.name : '');
  $('#m-num').value = m.num || ''; $('#m-note').value = m.note || ''; $('#m-start').checked = m.kind === 'start';
  const del = $('[data-mact=del]'); del.textContent = 'ลบ'; delete del.dataset.sure;
  if (msheet.showModal) msheet.showModal(); else msheet.setAttribute('open', '');
}
$('#mform').addEventListener('submit', e => {
  e.preventDefault();
  const m = viewMarks().find(x => x.markId === editing);
  const v = { markId: editing, num: $('#m-num').value.trim().slice(0, 20), note: $('#m-note').value.trim().slice(0, 200), kind: $('#m-start').checked ? 'start' : 'mark' };
  if (m && (m.num !== v.num || m.note !== v.note || m.kind !== v.kind)) enqueue('markEdit', null, v);
  msheet.close();
});
msheet.addEventListener('click', e => {
  if (e.target === msheet) return msheet.close();
  const b = e.target.closest('[data-mact]'); if (!b) return;
  if (b.dataset.mact === 'close') msheet.close();
  else if (b.dataset.mact === 'del') {
    if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = 'กดอีกครั้งเพื่อลบ'; return; }
    enqueue('markDel', null, { markId: editing }); msheet.close(); toast('ลบเวลาที่จดแล้ว');
  }
});
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* fallback */ }
  const ta = document.createElement('textarea'); ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  let ok = false; try { ok = document.execCommand('copy'); } catch (e) { /* ignore */ }
  ta.remove(); return ok;
}
function shareText(text) {
  const url = 'https://line.me/R/share?text=' + encodeURIComponent(text.slice(0, 4900));
  if (!DEMO && liff.isInClient()) liff.openWindow({ url, external: false });
  else window.open(url, '_blank', 'noopener');
}

function filtered(sec) {
  const me = S.user && S.user.userId, f = S.filters;
  return S.event.shots.filter(s => s.sec === sec.id).filter(s => {
    const v = viewOf(s.id);
    if (f.mine && !(v.assignee && v.assignee.userId === me)) return false;
    if (f.must && s.pri !== 1) return false;
    if (f.todo && v.done) return false;
    return true;
  });
}

/* ---------- ที่เก็บไฟล์ + ชื่อไฟล์ ---------- */
// กฎของงาน: ผู้กำกับตั้งในแอป (เก็บใน Sheet) ถ้ายังไม่ตั้ง ใช้ค่า "files" ในไฟล์งาน
const DEF_NAME = ''; // ไม่มีชื่อเริ่มต้น: ผู้กำกับค่อยกำหนดเองถ้าต้องการ
const storeOf = () => (S.server && S.server.store) || (S.event && S.event.files) || {};
const ymd = () => ((S.event && S.event.date) || new Date().toISOString().slice(0, 10)).replace(/-/g, '');
function fileName(s, v) {
  const tpl = storeOf().name || DEF_NAME;
  if (!tpl) return '';
  return tpl.replace(/\{date\}/g, ymd()).replace(/\{shot\}/g, s.id).replace(/\{event\}/g, S.slug)
    .replace(/\{take\}/g, String(Math.max(1, (v || viewOf(s.id)).takes || 0)).padStart(2, '0'));
}
function storeHtml() {
  const st = storeOf(), dir = isDirector();
  if (S.storeEdit && dir) return `<h2>ที่เก็บไฟล์ของงานนี้</h2>
    <label class="fld"><span>เก็บที่</span><input id="st-folder" maxlength="200" autocomplete="off" value="${esc(st.folder || '')}" placeholder="เช่น SSD JAIFUU-01 / 20261129_Handbell / CAM2"></label>
    <label class="fld"><span>ตั้งชื่อไฟล์</span><input id="st-name" maxlength="120" autocomplete="off" value="${esc(st.name || '')}" placeholder="เว้นว่างได้ เช่น {date}_CAM2_{shot}_T{take}"></label>
    <p class="lead">ใช้ได้: {date} วันที่งาน · {shot} รหัสช็อต · {take} เลขเทค · {event} รหัสงาน</p>
    <div class="row-btn"><button class="btn" data-act="storecancel">ยกเลิก</button><button class="btn primary" data-act="storesave">บันทึก</button></div>`;
  return `<h2>ที่เก็บไฟล์ของงานนี้</h2>
    <p><b>เก็บที่:</b> ${st.folder ? esc(st.folder) : '<span class="mute">ยังไม่ได้กำหนด</span>'}<br><b>ตั้งชื่อไฟล์:</b> ${st.name ? `<code>${esc(st.name)}</code>` : '<span class="mute">ยังไม่ได้กำหนด</span>'}</p>
    <p class="lead">ถ่ายเสร็จแล้วแตะ "ไฟล์" ใต้ช็อต ใส่ชื่อไฟล์จริงจากกล้อง (เช่น C0012.MP4) แล้ว Export .md ส่งให้คนตัดต่อ</p>
    ${dir ? '<button class="btn" data-act="storeedit">กำหนดที่เก็บ/ชื่อไฟล์</button>' : ''}`;
}
let filesFor = '';
function openFiles(id) {
  const s = S.event.shots.find(x => x.id === id); if (!s) return;
  const v = viewOf(id), st = storeOf(); filesFor = id;
  $('#f-shot').textContent = s.title;
  const fn = fileName(s, v);
  $('#f-rule').innerHTML = `เก็บที่: <b>${esc(st.folder || 'ยังไม่ได้กำหนด')}</b>${fn ? `<br>ตั้งชื่อ: <code>${esc(fn)}</code>` : ''}`;
  $('[data-fact=rule]').hidden = !fn;
  $('#f-files').value = v.files || '';
  const fs = $('#fsheet'); if (fs.showModal) fs.showModal(); else fs.setAttribute('open', '');
}
function saveFiles(val) {
  const v = viewOf(filesFor), val2 = String(val || '').trim().slice(0, 300);
  if (val2 !== (v.files || '')) enqueue('files', filesFor, val2);
  $('#fsheet').close();
}

/* ---------- Export .md (ให้คนตัดต่อ / Claude ใช้ต่อ) ---------- */
const mdc = s => String(s == null ? '' : s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
function buildMd() {
  const ev = S.event, st = storeOf(), shots = ev.shots || [], marks = viewMarks();
  const done = shots.filter(s => viewOf(s.id).done).length;
  const L = [`# Shot List · ${ev.title}`, ''];
  L.push(`- รหัสงาน: \`${S.slug}\``);
  if (ev.client) L.push(`- ลูกค้า: ${ev.client}`);
  if (ev.date) L.push(`- วันที่งาน: ${ev.date}`);
  L.push(`- ส่งออกเมื่อ: ${new Date().toLocaleString('sv-SE').slice(0, 16)}`, `- ถ่ายแล้ว: ${done}/${shots.length}`, '');
  L.push('## ที่เก็บไฟล์', '', `- เก็บที่: ${st.folder || '(ยังไม่ได้กำหนด)'}`, `- กฎตั้งชื่อ: ${st.name ? '`' + st.name + '`' : '(ยังไม่ได้กำหนด)'}`, '');
  if (shots.length) {
    L.push('## ช็อต', '');
    for (const sec of ev.sections || []) {
      const items = shots.filter(s => s.sec === sec.id); if (!items.length) continue;
      L.push(`### ${sec.name}`, '', '| รหัส | ช็อต | ความสำคัญ | สถานะ | เทค | ชื่อตามกฎ | ไฟล์จริง | ถ่ายโดย | เวลา | วิธีถ่าย |', '|---|---|---|---|---|---|---|---|---|---|');
      for (const s of items) {
        const v = viewOf(s.id);
        L.push(`| ${mdc(s.id)} | ${mdc(s.title)} | ${mdc(PRI[s.pri] || '')} | ${v.done ? 'ถ่ายแล้ว' : 'ยังไม่ถ่าย'} | ${v.takes} | ${mdc(fileName(s, v))} | ${mdc(v.files)} | ${mdc(v.done && v.by ? v.by.name : '')} | ${v.done && v.doneAt ? mdc(fmtTime(v.doneAt)) : ''} | ${mdc(s.how)} |`);
      }
      L.push('');
    }
    const miss = shots.filter(s => s.pri === 1 && !viewOf(s.id).done);
    L.push('## ช็อตต้องมีที่ยังขาด', '', ...(miss.length ? miss.map(s => `- ${s.id} ${s.title}`) : ['- ครบแล้ว']), '');
  }
  if (marks.length) {
    L.push('## เวลาที่จดไว้', '', '| เวลา | ในไฟล์ไลฟ์ | เลข | โน้ต | จุดเริ่มไลฟ์ | จดโดย |', '|---|---|---|---|---|---|');
    marks.forEach(m => L.push(`| ${hms(m.time)} | ${mdc(offsetOf(m, marks) || '')} | ${mdc(m.num)} | ${mdc(m.note)} | ${m.kind === 'start' ? 'ใช่' : ''} | ${mdc(m.by ? m.by.name : '')} |`));
    L.push('');
  }
  const gs = JFX.groups(S.server.rundown || []);
  if (gs.length) {
    L.push('## คิว Event list', '', '| ช่วง | คิว | เวลาในเพลง | ภาพออก | คำสั่งกล้อง |', '|---|---|---|---|---|');
    gs.forEach(g => {
      const r0 = g.rows.find(r => typeof r.at === 'number'), pg = g.rows.find(r => r.pgm);
      L.push(`| ${mdc(g.seg)} | ${mdc(g.cue)} | ${r0 ? mss(r0.at * 1000) : ''} | ${pg ? 'กล้อง ' + pg.pgm + (pg.mix ? ' (Mix)' : '') : ''} | ${mdc(g.rows.map(r => `กล้อง ${r.cam} ${JFX.shortText(r)}${r.note ? ' ' + r.note : ''}`).join(' / '))} |`);
    });
    L.push('');
  }
  return L.join('\n');
}
async function copyText(text, msg) {
  try { await navigator.clipboard.writeText(text); toast(msg); }
  catch (e) { const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select(); try { document.execCommand('copy'); toast(msg); } catch (x) { toast('คัดลอกไม่ได้'); } ta.remove(); }
}
function exportMd() {
  const name = `${S.slug}_shotlist_${new Date().toISOString().slice(0, 10)}.md`, text = buildMd();
  if (!DEMO && liff.isInClient()) { // แอป LINE ดาวน์โหลดไฟล์ไม่ได้: คัดลอกไว้ แล้วเปิดในเบราว์เซอร์ให้ดาวน์โหลด
    copyText(text, 'คัดลอก Markdown แล้ว กำลังเปิดเบราว์เซอร์เพื่อดาวน์โหลดไฟล์');
    liff.openWindow({ url: selfUrl() + (selfUrl().includes('?') ? '&' : '?') + 'export=md', external: true });
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  a.download = name; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  toast('ดาวน์โหลด ' + name + ' แล้ว');
}

function shotHtml(s) {
  const v = viewOf(s.id), me = S.user && S.user.userId;
  const mine = v.assignee && v.assignee.userId === me;
  const fmt = s.fmt && s.fmt !== '—' ? `<span class="tag">${s.fmt === 'both' ? '16:9 + 9:16' : esc(s.fmt)}</span>` : '';
  const asg = v.assignee
    ? `<button class="asg set" data-act="assign" data-id="${esc(s.id)}" aria-label="เปลี่ยนคนรับช็อตนี้">${avatar(v.assignee, 'sm')}<span>${mine ? 'ของฉัน' : 'มอบให้ ' + esc(v.assignee.name)}</span></button>`
    : `<button class="asg" data-act="assign" data-id="${esc(s.id)}"><span class="plus" aria-hidden="true">+</span><span>มอบให้…</span></button>`;
  const who = v.done && v.by ? `<div class="who"><b>ถ่ายแล้ว</b> · ${avatar(v.by, 'sm')} ${esc(v.by.name)}${v.doneAt ? ' · ' + esc(fmtTime(v.doneAt)) : ''}${v.pending ? ' <span class="wait">รอส่ง</span>' : ''}</div>`
    : (v.pending ? '<div class="who"><span class="wait">รอส่ง</span></div>' : '');
  return `<article class="shot${v.done ? ' done' : ''}${mine ? ' mine' : ''}" id="shot-${esc(s.id)}">
   <button class="tick" data-act="tick" data-id="${esc(s.id)}" aria-pressed="${v.done}" aria-label="ถ่ายแล้ว: ${esc(s.title)}"><svg viewBox="0 0 24 24"><path d="M4 12.5l5 5L20 6.5" stroke="#fff" stroke-width="3.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
   ${frame(s.size)}
   <div><h3><button class="ttl" data-act="assign" data-id="${esc(s.id)}">${esc(s.title)}</button></h3>
    ${s.how ? `<p class="how">${esc(s.how)}</p>` : ''}
    <div class="tags"><span class="tag p${s.pri}">${PRI[s.pri] || ''}</span>${SIZE[s.size] ? `<span class="tag">${SIZE[s.size]}</span>` : ''}${s.dur && s.dur !== '—' ? `<span class="tag">${esc(s.dur)}</span>` : ''}${fmt}</div>
    <div class="row2">${asg}<span class="cnt"><button data-act="minus" data-id="${esc(s.id)}" aria-label="ลดจำนวนเทค" ${v.takes ? '' : 'disabled'}>−</button><output>${v.takes} เทค</output><button data-act="plus" data-id="${esc(s.id)}" aria-label="เพิ่มจำนวนเทค">+</button></span></div>
    ${who}
    <button class="filebtn${v.files ? ' set' : ''}" data-act="files" data-id="${esc(s.id)}"><span class="k">ไฟล์</span><span>${v.files ? esc(v.files) : fileName(s, v) ? 'ตั้งชื่อ ' + esc(fileName(s, v)) + ' · แตะใส่ไฟล์จริง' : 'แตะใส่ชื่อไฟล์'}</span></button>
   </div></article>`;
}

function update() {
  if (!S.event || !$('#shots')) return;
  const ev = S.event, shots = ev.shots;
  // shots (อัปเดตเฉพาะเมื่อเปลี่ยน เพื่อไม่ให้โฟกัส/ตำแหน่งเลื่อนหาย)
  let html = '';
  for (const sec of ev.sections || []) {
    const items = filtered(sec);
    html += `<section class="sec" id="sec-${esc(sec.id)}"><h2>${esc(sec.name)}</h2>${sec.note ? `<p>${esc(sec.note)}</p>` : ''}`;
    html += items.length ? items.map(shotHtml).join('') : '<div class="empty">ไม่มีช็อตในตัวกรองนี้</div>';
    html += '</section>';
  }
  if (html !== S.lastShotsHtml) { $('#shots').innerHTML = html; S.lastShotsHtml = html; }
  const sb = $('#storebox'), sbh = storeHtml(); if (sb && sb.dataset.h !== sbh) { sb.innerHTML = sbh; sb.dataset.h = sbh; }
  const mh = marksHtml(), mb = $('#marks');
  if (mb && mb.dataset.h !== mh) { mb.innerHTML = mh; mb.dataset.h = mh; }
  svgSeq = 0;
  // progress + bells
  const done = shots.filter(s => viewOf(s.id).done).length;
  $('#meter').style.width = (shots.length ? done / shots.length * 100 : 0) + '%';
  $('#pct').textContent = `ถ่ายแล้ว ${done}/${shots.length}`;
  const bells = goldDefs() + (ev.sections || []).map(sec => {
    const ids = shots.filter(s => s.sec === sec.id), d = ids.filter(s => viewOf(s.id).done).length;
    return `<button class="bell" data-go="${esc(sec.id)}" aria-label="${esc(sec.name)} ถ่ายแล้ว ${d} จาก ${ids.length}">${iconSvg(sec.icon || TH.icon, ids.length ? d / ids.length : 0)}<b>${esc(sec.name)}</b><small>${d}/${ids.length}</small></button>`;
  }).join('');
  const b = $('#bells'); if (b.dataset.h !== bells) { b.innerHTML = bells; b.dataset.h = bells; }
  // filters
  const any = S.filters.mine || S.filters.must || S.filters.todo;
  document.querySelectorAll('[data-f]').forEach(c => c.setAttribute('aria-pressed', String(c.dataset.f === 'all' ? !any : !!S.filters[c.dataset.f])));
  updateStatus();
  renderEventList();
}

function updateStatus() {
  const st = $('#status'); if (!st) return;
  const mine = new Set(S.queue.map(o => o.event + '|' + opKey(o))).size, parts = []; // นับเป็นจำนวนช็อต/เวลาที่จด
  if (S.net === 'down' || !navigator.onLine) parts.push('<span class="warn">ออฟไลน์ ยังส่งไม่ได้</span>');
  if (mine) parts.push(`<span class="pend">รอส่ง ${mine} รายการ</span>`);
  if (S.syncing || S.flushing) parts.push('<span>กำลังซิงก์…</span>');
  else if (S.lastSync) parts.push(`<span>ซิงก์ล่าสุด ${fmtClock(S.lastSync)}</span>`);
  else parts.push('<span>ยังไม่ได้ซิงก์</span>');
  const html = parts.join('');
  if (st.innerHTML !== html) st.innerHTML = html;
  const bn = $('#banner');
  if (bn) {
    let h = DEMO ? demoBanner() : '';
    if (S.authFail && !DEMO) h += `<div class="banner"><div class="wrap"><span>การเข้าสู่ระบบหมดอายุ${mine ? ` มี ${mine} รายการรอส่ง (ยังอยู่ในเครื่อง ไม่หาย)` : ''}</span><button data-act="relogin">เข้าสู่ระบบใหม่</button></div></div>`;
    if (bn.dataset.h !== h) { bn.innerHTML = h; bn.dataset.h = h; }
  }
}

/* ---------- assign sheet ---------- */
const sheet = $('#sheet');
function openAssign(id) {
  const s = S.event.shots.find(x => x.id === id); if (!s) return;
  const v = viewOf(id), cur = v.assignee && v.assignee.userId, me = S.user.userId;
  $('#sheet-shot').textContent = s.title;
  const list = members().slice().sort((a, b) => (b.userId === me) - (a.userId === me));
  $('#sheet-list').innerHTML = list.map(m => `<button type="button" class="pick" data-pick="${esc(m.userId)}" data-id="${esc(id)}" aria-current="${m.userId === cur}">${avatar(m)}<span>${esc(m.name)}</span>${m.userId === me ? '<small>ฉัน</small>' : ''}</button>`).join('')
    + `<button type="button" class="pick" data-pick="" data-id="${esc(id)}" aria-current="${!cur}"><span class="av" aria-hidden="true">–</span><span>ไม่มอบให้ใคร</span></button>`
    + '<p class="sheet-note">รายชื่อมาจากคนที่เคยเปิดแอปของงานนี้ ถ้ายังไม่มีชื่อ ให้เพื่อนเปิดลิงก์ในกลุ่มก่อน</p>';
  if (sheet.showModal) sheet.showModal(); else sheet.setAttribute('open', '');
}
sheet.addEventListener('click', e => {
  if (e.target === sheet) return sheet.close();
  const p = e.target.closest('[data-pick]'); if (!p) return;
  const v = viewOf(p.dataset.id), cur = (v.assignee && v.assignee.userId) || '';
  if (p.dataset.pick !== cur) enqueue('assign', p.dataset.id, p.dataset.pick);
  sheet.close();
});

/* ---------- share summary ---------- */
function summary() {
  const ev = S.event, shots = ev.shots, secName = Object.fromEntries((ev.sections || []).map(s => [s.id, s.name]));
  const done = shots.filter(s => viewOf(s.id).done).length;
  const missing = shots.filter(s => s.pri === 1 && !viewOf(s.id).done);
  const pct = shots.length ? Math.round(done / shots.length * 100) : 0;
  const link = DEMO ? '' : liffUrl(S.slug);
  if (ev.quick) return { quick: true, done: 0, total: 0, pct: 0, missing: [], link, text: [`Event list · ${ev.title}`, 'กดลิงก์เข้างาน แล้วเลือกหน้าที่ของคุณ (กล้องไหน / ผู้กำกับ)', link ? '' : null, link ? 'เข้างาน: ' + link : null].filter(x => x !== null).join('\n') };
  const lines = [`Shot List · ${ev.title}`, `ถ่ายแล้ว ${done}/${shots.length} (${pct}%)`];
  if (missing.length) {
    lines.push(`ยังขาดช็อตต้องมี ${missing.length} ช็อต:`);
    missing.slice(0, 15).forEach(s => lines.push(`• ${s.title}${secName[s.sec] ? ` (${secName[s.sec]})` : ''}`));
    if (missing.length > 15) lines.push(`และอีก ${missing.length - 15} ช็อต`);
  } else lines.push('ช็อตต้องมีครบแล้ว');
  if (link) lines.push('', 'เปิดดู: ' + link);
  return { done, total: shots.length, pct, missing, link, text: lines.join('\n') };
}
function flexMessage(sm) {
  if (sm.quick) return { type: 'flex', altText: `Event list · ${S.event.title}`, contents: { type: 'bubble',
    header: { type: 'box', layout: 'vertical', backgroundColor: TH.primary, paddingAll: '16px', contents: [
      { type: 'text', text: 'Event list', color: '#FFFFFFCC', size: 'xs' },
      { type: 'text', text: S.event.title, color: '#FFFFFF', weight: 'bold', size: 'lg', wrap: true }] },
    body: { type: 'box', layout: 'vertical', contents: [{ type: 'text', text: 'กดเข้างาน แล้วเลือกหน้าที่ของคุณ', size: 'sm', wrap: true }] },
    footer: { type: 'box', layout: 'vertical', contents: [{ type: 'button', style: 'primary', color: TH.primary, height: 'sm', action: { type: 'uri', label: 'เข้างาน', uri: sm.link } }] } } };
  const rows = sm.missing.slice(0, 10).map(s => ({ type: 'text', text: '• ' + s.title, size: 'sm', wrap: true, color: '#333333' }));
  if (sm.missing.length > 10) rows.push({ type: 'text', text: `และอีก ${sm.missing.length - 10} ช็อต`, size: 'xs', color: '#888888' });
  const bubble = {
    type: 'bubble',
    header: { type: 'box', layout: 'vertical', backgroundColor: TH.primary, paddingAll: '16px', contents: [
      { type: 'text', text: 'Shot List', color: '#FFFFFFCC', size: 'xs' },
      { type: 'text', text: S.event.title, color: '#FFFFFF', weight: 'bold', size: 'lg', wrap: true }] },
    body: { type: 'box', layout: 'vertical', spacing: 'sm', contents: [
      { type: 'text', text: `ถ่ายแล้ว ${sm.done}/${sm.total} · ${sm.pct}%`, weight: 'bold', size: 'md' },
      { type: 'box', layout: 'vertical', height: '8px', backgroundColor: '#EEEEEE', cornerRadius: '4px', margin: 'sm',
        contents: [{ type: 'box', layout: 'vertical', width: Math.max(sm.pct, 1) + '%', height: '8px', backgroundColor: TH.accent, contents: [{ type: 'filler' }] }] },
      { type: 'text', text: sm.missing.length ? `ยังขาดช็อตต้องมี ${sm.missing.length} ช็อต` : 'ช็อตต้องมีครบแล้ว', size: 'sm', weight: 'bold', color: sm.missing.length ? TH.alert : '#1A7F4B', margin: 'lg' },
      ...rows] },
  };
  if (sm.link) bubble.footer = { type: 'box', layout: 'vertical', contents: [{ type: 'button', style: 'primary', color: TH.primary, height: 'sm', action: { type: 'uri', label: 'เปิด Shot List', uri: sm.link } }] };
  return { type: 'flex', altText: sm.text.slice(0, 390), contents: bubble };
}
async function share() {
  const sm = summary();
  if (!DEMO && liff.isApiAvailable('shareTargetPicker')) {
    for (const msg of [flexMessage(sm), { type: 'text', text: sm.text.slice(0, 4900) }]) {
      try {
        const r = await liff.shareTargetPicker([msg], { isMultiple: true });
        if (r) toast('ส่งสรุปแล้ว');
        return; // ผู้ใช้กดยกเลิก = ไม่ต้องลองวิธีอื่น
      } catch (e) { /* ลองแบบถัดไป */ }
    }
  }
  const url = 'https://line.me/R/share?text=' + encodeURIComponent(sm.text);
  if (!DEMO && liff.isInClient()) liff.openWindow({ url, external: false });
  else window.open(url, '_blank', 'noopener');
}

/* ---------- Event list: หน้าผู้กำกับ หน้ากล้องไลฟ์ จัดหน้าที่ (ผ่าน Google Sheet ช้าราว 3 วิ) ---------- */
const JFX = window.JF; // รูปขนาดภาพ ลูกศร และการจัดกลุ่มคิว (cues.js)
const myRole = () => ((S.server.roles || {})[S.user && S.user.userId]) || '';
const myCam = () => { const r = myRole(); return r.startsWith('cam') ? +r.slice(3) : 0; };
const hasDirector = () => Object.values(S.server.roles || {}).includes('dir');
const isDirector = () => myRole() === 'dir' || !hasDirector();
const pollMs = () => { const r = myRole(); return r === 'dir' || r.startsWith('cam') ? 3000 : POLL_MS; };
const EV = { cams: new Set(), size: '', move: '', note: '', resetAt: 0, liveEdit: false };
// ที่อยู่ไฟแทลลี่: ผู้กำกับตั้งในแอป (เก็บใน Sheet) ถ้ายังไม่ตั้ง ใช้ค่าจากไฟล์งาน
/* จับเวลาตอนซ้อม + เลื่อนคิวอัตโนมัติ (ทำงานบนมือถือผู้กำกับ ต้องเปิดแอปค้างไว้) */
const AUTO = { mode: '', seg: '', from: 0, to: 0, times: [], t0: 0, busy: false, lock: null };
const AUTO_LEAD = 3000; // ส่งก่อนถึงท่อนจริง 3 วิ ชดเชยเวลาที่คำสั่งเดินทางผ่าน Sheet
const mss = ms => { const s = Math.max(0, Math.round(ms / 1000)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
function songAt(gs, i) {
  if (!gs[i]) return null;
  let from = i, to = i;
  while (from > 0 && gs[from - 1].seg === gs[i].seg) from--;
  while (to < gs.length - 1 && gs[to + 1].seg === gs[i].seg) to++;
  const times = gs.slice(from, to + 1).map(g => { const r = g.rows.find(x => typeof x.at === 'number'); return r ? r.at : null; });
  return { seg: gs[i].seg, from, to, times, ready: times.every(x => x !== null) };
}
// เพลงที่ปุ่มจับเวลา/อัตโนมัติใช้: เพลงถัดไปถ้าคิวต่อไปคือต้นเพลง ไม่งั้นเพลงที่กำลังเล่น
function autoSong(gs, cur) {
  const nx = gs[cur + 1];
  if (nx && (cur < 0 || gs[cur].seg !== nx.seg)) return Object.assign(songAt(gs, cur + 1), { start: true });
  return cur >= 0 ? Object.assign(songAt(gs, cur), { start: false }) : null;
}
async function autoWake(on) {
  try {
    if (on && navigator.wakeLock && !AUTO.lock) AUTO.lock = await navigator.wakeLock.request('screen');
    if (!on && AUTO.lock) { AUTO.lock.release(); AUTO.lock = null; }
  } catch (e) { /* ignore */ }
}
function autoStop(msg) { AUTO.mode = ''; autoWake(false); if (msg) toast(msg); renderEventList(); }
function autoHtml(gs, cur) {
  const s = autoSong(gs, cur);
  if (AUTO.mode === 'rec') {
    const n = AUTO.times.length, g = gs[AUTO.from + n];
    return `<div class="ev-card ev-auto rec"><b>จับเวลา: ${esc(AUTO.seg)}</b><p class="ev-hint">เปิดเพลงแล้วแตะปุ่มใหญ่ตอนเริ่มเพลง จากนั้นแตะทุกครั้งที่ถึงท่อนใหม่ (ยังไม่ส่งคำสั่งให้กล้อง)</p>
      <div class="ev-autoclock" id="ev-autoclock">${n ? '' : 'รอเริ่ม'}</div>
      <button class="ev-gobtn" data-ev="rectap">${n ? 'ถึงแล้ว' : 'เริ่ม (กดพร้อมเพลง)'}<small>${esc(g ? g.cue : '')}</small></button>
      <ol class="ev-times">${AUTO.times.map((x, k) => `<li>${mss(x * 1000)} · ${esc(gs[AUTO.from + k].cue)}</li>`).join('')}</ol>
      <button class="btn" data-ev="autostop">ยกเลิก</button></div>`;
  }
  if (AUTO.mode === 'play') {
    return `<div class="ev-card ev-auto play"><b>อัตโนมัติ: ${esc(AUTO.seg)}</b><div class="ev-autoclock" id="ev-autoclock"></div>
      <p class="ev-hint">วงเล่นไม่ตรง กด ถัดไป / ◀ แทรกได้ เวลาจะนับต่อจากท่อนนั้น</p><button class="btn" data-ev="autostop">หยุดอัตโนมัติ</button></div>`;
  }
  if (!s) return '';
  const len = s.ready ? s.times[s.times.length - 1] : 0;
  return `<div class="ev-card ev-auto"><b>${esc(s.seg)}</b><p class="ev-hint">${s.ready ? `จับเวลาไว้แล้ว ${s.times.length} ท่อน (ท่อนสุดท้ายเริ่มที่ ${mss(len * 1000)})` : 'ยังไม่ได้จับเวลา จับครั้งเดียวตอนซ้อม แล้วให้คิวเลื่อนเองได้'}</p>
    <div class="ev-row">${s.ready ? `<button class="btn primary" data-ev="autoplay">${s.start ? '▶ เริ่มเพลงอัตโนมัติ' : '▶ เลื่อนอัตโนมัติต่อ'}</button>` : ''}<button class="btn" data-ev="autorec">${s.ready ? 'จับเวลาใหม่' : 'จับเวลาตอนซ้อม'}</button></div></div>`;
}
function autoTick() {
  const el = $('#ev-autoclock');
  if (AUTO.mode === 'rec') { if (el && AUTO.times.length) el.textContent = mss(Date.now() - AUTO.t0); return; }
  if (AUTO.mode !== 'play' || !S.server) return;
  const gs = JFX.groups(S.server.rundown || []), cur = S.server.cur, nx = cur + 1, ms = Date.now() - AUTO.t0;
  if (cur > AUTO.to || cur < AUTO.from - 1 || !gs[AUTO.to] || gs[AUTO.to].seg !== AUTO.seg) return autoStop('ออกจากเพลงแล้ว หยุดอัตโนมัติ');
  if (nx > AUTO.to) { if (el) el.textContent = `${mss(ms)} · ท่อนสุดท้ายแล้ว`; if (ms > AUTO.times[AUTO.times.length - 1] * 1000 + 15000) autoStop('จบเพลง หยุดอัตโนมัติ'); return; }
  const due = AUTO.times[nx - AUTO.from] * 1000;
  if (el) el.textContent = `${mss(ms)} · ถัดไป "${gs[nx].cue}" ใน ${mss(due - ms)}`;
  if (ms >= due - AUTO_LEAD && !AUTO.busy) { AUTO.busy = true; showOp('go').finally(() => { AUTO.busy = false; }); }
}
setInterval(autoTick, 250);
// กดถัดไป/ย้อนเองระหว่างอัตโนมัติ: นับเวลาต่อจากท่อนที่กดไป
function autoReanchor() {
  if (AUTO.mode !== 'play' || !S.server) return;
  const c = S.server.cur;
  if (c < AUTO.from || c > AUTO.to) return autoStop('ออกจากเพลงแล้ว หยุดอัตโนมัติ');
  AUTO.t0 = Date.now() - AUTO.times[c - AUTO.from] * 1000;
}
const liveUrl = () => (S.server && S.server.live) || (S.event.live && S.event.live.url) || '';
const PRESETS_EV = ['เน้นวาทยกร', 'มือกับระฆัง', 'หน้าผู้ชม', 'วงเด็ก', 'เตรียมโค้งคำนับ', 'กลับมาที่เวที', 'ค้างนิ่ง'];
function currentMode() {
  if (S.event && S.event.quick) return 'event';
  if (S.mode) return S.mode;
  const saved = jget('jfsl:mode:' + S.slug, '');
  if (saved) return saved;
  const r = myRole();
  return r === 'dir' || r.startsWith('cam') ? 'event' : 'shots';
}
function camList() {
  const set = new Set((S.server.rundown || []).map(r => +r.cam).filter(Boolean));
  Object.values(S.server.roles || {}).forEach(r => { if (r.startsWith('cam')) set.add(+r.slice(3)); });
  if (!set.size) [1, 2, 3, 4, 5].forEach(c => set.add(c));
  return [...set].sort((a, b) => a - b);
}
function openUrl(url) {
  if (!/^https?:\/\//.test(url || '')) return;
  if (!DEMO && liff.isInClient()) liff.openWindow({ url, external: true });
  else window.open(url, '_blank', 'noopener');
}
async function showOp(op, data) {
  const auth = authPayload(); if (!auth) { onAuthFail(); return { ok: false }; }
  try {
    const r = await api.post(Object.assign({ action: 'show', event: S.slug, op }, data || {}, auth));
    saveSession(r.session);
    if (r.ok) { applyServer(r.state); S.lastSync = Date.now(); S.net = 'ok'; update(); }
    else if (r.error === 'auth') onAuthFail();
    else toast(r.message || 'ทำไม่สำเร็จ');
    return r;
  } catch (e) { toast('ส่งไม่ได้ เช็กอินเทอร์เน็ต'); return { ok: false }; }
}
const setHtml = (el, html) => { if (el && el.dataset.h !== html) { el.innerHTML = html; el.dataset.h = html; } };
const cmdLine = c => `${esc(JFX.shortText(c))}${c.note ? ' · ' + esc(c.note) : ''}`;

function renderEventList() {
  const box = $('#eventview'); if (!box || !S.user) return;
  const mode = currentMode();
  document.body.classList.toggle('mode-event', mode === 'event');
  document.querySelectorAll('[data-mode]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.mode === mode)));
  renderCamCall();
  if (!box.firstChild) box.innerHTML = '<div id="ev-role"></div><div id="ev-body"></div><div id="ev-call"></div><div id="ev-roles"></div>';
  const role = myRole(), cam = myCam(), sh = Object.assign({ rundown: [], roles: {}, cur: -1, calls: {} }, S.server), gs = JFX.groups(sh.rundown), cur = sh.cur;
  const live = liveUrl(), dir = isDirector();

  // หน้าที่ของฉัน
  const opts = [['', 'ยังไม่ได้เลือก'], ['insert', 'เก็บภาพ insert'], ...camList().map(c => ['cam' + c, `กล้องไลฟ์ ${c}`])];
  if (isDirector()) opts.push(['dir', 'ผู้กำกับ']);
  setHtml($('#ev-role'), `<div class="ev-card ev-me"><label for="ev-myrole">หน้าที่ของฉัน</label>
    <select id="ev-myrole" data-role-user="${esc(S.user.userId)}">${opts.map(([v, t]) => `<option value="${v}" ${role === v ? 'selected' : ''}>${esc(t)}</option>`).join('')}${role === 'dir' && !opts.some(o => o[0] === 'dir') ? '<option value="dir" selected>ผู้กำกับ</option>' : ''}</select>
    ${live ? `<button class="btn" data-ev="live">ไฟแทลลี่</button>` : ''}</div>
    ${live && S.event.live && S.event.live.wifi ? `<p class="ev-hint">ไฟแทลลี่ใช้ได้เมื่อต่อ Wi-Fi "${esc(S.event.live.wifi)}" เท่านั้น</p>` : live ? '<p class="ev-hint">ไฟแทลลี่ใช้ได้เมื่อต่อ Wi-Fi วงเดียวกับคอมที่ต่อ ATEM เท่านั้น</p>' : ''}
    ${dir && EV.liveEdit ? `<div class="ev-card ev-live"><label for="ev-live">ที่อยู่ไฟแทลลี่ (ดูจากหน้าต่างดำบนคอมที่ต่อ ATEM)</label>
      <input id="ev-live" inputmode="url" autocomplete="off" placeholder="เช่น 192.168.1.50" value="${esc(live.replace(/^http:\/\//, '').replace(/:8080$/, ''))}">
      <div class="ev-row"><button class="btn primary" data-ev="livesave">บันทึก</button><button class="btn" data-ev="livecancel">ยกเลิก</button></div></div>`
      : dir ? `<p class="ev-hint"><button class="linkbtn" data-ev="liveedit">${live ? 'แก้ที่อยู่ไฟแทลลี่' : 'ตั้งที่อยู่ไฟแทลลี่'}</button>${live ? ' · ' + esc(live) : ''}</p>` : ''}`);

  // สถานะคิวของแต่ละกล้องในคิวที่ i
  const chip = (i, r) => { const c = sh.calls[r.cam]; const st = c && c.cue === i ? (c.ack ? 'ok' : 'wait') : ''; return `<span class="ev-cmd ${st}">กล้อง ${r.cam} ${cmdLine(r)}${st === 'ok' ? ' ✓' : ''}</span>`; };
  const cueList = (onlyCam) => {
    let html = '', last = null;
    gs.forEach((g, i) => {
      const rows = onlyCam ? g.rows.filter(r => +r.cam === onlyCam) : g.rows;
      if (!rows.length) return;
      if (g.seg !== last) { html += `<li class="ev-seg">${esc(g.seg)}</li>`; last = g.seg; }
      const cls = i < cur ? 'past' : i === cur ? 'cur' : i === cur + 1 ? 'next' : '';
      const badge = cls === 'cur' ? 'กำลังออก' : cls === 'next' ? 'เตรียม' : '';
      html += `<li class="ev-cue ${cls}"><div class="h"><b>${esc(g.cue)}</b>${badge ? `<span class="ev-badge">${badge}</span>` : ''}</div><div class="ev-cmds">${rows.map(r => chip(i, r)).join('')}</div></li>`;
    });
    return html ? `<ol class="ev-cues">${html}</ol>` : '';
  };
  const nowLine = cur >= 0 && gs[cur] ? `<p class="ev-now">คิวตอนนี้: <b>${esc(gs[cur].seg)} · ${esc(gs[cur].cue)}</b>${gs[cur + 1] ? ` · ถัดไป: ${esc(gs[cur + 1].seg)} · ${esc(gs[cur + 1].cue)}` : ''}</p>` : '<p class="ev-now">ยังไม่เริ่มคิว</p>';
  const empty = `<div class="ev-card"><b>ยังไม่มีคิวของงานนี้</b><p class="ev-hint">พิมพ์คิวในแท็บ <b>rundown</b> ของ Google Sheet (คอลัมน์ event = <code>${esc(S.slug)}</code>, ช่วง, คิว, กล้อง, ขนาด, การเคลื่อน, โน้ต) 1 แถว = 1 กล้อง</p>${isDirector() ? '<button class="btn" data-ev="seed">ใส่คิวตัวอย่าง</button>' : ''}</div>`;

  let body = '';
  if (role === 'dir' || (!hasDirector() && role === '')) {
    const nx = gs[cur + 1];
    body = `<div class="ev-go"><button class="btn ev-back" data-ev="back" aria-label="ย้อนคิว">◀</button>
      <button class="ev-gobtn" data-ev="go" ${nx ? '' : 'disabled'}>ถัดไป<small>${nx ? esc(nx.seg + ' · ' + nx.cue) : 'จบคิวแล้ว'}</small></button></div>
      ${gs.length ? autoHtml(gs, cur) : ''}
      ${gs.length ? cueList(0) : empty}
      ${gs.length ? `<button class="btn ev-reset" data-ev="reset">${Date.now() - EV.resetAt < 4000 ? 'กดอีกครั้งเพื่อเริ่มใหม่' : 'เริ่มคิวใหม่จากต้น'}</button>` : ''}`;
  } else if (cam) {
    const c = sh.calls[cam];
    const mine = gs.map((g, i) => ({ g, i, r: g.rows.find(r => +r.cam === cam) })).filter(x => x.r);
    const nx = mine.find(x => x.i > cur);
    let strips = '';
    if (c) {
      const fresh = Date.now() < (EV.newUntil || 0), m = JFX.MOVES[c.move];
      strips += `<div class="ev-frame${fresh ? ' new' : ''}"><div class="lbl">${fresh ? (c.urgent ? 'เรียกด่วน!' : c.label ? 'ถึงคิวแล้ว' : 'คำสั่งใหม่จากผู้กำกับ') : 'มุมกล้องของคุณตอนนี้'}</div>
        <div class="pics">${c.size ? `<div class="pic">${JFX.art(c.size)}<b>${c.size}</b><small>${JFX.SIZES[c.size] || ''}</small></div>` : ''}${m ? `<div class="pic mv">${JFX.moveArt(c.move)}<b>${m[0]}</b><small>${m[1]}</small></div>` : ''}</div>
        ${c.note ? `<div class="nt">${esc(c.note)}</div>` : ''}<div class="meta">${esc(c.label || 'จากผู้กำกับ ' + (c.by || ''))}</div></div>`;
    }
    if (nx) strips += `<div class="ev-strip sb"><span class="k">เตรียม</span>${nx.r.size ? JFX.art(nx.r.size) : ''}${nx.r.move ? JFX.moveArt(nx.r.move) : ''}<span><b>${esc(JFX.cmdText(nx.r) || 'เรียก')}</b> ${esc(nx.r.note)}<small>${esc(nx.g.seg + ' · ' + nx.g.cue)}</small></span></div>`;
    body = `<h2 class="ev-h">กล้อง ${cam}</h2>${nowLine}${strips}${gs.length ? `<h3 class="ev-sub">คิวของกล้อง ${cam} (${mine.length})</h3>${cueList(cam) || '<p class="ev-hint">ยังไม่มีคิวของกล้องนี้</p>'}` : empty}`;
  } else {
    body = `${nowLine}<div class="ev-card"><b>${role === 'insert' ? 'คุณเก็บภาพ insert' : 'เลือกหน้าที่ของคุณด้านบน'}</b>${S.event.quick ? '' : '<p class="ev-hint">ภาพ insert ติ๊กในแท็บ Shot List ส่วนคิวด้านล่างไว้ดูว่าโชว์อยู่ช่วงไหน</p><button class="btn" data-mode="shots">ไป Shot List</button>'}</div>${gs.length ? cueList(0) : ''}`;
  }
  setHtml($('#ev-body'), body);

  // สั่งกล้องเอง + จัดหน้าที่ (เฉพาะผู้กำกับ)
  if (role === 'dir' || (!hasDirector() && role === '')) {
    const camsHtml = camList().map(c => `<button class="ev-opt cam" data-ev="cam" data-cam="${c}" aria-pressed="${EV.cams.has(c)}">${c}</button>`).join('')
      + `<button class="ev-opt cam" data-ev="camall" aria-pressed="${EV.cams.size === camList().length}">ทุกกล้อง</button>`;
    const sizes = Object.entries(JFX.SIZES).map(([k, t]) => `<button class="ev-opt sz" data-ev="size" data-v="${k}" aria-pressed="${EV.size === k}">${JFX.art(k)}${k}<small>${t}</small></button>`).join('')
      + `<button class="ev-opt sz" data-ev="size" data-v="" aria-pressed="${!EV.size}">${JFX.art('')}ไม่ระบุ<small>เรียกเฉยๆ</small></button>`;
    const moves = Object.entries(JFX.MOVES).map(([k, m]) => `<button class="ev-opt sz" data-ev="move" data-v="${k}" aria-pressed="${EV.move === k}">${JFX.moveArt(k)}${m[0]}<small>${m[1]}</small></button>`).join('')
      + `<button class="ev-opt sz" data-ev="move" data-v="" aria-pressed="${!EV.move}">${JFX.moveArt('')}นิ่ง<small>ไม่ขยับ</small></button>`;
    const calls = Object.values(sh.calls || {}).sort((a, b) => b.at - a.at);
    setHtml($('#ev-call'), `<details class="ev-card ev-manual" ${jget('jfsl:evmanual', false) ? 'open' : ''} id="ev-manual"><summary><b>สั่งกล้องเอง</b></summary>
      <div class="ev-lbl">กล้อง</div><div class="ev-row">${camsHtml}</div>
      <div class="ev-lbl">ขนาดภาพ</div><div class="ev-row">${sizes}</div>
      <div class="ev-lbl">การเคลื่อนกล้อง</div><div class="ev-row">${moves}</div>
      <div class="ev-lbl"><label for="ev-note">โน้ต</label></div><input id="ev-note" class="ev-note" maxlength="120" value="${esc(EV.note)}" placeholder="เช่น เน้นวาทยกร" autocomplete="off">
      <div class="ev-row" style="margin-top:6px">${PRESETS_EV.map(p => `<button class="ev-preset" data-ev="preset" data-v="${esc(p)}">${esc(p)}</button>`).join('')}</div>
      <div class="ev-go"><button class="ev-gobtn ev-send" data-ev="send" ${EV.cams.size ? '' : 'disabled'}>ส่งคำสั่ง</button><button class="ev-gobtn" data-ev="urgent" style="flex:0 0 auto;padding:0 18px" ${EV.cams.size ? '' : 'disabled'}>ด่วน</button></div>
      ${calls.length ? `<ul class="ev-status">${calls.map(c => `<li><b>กล้อง ${c.cam}</b> ${cmdLine(c)}<span class="${c.ack ? 'ok' : 'wait'}">${c.ack ? `รับทราบ ${((c.ack - c.at) / 1000).toFixed(1)} วิ` : 'รอรับทราบ'}</span></li>`).join('')}</ul>` : ''}
      </details>`);
    const roleOpts = [['', '—'], ['insert', 'insert'], ...camList().map(c => ['cam' + c, `กล้อง ${c}`]), ['dir', 'ผู้กำกับ']];
    setHtml($('#ev-roles'), `<details class="ev-card" id="ev-rolesbox" ${jget('jfsl:evroles', false) ? 'open' : ''}><summary><b>จัดหน้าที่ทีม</b> <small>(${members().length} คนที่เคยเปิดแอปงานนี้)</small></summary>
      <ul class="ev-people">${members().map(m => `<li>${avatar(m, 'sm')}<span>${esc(m.name)}</span><select data-role-user="${esc(m.userId)}" aria-label="หน้าที่ของ ${esc(m.name)}">${roleOpts.map(([v, t]) => `<option value="${v}" ${(sh.roles[m.userId] || '') === v ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select></li>`).join('')}</ul>
      <p class="ev-hint">คนที่ยังไม่อยู่ในรายชื่อ ให้เปิดลิงก์งานในไลน์ก่อนหนึ่งครั้ง</p></details>`);
  } else { setHtml($('#ev-call'), ''); setHtml($('#ev-roles'), ''); }
}

/* จอกระพริบของกล้องไลฟ์ ขึ้นทุกโหมด (แม้อยู่ในแท็บ Shot List) จนกว่าจะกดรับทราบ */
// คำสั่งถึงกล้อง: แสดงในกล่องมุมกล้อง (เรืองสีเหลือง 6 วิ) ไม่บังจอ ไม่ต้องกดรับทราบ ไม่สั่น (มือถือติดขากล้อง)
function renderCamCall() {
  const el = $('#evcall'); if (el) { el.hidden = true; el.innerHTML = ''; }
  const cam = myCam(), c = cam && S.server.calls && S.server.calls[cam];
  if (!c || S.evCallShown === c.id) return;
  const first = S.evCallShown === undefined;
  S.evCallShown = c.id;
  if (first) return; // เปิดแอปมาเจอคำสั่งเดิม ไม่ต้องเรือง
  EV.newUntil = Date.now() + 6000; setTimeout(renderEventList, 6100);
  if (currentMode() !== 'event') toast(`คำสั่งใหม่ กล้อง ${cam}: ${JFX.cmdText(c) || 'เรียก'}${c.note ? ' · ' + c.note : ''}`);
}

async function onEventClick(t) {
  const a = t.dataset.ev;
  if (a === 'go' || a === 'back' || a === 'seed') { t.disabled = true; await showOp(a); t.disabled = false; if (a !== 'seed') autoReanchor(); }
  else if (a === 'autorec' || a === 'autoplay') {
    const gs = JFX.groups(S.server.rundown || []), s = autoSong(gs, S.server.cur);
    if (!s) return;
    Object.assign(AUTO, { seg: s.seg, from: s.from, to: s.to, busy: false });
    if (a === 'autorec') { Object.assign(AUTO, { mode: 'rec', times: [], t0: 0 }); autoWake(true); renderEventList(); return; }
    AUTO.times = s.times;
    if (s.start) { t.disabled = true; const r = await showOp('go'); if (!r.ok) return; }
    AUTO.mode = 'play'; AUTO.t0 = Date.now() - AUTO.times[Math.max(0, S.server.cur - AUTO.from)] * 1000;
    autoWake(true); renderEventList();
  }
  else if (a === 'rectap') {
    const now = Date.now();
    if (!AUTO.times.length) AUTO.t0 = now;
    AUTO.times.push(Math.round((now - AUTO.t0) / 100) / 10);
    if (AUTO.times.length > AUTO.to - AUTO.from) {
      const times = AUTO.times.slice(); AUTO.mode = ''; autoWake(false); renderEventList();
      const r = await showOp('times', { from: AUTO.from, times });
      if (r.ok) toast(`บันทึกเวลา ${times.length} ท่อนแล้ว กด "เริ่มเพลงอัตโนมัติ" ตอนเล่นจริง`);
    } else renderEventList();
  }
  else if (a === 'autostop') autoStop();
  else if (a === 'reset') {
    if (Date.now() - EV.resetAt > 4000) { EV.resetAt = Date.now(); renderEventList(); setTimeout(renderEventList, 4100); return; }
    EV.resetAt = 0; await showOp('reset');
  }
  else if (a === 'ack') {
    // ปิดจอแดงทันที ไม่ต้องรอ Sheet ตอบ (ช้าราว 3 วิ) ถ้าส่งไม่สำเร็จจะขึ้นกลับมาเอง
    const cam = +t.dataset.cam, c = S.server.calls && S.server.calls[cam];
    if (c) c.ack = Date.now();
    renderEventList();
    const r = await showOp('ack', { cam, id: +t.dataset.id });
    if (!r.ok && c && r.message !== 'คำสั่งนี้เก่าแล้ว') { c.ack = null; renderEventList(); }
  }
  else if (a === 'live') openUrl(liveUrl());
  else if (a === 'liveedit') { EV.liveEdit = true; renderEventList(); const i = $('#ev-live'); if (i) i.focus(); }
  else if (a === 'livecancel') { EV.liveEdit = false; renderEventList(); }
  else if (a === 'livesave') {
    const i = $('#ev-live'), r = await showOp('live', { url: i ? i.value : '' });
    if (r.ok) { EV.liveEdit = false; renderEventList(); toast('บันทึกแล้ว ทุกคนจะเห็นลิงก์ใหม่ในไม่กี่วินาที'); }
  }
  else if (a === 'cam') { const c = +t.dataset.cam; EV.cams.has(c) ? EV.cams.delete(c) : EV.cams.add(c); renderEventList(); }
  else if (a === 'camall') { EV.cams = EV.cams.size === camList().length ? new Set() : new Set(camList()); renderEventList(); }
  else if (a === 'size') { EV.size = t.dataset.v; renderEventList(); }
  else if (a === 'move') { EV.move = t.dataset.v; renderEventList(); }
  else if (a === 'preset') { EV.note = t.dataset.v; const n = $('#ev-note'); if (n) n.value = EV.note; }
  else if (a === 'send' || a === 'urgent') {
    const cams = [...EV.cams].sort((x, y) => x - y);
    const r = await showOp('call', { cams, size: EV.size, move: EV.move, note: EV.note, urgent: a === 'urgent' });
    if (r.ok) toast(`ส่งให้กล้อง ${cams.join(', ')} แล้ว`);
  }
}

/* ---------- toast ---------- */
let toastTimer = 0;
function toast(msg, label, fn, ms = 5000) {
  const t = $('#toast'); clearTimeout(toastTimer);
  t.innerHTML = `<span>${esc(msg)}</span>${label ? `<button type="button">${esc(label)}</button>` : ''}`;
  t.hidden = false;
  if (label) t.querySelector('button').onclick = () => { t.hidden = true; fn(); };
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

/* ---------- events ---------- */
document.addEventListener('click', e => {
  const t = e.target.closest('button,[data-go]'); if (!t) return;
  if (t.dataset.ev) { onEventClick(t); return; }
  if (t.dataset.mode) { S.mode = t.dataset.mode; jset('jfsl:mode:' + S.slug, S.mode); S.lastShotsHtml = ''; update(); scrollTo(0, 0); return; }
  const act = t.dataset.act, id = t.dataset.id;
  if (act === 'mark') {
    const markId = uid(); // จับเวลาทันทีที่กด ก่อนเปิดหน้าใส่โน้ต
    enqueue('mark', null, { markId, time: Date.now(), num: '', note: '', kind: 'mark' });
    openMark(markId, true);
  }
  else if (act === 'medit') openMark(t.dataset.mid, false);
  else if (act === 'mcopy') { const n = viewMarks().length; if (!n) return toast('ยังไม่ได้จดเวลา'); copyText(marksText()).then(ok => toast(ok ? `คัดลอก ${n} รายการแล้ว` : 'คัดลอกไม่ได้ ลองกด "ส่งเข้ากลุ่ม" แทน')); }
  else if (act === 'mshare') { if (!viewMarks().length) return toast('ยังไม่ได้จดเวลา'); shareText(marksText()); }
  else if (act === 'tick') {
    const v = viewOf(id), next = !v.done, s = S.event.shots.find(x => x.id === id);
    const op = enqueue('done', id, next);
    if (next && !v.takes) enqueue('takes', id, 1);
    if (!next) {
      const other = v.by && v.by.userId !== S.user.userId ? ` ที่ ${v.by.name} ถ่ายไว้` : '';
      toast(`ยกเลิก "${s ? s.title : id}"${other}`, 'เลิกทำ', () => {
        const i = S.queue.findIndex(o => o.opId === op.opId);
        if (i >= 0 && !S.inflight.has(op.opId)) { S.queue.splice(i, 1); saveQueue(); update(); }
        else enqueue('done', id, true);
      });
    }
  }
  else if (act === 'plus' || act === 'minus') { if (act === 'plus' || viewOf(id).takes > 0) enqueue('takes', id, act === 'plus' ? 1 : -1); }
  else if (act === 'assign') openAssign(id);
  else if (act === 'share') share();
  else if (act === 'files') openFiles(id);
  else if (act === 'storeedit') { S.storeEdit = true; S.lastShotsHtml = ''; update(); const i = $('#st-folder'); if (i) i.focus(); }
  else if (act === 'storecancel') { S.storeEdit = false; update(); }
  else if (act === 'storesave') {
    showOp('store', { folder: $('#st-folder').value, name: $('#st-name').value }).then(r => {
      if (r.ok) { S.storeEdit = false; S.lastShotsHtml = ''; update(); toast('บันทึกกฎที่เก็บไฟล์แล้ว ทุกคนเห็นเหมือนกัน'); }
    });
  }
  else if (act === 'mdexport') exportMd();
  else if (act === 'mdcopy') copyText(buildMd(), 'คัดลอก Markdown แล้ว');
  else if (act === 'quick') {
    const name = ($('#qs-name') && $('#qs-name').value.trim()) || 'งานหน้างาน', d = new Date();
    const ymd = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
    const slug = `live-${ymd}-${Math.random().toString(36).slice(2, 6).padEnd(4, '0')}`;
    location.href = `${location.pathname}?e=${slug}&t=${encodeURIComponent(name.slice(0, 80))}`;
  }
  else if (act === 'sync') sync();
  else if (act === 'login') liff.login({ redirectUri: selfUrl() });
  else if (act === 'relogin') relogin();
  else if (act === 'logout') { liff.logout(); try { localStorage.removeItem(K.session); } catch (x) { /* ignore */ } location.reload(); }
  else if (act === 'reload') location.reload();
  else if (act === 'demo-net') { S.demoOffline = !S.demoOffline; t.setAttribute('aria-pressed', String(S.demoOffline)); if (!S.demoOffline) sync(); else { S.net = 'down'; updateStatus(); } }
  else if (t.dataset.f) {
    const f = t.dataset.f;
    if (f === 'all') S.filters = { mine: false, must: false, todo: false };
    else S.filters[f] = !S.filters[f];
    jset(K.filters(S.slug), S.filters); update();
  }
  else if (t.dataset.go) {
    const el = document.getElementById('sec-' + t.dataset.go);
    if (el) el.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }
});
document.addEventListener('change', e => {
  const i = e.target;
  if (i.dataset && i.dataset.roleUser) { showOp('role', { userId: i.dataset.roleUser, role: i.value }).then(() => { if (i.dataset.roleUser === (S.user && S.user.userId)) { S.mode = ''; update(); } }); return; }
  if (i.dataset && i.dataset.list) { const l = jget(K.list(S.slug), {}); l[i.dataset.list] = i.checked; jset(K.list(S.slug), l); }
});
document.addEventListener('toggle', e => {
  if (e.target.id === 'rules') jset(K.rules(S.slug), e.target.open);
  if (e.target.id === 'ev-manual') jset('jfsl:evmanual', e.target.open);
  if (e.target.id === 'ev-rolesbox') jset('jfsl:evroles', e.target.open);
}, true);
document.addEventListener('input', e => { if (e.target.id === 'ev-note') EV.note = e.target.value; });

/* ---------- boot ---------- */
function urlParam(name) {
  const q = new URLSearchParams(location.search);
  let v = q.get(name);
  if (!v && q.get('liff.state')) { // ก่อน LIFF เปลี่ยน URL ให้ query จะอยู่ใน liff.state
    const st = q.get('liff.state'); const i = st.indexOf('?');
    if (i >= 0) v = new URLSearchParams(st.slice(i)).get(name);
  }
  return v || '';
}
function slugFromUrl() { return urlParam('e').trim().toLowerCase(); }
/* งานหน้างาน: รหัสขึ้นต้น live- ไม่ต้องมีไฟล์ events/*.json ใช้เฉพาะ Event list ชื่องานมากับลิงก์ (?t=) */
const isQuick = slug => /^live-/.test(slug || '');
function quickEvent(slug) {
  const m = slug.match(/^live-(\d{4})(\d{2})(\d{2})/);
  return { slug, title: urlParam('t').slice(0, 80) || 'งานหน้างาน', date: m ? `${m[1]}-${m[2]}-${m[3]}` : '', shots: [], sections: [], quick: true };
}

async function loadEvent(slug) {
  if (isQuick(slug)) return quickEvent(slug);
  try {
    const ev = await http(`events/${encodeURIComponent(slug)}.json`, { cache: 'no-cache' }, 15000);
    jset(K.event(slug), ev); return ev;
  } catch (e) {
    const cached = jget(K.event(slug), null);
    if (cached) return cached;
    throw e;
  }
}

async function boot() {
  if (!DEMO) {
    if (!window.liff) return renderError('โหลด LINE SDK ไม่ได้', 'ตรวจสอบอินเทอร์เน็ต แล้วลองใหม่', true);
    try { await liff.init({ liffId: CFG.LIFF_ID }); }
    catch (e) { return renderError('เชื่อมต่อ LINE ไม่สำเร็จ', (e && e.message) || '', true); }
  }
  S.slug = slugFromUrl();
  if (!S.slug) return showIndex();
  if (!SLUG.test(S.slug)) return renderError('ลิงก์ไม่ถูกต้อง', 'ไม่พบรหัสงานในลิงก์');
  try { S.event = await loadEvent(S.slug); }
  catch (e) { return renderError('ไม่พบงานนี้', `ไม่มีไฟล์ events/${S.slug}.json หรือเน็ตหลุด`, true); }
  if (!S.event || !Array.isArray(S.event.shots)) return renderError('ไฟล์งานไม่ถูกต้อง', `ตรวจ events/${S.slug}.json`);
  applyTheme(S.event.theme);

  if (DEMO) S.user = DEMO_USER;
  else {
    if (!liff.isLoggedIn()) return renderLogin();
    const d = liff.getDecodedIDToken() || {};
    S.user = { userId: d.sub, name: d.name || 'ผู้ใช้ LINE', picture: d.picture || '' };
    try { const p = await liff.getProfile(); S.user = { userId: p.userId, name: p.displayName, picture: p.pictureUrl || '' }; } catch (e) { /* ใช้ข้อมูลจาก token */ }
    if (!S.user.userId) return renderLogin();
    if (!freshIdToken() && !validSession()) { // token เก่าค้างในเครื่อง
      if (liff.isInClient()) { if (canRelaunch()) return relogin(); S.authFail = true; }
      else { try { liff.logout(); } catch (e) { /* ignore */ } return renderLogin(); }
    }
  }

  const cached = jget(K.state(S.slug), null);
  if (cached) S.server = cached;
  renderEventShell();
  update();
  sync();
  setInterval(() => { if (!document.hidden && Date.now() - S.lastPoll >= pollMs()) sync(); }, 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
  window.addEventListener('online', () => { S.net = 'unknown'; sync(); });
  window.addEventListener('offline', () => { S.net = 'down'; updateStatus(); });
}

boot().catch(e => { console.error(e); renderError('เกิดข้อผิดพลาด', (e && e.message) || String(e), true); });
})();
