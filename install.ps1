param(
  [string]$TargetDir = "$env:USERPROFILE\.gemini\config\plugins\github-connect",
  [string]$RepoUrl = "https://github.com/jzPPP3333/agy-GitHub-Connect.git"
)

$ErrorActionPreference = "Stop"
$ScriptPath = $MyInvocation.MyCommand.Path
$SourceDir = if ($ScriptPath) { Split-Path -Parent $ScriptPath } else { "" }

Write-Host "==> 安装 agy-GitHub-Connect (移植自 dsh-github-connect) 到: $TargetDir"
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $TargetDir) | Out-Null

if ($SourceDir -and (Test-Path "$SourceDir\plugin.json")) {
  if ((Resolve-Path $SourceDir).Path -ne (New-Item -ItemType Directory -Force -Path $TargetDir | Resolve-Path).Path) {
    Remove-Item -Recurse -Force $TargetDir
    New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
    Copy-Item -Path "$SourceDir\*" -Destination $TargetDir -Recurse -Force -Exclude @(".git", "node_modules")
  }
} else {
  $TmpClone = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-ghc-" + [guid]::NewGuid().ToString("N"))
  try {
    Write-Host "==> 从远端克隆最新源码: $RepoUrl"
    git clone --depth=1 $RepoUrl $TmpClone
    if (Test-Path $TargetDir) { Remove-Item -Recurse -Force $TargetDir }
    New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
    Copy-Item -Path "$TmpClone\*" -Destination $TargetDir -Recurse -Force -Exclude @(".git", "node_modules")
  } finally {
    if (Test-Path $TmpClone) { Remove-Item -Recurse -Force $TmpClone }
  }
}

if ($env:AGY_SKIP_LAUNCHER -ne "1" -and (Get-Command node -ErrorAction SilentlyContinue)) {
  Push-Location $TargetDir
  try {
    node -e "import('./lib/cdp-keepalive.mjs').then(m => m.installCdpLauncher()).then(r => console.log('==> 已生成专属 CDP 快捷方式:', r.path)).catch(() => {})" 2>$null
  } finally {
    Pop-Location
  }
}

if (Get-Command agy -ErrorAction SilentlyContinue) {
  Write-Host "==> 执行 agy plugin validate 校验..."
  agy plugin validate --strict $TargetDir
}

Write-Host ""
Write-Host "  ✅ 安装完成！（零外部依赖，凭据独立保存在 plugin_data\github-connect，升级不丢失）"
Write-Host "  - 官方原生模式：对话输入 /github 或在右侧辅助栏打开「GitHub 工作台」即可使用。"
Write-Host "  - 可选开启输入框左下角常驻按钮：powershell -ExecutionPolicy Bypass -File `"$TargetDir\scripts\launch-with-cdp.ps1`" -Restart"
