import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { createConfigKit } from '../engine/kernel/config.js';
import * as settingsSchema from '../engine/settings-schema.js';
const { sanitizeFromSchema, KINDS, SETTINGS_NAMESPACES, RESET_MODULES } = settingsSchema;
import { isContainedRealSync, ensureDirOnce, clearEnsuredDirs } from '../engine/fs-paths.js';
import { acquireKernelLease, releaseKernelLease } from '../engine/kernel/host-kernel.js';
import { createMp4VfsKit } from '../engine/mp4-vfs.js';
import { mediaSizeOf, parseVideoSize } from '../engine/media/media-size.js';
import { createLocalFfmpegKit } from '../engine/media/local-ffmpeg.js';
import { createVideoPreviewKit } from '../engine/media/video-preview.js';
import { createImagePreviewKit } from '../engine/media/image-preview.js';
const fixture = async fn => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wave2-'));
  try { return await fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
};
const box = (type, payload = Buffer.alloc(0)) => {
  const b = Buffer.alloc(8 + payload.length); b.writeUInt32BE(b.length); b.write(type, 4, 'latin1'); payload.copy(b, 8); return b;
};
const table = (type, offsets) => {
  const n = type === 'co64' ? 8 : 4, b = Buffer.alloc(8 + offsets.length * n); b.writeUInt32BE(offsets.length, 4);
  offsets.forEach((o, i) => n === 8 ? b.writeBigUInt64BE(BigInt(o), 8 + i * n) : b.writeUInt32BE(o, 8 + i * n));
  return box(type, b);
};
const track = (...tables) => box('trak', box('mdia', box('minf', box('stbl', Buffer.concat(tables)))));

test('directory creation retries failures and its memo is cleared only with the final kernel lease', async () => fixture(async dir => {
  const target = path.join(dir, 'preview-cache');
  const kernel = { ffmpegKit: { dispose() { disposed += 1; } } };
  let disposed = 0;
  clearEnsuredDirs();
  try {
    fs.writeFileSync(target, 'blocked');
    assert.throws(() => ensureDirOnce(target));
    fs.unlinkSync(target);
    assert.equal(ensureDirOnce(target), target); assert.ok(fs.statSync(target).isDirectory());
    acquireKernelLease(kernel); acquireKernelLease(kernel); fs.rmdirSync(target);
    assert.equal(releaseKernelLease(kernel), false); assert.equal(disposed, 0);
    assert.equal(ensureDirOnce(target), target); assert.equal(fs.existsSync(target), false);
    assert.equal(releaseKernelLease(kernel), true); assert.equal(disposed, 1);
    assert.equal(ensureDirOnce(target), target); assert.ok(fs.statSync(target).isDirectory());
  } finally { clearEnsuredDirs(); }
}));

test('configuration clips only inactive keys, backs up original bytes once, and serializes concurrent patches', async () => fixture(async dir => {
  const file = path.join(dir, 'config.json'), backup = file + '.pre-slim.bak';
  const original = '{\n "uploadDir":"kept", "fontSetId":"legacy", "settings":{"settingsVersion":8,"avatarEnabled":true,"favoriteIds":["old-scene"],"glassAlpha":70,"userProps":{"scene":{"speed":3}}}}';
  fs.writeFileSync(file, original);
  const kit = createConfigKit({ configPath: file, pluginDataDir: dir });
  await Promise.all([kit.mergeSettings({ launcherHidden: true }), kit.mergeSettings({ launcherX: 8 }), kit.mergeSettings({ launcherY: 9 })]);
  assert.equal(fs.readFileSync(backup, 'utf8'), original);
  const saved = JSON.parse(fs.readFileSync(file));
  assert.equal(saved.uploadDir, 'kept'); assert.equal(Object.hasOwn(saved, 'fontSetId'), false);
  assert.equal(Object.hasOwn(saved.settings, 'avatarEnabled'), false);
  assert.equal(saved.settings.glassAlpha, 70); assert.deepEqual(saved.settings.userProps, { scene: { speed: 3 } });
  assert.equal(Object.hasOwn(saved.settings, 'favoriteIds'), false); assert.equal(saved.settings.launcherHidden, true);
  assert.equal(saved.settings.launcherX, 8); assert.equal(saved.settings.launcherY, 9);
  await kit.mergeSettings({ launcherX: null, launcherY: null });
  assert.equal(fs.readFileSync(backup, 'utf8'), original);
  fs.writeFileSync(file, JSON.stringify({ ...saved, settings: { ...saved.settings, ropeShown: false } }));
  await kit.mergeSettings({ id: 'existing-backup' });
  assert.equal(Object.hasOwn(kit.readSettings(), 'ropeShown'), false); assert.equal(fs.readFileSync(backup, 'utf8'), original);
  const before = fs.readFileSync(file); await assert.rejects(kit.mergeSettings([]), TypeError);
  await assert.rejects(kit.writeSettings(null), TypeError); assert.throws(() => kit.writeConfig([]), TypeError);
  assert.deepEqual(fs.readFileSync(file), before);
  await kit.mergeSettings({ favoriteIds: Array(501).fill('x') }); assert.equal(Object.hasOwn(kit.readSettings(), 'favoriteIds'), false);
  assert.equal(sanitizeFromSchema({ glassAlpha: 55, settingsVersion: 1 }).glassAlpha, 55);
  assert.equal(sanitizeFromSchema([], 'host'), null);
  const obsolete = {
    ropeForm: 'whale', ropeShown: true, ropeScale: 2,
    mascot: { file: 'mascot-abcd.png', box: '48x96' }, mascotImage: 'mascot-abcd.png', mascotImageBox: '48x96', mascotEnabled: true,
    avatar: { user: { file: 'user-abcd.png' }, ai: { file: 'ai-abcd.png' } }, avatarUserImage: 'user-abcd.png', avatarAiImage: 'ai-abcd.png', avatarEnabled: true,
    fx: { enabled: true }, fxEnabled: true, fxIntensity: 1, fxClickEnabled: true, fxClickStyle: 'spark',
    fxTrailEnabled: true, fxTrailStyle: 'dust', fxColorMode: 'rainbow', fxBlendMode: 'screen',
    parallaxEnabled: true, parallaxPluginDepths: {},
    themeColors: { primary: { light: '#ffffff', dark: '#000000' } }, themeDarkSeparate: true,
    themeSize: { 'markdown-base': 16 }, themeWeight: { 'markdown-base': 600 }, themeFamily: { 'markdown-base': 'inherit' },
    globalFamily: 'inherit', componentFonts: { markdown: { size: 16 } }, font: { name: 'legacy' }, fontset: {}, fontSetId: 'legacy',
  };
  const sanitized = sanitizeFromSchema({ glassAlpha: 55, ...obsolete });
  assert.equal(sanitized.glassAlpha, 55);
  for (const key of Object.keys(obsolete)) assert.equal(Object.hasOwn(sanitized, key), false, key + ' should be dropped');
  assert.equal(Object.hasOwn(settingsSchema, 'sanitizePresetAssets'), false);
  assert.equal(Object.hasOwn(settingsSchema, 'sanitizeFontset'), false);
  assert.equal(Object.keys(settingsSchema).some(key => /^(COMPAT_|ROPE_FORM|AVATAR_|MASCOT_|FONTSET_|UI_COLOR_KEYS|COMPONENT_FONT_KEYS)/.test(key)), false);
  assert.equal(Object.hasOwn(SETTINGS_NAMESPACES, 'mascot'), false);
  assert.equal(Object.hasOwn(SETTINGS_NAMESPACES, 'fx'), false);
  assert.equal(Object.hasOwn(SETTINGS_NAMESPACES, 'parallax'), false);
  for (const key of ['avatar', 'fx', 'parallax', 'uiColor']) assert.equal(Object.hasOwn(RESET_MODULES, key), false);
  assert.equal(sanitizeFromSchema({ rotationGroups: [{ id: 'group', wallpaperIds: ['a'] }] }).rotationGroups[0].interval, 30);
  const nsKeys = Object.values(SETTINGS_NAMESPACES).flat();
  assert.equal(new Set(nsKeys).size, nsKeys.length); assert.deepEqual(new Set([...nsKeys, 'settingsVersion']), new Set(Object.keys(KINDS)));
}));

test('current config needs no backup; failed backup and atomic publication preserve original file', async () => fixture(async dir => {
  const file = path.join(dir, 'config.json'), backup = file + '.pre-slim.bak';
  const kit = createConfigKit({ configPath: file, pluginDataDir: dir });
  await kit.mergeSettings({ id: 'fresh' }); assert.equal(fs.existsSync(backup), false);
  await kit.mergeSettings({ id: 'current' }); assert.equal(fs.existsSync(backup), false);
  const old = '{"settings":{"ropeShown":true}}'; fs.writeFileSync(file, old); fs.mkdirSync(backup);
  await assert.rejects(kit.mergeSettings({ id: 'blocked' }), /backup/); assert.equal(fs.readFileSync(file, 'utf8'), old);
  fs.rmdirSync(backup); fs.writeFileSync(file, '{bad JSON');
  await kit.mergeSettings({ id: 'recovered' }); assert.equal(fs.readFileSync(backup, 'utf8'), '{bad JSON');
  const target = path.join(dir, 'locked-target'); fs.mkdirSync(target);
  assert.throws(() => kit.atomicWriteFileSync(target, 'cannot replace directory'));
  assert.ok(fs.statSync(target).isDirectory());
  assert.equal(fs.readdirSync(dir).some(n => n.startsWith('locked-target.tmp')), false);
  const circular = {}; circular.self = circular; const before = fs.readFileSync(file);
  assert.throws(() => kit.writeConfig(circular)); assert.deepEqual(fs.readFileSync(file), before);
}));

test('real filesystem fence accepts own files and refuses Windows junction or symlink escapes', async () => fixture(async dir => {
  const root = path.join(dir, 'root'), outside = path.join(dir, 'outside'); fs.mkdirSync(root); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(root, 'safe.txt'), 'safe'); fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside');
  const link = path.join(root, 'escape');
  fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.ok(fs.lstatSync(link).isSymbolicLink()); assert.equal(fs.realpathSync.native(link), fs.realpathSync.native(outside));
  assert.equal(isContainedRealSync(root, path.join(root, 'safe.txt')), true);
  assert.equal(isContainedRealSync(root, path.join(link, 'secret.txt')), false);
  assert.equal(isContainedRealSync(root, link), false); assert.equal(isContainedRealSync(root, root), false);
  assert.equal(isContainedRealSync(root, path.join(outside, 'secret.txt')), false);
  assert.equal(isContainedRealSync(root, path.join(root, 'missing')), false);
}));

test('mp4-vfs rewrites nested stco and co64 offsets while preserving bytes and rejects invalid layouts', async () => fixture(async dir => {
  const ftyp = box('ftyp', Buffer.from('isom0000')), mdat = box('mdat', Buffer.alloc(64, 0x3c));
  const start = ftyp.length + 8;
  const moov = box('moov', Buffer.concat([track(table('stco', [start, start + 5])), track(table('co64', [start + 9]))]));
  const file = path.join(dir, 'tail.mp4'), original = Buffer.concat([ftyp, mdat, moov]); fs.writeFileSync(file, original);
  const kit = createMp4VfsKit({}), layout = kit.layoutFor(file);
  assert.equal(layout.kind, 'virtual'); assert.equal(layout.patched, 3); assert.equal(layout.tracks, 2); assert.equal(layout.delta, moov.length);
  const p = layout.moov.buf;
  const stcoAt = p.indexOf('stco'), co64At = p.indexOf('co64');
  assert.equal(p.readUInt32BE(stcoAt + 12), start + moov.length);
  assert.equal(p.readUInt32BE(stcoAt + 16), start + 5 + moov.length);
  assert.equal(p.readBigUInt64BE(co64At + 12), BigInt(start + 9 + moov.length));
  const published = Buffer.concat(layout.segments.map(s => s.buf || original.subarray(s.srcStart, s.srcStart + s.len)));
  assert.equal(published.length, original.length); assert.deepEqual(published.subarray(ftyp.length + moov.length + 8), mdat.subarray(8));
  assert.deepEqual(fs.readFileSync(file), original);
  for (const [name, bytes, reason] of [
    ['plain', Buffer.concat([ftyp, moov, mdat]), null],
    ['bad-offset', Buffer.concat([ftyp, mdat, box('moov', track(table('stco', [1])))]), 'offsets-outside-mdat'],
    ['fragmented', Buffer.concat([ftyp, mdat, box('moov', Buffer.concat([track(table('stco', [start])), box('mvex')]))]), 'fragmented-or-aux'],
    ['two-mdat', Buffer.concat([ftyp, mdat, mdat, moov]), 'no-moov-or-mdat'],
  ]) {
    const target = path.join(dir, name + '.mp4'); fs.writeFileSync(target, bytes);
    const result = kit.layoutFor(target); assert.equal(result.kind, reason ? 'none' : 'plain'); if (reason) assert.equal(result.reason, reason);
  }
}));

test('media-size seeks tail moov beyond 8MB with bounded reads and refuses malformed or huge boxes', async () => fixture(async dir => {
  const tk = Buffer.alloc(84); tk.writeInt32BE(65536, tk.length - 44); tk.writeUInt32BE(1920 * 65536, tk.length - 8); tk.writeUInt32BE(1080 * 65536, tk.length - 4);
  const moov = box('moov', box('trak', box('tkhd', tk))), ftyp = box('ftyp', Buffer.from('isom0000'));
  const mdatSize = 10 * 1024 * 1024, header = Buffer.alloc(8); header.writeUInt32BE(mdatSize); header.write('mdat', 4);
  const file = path.join(dir, 'large.mp4'), fd = fs.openSync(file, 'w');
  fs.writeSync(fd, ftyp, 0, ftyp.length, 0); fs.writeSync(fd, header, 0, 8, ftyp.length); fs.writeSync(fd, moov, 0, moov.length, ftyp.length + mdatSize); fs.closeSync(fd);
  assert.deepEqual(await mediaSizeOf(file, 'video'), { width: 1920, height: 1080 });
  const whole = fs.readFileSync(file), calls = [];
  const result = await parseVideoSize(whole.subarray(0, 256 * 1024), whole.length, (off, size) => { calls.push({ off, size }); return whole.subarray(off, off + size); });
  assert.deepEqual(result, { width: 1920, height: 1080 }); assert.ok(calls.some(c => c.off > 8 * 1024 * 1024));
  assert.ok(calls.every(c => c.size <= 8 * 1024 * 1024)); assert.ok(calls.length <= 3);
  const huge = Buffer.alloc(16); huge.writeUInt32BE(9 * 1024 * 1024); huge.write('moov', 4);
  let reads = 0; assert.equal(await parseVideoSize(huge, 9 * 1024 * 1024, () => { reads++; return null; }), null); assert.equal(reads, 0);
  const broken = Buffer.alloc(16); broken.writeUInt32BE(7); assert.equal(await parseVideoSize(broken, 16), null);
  assert.equal(await parseVideoSize(whole.subarray(0, 16), whole.length, () => Buffer.alloc(0)), null);
  assert.equal(await mediaSizeOf(path.join(dir, 'absent'), 'video'), null);
}));

test('local ffmpeg discovery never downloads and previews fall back when unavailable; spawn is bounded', async () => fixture(async dir => {
  const noff = createLocalFfmpegKit({ pluginDataDir: () => dir, env: {} });
  assert.equal(await noff.resolveFfmpeg(), null); assert.deepEqual(fs.readdirSync(dir), []);
  const ensureDirOnce = p => { fs.mkdirSync(p, { recursive: true }); return p; };
  const video = createVideoPreviewKit({ cacheBaseDir: () => dir, ensureDirOnce, ffmpegKit: noff });
  await assert.rejects(video.generateVideoPreview(path.join(dir, 'missing.mp4')), /unavailable/);
  const image = createImagePreviewKit({ pluginDataDir: () => dir, ensureDirOnce, ffmpegKit: noff });
  assert.equal(await image.ensureImagePreview(path.join(dir, 'missing.png')), null);
  fs.mkdirSync(path.join(dir, 'ffmpeg')); const local = path.join(dir, 'ffmpeg', 'ffmpeg.exe'); fs.writeFileSync(local, 'fixture');
  assert.equal(await noff.resolveFfmpeg(), local);
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin); const onPath = path.join(bin, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'); fs.writeFileSync(onPath, 'fixture'); fs.unlinkSync(local);
  assert.equal(await createLocalFfmpegKit({ pluginDataDir: () => dir, env: { PATH: bin } }).resolveFfmpeg(), onPath);
  let child, options, kills = 0;
  const kit = createLocalFfmpegKit({ pluginDataDir: () => dir, spawnProcess: (file, args, opts) => { options = opts; child = new EventEmitter(); child.kill = () => { kills++; child.emit('exit', null, 'SIGTERM'); }; return child; } });
  let pending = kit.spawnFfmpeg('fixture', [], 1000); child.emit('exit', 0); await pending;
  assert.equal(options.cwd, process.env.SystemRoot || undefined); assert.equal(options.detached, true); assert.equal(options.windowsHide, true);
  pending = kit.spawnFfmpeg('fixture', [], 5); await assert.rejects(pending); assert.equal(kills, 1);
  const abort = new AbortController(); pending = kit.spawnFfmpeg('fixture', [], 1000, { signal: abort.signal }); abort.abort(); await assert.rejects(pending);
  pending = kit.spawnFfmpeg('fixture', [], 1000); kit.dispose(); await assert.rejects(pending);
  await assert.rejects(kit.spawnFfmpeg(null, []));
}));

test('local ffmpeg retries a failed detached spawn once and clears failed attempts', async () => fixture(async dir => {
  const child = () => { const proc = new EventEmitter(); proc.kill = () => {}; return proc; };
  const attempts = []; let detachedChild, fallbackChild;
  const retryKit = createLocalFfmpegKit({ pluginDataDir: () => dir, spawnProcess: (file, args, options) => {
    attempts.push({ file, args, options });
    if (options.detached) {
      detachedChild = child();
      queueMicrotask(() => detachedChild.emit('error', new Error('detached spawn failed')));
      return detachedChild;
    }
    fallbackChild = child();
    return fallbackChild;
  } });
  const pending = retryKit.spawnFfmpeg('local-fixture', ['-version'], 1000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].options.detached, true); assert.equal(attempts[0].options.windowsHide, true);
  assert.equal(attempts[0].options.cwd, process.env.SystemRoot || undefined);
  assert.equal(Object.hasOwn(attempts[1].options, 'detached'), false); assert.equal(attempts[1].options.windowsHide, true);
  fallbackChild.emit('spawn'); fallbackChild.emit('exit', 0); await pending;
  retryKit.dispose();

  let failedAttempts = 0, staleKills = 0;
  const failedKit = createLocalFfmpegKit({ pluginDataDir: () => dir, spawnProcess: (file, args, options) => {
    failedAttempts++;
    const proc = child(); proc.kill = () => { staleKills++; };
    queueMicrotask(() => proc.emit('error', new Error(options.detached ? 'detached spawn failed' : 'ordinary spawn failed')));
    return proc;
  } });
  await assert.rejects(failedKit.spawnFfmpeg('local-fixture', [], 1000), /ordinary spawn failed/);
  assert.equal(failedAttempts, 2);
  failedKit.dispose(); assert.equal(staleKills, 0);
}));

test('install PowerShell parses and isolated functions enforce exact version, integrity, and five-directory mirror scope', async () => fixture(async dir => {
  const script = path.resolve('scripts/install.ps1');
  const ps = String.raw`$ErrorActionPreference = 'Stop'
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:AGY_TEST_INSTALL, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
$names = @('Get-WebWallGLLockedRelease', 'Assert-WebWallGLArchive', 'Get-InstallCopyMode')
foreach ($fn in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true)) {
 if ($names -contains $fn.Name) { Invoke-Expression $fn.Extent.Text }
}
$RepoRoot = $env:AGY_TEST_DIR
Set-Content -LiteralPath (Join-Path $RepoRoot 'package-lock.json') -Value '{"packages":{"node_modules/webwallgl":{"version":"3.1.1","integrity":"sha512-fixture"}}}'
if ((Get-WebWallGLLockedRelease).version -ne '3.1.1') { throw 'exact release lost' }
Set-Content -LiteralPath (Join-Path $RepoRoot 'package-lock.json') -Value '{"packages":{"node_modules/webwallgl":{"version":"^3.1.1","integrity":"sha512-fixture"}}}'
$rejected = $false; try { Get-WebWallGLLockedRelease } catch { $rejected = $true }; if (-not $rejected) { throw 'range accepted' }
$archive = Join-Path $RepoRoot 'archive.bin'; [IO.File]::WriteAllBytes($archive, [byte[]](1,2,3))
$sha1 = [Security.Cryptography.SHA1]::Create(); $hex = [BitConverter]::ToString($sha1.ComputeHash([IO.File]::ReadAllBytes($archive))).Replace('-', ''); $sha1.Dispose()
Assert-WebWallGLArchive $archive '' $hex
$sha = [Security.Cryptography.SHA512]::Create(); $digest = 'sha512-' + [Convert]::ToBase64String($sha.ComputeHash([IO.File]::ReadAllBytes($archive))); $sha.Dispose()
Assert-WebWallGLArchive $archive $digest ''
foreach ($bad in @('sha512-AAAA', 'malformed', '')) {
 $rejected = $false; try { Assert-WebWallGLArchive $archive $bad '' } catch { $rejected = $true }; if (-not $rejected) { throw 'invalid digest accepted' }
}
foreach ($entry in @('assets','engine','host','sidecars','skills')) { if ((Get-InstallCopyMode $entry) -ne '/MIR') { throw 'missing mirror' } }
foreach ($entry in @('node_modules','runtime','.','..','', 'uploads')) { if ((Get-InstallCopyMode $entry) -ne '/E') { throw 'unsafe mirror' } }
# Execute only the production directory-copy loop against temporary source/target fixtures.
$RepoRoot = Join-Path $env:AGY_TEST_DIR 'source'; $TargetDir = Join-Path $env:AGY_TEST_DIR 'target'
$include = @('assets','engine','host','sidecars','skills','node_modules')
foreach ($entry in $include) {
 $src = Join-Path $RepoRoot $entry; $dst = Join-Path $TargetDir $entry
 New-Item -ItemType Directory -Force -Path $src, $dst | Out-Null
 Set-Content -LiteralPath (Join-Path $src 'current.txt') -Value 'current'
 Set-Content -LiteralPath (Join-Path $dst 'stale.txt') -Value 'old'
}
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'runtime') | Out-Null
Set-Content -LiteralPath (Join-Path $TargetDir 'runtime/keep.txt') -Value 'runtime'
Set-Content -LiteralPath (Join-Path $TargetDir 'root-keep.txt') -Value 'root'
$loop = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.ForEachStatementAst] -and $n.Variable.VariablePath.UserPath -eq 'entry' }, $true)
if ($loop.Count -ne 1) { throw 'copy loop is ambiguous' }
Invoke-Expression $loop[0].Extent.Text
foreach ($entry in @('assets','engine','host','sidecars','skills')) {
 if (Test-Path -LiteralPath (Join-Path $TargetDir "$entry/stale.txt")) { throw 'stale source file survived mirror' }
 if (-not (Test-Path -LiteralPath (Join-Path $TargetDir "$entry/current.txt"))) { throw 'current source missing' }
}
foreach ($keep in @('node_modules/stale.txt','runtime/keep.txt','root-keep.txt')) {
 if (-not (Test-Path -LiteralPath (Join-Path $TargetDir $keep))) { throw 'protected target file removed' }
}
Write-Output 'Parser and isolated functions passed; installation entrypoint not invoked'
exit 0
`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', env: { ...process.env, AGY_TEST_INSTALL: script, AGY_TEST_DIR: dir } });
  assert.equal(result.status, 0, result.stdout + result.stderr); assert.match(result.stdout, /isolated functions passed/);
}));
