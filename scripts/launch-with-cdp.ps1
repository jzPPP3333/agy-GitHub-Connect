param(
  [int]$Port = 9222,
  [switch]$Restart
)

$ErrorActionPreference = "Stop"
$Candidates = @(
  "$env:LOCALAPPDATA\Programs\Antigravity\Antigravity.exe",
  "$env:ProgramFiles\Antigravity\Antigravity.exe"
)
$AppExe = $Candidates | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $AppExe) {
  Write-Error "[github-connect] 未找到 Antigravity.exe，请手动传入 --remote-debugging-port=$Port 启动。"
  exit 1
}

$Running = Get-Process -Name "Antigravity" -ErrorAction SilentlyContinue
if ($Running) {
  if ($Restart) {
    Write-Host "[github-connect] 正在关闭当前运行的 Antigravity..."
    $Running | Close-MainWindow | Out-Null
    Start-Sleep -Seconds 2
    Get-Process -Name "Antigravity" -ErrorAction SilentlyContinue | Stop-Process -Force
  } else {
    Write-Host "[github-connect] Antigravity 已在运行，请加上 -Restart 参数重新以调试端口启动。"
    exit 0
  }
}

Write-Host "[github-connect] 正在以 --remote-debugging-port=$Port 启动 Antigravity..."
Start-Process -FilePath $AppExe -ArgumentList "--remote-debugging-port=$Port"
