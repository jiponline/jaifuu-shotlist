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
  lastShotsHtml: '',
};
const saveQueue = () => jset(K.queue, S.queue);

/* ---------- LIFF / auth ---------- */
const liffUrl = slug => `https://liff.line.me/${CFG.LIFF_ID}${slug ? '?e=' + encodeURIComponent(slug) : ''}`;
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
const demoApi = {
  load(slug) { return Object.assign({ ticks: {}, members: DEMO_MATES.slice(), seen: [], marks: [] }, jget(K.demo(slug), {})); },
  out(slug, db) {
    const marks = db.marks.filter(m => !m.deleted).sort((a, b) => (a.time < b.time ? -1 : 1));
    return { ok: true, event: slug, ticks: db.ticks, members: db.members, marks, serverTime: new Date().toISOString() };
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
  const v = { done: !!b.done, takes: b.takes || 0, by: b.by || null, doneAt: b.doneAt || null, assignee: b.assignee || null, pending: false };
  for (const op of S.queue) {
    if (op.event !== S.slug || op.shotId !== shotId) continue;
    v.pending = true;
    if (op.type === 'done') { if (v.done !== op.value) { v.done = op.value; v.by = S.user; v.doneAt = new Date(op.at).toISOString(); } }
    else if (op.type === 'takes') v.takes = Math.max(0, v.takes + op.value);
    else if (op.type === 'assign') v.assignee = op.value ? (memberOf(op.value) || { userId: op.value, name: '…' }) : null;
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
  S.server = { ticks: st.ticks || {}, members: st.members || [], marks: st.marks || [] };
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
  S.syncing = true; update();
  try {
    if (!S.joined && !S.authFail) await join();
    await flush();
    if (!S.flushing) {
      const st = await api.state(S.slug);
      if (st.ok) { applyServer(st); S.lastSync = Date.now(); S.net = 'ok'; }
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
   <h1>Shot List · ${esc(ev.title)}</h1>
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
  document.title = 'Shot List · ' + ev.title;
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
    <button class="share" data-act="share">ส่งสรุปเข้ากลุ่ม</button>
    <div class="chips" role="group" aria-label="ตัวกรอง">
     <button class="chip" data-f="all">ทั้งหมด</button>
     <button class="chip" data-f="mine">ช็อตของฉัน</button>
     <button class="chip" data-f="must">ต้องมี</button>
     <button class="chip" data-f="todo">ยังไม่ได้ถ่าย</button>
    </div>
    <div class="status" id="status" aria-live="polite"></div>
   </div></div>
   <main class="band"><div class="wrap">
    ${(ev.notes && ev.notes.length) || (ev.spec && ev.spec.length) ? `<details class="rulesbox" id="rules" ${rulesOpen ? 'open' : ''}><summary><h2>${esc(ev.notesTitle || 'กฎการถ่าย')}</h2></summary>
     ${ev.notesIntro ? `<p class="lead">${esc(ev.notesIntro)}</p>` : ''}
     <div class="rules">${(ev.notes || []).map(r => Array.isArray(r) ? `<div class="rule"><b>${esc(r[0])}</b><span>${esc(r[1] || '')}</span></div>` : `<div class="rule"><span>${esc(r)}</span></div>`).join('')}</div>
     ${ev.spec && ev.spec.length ? `<table class="spec">${ev.spec.map(r => `<tr><td>${esc(r[0])}</td><td>${esc(r[1])}</td></tr>`).join('')}</table>` : ''}
    </details>` : ''}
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
     <span><button class="btn" data-act="sync">ซิงก์ตอนนี้</button>${!DEMO && !liff.isInClient() ? ' <button class="btn" data-act="logout">ออกจากระบบ</button>' : ''}</span>
    </section>
   </div></main>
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
  if (i.dataset && i.dataset.list) { const l = jget(K.list(S.slug), {}); l[i.dataset.list] = i.checked; jset(K.list(S.slug), l); }
});
document.addEventListener('toggle', e => { if (e.target.id === 'rules') jset(K.rules(S.slug), e.target.open); }, true);

/* ---------- boot ---------- */
function slugFromUrl() {
  const q = new URLSearchParams(location.search);
  let e = q.get('e');
  if (!e && q.get('liff.state')) { // ก่อน LIFF เปลี่ยน URL ให้ query จะอยู่ใน liff.state
    const st = q.get('liff.state'); const i = st.indexOf('?');
    if (i >= 0) e = new URLSearchParams(st.slice(i)).get('e');
  }
  return (e || '').trim().toLowerCase();
}

async function loadEvent(slug) {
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
  setInterval(() => { if (!document.hidden) sync(); }, POLL_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
  window.addEventListener('online', () => { S.net = 'unknown'; sync(); });
  window.addEventListener('offline', () => { S.net = 'down'; updateStatus(); });
}

boot().catch(e => { console.error(e); renderError('เกิดข้อผิดพลาด', (e && e.message) || String(e), true); });
})();
