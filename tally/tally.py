#!/usr/bin/env python3
"""JAIFUU Tally · ไฟ ON AIR / PREVIEW บนมือถือตากล้อง

อ่านสถานะจาก ATEM (อ่านอย่างเดียว ไม่สั่งงานสวิตเชอร์) แล้วเปิดหน้าเว็บในวง Wi-Fi
ตากล้องเปิด http://<ip ของ Mac>:8080 บนมือถือ เลือกเลขกล้องของตัวเอง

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
ICON = (HERE.parent / "assets" / "apple-touch-icon.png")


class Tally:
    """เก็บสถานะล่าสุด และส่งต่อให้ทุกมือถือที่เปิดหน้าอยู่ (Server-Sent Events)"""

    def __init__(self, host, me=0):
        self.host, self.me = host, me
        self.state = {"connected": False, "program": None, "preview": None, "transition": False, "names": {}, "model": "", "at": 0}
        self.clients = set()
        self.lock = threading.Lock()

    def snapshot(self):
        with self.lock:
            return json.dumps(self.state, ensure_ascii=False)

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

        def do_GET(self):
            path = self.path.split("?")[0]
            if path in ("/", "/index.html"):
                return self.send_body(200, "text/html; charset=utf-8", PAGE.read_bytes())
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
                self.send_header("Cache-Control", "no-store")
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
    print("หยุดด้วย Ctrl+C", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
