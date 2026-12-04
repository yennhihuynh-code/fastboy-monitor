# Cài Fastboy Monitor + newzensite MCP. Bấm đúp "Cai-dat.cmd" (hoặc: powershell -ExecutionPolicy Bypass -File .\install.ps1)
#
# - Chép tool vào %LOCALAPPDATA%\newzensite-mcp (chỗ cố định, không phụ thuộc thư mục giải nén)
# - Bản có sẵn Node (thư mục node\ trong gói): dùng node đó, không cần cài Node, không cần mạng
# - Tạo icon "Fastboy Monitor" ngoài Desktop + Start Menu
# - Thêm server "newzensite" vào Antigravity / Codex nếu máy có (sao lưu file cũ thành .bak)
# Token / phiên CRM / sổ ticket nằm ở %USERPROFILE%\.newzensite-mcp (KHÔNG nằm trong gói).

$ErrorActionPreference = "Stop"
$src = $PSScriptRoot
$dest = Join-Path $env:LOCALAPPDATA "newzensite-mcp"

# 0) Monitor cũ đang chạy thì tắt để chép đè được
if (-not $env:FASTBOY_TEST_DIR) { try { Invoke-WebRequest -UseBasicParsing -Method Post "http://127.0.0.1:4747/quit" -TimeoutSec 2 | Out-Null; Start-Sleep -Milliseconds 800 } catch {} }

# 1) Node: ưu tiên Node đi kèm gói
$bundled = Test-Path (Join-Path $src "node\node.exe")
if ($bundled) {
  $nodeExe = Join-Path $dest "node\node.exe"
  Write-Host "Bản có sẵn Node, không cần cài Node."
} else {
  $node = Get-Command node -ErrorAction SilentlyContinue
  if (-not $node) {
    Write-Host "Chưa có Node.js. Cài bằng:  winget install OpenJS.NodeJS.LTS  rồi chạy lại. (Hoặc dùng bản Full có sẵn Node.)" -ForegroundColor Red
    exit 1
  }
  $ver = (& node -v).TrimStart("v")
  if ([int]($ver.Split(".")[0]) -lt 22) { Write-Host "Node $ver quá cũ, cần 22 trở lên (winget upgrade OpenJS.NodeJS.LTS)." -ForegroundColor Red; exit 1 }
  $nodeExe = $node.Source
  Write-Host "Node $ver OK"
}

# 2) Chép file
New-Item -ItemType Directory -Force $dest | Out-Null
Get-ChildItem $src -File | Where-Object { $_.Extension -ne ".cmd" -and $_.Name -notlike "HUONG DAN*" } | Copy-Item -Destination $dest -Force
foreach ($d in @("crm-bridge", "node", "node_modules")) {
  $p = Join-Path $src $d
  if (Test-Path $p) { Copy-Item $p $dest -Recurse -Force }
}
$server = Join-Path $dest "server.mjs"
$monitor = Join-Path $dest "monitor.mjs"
Write-Host "Đã chép tool vào $dest"

# 2b) Thư viện (bản Full đã có sẵn node_modules)
if (-not (Test-Path (Join-Path $src "node_modules"))) {
  Push-Location $dest
  try { & npm ci --omit=dev --no-audit --no-fund | Out-Null; if ($LASTEXITCODE) { throw "npm ci" }; Write-Host "Đã cài thư viện" }
  catch { Write-Host "Cài thư viện lỗi (cần mạng) — Popup nhanh sẽ không đọc được ngày bằng AI, các tool khác vẫn chạy." -ForegroundColor Yellow }
  finally { Pop-Location }
}

# 3) Icon Fastboy Monitor (Desktop + Start Menu): chạy ngầm, mở cửa sổ, không hiện màn hình đen
$ico = Join-Path $dest "fastboy.ico"
$sh = New-Object -ComObject WScript.Shell
$lnkArgs = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -Command `"& '$nodeExe' '$monitor' --launch`""
$lnkDirs = if ($env:FASTBOY_TEST_DIR) { @($env:FASTBOY_TEST_DIR) } else { @([Environment]::GetFolderPath("Desktop"), [Environment]::GetFolderPath("Programs")) } # test: không đụng Desktop thật
foreach ($dir in $lnkDirs) {
  $lnk = $sh.CreateShortcut((Join-Path $dir "Fastboy Monitor.lnk"))
  $lnk.TargetPath = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
  $lnk.Arguments = $lnkArgs
  $lnk.WorkingDirectory = $dest
  $lnk.WindowStyle = 7
  if (Test-Path $ico) { $lnk.IconLocation = "$ico,0" }
  $lnk.Description = "Mở Fastboy Monitor"
  $lnk.Save()
}
Write-Host "Đã tạo icon 'Fastboy Monitor' ngoài Desktop và trong Start Menu" -ForegroundColor Green

# 4) Antigravity (nếu máy có)
$cfgDir = Join-Path $env:USERPROFILE ".gemini\antigravity"
if (Test-Path (Join-Path $env:USERPROFILE ".gemini")) {
  $cfg = Join-Path $cfgDir "mcp_config.json"
  New-Item -ItemType Directory -Force $cfgDir | Out-Null
  $obj = $null
  if (Test-Path $cfg) {
    Copy-Item $cfg "$cfg.bak" -Force
    $raw = Get-Content $cfg -Raw -Encoding UTF8
    if ($raw.Trim()) { $obj = $raw | ConvertFrom-Json }
  }
  if (-not $obj) { $obj = [pscustomobject]@{} }
  if (-not ($obj.PSObject.Properties.Name -contains "mcpServers")) { $obj | Add-Member -NotePropertyName mcpServers -NotePropertyValue ([pscustomobject]@{}) }
  $entry = [pscustomobject]@{ command = $nodeExe; args = @($server) }
  if ($obj.mcpServers.PSObject.Properties.Name -contains "newzensite") { $obj.mcpServers.newzensite = $entry }
  else { $obj.mcpServers | Add-Member -NotePropertyName newzensite -NotePropertyValue $entry }
  [System.IO.File]::WriteAllText($cfg, ($obj | ConvertTo-Json -Depth 20), (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "Đã thêm 'newzensite' vào Antigravity" -ForegroundColor Green
}

# 4b) Codex (nếu máy có)
$codexDir = Join-Path $env:USERPROFILE ".codex"
if (Test-Path $codexDir) {
  $toml = Join-Path $codexDir "config.toml"
  $old = if (Test-Path $toml) { [System.IO.File]::ReadAllText($toml) } else { "" }
  if ($old -notmatch '(?m)^\[mcp_servers\.newzensite\]') {
    if ($old) { Copy-Item $toml "$toml.bak" -Force }
    $q = { param($s) '"' + ($s -replace '\\', '\\' -replace '"', '\"') + '"' } # TOML basic string
    $add = "`n[mcp_servers.newzensite]`ncommand = $(& $q $nodeExe)`nargs = [$(& $q $server)]`ntool_timeout_sec = 1200`n"
    [System.IO.File]::WriteAllText($toml, $old.TrimEnd() + "`n" + $add, (New-Object System.Text.UTF8Encoding($false)))
    Write-Host "Đã thêm 'newzensite' vào Codex" -ForegroundColor Green
  }
}

# 5) Kiểm tra server khởi động được
$init = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"install-check","version":"1"}}}' + "`n" + '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' + "`n"
$env:NEWZEN_NO_MONITOR = "1"
$out = $init | & $nodeExe $server 2>$null
$n = ([regex]::Matches(($out -join "`n"), '"name":"[a-z_]+","description"')).Count
if ($n -gt 0) { Write-Host "Tool chạy được ($n lệnh)." -ForegroundColor Green } else { Write-Host "Tool không khởi động được, chụp màn hình này gửi người hỗ trợ." -ForegroundColor Yellow }

Write-Host ""
Write-Host "XONG. Bấm đúp icon 'Fastboy Monitor' ngoài Desktop để mở." -ForegroundColor Green
Write-Host "Lần đầu: bấm Đăng nhập Newzen trên Monitor, rồi cài extension CRM (xem file HUONG DAN SU DUNG.txt)."
Write-Host "Extension CRM nằm ở: $dest\crm-bridge"
Write-Host ""
Write-Host "Dùng cho Claude Code:  claude mcp add --scope user newzensite -- `"$nodeExe`" `"$server`""
