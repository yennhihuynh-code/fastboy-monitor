# Đăng nhập Claude Code chạy nền (dùng cho tab "Tự làm" trên Monitor).
# Xóa các biến môi trường của phiên Claude desktop (CLAUDE_CODE_*), nếu không CLI sẽ tưởng mình là phiên con
# và không lưu/đọc đăng nhập riêng.
Get-ChildItem env: | Where-Object { $_.Name -match '^(CLAUDE|CLAUDECODE)' } | ForEach-Object { [Environment]::SetEnvironmentVariable($_.Name, $null) }
$bin = $env:NEWZEN_CLAUDE_BIN
if (-not $bin) { $cmd = Get-Command claude -ErrorAction SilentlyContinue; if ($cmd) { $bin = $cmd.Source } }
if (-not $bin) { $bin = Get-ChildItem "$env:LOCALAPPDATA\Claude-Data" -Recurse -Filter claude.exe -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName }
if (-not $bin) { Write-Host "Không tìm thấy claude.exe (cài Claude Code hoặc app Claude desktop)." -ForegroundColor Red; exit 1 }
Write-Host "Dùng: $bin"
& $bin auth login
Write-Host ""
& $bin auth status
