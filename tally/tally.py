#!/usr/bin/env python3
"""JAIFUU Tally + หน้าคำสั่ง · ไฟ ON AIR / PREVIEW และคิวโชว์ บนมือถือทีมกล้อง

อ่านสถานะจาก ATEM (อ่านอย่างเดียว ไม่สั่งงานสวิตเชอร์) แล้วเปิดหน้าเว็บในวง Wi-Fi
ตากล้องเปิด http://<ip ของ Mac>:8080 บนมือถือ เลือกเลขกล้องของตัวเอง
ผู้กำกับเปิด http://<ip ของ Mac>:8080/director สั่งกล้องและรันคิว
คิว คำสั่ง และประวัติเก็บใน tally/data/show.json

รัน:  tally/.venv/bin/python tally/tally.py            (ATEM ค่าเริ่มต้น 192.168.1.105)
      tally/.venv/bin/python tally/tally.py 192.168.1.50 --port 8080
"""
import argparse
import json
import queue
import socket
import threading
import time
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from pathlib import Path

import PyATEMMax

HERE = Path(__file__).resolve().parent
PAGE = HERE / "tally.html"  # อ่านใหม่ทุกครั้ง แก้หน้าแล้วไม่ต้องรีสตาร์ต
PAGES = {"/": "tally.html", "/index.html": "tally.html", "/director": "director.html", "/cues.js": "cues.js"}
DATA = HERE / "data" / "show.json"
# คิวตัวอย่าง (แก้ได้ในหน้าผู้กำกับ แท็บ "แก้คิว")
SAMPLE_ROWS = [
    {"seg": "เปิดงาน", "cue": "ไฟดับ รอเปิด", "cam": 1, "size": "WS", "move": "", "note": "ค้างนิ่ง รอไฟขึ้น"},
    {"seg": "เปิดงาน", "cue": "ไฟดับ รอเปิด", "cam": 5, "size": "MS", "move": "", "note": "ยืนรอซ้ายเวที จับพิธีกร"},
    {"seg": "เปิดงาน", "cue": "พิธีกรขึ้นเวที", "cam": 5, "size": "MS", "move": "PL", "note": "ตามพิธีกรขึ้นทางซ้าย"},
    {"seg": "เปิดงาน", "cue": "พิธีกรขึ้นเวที", "cam": 2, "size": "WS", "move": "", "note": "เห็นเวทีทั้งหมด"},
    {"seg": "เพลง 1", "cue": "อินโทร", "cam": 3, "size": "CU", "move": "", "note": "มือกับระฆัง"},
    {"seg": "เพลง 1", "cue": "อินโทร", "cam": 1, "size": "WS", "move": "", "note": ""},
    {"seg": "เพลง 1", "cue": "ท่อนกลาง", "cam": 2, "size": "WS", "move": "ZO", "note": "ซูมออก เห็นทั้งวง"},
    {"seg": "เพลง 1", "cue": "ท่อนกลาง", "cam": 4, "size": "MS", "move": "", "note": "วาทยกร"},
    {"seg": "เพลง 1", "cue": "จบเพลง", "cam": 1, "size": "WS", "move": "", "note": "ค้างจนเสียงปรบมือเงียบ"},
    {"seg": "เพลง 1", "cue": "จบเพลง", "cam": 5, "size": "MS", "move": "", "note": "เตรียมจับพิธีกร ขึ้นทางซ้าย"},
]
SIZES = {"", "WS", "MS", "CU", "ECU", "DET", "LOW"}
MOVES = {"", "PL", "PR", "TU", "TD", "ZI", "ZO"}


def clean_row(r):
    r = r or {}
    cam = int(r.get("cam") or 0)
    return {
        "seg": str(r.get("seg", ""))[:60].strip(), "cue": str(r.get("cue", ""))[:60].strip(),
        "cam": cam if 1 <= cam <= 20 else 1,
        "size": r.get("size") if r.get("size") in SIZES else "",
        "move": r.get("move") if r.get("move") in MOVES else "",
        "note": str(r.get("note", ""))[:120].strip(),
    }


def cue_groups(rows):
    """แถวที่ ช่วง+คิว ติดกันเหมือนกัน = คิวเดียว ส่งพร้อมกัน"""
    groups = []
    for r in rows:
        if not groups or groups[-1]["seg"] != r["seg"] or groups[-1]["cue"] != r["cue"]:
            groups.append({"seg": r["seg"], "cue": r["cue"], "rows": []})
        groups[-1]["rows"].append(r)
    return groups
ICON = (HERE.parent / "assets" / "apple-touch-icon.png")


class Tally:
    """เก็บสถานะล่าสุด และส่งต่อให้ทุกมือถือที่เปิดหน้าอยู่ (Server-Sent Events)"""

    def __init__(self, host, me=0):
        self.host, self.me = host, me
        self.state = {"connected": False, "program": None, "preview": None, "transition": False, "names": {}, "model": "", "at": 0}
        self.clients = set()
        self.lock = threading.Lock()
        self.seq = 0
        self.show = {"rows": [dict(r) for r in SAMPLE_ROWS], "cur": -1, "calls": {}, "log": []}
        try:
            saved = json.loads(DATA.read_text(encoding="utf-8"))
            self.show.update({k: saved[k] for k in ("rows", "cur", "calls", "log") if k in saved})
            self.seq = max([int(c.get("id", 0)) for c in self.show["calls"].values()] + [0])
        except (OSError, ValueError):
            pass

    def snapshot(self):
        with self.lock:
            sh = {"rows": self.show["rows"], "cur": self.show["cur"], "calls": self.show["calls"]}
            return json.dumps(dict(self.state, show=sh), ensure_ascii=False)

    def save(self):
        try:
            DATA.parent.mkdir(exist_ok=True)
            tmp = DATA.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.show, ensure_ascii=False, indent=1), encoding="utf-8")
            tmp.replace(DATA)
        except OSError as e:
            print("บันทึกไม่ได้:", e, flush=True)

    def _send(self, cam, size, move, note, urgent=False, cue=None, label=""):
        self.seq += 1
        call = {"id": self.seq, "cam": cam, "size": size, "move": move, "note": note, "urgent": bool(urgent),
                "cue": cue, "label": label, "at": time.time(), "ack": None}
        self.show["calls"][str(cam)] = call
        return call

    def _log(self, text):
        self.show["log"].append({"at": time.strftime("%Y-%m-%d %H:%M:%S"), "text": text})
        self.show["log"] = self.show["log"][-2000:]
        print(time.strftime("%H:%M:%S"), text, flush=True)

    def command(self, body):
        """คำสั่งจากหน้าผู้กำกับและหน้ากล้อง คืน (ok, message)"""
        op = body.get("op")
        with self.lock:
            sh = self.show
            groups = cue_groups(sh["rows"])
            if op == "go":
                if sh["cur"] >= len(groups) - 1:
                    return False, "จบคิวแล้ว"
                sh["cur"] += 1
                g = groups[sh["cur"]]
                for r in g["rows"]:
                    self._send(r["cam"], r["size"], r["move"], r["note"], cue=sh["cur"], label=f'{g["seg"]} · {g["cue"]}')
                self._log(f'คิว {sh["cur"] + 1}: {g["seg"]} · {g["cue"]} → กล้อง ' + ", ".join(str(r["cam"]) for r in g["rows"]))
            elif op == "back":
                sh["cur"] = max(-1, sh["cur"] - 1)
                self._log(f'ย้อนคิว → {sh["cur"] + 1}')
            elif op == "reset":
                sh["cur"] = -1
                sh["calls"] = {}
                self._log("เริ่มคิวใหม่จากต้น")
            elif op == "call":
                cams = [int(c) for c in body.get("cams", []) if str(c).isdigit() and 1 <= int(c) <= 20]
                if not cams:
                    return False, "ยังไม่ได้เลือกกล้อง"
                r = clean_row({"cam": 1, "size": body.get("size"), "move": body.get("move"), "note": body.get("note")})
                for c in cams:
                    self._send(c, r["size"], r["move"], r["note"], urgent=body.get("urgent"))
                self._log(f'สั่งกล้อง {", ".join(map(str, cams))}: {r["size"]} {r["move"]} {r["note"]}'.strip())
            elif op == "ack":
                call = sh["calls"].get(str(body.get("cam")))
                if not call or call["id"] != body.get("id"):
                    return False, "คำสั่งนี้เก่าแล้ว"
                if not call["ack"]:
                    call["ack"] = time.time()
                    self._log(f'กล้อง {call["cam"]} รับทราบ ({call["ack"] - call["at"]:.1f} วิ)')
            elif op == "rows":
                rows = [clean_row(r) for r in (body.get("rows") or [])][:300]
                sh["rows"] = rows
                sh["cur"] = min(sh["cur"], len(cue_groups(rows)) - 1)
                self._log(f"แก้คิว: {len(rows)} แถว")
            else:
                return False, "ไม่รู้จักคำสั่ง"
            self.save()
        self.publish()
        return True, "ok"

    def publish(self):
        data = self.snapshot()
        with self.lock:
            dead = []
            for q in self.clients:
                try:
                    q.put_nowait(data)
                except queue.Full:
                    dead.append(q)
            for q in dead:
                self.clients.discard(q)

    def run(self):
        sw = PyATEMMax.ATEMMax()
        sw.connect(self.host)
        last = None
        while True:
            try:
                # sw.connected ไม่ขึ้นเป็น True กับ ATEM protocol 2.31 ทั้งที่ข้อมูลเข้ามาปกติ
                # จึงดูจากเวลาที่ได้ข้อมูลจากสวิตเชอร์ล่าสุดแทน (ไม่เกิน 3 วิ = ยังต่ออยู่)
                last_contact = getattr(sw, "_lastContact", 0) or 0
                conn = bool(sw.connected) or (not getattr(sw, "_neverConnected", True) and time.time() - last_contact < 3)
                st = {"connected": conn, "model": str(sw.atemModel or "")}
                if conn:
                    prog = sw.programInput[self.me].videoSource.value
                    prev = sw.previewInput[self.me].videoSource.value
                    st.update(program=prog, preview=prev, transition=bool(sw.transition[self.me].inTransition))
                    names = {}
                    for i in range(1, 21):  # กล้อง/ช่องเข้า 1–20
                        try:
                            src = getattr(sw.atem.videoSources, f"input{i}")
                            n = sw.inputProperties[src].longName
                            if n:
                                names[str(i)] = n
                        except Exception:
                            break
                    st["names"] = names
                key = json.dumps(st, sort_keys=True)
                if key != last:
                    last = key
                    with self.lock:
                        self.state.update(st)
                        self.state["at"] = time.time()
                    self.publish()
                    print(time.strftime("%H:%M:%S"), "ON AIR", st.get("program"), "· PREVIEW", st.get("preview"), "· ต่ออยู่" if conn else "· ไม่ได้ต่อ", flush=True)
            except Exception as e:  # สวิตเชอร์หลุดหรือข้อมูลยังไม่ครบ: ลองใหม่รอบหน้า
                print("อ่านค่าไม่ได้:", e, flush=True)
            time.sleep(0.05)


def make_handler(tally):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def send_body(self, code, ctype, body):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            if self.path.split("?")[0] != "/api":
                return self.send_body(404, "text/plain; charset=utf-8", "ไม่พบหน้า".encode())
            try:
                n = min(int(self.headers.get("Content-Length") or 0), 200_000)
                body = json.loads(self.rfile.read(n) or b"{}")
                ok, msg = tally.command(body)
            except (ValueError, TypeError) as e:
                ok, msg = False, f"ข้อมูลไม่ถูกต้อง: {e}"
            res = json.dumps({"ok": ok, "message": msg}, ensure_ascii=False).encode()
            return self.send_body(200 if ok else 400, "application/json; charset=utf-8", res)

        def do_GET(self):
            path = self.path.split("?")[0]
            if path in PAGES:
                f = HERE / PAGES[path]
                ctype = "application/javascript; charset=utf-8" if f.suffix == ".js" else "text/html; charset=utf-8"
                return self.send_body(200, ctype, f.read_bytes())
            if path == "/state":
                return self.send_body(200, "application/json; charset=utf-8", tally.snapshot().encode())
            if path == "/icon.png" and ICON.exists():
                return self.send_body(200, "image/png", ICON.read_bytes())
            if path == "/events":
                q = queue.Queue(maxsize=50)
                with tally.lock:
                    tally.clients.add(q)
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                # no-transform: กัน Cloudflare (อุโมงค์ trycloudflare) บีบอัดแล้วกักข้อมูลไว้
                self.send_header("Cache-Control", "no-cache, no-store, no-transform")
                self.send_header("X-Accel-Buffering", "no")
                self.send_header("Connection", "keep-alive")
                self.end_headers()
                try:
                    self.wfile.write(f"data: {tally.snapshot()}\n\n".encode())
                    self.wfile.flush()
                    while True:
                        try:
                            data = q.get(timeout=15)
                            self.wfile.write(f"data: {data}\n\n".encode())
                        except queue.Empty:
                            self.wfile.write(b": ping\n\n")  # กันการเชื่อมต่อหลุดเพราะเงียบนาน
                        self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError, OSError):
                    pass
                finally:
                    with tally.lock:
                        tally.clients.discard(q)
                return
            self.send_body(404, "text/plain; charset=utf-8", "ไม่พบหน้า".encode())

    return H


def lan_ips():
    ips = set()
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("192.168.1.1", 9))
        ips.add(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    return sorted(ips) or ["<ip ของ Mac>"]


def main():
    ap = argparse.ArgumentParser(description="JAIFUU Tally")
    ap.add_argument("atem", nargs="?", default="192.168.1.105", help="IP ของ ATEM")
    ap.add_argument("--port", type=int, default=8080)
    a = ap.parse_args()
    tally = Tally(a.atem)
    threading.Thread(target=tally.run, daemon=True).start()
    srv = ThreadingHTTPServer(("0.0.0.0", a.port), make_handler(tally))
    srv.daemon_threads = True
    print(f"JAIFUU Tally · ATEM {a.atem}")
    for ip in lan_ips():
        print(f"ให้ตากล้องเปิด  http://{ip}:{a.port}  บนมือถือ (Wi-Fi วงเดียวกับ Mac)")
        print(f"หน้าผู้กำกับ    http://{ip}:{a.port}/director")
    print("หยุดด้วย Ctrl+C", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
