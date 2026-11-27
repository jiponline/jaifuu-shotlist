// ตั้งค่าของแอป ใส่ค่าจริงหลังทำตามขั้นตอนใน README.md
// สองค่านี้ไม่ใช่ความลับ (ใครเปิดหน้าเว็บก็เห็นได้) ห้ามใส่ Channel secret หรือ Channel ID ไว้ที่นี่
// ถ้าเว้นว่างไว้ แอปจะทำงานใน "โหมดทดลอง" เก็บข้อมูลในเครื่องเดียว
window.SHOTLIST_CONFIG = {
  LIFF_ID: '2012838130-SV62OKHB',   // จาก LINE Developers Console แท็บ LIFF (channel JAIFUU Shot List)
  API_URL: 'https://script.google.com/macros/s/AKfycbzYcapsMnKwcHhDlxFrdCP2Nm-XY-B7AFKdy8Z8AEtsWc6cGzgi6BqHWgRS1X-FMj5l8Q/exec'    // URL ของ Apps Script web app (JAIFUU Shot List API)
};
