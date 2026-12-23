<#
.SYNOPSIS
  Build the standalone single-file Windows GUI installer (.exe) for Antigravity Wallpaper Engine.
.DESCRIPTION
  Bundles the production plugin payload (assets, engine, host, sidecars, skills, node_modules\webwallgl,
  cli.js, package.json, plugin.json, LICENSE, README.md) into an embedded resource `payload.zip` and
  compiles `installer\Program.cs` using Windows built-in .NET Framework 4.x `csc.exe` (zero external SDK).
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-installer.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-installer.ps1 -OutExe C:\Temp\installer.exe
#>
[CmdletBinding()]
param(
  [string]$OutExe = ''
)

$ErrorActionPreference = 'Stop'

try {
  [Console]::InputEncoding  = New-Object System.Text.UTF8Encoding($false)
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
  $OutputEncoding           = [Console]::OutputEncoding
} catch { }

$RepoRoot    = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$SourceCs    = Join-Path $RepoRoot 'installer\Program.cs'
$IconFile    = Join-Path $RepoRoot 'installer\app.ico'
$WebWallGl   = Join-Path $RepoRoot 'node_modules\webwallgl'
$CscExe      = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'

if (-not (Test-Path -LiteralPath $SourceCs -PathType Leaf)) {
  throw "找不到安装器源码：$SourceCs"
}
if (-not (Test-Path -LiteralPath $IconFile -PathType Leaf)) {
  throw "找不到安装器图标：$IconFile"
}
if (-not (Test-Path -LiteralPath $CscExe -PathType Leaf)) {
  throw "找不到 Windows 内置 C# 编译器：$CscExe"
}
if (-not (Test-Path -LiteralPath (Join-Path $WebWallGl 'webwallgl.global.min.js') -PathType Leaf)) {
  throw '缺少 node_modules\webwallgl，请先运行 npm ci --ignore-scripts 或 scripts\install.ps1。'
}

$destExe = if ($OutExe) {
  if ([System.IO.Path]::IsPathRooted($OutExe)) {
    [System.IO.Path]::GetFullPath($OutExe)
  } else {
    [System.IO.Path]::GetFullPath((Join-Path $PWD.ProviderPath $OutExe))
  }
} else {
  Join-Path $RepoRoot 'dist-release\Antigravity壁纸引擎安装器.exe'
}

$destDir = Split-Path -Parent $destExe
if ($destDir) {
  New-Item -ItemType Directory -Force -Path $destDir | Out-Null
}

$workDir   = Join-Path $env:TEMP ('agy-we-build-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
$stageDir  = Join-Path $workDir 'payload'
$zipPath   = Join-Path $workDir 'payload.zip'
New-Item -ItemType Directory -Force -Path $stageDir | Out-Null

try {
  Write-Host '[1/3] 正在整理内置插件载荷（仅含生产文件与 WebWallGL，不含测试/旧脚本/个人数据）...' -ForegroundColor Cyan

  $rootFiles = @('package.json', 'plugin.json', 'cli.js', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'README.md')
  foreach ($f in $rootFiles) {
    $src = Join-Path $RepoRoot $f
    if (Test-Path -LiteralPath $src -PathType Leaf) {
      Copy-Item -LiteralPath $src -Destination (Join-Path $stageDir $f) -Force
    }
  }

  $dirsToCopy = @('assets', 'engine', 'host', 'sidecars', 'skills')
  foreach ($d in $dirsToCopy) {
    $src = Join-Path $RepoRoot $d
    if (Test-Path -LiteralPath $src -PathType Container) {
      & robocopy $src (Join-Path $stageDir $d) /E /XF '*.bak*' /R:2 /W:1 /NFL /NDL /NJH /NJS /NC /NS /NP | Out-Null
      if ($LASTEXITCODE -ge 8) { throw "复制目录 $d 失败（退出码 $LASTEXITCODE）" }
    }
  }
  $global:LASTEXITCODE = 0

  $dstWebWallGl = Join-Path $stageDir 'node_modules\webwallgl'
  New-Item -ItemType Directory -Force -Path $dstWebWallGl | Out-Null
  Copy-Item -LiteralPath (Join-Path $WebWallGl 'webwallgl.global.min.js') -Destination (Join-Path $dstWebWallGl 'webwallgl.global.min.js') -Force
  foreach ($metaName in @('package.json', 'LICENSE')) {
    $metaSrc = Join-Path $WebWallGl $metaName
    if (Test-Path -LiteralPath $metaSrc -PathType Leaf) {
      Copy-Item -LiteralPath $metaSrc -Destination (Join-Path $dstWebWallGl $metaName) -Force
    }
  }
  $preShim = Join-Path $WebWallGl 'web-shim.js'
  $dstShim = Join-Path $dstWebWallGl 'web-shim.js'
  $mjsPath = Join-Path $WebWallGl 'webwallgl.mjs'
  if (Test-Path -LiteralPath $mjsPath -PathType Leaf) {
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $nodeCmd) { throw '构建预提取 web-shim.js 需要 PATH 中的 node。' }
    $seedUrl = ([System.Uri](Join-Path $RepoRoot 'engine\shim-seed.js')).AbsoluteUri
    $extractCode = "import fs from 'node:fs'; import { extractWebShim } from '$seedUrl'; const s = extractWebShim(fs.readFileSync(process.argv[1], 'utf8')); if (!s) process.exit(2); fs.writeFileSync(process.argv[2], s, 'utf8'); console.log('web-shim.js:', Buffer.byteLength(s), 'bytes');"
    $global:LASTEXITCODE = 0
    $shimOut = & $nodeCmd.Source --input-type=module -e $extractCode $mjsPath $dstShim 2>&1
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $dstShim -PathType Leaf) -or (Get-Item -LiteralPath $dstShim).Length -eq 0) {
      throw ("预提取 web-shim.js 失败（退出码 $LASTEXITCODE）：`n" + ($shimOut | Out-String))
    }
    Write-Host ("  " + ($shimOut | Out-String).Trim()) -ForegroundColor DarkGray
  } elseif ((Test-Path -LiteralPath $preShim -PathType Leaf) -and (Get-Item -LiteralPath $preShim).Length -gt 0) {
    Copy-Item -LiteralPath $preShim -Destination $dstShim -Force
  } else {
    throw '未找到 webwallgl.mjs 或预提取的 web-shim.js。'
  }

  Write-Host '[2/3] 正在压缩内置资源 payload.zip...' -ForegroundColor Cyan
  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::CreateFromDirectory(
    $stageDir,
    $zipPath,
    [System.IO.Compression.CompressionLevel]::Optimal,
    $false,
    [System.Text.Encoding]::UTF8
  )

  Write-Host '[3/3] 正在编译单文件原生安装器 (.exe)...' -ForegroundColor Cyan
  if (Test-Path -LiteralPath $destExe) {
    Remove-Item -LiteralPath $destExe -Force
  }

  $cscArgs = @(
    '/nologo',
    '/target:winexe',
    '/platform:x64',
    '/optimize+',
    '/utf8output',
    '/codepage:65001',
    "/win32icon:$IconFile",
    "/resource:$zipPath,payload.zip",
    '/r:System.dll',
    '/r:System.Core.dll',
    '/r:System.Drawing.dll',
    '/r:System.Windows.Forms.dll',
    '/r:System.IO.Compression.dll',
    '/r:System.IO.Compression.FileSystem.dll',
    '/r:System.Web.Extensions.dll',
    "/out:$destExe",
    $SourceCs
  )

  $compilerOut = & $CscExe @cscArgs 2>&1
  if ($LASTEXITCODE -ne 0) {
    throw ("C# 编译失败（退出码 $LASTEXITCODE）：`n" + ($compilerOut | Out-String))
  }
  if (-not (Test-Path -LiteralPath $destExe -PathType Leaf)) {
    throw "编译未生成目标安装器：$destExe"
  }

  $sizeMB = [math]::Round((Get-Item -LiteralPath $destExe).Length / 1MB, 2)
  Write-Host "[OK] 单文件安装器构建完成：$destExe ($sizeMB MB)" -ForegroundColor Green
} finally {
  Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue
}
