import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildSyntheticAsar, inspectAsarStatus } from '../host/asar-patcher.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const BUILD_SCRIPT = path.join(REPO_ROOT, 'scripts', 'build-installer.ps1');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockAsarFixture(rootDir) {
  const resDir = path.join(rootDir, 'mock-app', 'resources');
  fs.mkdirSync(resDir, { recursive: true });
  const asarPath = path.join(resDir, 'app.asar');
  const utilsContent = [
    '// --- Antigravity Context Meter Start ---',
    'const meter = require("./meter-main.js");',
    '// --- Antigravity Context Meter End ---',
    'function loadHubWindowUrl(win, url) { return win.loadURL(url); }',
    'async function createWindow() {',
    '  const win = { loadURL() {} };',
    '  void loadHubWindowUrl(win, "http://127.0.0.1");',
    '  return win;',
    '}',
    'module.exports = { createWindow, loadHubWindowUrl };',
  ].join('\n');

  buildSyntheticAsar(asarPath, {
    'package.json': JSON.stringify({ name: 'mock-antigravity', version: '2.41.1' }),
    'dist/utils.js': utilsContent,
    'dist/meter-main.js': 'module.exports = { ok: true };\n',
  });
  return asarPath;
}

function runInstaller(exePath, args) {
  return spawnSync(exePath, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60000,
  });
}

test('single-file Windows installer builds cleanly, embeds clean payload, and passes isolated install/status/uninstall lifecycle', { skip: process.platform !== 'win32' }, () => {
  const tmpRoot = makeTempDir('agy-we-installer-test-');
  const outExe = path.join(tmpRoot, 'Antigravity壁纸引擎安装器.exe');
  try {
    // 1. Build standalone installer .exe into temp directory
    const buildRes = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', BUILD_SCRIPT, '-OutExe', outExe],
      { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(buildRes.status, 0, `build-installer.ps1 failed:\n${buildRes.stdout}\n${buildRes.stderr}`);
    assert.ok(fs.existsSync(outExe), 'compiled installer .exe should exist');
    const exeSize = fs.statSync(outExe).size;
    assert.ok(exeSize > 100_000 && exeSize < 8_000_000, `expected lightweight single-file exe (~1-2 MB), got ${exeSize} bytes`);

    // 2. Inspect embedded payload.zip entries and embedded Win32 icon directly from the compiled executable
    const inspectPs = String.raw`
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.Drawing
$ico = [System.Drawing.Icon]::ExtractAssociatedIcon($env:AGY_TEST_EXE)
if ($null -eq $ico -or $ico.Width -lt 16 -or $ico.Height -lt 16) { throw 'missing embedded Win32 icon' }
$ico.Dispose()
$bytes = [System.IO.File]::ReadAllBytes($env:AGY_TEST_EXE)
$asm = [System.Reflection.Assembly]::Load($bytes)
$stream = $asm.GetManifestResourceStream('payload.zip')
if ($null -eq $stream) { throw 'missing payload.zip resource' }
$zip = New-Object System.IO.Compression.ZipArchive($stream, [System.IO.Compression.ZipArchiveMode]::Read)
try {
  $zip.Entries | ForEach-Object { $_.FullName.Replace('\', '/') }
} finally {
  $zip.Dispose()
  $stream.Dispose()
}
`;
    const inspectRes = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', inspectPs],
      { encoding: 'utf8', windowsHide: true, env: { ...process.env, AGY_TEST_EXE: outExe } },
    );
    assert.equal(inspectRes.status, 0, `payload inspection failed: ${inspectRes.stderr}`);
    const entries = inspectRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    assert.ok(entries.includes('cli.js'), 'payload must include cli.js');
    assert.ok(entries.includes('plugin.json'), 'payload must include plugin.json');
    assert.ok(entries.includes('host/renderer-overlay.js'), 'payload must include host/renderer-overlay.js');
    assert.ok(entries.includes('host/agy-we-host.cjs'), 'payload must include host/agy-we-host.cjs');
    assert.ok(entries.includes('sidecars/wallpaper/server.mjs'), 'payload must include sidecars/wallpaper/server.mjs');
    assert.ok(entries.includes('node_modules/webwallgl/webwallgl.global.min.js'), 'payload must include webwallgl');
    assert.ok(entries.includes('node_modules/webwallgl/web-shim.js'), 'payload must include pre-extracted web-shim.js');
    assert.ok(entries.includes('node_modules/webwallgl/LICENSE'), 'payload must include webwallgl LICENSE');

    for (const forbidden of ['.git/', 'test/', 'dist-release/', 'scripts/', 'installer/', 'runtime/', 'node_modules/mediabunny/', 'node_modules/webwallgl/webwallgl.mjs', 'node_modules/webwallgl/imgs/', '一键部署与恢复.bat', 'deploy.ps1', 'uninstall.ps1']) {
      assert.ok(
        !entries.some((e) => e === forbidden || e.startsWith(forbidden) || e.endsWith('/' + forbidden)),
        `payload must not contain ${forbidden}`,
      );
    }
    assert.ok(
      !entries.some((e) => e.startsWith('node_modules/webwallgl/') && e.endsWith('.d.ts')),
      'payload must not contain webwallgl .d.ts files',
    );

    // 3. Isolated install against mock app.asar + temp pluginsRoot + temp dataDir
    const mockAsar = createMockAsarFixture(tmpRoot);
    const pluginsRoot = path.join(tmpRoot, 'plugins');
    const installedDir = path.join(pluginsRoot, 'antigravity-wallpaper-engine');
    const dataDir = path.join(tmpRoot, 'user-data');
    fs.mkdirSync(path.join(installedDir, 'engine'), { recursive: true });
    fs.mkdirSync(path.join(installedDir, 'runtime'), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const staleEngineFile = path.join(installedDir, 'engine', 'stale-retired-module.js');
    const protectedRuntimeFile = path.join(installedDir, 'runtime', 'keep.txt');
    const userSettingsFile = path.join(dataDir, 'settings.json');
    fs.writeFileSync(staleEngineFile, '// stale\n', 'utf8');
    fs.writeFileSync(protectedRuntimeFile, 'keep\n', 'utf8');
    fs.writeFileSync(userSettingsFile, JSON.stringify({ keepUser: true }) + '\n', 'utf8');

    const commonArgs = [
      '--asar', mockAsar,
      '--plugins-root', pluginsRoot,
      '--data-dir', dataDir,
      '--node', process.execPath,
      '--no-close',
    ];

    const installRes = runInstaller(outExe, ['--headless', 'install', ...commonArgs]);
    assert.equal(installRes.status, 0, `headless install failed:\n${installRes.stdout}\n${installRes.stderr}`);
    assert.ok(!fs.existsSync(staleEngineFile), '5-dir mirror must purge stale files inside engine/');
    assert.ok(fs.existsSync(protectedRuntimeFile), 'mirror must preserve untouched runtime/ folder');
    assert.ok(fs.existsSync(path.join(installedDir, 'node_modules', 'webwallgl', 'webwallgl.global.min.js')), 'webwallgl must be extracted');
    assert.ok(fs.existsSync(path.join(installedDir, 'host', 'renderer-overlay.js')), 'overlay must be extracted');

    const hostConfig = JSON.parse(fs.readFileSync(path.join(dataDir, 'host-config.json'), 'utf8'));
    assert.equal(hostConfig.pluginRoot, installedDir);
    assert.equal(hostConfig.sourceRoot, installedDir);
    assert.equal(hostConfig.nodePath, process.execPath);
    assert.deepEqual(JSON.parse(fs.readFileSync(userSettingsFile, 'utf8')), { keepUser: true });

    const afterInstall = inspectAsarStatus(mockAsar);
    assert.equal(afterInstall.weInstalled, true);
    assert.equal(afterInstall.backupExists, true);
    assert.equal(afterInstall.contextViewerPresent, true);

    // 4. Headless status preflight JSON verification
    const statusRes = runInstaller(outExe, ['--headless', 'status', ...commonArgs]);
    assert.equal(statusRes.status, 0, `headless status failed:\n${statusRes.stdout}\n${statusRes.stderr}`);
    const statusJson = JSON.parse(statusRes.stdout.trim());
    assert.equal(statusJson.PluginInstalled, true);
    assert.equal(statusJson.HostBridgeSynced, true);
    assert.equal(statusJson.AsarPatched, true);
    assert.equal(statusJson.ContextViewerPresent, true);
    assert.equal(statusJson.BackupExists, true);

    // 5. Isolated uninstall verification (restores app.asar, keeps Context Viewer & user data)
    const uninstallRes = runInstaller(outExe, ['--headless', 'uninstall', ...commonArgs]);
    assert.equal(uninstallRes.status, 0, `headless uninstall failed:\n${uninstallRes.stdout}\n${uninstallRes.stderr}`);
    assert.ok(!fs.existsSync(installedDir), 'uninstall must remove plugin directory');
    assert.deepEqual(JSON.parse(fs.readFileSync(userSettingsFile, 'utf8')), { keepUser: true }, 'uninstall must keep user data');

    const afterUninstall = inspectAsarStatus(mockAsar);
    assert.equal(afterUninstall.weInstalled, false);
    assert.equal(afterUninstall.weMarkersPresent, false);
    assert.equal(afterUninstall.weHostModulePresent, false);
    assert.equal(afterUninstall.contextViewerPresent, true, 'uninstall must preserve Context Viewer');

    // 6. Uninstall still succeeds via embedded payload even if plugin directory was already manually deleted
    const reinstallRes = runInstaller(outExe, ['--headless', 'install', ...commonArgs]);
    assert.equal(reinstallRes.status, 0, `reinstall failed:\n${reinstallRes.stdout}\n${reinstallRes.stderr}`);
    fs.rmSync(installedDir, { recursive: true, force: true });
    const orphanUninstall = runInstaller(outExe, ['--headless', 'uninstall', ...commonArgs]);
    assert.equal(orphanUninstall.status, 0, `orphan uninstall failed:\n${orphanUninstall.stdout}\n${orphanUninstall.stderr}`);
    const afterOrphan = inspectAsarStatus(mockAsar);
    assert.equal(afterOrphan.weInstalled, false);
    assert.equal(afterOrphan.contextViewerPresent, true);

    // 7. If Antigravity.exe is installed locally, verify ELECTRON_RUN_AS_NODE=1 runtime fallback on isolated mock ASAR
    const agyExe = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'antigravity', 'Antigravity.exe');
    if (agyExe && fs.existsSync(agyExe)) {
      const electronArgs = [
        '--asar', mockAsar,
        '--plugins-root', pluginsRoot,
        '--data-dir', dataDir,
        '--node', agyExe,
        '--no-close',
      ];
      const eInstall = runInstaller(outExe, ['--headless', 'install', ...electronArgs]);
      assert.equal(eInstall.status, 0, `ELECTRON_RUN_AS_NODE install failed:\n${eInstall.stdout}\n${eInstall.stderr}`);
      const eCfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'host-config.json'), 'utf8'));
      assert.equal(eCfg.nodePath, agyExe);
      assert.equal(inspectAsarStatus(mockAsar).weInstalled, true);

      const eUninstall = runInstaller(outExe, ['--headless', 'uninstall', ...electronArgs]);
      assert.equal(eUninstall.status, 0, `ELECTRON_RUN_AS_NODE uninstall failed:\n${eUninstall.stdout}\n${eUninstall.stderr}`);
      assert.equal(inspectAsarStatus(mockAsar).weInstalled, false);
      assert.equal(inspectAsarStatus(mockAsar).contextViewerPresent, true);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
