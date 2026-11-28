/* ของที่หน้าผู้กำกับและหน้ากล้องใช้ร่วมกัน: ขนาดภาพ การเคลื่อนกล้อง รูป และการเชื่อมต่อกับ Mac */
window.JF = (() => {
  'use strict';
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const SIZES = { WS: 'ภาพกว้าง', MS: 'ภาพกลาง', CU: 'ภาพใกล้', ECU: 'ใกล้มาก', DET: 'รายละเอียด', LOW: 'มุมต่ำ' };
  // [ชื่อ, ทิศ, มุมหมุนลูกศร, dx, dy, ขยาย]
  const MOVES = { PL: ['Pan', 'ซ้าย', 180, -8, 0, 1], PR: ['Pan', 'ขวา', 0, 8, 0, 1], TU: ['Tilt', 'ขึ้น', -90, 0, -6, 1], TD: ['Tilt', 'ลง', 90, 0, 6, 1], ZI: ['ซูม', 'เข้า', 0, 0, 0, 1.12], ZO: ['ซูม', 'ออก', 0, 0, 0, 0.88] };
  const ARROW = { PL: '←', PR: '→', TU: '↑', TD: '↓', ZI: '⊕', ZO: '⊖' };
  const cmdText = c => [c.size, MOVES[c.move] && (MOVES[c.move][0] + ' ' + MOVES[c.move][1])].filter(Boolean).join(' · ');
  const shortText = c => [c.size, ARROW[c.move]].filter(Boolean).join(' ') || 'เรียก';

  function person(cx, hy, r, sw, bottom) {
    const top = hy + r * 1.25;
    return `<circle cx="${cx}" cy="${hy}" r="${r}"/><path d="M${cx - sw} ${bottom} L${cx - sw} ${top + sw * 0.55} Q${cx - sw} ${top} ${cx - sw * 0.45} ${top} L${cx + sw * 0.45} ${top} Q${cx + sw} ${top} ${cx + sw} ${top + sw * 0.55} L${cx + sw} ${bottom} Z"/>`;
  }
  /* รูปขนาดภาพ 16:9 พร้อมตาราง 9 ช่อง วาดด้วย currentColor */
  function art(k) {
    let g = '';
    if (k === 'WS') g = '<rect x="0" y="74" width="160" height="16" opacity=".25"/>' + [40, 80, 120].map(x => `<circle cx="${x}" cy="44" r="5"/><rect x="${x - 6}" y="51" width="12" height="16" rx="4"/><rect x="${x - 5}" y="65" width="4" height="11" rx="2"/><rect x="${x + 1}" y="65" width="4" height="11" rx="2"/>`).join('');
    else if (k === 'MS') g = person(80, 30, 13, 30, 92);
    else if (k === 'CU') g = person(80, 40, 23, 50, 95);
    else if (k === 'ECU') g = '<circle cx="80" cy="54" r="56"/><ellipse cx="60" cy="46" rx="9" ry="5" fill="var(--eye,#fff)"/><ellipse cx="100" cy="46" rx="9" ry="5" fill="var(--eye,#fff)"/><path d="M66 72 Q80 80 94 72" stroke="var(--eye,#fff)" stroke-width="4" fill="none" stroke-linecap="round"/>';
    else if (k === 'DET') g = '<path d="M58 72 C58 42 66 22 80 20 C94 22 102 42 102 72 Z"/><rect x="74" y="8" width="12" height="14" rx="3"/><ellipse cx="80" cy="73" rx="26" ry="5"/><circle cx="80" cy="82" r="5"/>';
    else if (k === 'LOW') g = '<path d="M38 92 L64 38 Q66 34 72 34 L88 34 Q94 34 96 38 L122 92 Z"/><circle cx="80" cy="22" r="10"/><rect x="6" y="80" width="16" height="10" rx="2" opacity=".8"/>';
    else g = '<path d="M80 22 v28 M80 62 v6" stroke="currentColor" stroke-width="8" stroke-linecap="round"/>';
    const grid = 'M53.3 0 V90 M106.7 0 V90 M0 30 H160 M0 60 H160';
    return `<svg class="art" viewBox="0 0 160 90" aria-hidden="true"><path d="${grid}" stroke="currentColor" stroke-width="1.5" opacity=".35" fill="none"/><g fill="currentColor">${g}</g><path d="${grid}" stroke="var(--eye,#fff)" stroke-width="1.5" stroke-dasharray="4 3" opacity=".7" fill="none"/><rect x="1.5" y="1.5" width="157" height="87" rx="6" fill="none" stroke="currentColor" stroke-width="3" opacity=".45"/></svg>`;
  }
  /* รูปการเคลื่อนกล้อง ลูกศรขยับไปตามทิศ (ปิดเมื่อเครื่องตั้งลดการเคลื่อนไหว) */
  function moveArt(k) {
    const m = MOVES[k];
    let body;
    if (!m) body = '<rect x="62" y="27" width="36" height="36" rx="6" fill="none" stroke="currentColor" stroke-width="8"/><path d="M50 78 h60" stroke="currentColor" stroke-width="6" stroke-linecap="round" opacity=".6"/>';
    else if (k === 'ZI' || k === 'ZO') {
      const arr = (x1, y1, x2, y2) => `<path d="M${x1} ${y1} L${x2} ${y2}" stroke="currentColor" stroke-width="7" stroke-linecap="round"/><circle cx="${x2}" cy="${y2}" r="6" fill="currentColor"/>`;
      body = '<rect x="56" y="30" width="48" height="30" rx="4" fill="none" stroke="currentColor" stroke-width="6"/>'
        + (k === 'ZO' ? arr(56, 30, 26, 14) + arr(104, 30, 134, 14) + arr(56, 60, 26, 76) + arr(104, 60, 134, 76)
                      : arr(22, 12, 48, 26) + arr(138, 12, 112, 26) + arr(22, 78, 48, 64) + arr(138, 78, 112, 64));
    } else {
      body = `<g transform="rotate(${m[2]} 80 45)"><path d="M38 45 H104" stroke="currentColor" stroke-width="12" stroke-linecap="round"/><path d="M96 23 L124 45 L96 67 Z" fill="currentColor" stroke="currentColor" stroke-width="6" stroke-linejoin="round"/></g>`;
    }
    const style = m ? ` style="--dx:${m[3]}px;--dy:${m[4]}px;--sc:${m[5]};transform-origin:center"` : '';
    return `<svg class="art mv" viewBox="0 0 160 90" aria-hidden="true"${style}><rect x="1.5" y="1.5" width="157" height="87" rx="6" fill="none" stroke="currentColor" stroke-width="3" opacity=".45"/>${body}</svg>`;
  }
  /* แถว ช่วง+คิว ติดกันเหมือนกัน = คิวเดียว (ต้องตรงกับ cue_groups ใน tally.py) */
  function groups(rows) {
    const out = [];
    (rows || []).forEach(r => {
      const g = out[out.length - 1];
      if (!g || g.seg !== r.seg || g.cue !== r.cue) out.push({ seg: r.seg, cue: r.cue, rows: [r] });
      else g.rows.push(r);
    });
    return out;
  }
  /* รับสถานะสดจาก Mac: EventSource ก่อน ถ้า 4 วิไม่มีข้อมูล (เช่น ผ่านอุโมงค์) ถามเองทุก 0.7 วิ */
  function live(onState, onOnline) {
    let got = false, polling = false;
    const apply = d => { try { onState(JSON.parse(d)); onOnline(true); } catch (e) { /* ignore */ } };
    const es = new EventSource('/events');
    es.onmessage = e => { got = true; apply(e.data); };
    es.onerror = () => { if (!polling) onOnline(false); };
    setTimeout(() => { if (!got) { es.close(); poll(); } }, 4000);
    async function poll() {
      polling = true;
      for (;;) {
        try { const r = await fetch('/state?_=' + Date.now(), { cache: 'no-store' }); apply(await r.text()); }
        catch (e) { onOnline(false); }
        await new Promise(r => setTimeout(r, document.hidden ? 3000 : 700));
      }
    }
    return { refresh: async () => { try { const r = await fetch('/state?_=' + Date.now(), { cache: 'no-store' }); apply(await r.text()); } catch (e) { /* ignore */ } } };
  }
  async function api(op, data) {
    try {
      const r = await fetch('/api', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ op }, data || {})) });
      return await r.json();
    } catch (e) { return { ok: false, message: 'ส่งไม่ได้ เช็ก Wi-Fi ว่าต่อวงเดียวกับ Mac' }; }
  }
  return { esc, SIZES, MOVES, ARROW, cmdText, shortText, art, moveArt, groups, live, api };
})();
