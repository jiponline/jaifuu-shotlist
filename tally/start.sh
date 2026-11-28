#!/bin/bash
# เปิดไฟแทลลี่ + ลิงก์ https สำหรับมือถือที่ใช้เน็ตมือถือ (ผ่าน Cloudflare)
# ใช้:  bash tally/start.sh            (ATEM 192.168.1.105)
#       bash tally/start.sh 192.168.10.240
# หยุด: กด Ctrl+C
cd "$(dirname "$0")/.." || exit 1
ATEM="${1:-192.168.1.105}"
LOG="$(mktemp -t jaifuu-tunnel)"

tally/.venv/bin/python -u tally/tally.py "$ATEM" &
TALLY=$!
tally/bin/cloudflared tunnel --no-autoupdate --url http://localhost:8080 >"$LOG" 2>&1 &
TUNNEL=$!
trap 'kill $TALLY $TUNNEL 2>/dev/null; rm -f "$LOG"; echo; echo "หยุดแล้ว"' EXIT INT TERM

for _ in $(seq 1 30); do
  URL=$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$LOG" | head -1)
  [ -n "$URL" ] && break
  sleep 1
done
echo
if [ -n "$URL" ]; then
  echo "ลิงก์สำหรับมือถือทุกเครือข่าย (4G/5G หรือ Wi-Fi ไหนก็ได้):  $URL"
  echo "ลิงก์ใหม่อาจใช้ไม่ได้ทันที รอราว 30 วินาทีก่อนส่งให้ทีม"
else
  echo "เปิดลิงก์ผ่านอินเทอร์เน็ตไม่สำเร็จ (Mac อาจไม่มีเน็ต) ใช้ลิงก์ในวง Wi-Fi ด้านบนได้"
fi
wait $TALLY
