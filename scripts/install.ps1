<#
.SYNOPSIS
  Register antigravity-wallpaper-engine into Antigravity's official global plugins directory.
.DESCRIPTION
  Supports 100% offline / zero-environment deployment on Windows:
    1. Resolves Node runtime in priority order:
         bundled `runtime\node.exe` -> explicit `-NodeExe` -> system `node` (>=22) -> Antigravity.exe (`ELECTRON_RUN_AS_NODE=1`).
    2. Uses bundled `node_modules\webwallgl` offline when present; otherwise installs via `npm`
       or downloads the official `webwallgl` tarball directly via PowerShell + Windows built-in `tar.exe`.
    3. Copies plugin files (including `runtime\node.exe` if bundled) into
       `~/.gemini/config/plugins/antigravity-wallpaper-engine` and writes target-machine `host-config.json`.
#>
[CmdletBinding()]
param(
  [switch]$Junction,
  [string]$PluginsRoot = (Join-Path $env:USERPROFILE '.gemini\config\plugins'),
  [string]$NodeExe = '',
  [switch]$NodeRunAsElectron
)

$ErrorActionPreference = 'Stop'
try {
  [Console]::InputEncoding  = New-Object System.Text.UTF8Encoding($false)
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
  $OutputEncoding           = [Console]::OutputEncoding
} catch { }

$RepoRoot   = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$PluginName = 'antigravity-wallpaper-engine'
$TargetDir  = Join-Path $PluginsRoot $PluginName

Write-Host "[antigravity-wallpaper-engine] Source: $RepoRoot"
Write-Host "[antigravity-wallpaper-engine] Target: $TargetDir"

function Find-AntigravityExeFallback {
  $proc = Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue | Where-Object { $_.Path } | Select-Object -First 1
  if ($proc -and (Test-Path -LiteralPath $proc.Path -PathType Leaf)) { return $proc.Path }
  $candidates = @()
  if ($env:LOCALAPPDATA) { $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\antigravity\Antigravity.exe') }
  if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'Antigravity\Antigravity.exe') }
  foreach ($p in $candidates) {
    if ($p -and (Test-Path -LiteralPath $p -PathType Leaf)) { return $p }
  }
  return $null
}

function Get-NodeMajorVersion([string]$ExePath, [bool]$RunAsElectron) {
  $prev = $env:ELECTRON_RUN_AS_NODE
  try {
    if ($RunAsElectron) { $env:ELECTRON_RUN_AS_NODE = '1' } else { Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
    $ver = (& $ExePath -v 2>$null | Select-Object -First 1)
    if ($ver -match '^v?(\d+)\.') { return @{ Text = $ver.Trim(); Major = [int]$Matches[1] } }
  } catch { } finally {
    if ($null -eq $prev) { Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue } else { $env:ELECTRON_RUN_AS_NODE = $prev }
  }
  return $null
}

function Resolve-InstallNode {
  # 1. Bundled portable Node inside offline package
  $bundled = Join-Path $RepoRoot 'runtime\node.exe'
  if (Test-Path -LiteralPath $bundled -PathType Leaf) {
    $v = Get-NodeMajorVersion $bundled $false
    if ($v) { return @{ Path = $bundled; RunAsElectron = $false; Version = $v.Text; Source = 'portable' } }
  }
  # 2. Explicit NodeExe argument
  if ($NodeExe -and (Test-Path -LiteralPath $NodeExe -PathType Leaf)) {
    $v = Get-NodeMajorVersion $NodeExe ([bool]$NodeRunAsElectron)
    if ($v) { return @{ Path = $NodeExe; RunAsElectron = [bool]$NodeRunAsElectron; Version = $v.Text; Source = 'provided' } }
  }
  # 3. System node in PATH (>= v22)
  $sysCmd = Get-Command node -ErrorAction SilentlyContinue
  if ($sysCmd -and $sysCmd.Source) {
    $v = Get-NodeMajorVersion $sysCmd.Source $false
    if ($v -and $v.Major -ge 22) { return @{ Path = $sysCmd.Source; RunAsElectron = $false; Version = $v.Text; Source = 'system' } }
  }
  # 4. Antigravity bundled Electron Node runtime
  $agyExe = Find-AntigravityExeFallback
  if ($agyExe) {
    $v = Get-NodeMajorVersion $agyExe $true
    if ($v) { return @{ Path = $agyExe; RunAsElectron = $true; Version = $v.Text; Source = 'antigravity-bundled' } }
  }
  throw '未找到可用 Node.js 运行时（既无便携 runtime\node.exe，也无系统 Node >= 22 或 Antigravity.exe）。'
}

function Get-WebWallGLLockedRelease {
  $lock = Get-Content -LiteralPath (Join-Path $RepoRoot 'package-lock.json') -Raw | ConvertFrom-Json
  $entry = $lock.packages.'node_modules/webwallgl'
  if (-not $entry -or [string]$entry.version -notmatch '^[0-9]+[.][0-9]+[.][0-9]+(?:-[0-9A-Za-z.-]+)?$' -or -not $entry.integrity) {
    throw 'webwallgl requires an exact package-lock version and integrity'
  }
  return $entry
}

function Assert-WebWallGLArchive([string]$Archive, [string]$Integrity, [string]$Sha1) {
  if ($Integrity) {
    $matched = $false
    foreach ($token in $Integrity.Split(' ')) {
      if ($token -notmatch '^(sha512|sha384|sha256|sha1)-([A-Za-z0-9+/=]+)$') { continue }
      $algorithm = $Matches[1].ToUpperInvariant()
      $expected = $Matches[2]
      $hasher = [Security.Cryptography.HashAlgorithm]::Create($algorithm)
      $stream = [IO.File]::OpenRead($Archive)
      try { $bytes = $hasher.ComputeHash($stream) } finally { $stream.Dispose(); $hasher.Dispose() }
      if ([Convert]::ToBase64String($bytes) -ceq $expected) { $matched = $true }
    }
    if (-not $matched) { throw 'webwallgl integrity mismatch' }
  } elseif ($Sha1 -match '^[A-Fa-f0-9]{40}$') {
    $hasher = [Security.Cryptography.SHA1]::Create()
    $stream = [IO.File]::OpenRead($Archive)
    try { $actual = [BitConverter]::ToString($hasher.ComputeHash($stream)).Replace('-', '') } finally { $stream.Dispose(); $hasher.Dispose() }
    if ($actual -ine $Sha1) { throw 'webwallgl SHA1 mismatch' }
  } else { throw 'webwallgl archive has no verifiable digest' }
}

function Get-InstallCopyMode([string]$Entry) {
  if (@('assets', 'engine', 'host', 'sidecars', 'skills') -ccontains $Entry) { return '/MIR' }
  return '/E'
}

function Ensure-WebWallGLDependency {
  $pkgDir = Join-Path $RepoRoot 'node_modules\webwallgl'
  $mainJs = Join-Path $pkgDir 'webwallgl.global.min.js'
  if (Test-Path -LiteralPath $mainJs -PathType Leaf) {
    Write-Host '[antigravity-wallpaper-engine] Dependency webwallgl: ready (offline bundle)'
    return
  }

  $npmCmd = Get-Command npm -ErrorAction SilentlyContinue
  if ($npmCmd) {
    Write-Host '[antigravity-wallpaper-engine] Installing npm dependencies (webwallgl)...'
    Push-Location $RepoRoot
    try {
      & npm ci --ignore-scripts --no-audit --no-fund
      if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $mainJs -PathType Leaf)) { return }
    } finally {
      Pop-Location
    }
  }

  # Zero-npm fallback: fetch official webwallgl tarball directly + extract with Windows built-in tar.exe
  $tarCmd = Get-Command tar.exe -ErrorAction SilentlyContinue
  if (-not $tarCmd) {
    throw '缺少 node_modules\webwallgl 且当前环境既无 npm 也无 tar.exe，请改用单文件安装器「Antigravity壁纸引擎安装器.exe」。'
  }
  Write-Host '[antigravity-wallpaper-engine] 未检测到 npm，正在免依赖拉取 webwallgl 运行包...'
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $release = Get-WebWallGLLockedRelease
  $version = [string]$release.version
  $registries = @("https://registry.npmjs.org/webwallgl/$version", "https://registry.npmmirror.com/webwallgl/$version")
  $dist = $null
  $tarballUrl = $null
  foreach ($url in $registries) {
    try {
      $meta = Invoke-RestMethod -Uri $url -TimeoutSec 15 -UseBasicParsing
      if ($meta -and $meta.version -ceq $version -and $meta.dist -and $meta.dist.tarball -and ([uri]$meta.dist.tarball).Scheme -eq 'https') {
        $dist = $meta.dist
        $tarballUrl = [string]$meta.dist.tarball
        break
      }
    } catch { }
  }
  if (-not $tarballUrl) {
    throw '无法联网下载 webwallgl，请改用单文件安装器「Antigravity壁纸引擎安装器.exe」或在联网环境重试。'
  }

  $tmpDir = Join-Path $env:TEMP ('agy-we-webwallgl-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
  $tgzPath = Join-Path $tmpDir 'webwallgl.tgz'
  New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
  try {
    Invoke-WebRequest -Uri $tarballUrl -OutFile $tgzPath -TimeoutSec 30 -UseBasicParsing
    # Anchor to the lock and validate registry metadata before extracting.
    Assert-WebWallGLArchive $tgzPath ([string]$release.integrity) ''
    Assert-WebWallGLArchive $tgzPath ([string]$dist.integrity) ([string]$dist.shasum)
    & $tarCmd.Source -xzf $tgzPath -C $tmpDir
    if ($LASTEXITCODE -ne 0) { throw "tar 解压 webwallgl 失败（退出码 $LASTEXITCODE）" }
    $extractedPkg = Join-Path $tmpDir 'package'
    if (-not (Test-Path -LiteralPath (Join-Path $extractedPkg 'webwallgl.global.min.js') -PathType Leaf)) {
      throw '下载的 webwallgl 包结构不完整'
    }
    New-Item -ItemType Directory -Force -Path $pkgDir | Out-Null
    & robocopy $extractedPkg $pkgDir /E /R:2 /W:1 /NFL /NDL /NJH /NJS /NC /NS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "复制 webwallgl 失败（退出码 $LASTEXITCODE）" }
    $global:LASTEXITCODE = 0
    Write-Host '[antigravity-wallpaper-engine] webwallgl 已自动拉取就绪。'
  } finally {
    Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

# 1. Resolve Node runtime (portable -> provided -> system >=22 -> Antigravity bundled)
$nodeInfo = Resolve-InstallNode
Write-Host "[antigravity-wallpaper-engine] Node: $($nodeInfo.Version) ($($nodeInfo.Source): $($nodeInfo.Path))"

# 2. Ensure webwallgl dependency is available
Ensure-WebWallGLDependency

# 3. Ensure plugins root exists
if (-not (Test-Path $PluginsRoot)) {
  New-Item -ItemType Directory -Force -Path $PluginsRoot | Out-Null
}

# 4. Clean previous junction safely (for copy mode, overlay-sync in place so a running Sidecar's CWD stays valid)
if (Test-Path -LiteralPath $TargetDir) {
  $item = Get-Item -LiteralPath $TargetDir -Force
  if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
    cmd /c rmdir "$TargetDir"
    if ($LASTEXITCODE -ne 0) { throw "Failed to remove existing junction: $TargetDir" }
  } elseif ($Junction) {
    Remove-Item -LiteralPath $TargetDir -Recurse -Force
  }
}

# 5. Install (real directory copy by default; Antigravity skips Windows junctions)
if ($Junction) {
  New-Item -ItemType Junction -Path $TargetDir -Target $RepoRoot | Out-Null
  Write-Host "[antigravity-wallpaper-engine] Installed (junction) -> $TargetDir"
} else {
  New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
  $include = @('package.json', 'plugin.json', 'cli.js', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'README.md', 'assets', 'engine', 'host', 'sidecars', 'skills')
  foreach ($entry in $include) {
    $srcPath = Join-Path $RepoRoot $entry
    $dstPath = Join-Path $TargetDir $entry
    if (Test-Path -LiteralPath $srcPath -PathType Container) {
      $copyMode = Get-InstallCopyMode $entry
      & robocopy $srcPath $dstPath $copyMode /XF '*.bak*' /R:2 /W:1 /NFL /NDL /NJH /NJS /NC /NS /NP | Out-Null
      if ($LASTEXITCODE -ge 8) { throw "robocopy failed for $entry with exit code $LASTEXITCODE" }
    } elseif (Test-Path -LiteralPath $srcPath -PathType Leaf) {
      Copy-Item -LiteralPath $srcPath -Destination $dstPath -Force
    }
  }
  # Copy only minimal runtime files for webwallgl (skips ~11.4 MB unused mediabunny + imgs/d.ts/README/1.4 MB webwallgl.mjs)
  $wwSrc = Join-Path $RepoRoot 'node_modules\webwallgl'
  $wwDst = Join-Path $TargetDir 'node_modules\webwallgl'
  New-Item -ItemType Directory -Force -Path $wwDst | Out-Null
  foreach ($wwFile in @('webwallgl.global.min.js', 'package.json', 'LICENSE')) {
    $wwFileSrc = Join-Path $wwSrc $wwFile
    if (Test-Path -LiteralPath $wwFileSrc -PathType Leaf) {
      Copy-Item -LiteralPath $wwFileSrc -Destination (Join-Path $wwDst $wwFile) -Force
    }
  }
  $wwShimSrc = Join-Path $wwSrc 'web-shim.js'
  $wwShimDst = Join-Path $wwDst 'web-shim.js'
  $wwShimTmp = "$wwShimDst.tmp"
  $wwMjsSrc  = Join-Path $wwSrc 'webwallgl.mjs'
  if (Test-Path -LiteralPath $wwMjsSrc -PathType Leaf) {
    $extractedOk = $false
    $prevRunAsNode = $env:ELECTRON_RUN_AS_NODE
    try {
      if ($nodeInfo.RunAsElectron) { $env:ELECTRON_RUN_AS_NODE = '1' } else { Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
      if (Test-Path -LiteralPath $wwShimTmp -PathType Leaf) { Remove-Item -LiteralPath $wwShimTmp -Force -ErrorAction SilentlyContinue }
      $seedUrl = ([System.Uri](Join-Path $RepoRoot 'engine\shim-seed.js')).AbsoluteUri
      $extractCode = "import fs from 'node:fs'; import { extractWebShim } from '$seedUrl'; const s = extractWebShim(fs.readFileSync(process.argv[1], 'utf8')); if (!s) process.exit(2); fs.writeFileSync(process.argv[2], s, 'utf8');"
      $global:LASTEXITCODE = 0
      & $nodeInfo.Path --input-type=module -e $extractCode $wwMjsSrc $wwShimTmp 2>$null | Out-Null
      if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $wwShimTmp -PathType Leaf) -and (Get-Item -LiteralPath $wwShimTmp).Length -gt 0) {
        Move-Item -LiteralPath $wwShimTmp -Destination $wwShimDst -Force
        $extractedOk = $true
      }
    } catch { } finally {
      if ($null -eq $prevRunAsNode) { Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue } else { $env:ELECTRON_RUN_AS_NODE = $prevRunAsNode }
      if (Test-Path -LiteralPath $wwShimTmp -PathType Leaf) { Remove-Item -LiteralPath $wwShimTmp -Force -ErrorAction SilentlyContinue }
    }
    if (-not $extractedOk) {
      if (Test-Path -LiteralPath $wwShimDst -PathType Leaf) { Remove-Item -LiteralPath $wwShimDst -Force -ErrorAction SilentlyContinue }
      if ((Test-Path -LiteralPath $wwShimSrc -PathType Leaf) -and (Get-Item -LiteralPath $wwShimSrc).Length -gt 0) {
        Copy-Item -LiteralPath $wwShimSrc -Destination $wwShimDst -Force
      } else {
        Copy-Item -LiteralPath $wwMjsSrc -Destination (Join-Path $wwDst 'webwallgl.mjs') -Force
      }
    }
  } elseif ((Test-Path -LiteralPath $wwShimSrc -PathType Leaf) -and (Get-Item -LiteralPath $wwShimSrc).Length -gt 0) {
    Copy-Item -LiteralPath $wwShimSrc -Destination $wwShimDst -Force
  }
  # Purge stale bloated artifacts left over from earlier full node_modules copies
  foreach ($staleNm in @('mediabunny', '@types')) {
    $stalePath = Join-Path $TargetDir ('node_modules\' + $staleNm)
    if (Test-Path -LiteralPath $stalePath) {
      Remove-Item -LiteralPath $stalePath -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
  foreach ($staleWw in @('imgs', 'README.md', 'types.d.ts', 'webwallgl.d.ts')) {
    $stalePath = Join-Path $wwDst $staleWw
    if (Test-Path -LiteralPath $stalePath) {
      Remove-Item -LiteralPath $stalePath -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
  if ((Test-Path -LiteralPath $wwShimDst -PathType Leaf) -and (Get-Item -LiteralPath $wwShimDst).Length -gt 0) {
    $staleMjs = Join-Path $wwDst 'webwallgl.mjs'
    if (Test-Path -LiteralPath $staleMjs -PathType Leaf) {
      Remove-Item -LiteralPath $staleMjs -Force -ErrorAction SilentlyContinue
    }
  }
  # Copy portable runtime\node.exe if bundled; skip if identical size already exists (avoids 100 MB copy and file-lock during hot sync)
  $srcPortableNode = Join-Path $RepoRoot 'runtime\node.exe'
  if (Test-Path -LiteralPath $srcPortableNode -PathType Leaf) {
    $dstRuntimeDir = Join-Path $TargetDir 'runtime'
    $dstPortableNode = Join-Path $dstRuntimeDir 'node.exe'
    New-Item -ItemType Directory -Force -Path $dstRuntimeDir | Out-Null
    $sameNode = (Test-Path -LiteralPath $dstPortableNode -PathType Leaf) -and ((Get-Item -LiteralPath $dstPortableNode).Length -eq (Get-Item -LiteralPath $srcPortableNode).Length)
    if (-not $sameNode) {
      Copy-Item -LiteralPath $srcPortableNode -Destination $dstPortableNode -Force
    }
  }
  $global:LASTEXITCODE = 0
  Write-Host "[antigravity-wallpaper-engine] Installed (copy) -> $TargetDir"
}

# 6. Write shared host-config.json (prefer installed portable runtime\node.exe so unzipped folder can be moved/deleted safely)
$InstalledPortableNode = Join-Path $TargetDir 'runtime\node.exe'
$EffectiveNodePath = if (Test-Path -LiteralPath $InstalledPortableNode -PathType Leaf) {
  $InstalledPortableNode
} else {
  $nodeInfo.Path
}

$DataDir = Join-Path $env:USERPROFILE '.antigravity-wallpaper-engine'
if (-not (Test-Path -LiteralPath $DataDir)) {
  New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
}
$HostConfigPath = Join-Path $DataDir 'host-config.json'
$HostConfigObj = @{
  pluginRoot = $TargetDir
  sourceRoot = $RepoRoot
  nodePath   = $EffectiveNodePath
  updatedAt  = (Get-Date).ToUniversalTime().ToString('o')
}
$HostConfigJson = $HostConfigObj | ConvertTo-Json -Depth 3
[System.IO.File]::WriteAllText($HostConfigPath, $HostConfigJson + "`n", (New-Object System.Text.UTF8Encoding($false)))
Write-Host "[antigravity-wallpaper-engine] Updated host config -> $HostConfigPath"

Write-Host ''
Write-Host 'Done! Sidecar plugin synced.'
Write-Host '  - Side pane shortcut: sidecar://antigravity-wallpaper-engine/wallpaper/'
Write-Host '  - Enable full-UI behind-window wallpaper + Liquid Glass (close Antigravity first):'
Write-Host '      Run dist-release\Antigravity壁纸引擎安装器.exe (or run: npm run host:install)'
