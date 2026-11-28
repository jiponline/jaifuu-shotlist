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
import re
import queue
import socket
import threading
import time
import urllib.parse
import urllib.request
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from pathlib import Path

import PyATEMMax

HERE = Path(__file__).resolve().parent
PAGE = HERE / "tally.html"  # อ่านใหม่ทุกครั้ง แก้หน้าแล้วไม่ต้องรีสตาร์ต
PAGES = {"/": "tally.html", "/index.html": "tally.html", "/director": "director.html", "/cues.js": "cues.js"}
DATA = HERE / "data" / "show.json"
KEY_FILE = HERE / "data" / "mac_key.txt"  # รหัสลับเดียวกับ Script Property MAC_KEY (ไม่ขึ้น GitHub)
API_URL = "https://script.google.com/macros/s/AKfycbzYcapsMnKwcHhDlxFrdCP2Nm-XY-B7AFKdy8Z8AEtsWc6cGzgi6BqHWgRS1X-FMj5l8Q/exec"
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
SIZES = {"", "WS", "MS", "CU", "ECU", "DET", "LOW", "FULL", "GTR", "BASS", "PNO", "BV"}
MOVES = {"", "PL", "PR", "TU", "TD", "ZI", "ZO"}


def parse_pgm(v, mix=False):
    """ช่อง "ภาพออก": "3" = ตัดไปกล้อง 3, "3 mix" หรือ "3m" = ค่อยๆ เปลี่ยน"""
    m = re.match(r"^\s*(\d{1,2})\s*(m|mix)?\s*$", str(v if v is not None else ""), re.I)
    if not m or not 1 <= int(m.group(1)) <= 20:
        return None, False
    return int(m.group(1)), bool(m.group(2)) or bool(mix)


def clean_row(r):
    r = r or {}
    cam = int(r.get("cam") or 0)
    pgm, mix = parse_pgm(r.get("pgm"), r.get("mix"))
    return {"pgm": pgm, "mix": mix,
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

    def __init__(self, host, me=0, event="", auto=False):
        self.host, self.me, self.auto = host, me, auto
        self.follow = event in ("", "auto")  # ไม่ระบุงาน = ตามงานล่าสุดใน Event list
        self.event = "" if self.follow else event
        # คิวและคำสั่งจากแอปไลน์ (Google Sheet) ดึงมาทุก 1.5 วิ
        self.sheet = {"ok": False, "rundown": [], "cur": -1, "calls": {}, "at": 0}
        self.state = {"connected": False, "program": None, "preview": None, "transition": False, "names": {}, "model": "", "at": 0}
        self.clients = set()
        self.lock = threading.Lock()
        # ATEM สลับเองตามคิว (ปิดไว้ก่อน เปิดจากหน้า /director บนเครื่องนี้)
        self.autoswitch, self.switch_delay, self.switch_seq, self.sw, self.fake = False, 2.5, 0, None, False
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
            return json.dumps(dict(self.state, show=sh, sheet=self.sheet, autoswitch=self.autoswitch, switch_delay=self.switch_delay), ensure_ascii=False)

    def _fetch(self, url, data=None, timeout=15):
        req = urllib.request.Request(url, data=data, headers={"Content-Type": "text/plain;charset=utf-8"} if data else {})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode("utf-8"))

    def run_sheet(self):
        """ดึงคิวและคำสั่งของ Event list จาก Google Sheet มาให้หน้าไฟแทลลี่"""
        last, checked, last_cur = None, 0.0, None
        while True:
            if self.follow and time.time() - checked > 10:
                # ตามงานที่ผู้กำกับใช้อยู่ (งานที่ Event list ขยับล่าสุด)
                checked = time.time()
                try:
                    cur = self._fetch(f"{API_URL}?action=current&_={int(time.time() * 1000)}").get("event") or ""
                    if cur and cur != self.event:
                        self.event, last, last_cur = cur, None, None
                        print("ตามงาน:", cur, flush=True)
                except Exception:
                    pass
            if not self.event:
                time.sleep(3)
                continue
            try:
                q = urllib.parse.urlencode({"action": "state", "event": self.event, "_": int(time.time() * 1000)})
                st = self._fetch(f"{API_URL}?{q}")
                if st.get("ok"):
                    calls = {str(k): v for k, v in (st.get("calls") or {}).items()}
                    sh = {"ok": True, "event": self.event, "rundown": st.get("rundown") or [], "cur": st.get("cur", -1), "calls": calls, "at": time.time()}
                    key = json.dumps([sh["rundown"], sh["cur"], sh["calls"]], sort_keys=True, ensure_ascii=False)
                    with self.lock:
                        self.sheet = sh
                    if last_cur is not None and sh["cur"] != last_cur and sh["cur"] >= 0:
                        gs = cue_groups([clean_row(r) for r in sh["rundown"]])
                        if sh["cur"] < len(gs):
                            self.cue_switch(gs[sh["cur"]])
                    last_cur = sh["cur"]
                    if key != last:
                        last = key
                        self.publish()
            except Exception as e:  # ไม่มีเน็ต: ใช้ค่าเดิม ไฟแทลลี่ยังทำงาน
                with self.lock:
                    self.sheet["ok"] = False
                print("ดึงคิวจาก Sheet ไม่ได้:", e, flush=True)
                time.sleep(3)
            time.sleep(1.5)

    def sheet_ack(self, cam, cid):
        try:
            key = KEY_FILE.read_text().strip()
        except OSError:
            return False, "ยังไม่มีรหัส Mac (tally/data/mac_key.txt)"
        body = json.dumps({"action": "show", "op": "ack", "event": self.event, "cam": cam, "id": cid, "macKey": key}).encode()
        try:
            r = self._fetch(API_URL, data=body, timeout=20)
        except Exception as e:
            return False, f"ส่งรับทราบไม่ได้: {e}"
        if not r.get("ok"):
            return False, r.get("message") or "ส่งรับทราบไม่ได้"
        st = r.get("state") or {}
        with self.lock:
            self.sheet.update({"ok": True, "rundown": st.get("rundown") or self.sheet["rundown"], "cur": st.get("cur", self.sheet["cur"]),
                               "calls": {str(k): v for k, v in (st.get("calls") or {}).items()}, "at": time.time()})
        self.publish()
        print(time.strftime("%H:%M:%S"), f"กล้อง {cam} รับทราบ (ส่งเข้า Sheet)", flush=True)
        return True, "ok"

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
        if op == "ack" and body.get("src") == "sheet":
            return self.sheet_ack(int(body.get("cam") or 0), int(body.get("id") or 0))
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
                self.cue_switch(g)
            elif op == "back":
                sh["cur"] = max(-1, sh["cur"] - 1)
                self._log(f'ย้อนคิว → {sh["cur"] + 1}')
                if sh["cur"] >= 0:
                    self.cue_switch(groups[sh["cur"]])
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

    def run_fake(self, cams=4, step=5):
        """เดโมไม่มี ATEM: สลับ ON AIR / PREVIEW ไปมาระหว่างกล้อง 1..cams ทุก step วินาที"""
        order = [1, 2, 3, 4, 2, 1, 3, 2, 4, 1] if cams == 4 else list(range(1, cams + 1))
        self.fake = True
        with self.lock:
            self.state.update(connected=True, model="เดโม (ไม่มี ATEM)", program=1, preview=2, names={str(n): f"Camera {n}" for n in range(1, cams + 1)}, at=time.time())
        i = 0
        while True:
            if self.autoswitch:  # ให้คิวเป็นคนสลับ
                time.sleep(0.5)
                continue
            prog, prev = order[i % len(order)], order[(i + 1) % len(order)]
            with self.lock:
                self.state.update(connected=True, model="เดโม (ไม่มี ATEM)", program=prog, preview=prev, transition=False,
                                  names={str(n): f"Camera {n}" for n in range(1, cams + 1)}, at=time.time())
            self.publish()
            print(time.strftime("%H:%M:%S"), "เดโม ON AIR", prog, "· PREVIEW", prev, flush=True)
            i += 1
            time.sleep(step)

    # ---------- ATEM สลับเองตามคิว ----------
    def cue_switch(self, g):
        """เข้าคิวใหม่: ใส่กล้อง "ภาพออก" เข้า PREVIEW ทันที (ตากล้องเห็นไฟเขียว) แล้วตัดขึ้น PROGRAM หลัง switch_delay วิ"""
        if not self.autoswitch or not g:
            return
        pgm = next(((r["pgm"], r["mix"]) for r in g["rows"] if r.get("pgm")), None)
        if not pgm:
            return
        self.switch_seq += 1
        threading.Thread(target=self._do_switch, args=(pgm[0], pgm[1], self.switch_seq, f'{g["seg"]} · {g["cue"]}'), daemon=True).start()

    def _do_switch(self, cam, mix, seq, label):
        if self.state.get("program") == cam:
            return
        try:
            self._atem("preview", cam)
            time.sleep(self.switch_delay)
            if seq != self.switch_seq or not self.autoswitch:  # มีคิวใหม่มาแทน หรือปิดไปแล้ว
                return
            self._atem("mix" if mix else "cut", cam)
            print(time.strftime("%H:%M:%S"), f"ATEM สลับเอง: กล้อง {cam} ({'Mix' if mix else 'Cut'}) · {label}", flush=True)
        except Exception as e:
            print("สั่ง ATEM ไม่ได้:", e, flush=True)

    def _atem(self, what, cam):
        if self.fake:
            with self.lock:
                if what == "preview":
                    self.state.update(preview=cam, at=time.time())
                else:
                    self.state.update(program=cam, preview=self.state.get("program"), at=time.time())
            self.publish()
            return
        if not self.sw or not self.state.get("connected"):
            raise RuntimeError("ยังไม่ได้ต่อ ATEM")
        if what == "preview":
            self.sw.setPreviewInputVideoSource(self.me, cam)
        elif what == "cut":
            self.sw.execCutME(self.me)
        else:
            self.sw.execAutoME(self.me)

    def set_autoswitch(self, on, delay=None):
        self.autoswitch = bool(on)
        if delay is not None:
            self.switch_delay = max(0.0, min(10.0, float(delay)))
        self.switch_seq += 1  # ยกเลิกการตัดที่รออยู่
        print(time.strftime("%H:%M:%S"), "ATEM สลับเอง:", "เปิด" if self.autoswitch else "ปิด", f"(รอ {self.switch_delay:g} วิ ก่อนตัด)", flush=True)
        self.publish()
        return True, "ok"

    def _open(self):
        sw = PyATEMMax.ATEMMax()
        self.sw = sw
        try:
            sw.connect(self.host)
        except Exception as e:
            print("ต่อ ATEM ไม่ได้:", e, flush=True)
        return sw

    def run(self):
        sw, opened, seen, last = self._open(), time.time(), 0.0, None
        while True:
            # ไม่ได้ข้อมูลจาก ATEM เกิน 10 วิ (เช่น เปิดโปรแกรมก่อนเปิด ATEM หรือสายหลุด): เริ่มต่อใหม่
            if time.time() - max(opened, seen) > 10:
                try:
                    sw.disconnect()
                except Exception:
                    pass
                if self.auto:
                    found = find_atem(1.5)
                    if found and self.host not in found:
                        self.host = found[0]
                        print("เจอ ATEM ที่", self.host, flush=True)
                        try:
                            ATEM_FILE.write_text(self.host)
                        except OSError:
                            pass
                sw, opened = self._open(), time.time()
            try:
                # sw.connected ไม่ขึ้นเป็น True กับ ATEM protocol 2.31 ทั้งที่ข้อมูลเข้ามาปกติ
                # จึงดูจากเวลาที่ได้ข้อมูลจากสวิตเชอร์ล่าสุดแทน (ไม่เกิน 3 วิ = ยังต่ออยู่)
                last_contact = getattr(sw, "_lastContact", 0) or 0
                conn = bool(sw.connected) or (not getattr(sw, "_neverConnected", True) and time.time() - last_contact < 3)
                st = {"connected": conn, "model": str(sw.atemModel or "")}
                if conn:
                    prog = sw.programInput[self.me].videoSource.value
                    prev = sw.previewInput[self.me].videoSource.value
                    if prog is None:  # ยังไม่ได้ข้อมูลจริงจากสวิตเชอร์
                        conn, st = False, {"connected": False, "model": st["model"]}
                    else:
                        seen = time.time()
                        st.update(program=prog, preview=prev, transition=bool(sw.transition[self.me].inTransition))
                if conn:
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
                if body.get("op") == "autoswitch":
                    # สั่งเปิด/ปิดได้จากเครื่องนี้เท่านั้น (กันคนในวง Wi-Fi หรือผ่านอุโมงค์มากดเล่น)
                    local = self.client_address[0] in ("127.0.0.1", "::1") and not self.headers.get("Cf-Connecting-Ip")
                    ok, msg = tally.set_autoswitch(body.get("on"), body.get("delay")) if local else (False, "เปิด/ปิดได้จากคอมที่ต่อ ATEM เท่านั้น")
                else:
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
    for probe in ("8.8.8.8", "192.168.1.1", "10.0.0.1"):
        try:
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            s.connect((probe, 9))
            ip = s.getsockname()[0]
            s.close()
            if not ip.startswith("127."):
                ips.add(ip)
                break
        except OSError:
            pass
    return sorted(ips) or ["<ip ของเครื่องนี้>"]


ATEM_FILE = HERE / "data" / "atem.txt"  # IP ของ ATEM ที่เจอล่าสุด


def find_atem(wait=2.5):
    """ส่งคำทักทายของ ATEM (UDP 9910) ไปทุกเครื่องในวงเดียวกัน เครื่องที่ตอบกลับคือ ATEM"""
    hello = bytearray(20)
    hello[0:2] = ((0x02 << 11) | 20).to_bytes(2, "big")
    hello[2:4] = (0x1A2B).to_bytes(2, "big")
    hello[9] = 0x3A
    hello[12] = 0x01
    found = []
    for ip in lan_ips():
        if ip.count(".") != 3:
            continue
        base = ip.rsplit(".", 1)[0]
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.settimeout(0.2)
        try:
            for n in range(1, 255):
                try:
                    s.sendto(bytes(hello), (f"{base}.{n}", 9910))
                except OSError:
                    pass
            end = time.time() + wait
            while time.time() < end:
                try:
                    data, addr = s.recvfrom(2048)
                except socket.timeout:
                    continue
                except OSError:
                    break
                if len(data) >= 12 and data[0] >> 3 & 0x02 and addr[0] not in found:
                    found.append(addr[0])
        finally:
            s.close()
    return found


def pick_atem(arg):
    if arg and arg != "auto":
        return arg
    last = ATEM_FILE.read_text().strip() if ATEM_FILE.exists() else ""
    print("กำลังหา ATEM ในวงแลน...", flush=True)
    found = find_atem()
    if found:
        ip = last if last in found else found[0]
        if len(found) > 1:
            print("เจอ ATEM หลายเครื่อง:", ", ".join(found), "ใช้", ip, flush=True)
        try:
            ATEM_FILE.parent.mkdir(exist_ok=True)
            ATEM_FILE.write_text(ip)
        except OSError:
            pass
        return ip
    ip = last or "192.168.1.105"
    print("หา ATEM ไม่เจอ (เช็กสายแลนและไฟ ATEM) จะลองต่อ", ip, "ไปเรื่อยๆ", flush=True)
    return ip


def main():
    ap = argparse.ArgumentParser(description="JAIFUU Tally")
    ap.add_argument("atem", nargs="?", default="auto", help="IP ของ ATEM (ไม่ใส่ = หาเอง)")
    ap.add_argument("--port", type=int, default=8080)
    ap.add_argument("--fake-atem", action="store_true", help="เดโม: ไม่ต่อ ATEM สลับไฟ ON AIR/PREVIEW เอง")
    ap.add_argument("--event", default="auto", help="รหัสงาน (ไม่ใส่ = ตามงานที่ผู้กำกับใช้ล่าสุดในแอปไลน์)")
    a = ap.parse_args()
    if hasattr(__import__("ctypes"), "windll"):
        # Windows: กันเครื่องหลับระหว่างเปิดไฟแทลลี่ (ES_CONTINUOUS | ES_SYSTEM_REQUIRED)
        __import__("ctypes").windll.kernel32.SetThreadExecutionState(0x80000001)
    _hook = threading.excepthook

    def quiet(args):  # ATEM ปิดอยู่: ตัวต่อ ATEM ล้มเป็นปกติ พิมพ์บรรทัดเดียวพอ (เดี๋ยวต่อใหม่เอง)
        if isinstance(args.exc_value, OSError):
            print("ยังต่อ ATEM ไม่ได้:", args.exc_value, flush=True)
        else:
            _hook(args)
    threading.excepthook = quiet
    auto = a.atem == "auto"
    a.atem = "เดโม" if a.fake_atem else pick_atem(a.atem)
    tally = Tally(a.atem, event=a.event, auto=auto)
    threading.Thread(target=tally.run_fake if a.fake_atem else tally.run, daemon=True).start()
    threading.Thread(target=tally.run_sheet, daemon=True).start()
    srv = ThreadingHTTPServer(("0.0.0.0", a.port), make_handler(tally))
    srv.daemon_threads = True
    print(f"JAIFUU Tally · ATEM {a.atem}")
    for ip in lan_ips():
        print(f"ให้ตากล้องเปิด  http://{ip}:{a.port}  บนมือถือ (Wi-Fi วงเดียวกับเครื่องนี้)")
        print(f"หน้าผู้กำกับ    http://{ip}:{a.port}/director")
    print("หยุดด้วย Ctrl+C", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
