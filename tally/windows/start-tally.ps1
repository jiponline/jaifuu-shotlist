# JAIFUU Tally: เปิดไฟแทลลี่ (+ ลิงก์สำรองผ่าน Cloudflare ถ้ามี cloudflared)
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$env:PYTHONUTF8 = '1'; $env:PYTHONIOENCODING = 'utf-8'
$Host.UI.RawUI.WindowTitle = 'JAIFUU Tally (ปิดหน้าต่างนี้ = ไฟแทลลี่หยุด)'
$Tally = Split-Path -Parent $PSScriptRoot
$VPy = Join-Path $Tally '.venv-win\Scripts\python.exe'
$Cf  = Join-Path $Tally 'bin\cloudflared.exe'
$Log = Join-Path $env:TEMP 'jaifuu-tunnel.log'
if (-not (Test-Path $VPy)) { Write-Host 'ยังไม่ได้ติดตั้ง ดับเบิลคลิก install.bat ก่อน' -ForegroundColor Yellow; exit 1 }

$Log2 = Join-Path $env:TEMP 'jaifuu-tunnel-out.log'

# ปิดตัวเก่าที่อาจค้างอยู่ (ไฟแทลลี่ที่จับพอร์ต 8080 และ cloudflared ของโฟลเดอร์นี้)
try {
  Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction Stop | ForEach-Object {
    $o = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue
    if ($o -and $o.ProcessName -like 'python*') { Stop-Process $o.Id -Force }
  }
} catch { }
Get-Process cloudflared -ErrorAction SilentlyContinue |
  Where-Object { $_.Path -eq $Cf } | Stop-Process -Force -ErrorAction SilentlyContinue

$tunnel = $null
if (Test-Path $Cf) {
  Remove-Item $Log, $Log2 -ErrorAction SilentlyContinue
  $tunnel = Start-Process $Cf -ArgumentList 'tunnel', '--no-autoupdate', '--url', 'http://localhost:8080' `
    -RedirectStandardError $Log -RedirectStandardOutput $Log2 -NoNewWindow -PassThru
}
$atem = if ($args.Count -gt 0) { $args[0] } else { 'auto' }
$p = Start-Process $VPy -ArgumentList '-u', "`"$Tally\tally.py`"", $atem -NoNewWindow -PassThru
try {
  if ($tunnel) {
    $url = $null
    for ($i = 0; $i -lt 30 -and -not $url; $i++) {
      Start-Sleep 1
      if (Test-Path $Log) {
        $m = Select-String -Path $Log -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' | Select-Object -First 1
        if ($m) { $url = $m.Matches[0].Value }
      }
    }
    Write-Host ''
    if ($url) {
      Write-Host "ลิงก์สำรองผ่าน 4G/5G:  $url" -ForegroundColor Green
      Write-Host 'ลิงก์นี้เปลี่ยนทุกครั้งที่เปิด รอราว 30 วินาทีก่อนส่งให้ทีม' -ForegroundColor DarkGray
    } else {
      Write-Host 'เปิดลิงก์สำรองไม่สำเร็จ (เครื่องอาจไม่มีเน็ต) ใช้ลิงก์ในวง Wi-Fi ด้านบนได้' -ForegroundColor Yellow
    }
  }
  $p.WaitForExit()
} finally {
  if ($tunnel -and -not $tunnel.HasExited) { Stop-Process $tunnel.Id -Force -ErrorAction SilentlyContinue }
  if (-not $p.HasExited) { Stop-Process $p.Id -Force -ErrorAction SilentlyContinue }
}
