# JAIFUU Tally: ติดตั้งบน Windows (ดับเบิลคลิก install.bat)
# ลง Python, ไลบรารี ATEM, cloudflared, ใส่รหัส MAC_KEY, เปิดไฟร์วอลล์พอร์ต 8080, สร้างไอคอนบนเดสก์ท็อป
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Tally = Split-Path -Parent $PSScriptRoot
$Venv  = Join-Path $Tally '.venv-win'
$VPy   = Join-Path $Venv 'Scripts\python.exe'
function Step($t) { Write-Host ''; Write-Host "== $t" -ForegroundColor Cyan }
function Ok($t)   { Write-Host "   $t" -ForegroundColor Green }
function Warn($t) { Write-Host "   $t" -ForegroundColor Yellow }

Write-Host 'ติดตั้ง JAIFUU Tally (ไฟแทลลี่)' -ForegroundColor White

# ---------- 1. Python ----------
Step '1/5 Python'
function Find-Python {
  foreach ($s in @('py -3', 'python')) {
    $c = $s -split ' '
    $cmd = Get-Command $c[0] -ErrorAction SilentlyContinue
    if (-not $cmd) { continue }
    if ($cmd.Source -like '*WindowsApps*') { continue }   # ตัวหลอกที่เปิด Microsoft Store
    try {
      $a = @($c | Select-Object -Skip 1) + @('-c', 'import sys;print(sys.version_info[0]*100+sys.version_info[1])')
      $v = & $c[0] @a 2>$null
      if ([int]"$v" -ge 309) { return , $c }
    } catch { }
  }
  return $null
}
$Py = Find-Python
if (-not $Py) {
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    Warn 'ยังไม่มี Python กำลังลงผ่าน winget (ถ้าถามให้ตอบ Y)'
    winget install -e --id Python.Python.3.12 --scope user
    $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
    $Py = Find-Python
  }
  if (-not $Py) {
    Warn 'ลง Python เองไม่สำเร็จ จะเปิดหน้าเว็บ python.org ให้'
    Warn 'ดาวน์โหลด Python 3 (Windows installer 64-bit) ตอนติดตั้งติ๊ก "Add python.exe to PATH" แล้วดับเบิลคลิก install.bat ใหม่'
    Start-Process 'https://www.python.org/downloads/windows/'
    exit 1
  }
}
Ok ("ใช้ " + ($Py -join ' '))

# ---------- 2. ไลบรารีอ่าน ATEM ----------
Step '2/5 ไลบรารี ATEM (PyATEMMax)'
if (-not (Test-Path $VPy)) {
  $a = @($Py | Select-Object -Skip 1) + @('-m', 'venv', $Venv)
  & $Py[0] @a
}
& $VPy -m pip install --disable-pip-version-check -q --upgrade pip
& $VPy -m pip install --disable-pip-version-check -q 'PyATEMMax==1.0b9'
if ($LASTEXITCODE -ne 0) { Warn 'ลงไลบรารีไม่สำเร็จ เช็กอินเทอร์เน็ตแล้วลองใหม่'; exit 1 }
Ok 'เรียบร้อย'

# ---------- 3. cloudflared (ทางสำรองผ่านเน็ตมือถือ) ----------
Step '3/5 cloudflared (ลิงก์สำรองผ่าน 4G)'
$Bin = Join-Path $Tally 'bin'
$Cf  = Join-Path $Bin 'cloudflared.exe'
if (Test-Path $Cf) { Ok 'มีอยู่แล้ว' } else {
  New-Item -ItemType Directory -Force $Bin | Out-Null
  try {
    $ProgressPreference = 'SilentlyContinue'
    Invoke-WebRequest -UseBasicParsing -OutFile $Cf 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe'
    Ok 'ดาวน์โหลดจาก GitHub ของ Cloudflare แล้ว'
  } catch { Warn 'ดาวน์โหลดไม่สำเร็จ ข้ามไปก่อน (ไฟแทลลี่ในวง Wi-Fi ยังใช้ได้)' }
}

# ---------- 4. รหัส MAC_KEY ----------
Step '4/5 รหัส MAC_KEY (ให้กล้องกดรับทราบคำสั่งจากแอปไลน์ได้)'
$Data = Join-Path $Tally 'data'
$Key  = Join-Path $Data 'mac_key.txt'
New-Item -ItemType Directory -Force $Data | Out-Null
if ((Test-Path $Key) -and ("$(Get-Content $Key -Raw)".Trim().Length -ge 16)) { Ok 'มีรหัสแล้ว' } else {
  $k = "" + (Read-Host '   วางรหัส MAC_KEY แล้วกด Enter (ไม่มีให้กด Enter ข้าม)')
  if ($k.Trim().Length -ge 16) { [IO.File]::WriteAllText($Key, $k.Trim()); Ok 'บันทึกแล้ว' }
  else { Warn 'ข้ามไปก่อน ไฟแทลลี่ใช้ได้ แต่กดรับทราบคำสั่งจากหน้าไฟแทลลี่จะไม่เข้าแอปไลน์' }
}

# ---------- 5. ไฟร์วอลล์ + ไอคอน ----------
Step '5/5 เปิดให้มือถือเข้าพอร์ต 8080 และสร้างไอคอน'
$rule = Get-NetFirewallRule -DisplayName 'JAIFUU Tally 8080' -ErrorAction SilentlyContinue
if ($rule) { Ok 'ไฟร์วอลล์ตั้งไว้แล้ว' } else {
  Warn 'Windows จะถามสิทธิ์ผู้ดูแล ให้กด Yes'
  try {
    Start-Process powershell -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile', '-Command',
      "New-NetFirewallRule -DisplayName 'JAIFUU Tally 8080' -Direction Inbound -Protocol TCP -LocalPort 8080 -Action Allow -Profile Any"
    Ok 'เปิดพอร์ต 8080 แล้ว'
  } catch { Warn 'ไม่ได้เปิดไฟร์วอลล์ ถ้ามือถือเข้าไม่ได้ ให้รัน install.bat ใหม่แล้วกด Yes' }
}
$Desk = [Environment]::GetFolderPath('Desktop')
$ws = New-Object -ComObject WScript.Shell
$lnk = $ws.CreateShortcut((Join-Path $Desk 'JAIFUU Tally.lnk'))
$lnk.TargetPath = Join-Path $PSScriptRoot 'start-tally.bat'
$lnk.WorkingDirectory = $PSScriptRoot
$lnk.IconLocation = "$env:SystemRoot\System32\shell32.dll,137"
$lnk.Save()
Ok 'สร้างไอคอน "JAIFUU Tally" บนเดสก์ท็อปแล้ว'

Write-Host ''
Write-Host 'ติดตั้งเสร็จ ดับเบิลคลิกไอคอน JAIFUU Tally บนเดสก์ท็อปเพื่อเปิดไฟแทลลี่' -ForegroundColor Green
