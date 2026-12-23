import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  BACKUP_SUFFIX,
  buildSyntheticAsar,
  getAsarNode,
  HOST_ENTRY_REL,
  inspectAsarStatus,
  patchAsar,
  readAsarFile,
  readAsarHeader,
  unpatchAsar,
  UTILS_ENTRY_REL,
  WE_END_MARKER,
  WE_START_MARKER,
} from '../host/asar-patcher.mjs';
import { matchWallpaperByWeFile } from '../engine/we-active.js';

const require = createRequire(import.meta.url);
const hostBridge = require('../host/agy-we-host.cjs');

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489' +
  '0000000d49444154789c6360f8cf0000000400012734270a0000000049454e44ae426082',
  'hex',
);

const UI_TOKEN = 'route-b-test-token-67890';

function reqRaw(port, method, reqPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({
          status: res.statusCode,
          headers: res.headers,
          buf,
          text() { return buf.toString('utf8'); },
          json() { return JSON.parse(buf.toString('utf8')); },
        });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function openSse(port, reqPath) {
  return new Promise((resolve, reject) => {
    const events = [];
    const waiters = [];
    let buffer = '';

    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: reqPath,
    }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`SSE HTTP ${res.statusCode}`));
        return;
      }
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        while (buffer.includes('\n\n')) {
          const idx = buffer.indexOf('\n\n');
          const raw = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (!raw.trim() || raw.startsWith(':')) continue;
          let eventName = 'message';
          const dataLines = [];
          for (const line of raw.split(/\r?\n/)) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          let parsed = null;
          try { parsed = JSON.parse(dataLines.join('\n')); } catch { parsed = dataLines.join('\n'); }
          const item = { event: eventName, data: parsed };
          events.push(item);
          for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i].pred(item)) {
              const w = waiters.splice(i, 1)[0];
              clearTimeout(w.timer);
              w.resolve(item);
            }
          }
        }
      });

      const waitForEvent = (name, timeoutMs = 4000) => {
        const existing = events.find((e) => e.event === name);
        if (existing) return Promise.resolve(existing);
        return new Promise((resWait, rejWait) => {
          const entry = {
            pred: (e) => e.event === name,
            resolve: resWait,
            timer: setTimeout(() => {
              const pos = waiters.indexOf(entry);
              if (pos >= 0) waiters.splice(pos, 1);
              rejWait(new Error(`Timed out waiting for SSE event: ${name}`));
            }, timeoutMs),
          };
          waiters.push(entry);
        });
      };

      const close = () => new Promise((done) => {
        res.once('close', done);
        req.destroy();
        setTimeout(done, 80);
      });

      resolve({ events, waitForEvent, close });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('Antigravity Wallpaper Engine — Route B (Full-UI Glass, WE Linkage & ASAR Coexistence)', () => {
  let tmpRoot;
  let dataDir;
  let cacheDir;
  let uploadDir;
  let steamRoot;
  let runtime;
  let port;
  let weRoot;

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-we-routeb-'));
    dataDir = path.join(tmpRoot, 'data');
    cacheDir = path.join(tmpRoot, 'cache');
    uploadDir = path.join(tmpRoot, 'uploads');
    steamRoot = path.join(tmpRoot, 'steam');

    process.env.AGY_WE_DATA_DIR = dataDir;
    process.env.AGY_WE_CACHE_DIR = cacheDir;
    process.env.AGY_WE_UPLOAD_DIR = uploadDir;
    process.env.AGY_WE_STEAM_ROOT = steamRoot;
    delete process.env.DSH_WE_DATA_DIR;
    delete process.env.DSH_WE_CACHE_DIR;
    delete process.env.DSH_WE_UPLOAD_DIR;
    delete process.env.DSH_WE_STEAM_ROOT;

    weRoot = path.join(steamRoot, 'steamapps', 'common', 'wallpaper_engine');
    const defaultProjects = path.join(weRoot, 'projects', 'defaultprojects');
    const workshop431960 = path.join(steamRoot, 'steamapps', 'workshop', 'content', '431960');
    fs.mkdirSync(defaultProjects, { recursive: true });
    fs.mkdirSync(workshop431960, { recursive: true });
    fs.writeFileSync(path.join(weRoot, 'wallpaper64.exe'), 'MZ');

    // Workshop wallpaper (Monitor0)
    const wsItemDir = path.join(workshop431960, '3776904929');
    fs.mkdirSync(wsItemDir, { recursive: true });
    fs.writeFileSync(path.join(wsItemDir, 'preview.png'), TINY_PNG);
    fs.writeFileSync(path.join(wsItemDir, 'scene.json'), JSON.stringify({ objects: [] }));
    fs.writeFileSync(path.join(wsItemDir, 'project.json'), JSON.stringify({
      title: 'Workshop Rain Glass',
      type: 'scene',
      file: 'scene.json',
      preview: 'preview.png',
    }));

    // Default project wallpaper (Monitor1)
    const defItemDir = path.join(defaultProjects, 'aurora_sky');
    fs.mkdirSync(defItemDir, { recursive: true });
    fs.writeFileSync(path.join(defItemDir, 'preview.png'), TINY_PNG);
    fs.writeFileSync(path.join(defItemDir, 'scene.json'), JSON.stringify({ objects: [] }));
    fs.writeFileSync(path.join(defItemDir, 'project.json'), JSON.stringify({
      title: 'Aurora Sky Scene',
      type: 'scene',
      file: 'scene.json',
      preview: 'preview.png',
    }));

    // Wallpaper Engine config.json pointing Monitor0 & Monitor1 at our two items
    const weConfig = {
      Administrator: {
        general: {
          wallpaperconfig: {
            selectedwallpapers: {
              Monitor0: { file: path.join(wsItemDir, 'scene.json').replace(/\\/g, '/') },
              Monitor1: { file: path.join(defItemDir, 'scene.json').replace(/\\/g, '/') },
            },
          },
        },
      },
    };
    fs.writeFileSync(path.join(weRoot, 'config.json'), JSON.stringify(weConfig, null, 2));

    const { createWallpaperSidecarServer } = await import('../sidecars/wallpaper/server.mjs');
    runtime = createWallpaperSidecarServer({ uiToken: UI_TOKEN });
    await new Promise((resolve) => runtime.server.listen(0, '127.0.0.1', resolve));
    port = runtime.server.address().port;
  });

  after(async () => {
    const rtFile = runtime?.getRuntimeFile?.();
    await runtime?.close?.();
    if (rtFile) {
      assert.equal(fs.existsSync(rtFile), false, 'runtime.json should be cleaned up on close');
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('publishes runtime.json while listening and serves loopback CORS + OPTIONS 204', async () => {
    const rtFile = path.join(dataDir, 'runtime.json');
    assert.equal(fs.existsSync(rtFile), true);
    const rt = JSON.parse(fs.readFileSync(rtFile, 'utf8'));
    assert.equal(rt.port, port);
    assert.equal(rt.pid, process.pid);
    assert.equal(rt.url, `http://127.0.0.1:${port}`);

    const corsOk = await reqRaw(port, 'GET', '/wallpaper-engine/health', {
      headers: { Origin: 'http://127.0.0.1:49999' },
    });
    assert.equal(corsOk.status, 200);
    assert.equal(corsOk.headers['access-control-allow-origin'], 'http://127.0.0.1:49999');

    const corsDenied = await reqRaw(port, 'GET', '/wallpaper-engine/health', {
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(corsDenied.status, 200);
    assert.equal(corsDenied.headers['access-control-allow-origin'], undefined);

    const optRes = await reqRaw(port, 'OPTIONS', '/wallpaper-engine/settings', {
      headers: { Origin: 'http://localhost:3000' },
    });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers['access-control-allow-origin'], 'http://localhost:3000');

    const pluginOpt = await reqRaw(port, 'OPTIONS', '/wallpaper-engine/settings', {
      headers: { Origin: 'plugin://antigravity-wallpaper-engine' },
    });
    assert.equal(pluginOpt.status, 204);
    assert.equal(pluginOpt.headers['access-control-allow-origin'], 'plugin://antigravity-wallpaper-engine');

    const htmlRes = await reqRaw(port, 'GET', '/');
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.text().includes('<script src="/app.js"></script>'), true);
    assert.equal(htmlRes.text().includes('type="module"'), false);
  });

  it('reads WE active monitors via /we-active and syncs Monitor1 via /we-sync', async () => {
    const noAuthActive = await reqRaw(port, 'GET', '/wallpaper-engine/we-active');
    assert.equal(noAuthActive.status, 401);

    const activeRes = await reqRaw(port, 'GET', '/wallpaper-engine/we-active', {
      headers: { 'X-Sidecar-Token': UI_TOKEN },
    });
    assert.equal(activeRes.status, 200);
    const active = activeRes.json();
    assert.equal(active.ok, true);
    assert.equal(active.monitors.length, 2);
    const m0 = active.monitors.find((m) => m.monitor === 'Monitor0');
    const m1 = active.monitors.find((m) => m.monitor === 'Monitor1');
    assert.equal(m0.matched, true);
    assert.equal(m0.title, 'Workshop Rain Glass');
    assert.equal(m1.matched, true);
    assert.equal(m1.title, 'Aurora Sky Scene');

    // JSON null body must return 400 (not 500)
    const nullSync = await reqRaw(port, 'POST', '/wallpaper-engine/we-sync', {
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
      body: 'null',
    });
    assert.equal(nullSync.status, 400);

    const syncRes = await reqRaw(port, 'POST', '/wallpaper-engine/we-sync', {
      headers: {
        'Content-Type': 'application/json',
        'X-Sidecar-Token': UI_TOKEN,
      },
      body: JSON.stringify({ monitor: 'Monitor1' }),
    });
    assert.equal(syncRes.status, 200);
    const synced = syncRes.json();
    assert.equal(synced.ok, true);
    assert.equal(synced.synced.monitor, 'Monitor1');
    assert.equal(synced.settings.id, m1.wallpaperId);
    assert.equal(synced.settings.followWeMonitor, 'Monitor1');

    // Edge cases: nested subpath inside myprojects and up-dir-* uploaded WE folder
    const edgeInv = [{ id: 'my_web' }, { id: 'up-dir-imported_scene' }];
    assert.equal(
      matchWallpaperByWeFile('G:/steam/steamapps/common/wallpaper_engine/projects/myprojects/my_web/dist/index.html', edgeInv)?.id,
      'my_web',
    );
    assert.equal(
      matchWallpaperByWeFile('D:/uploads/imported_scene/scene.pkg', edgeInv)?.id,
      'up-dir-imported_scene',
    );
  });

  it('persists Route B full-UI liquid glass settings with settingsVersion: 8 without v4 rescaling', async () => {
    const payload = {
      settingsVersion: 8,
      hostOverlayEnabled: true,
      glassEnabled: true,
      glassBlur: 24,
      glassAlpha: 42,
      glassFidelity: 85,
      glassSheenStrength: 70,
      sidebarGlass: false,
      chatVeil: 25,
      border: 0.45,
      glassTintLight: '#eef2ff',
      glassTintDark: '#091124',
      pauseOnBlur: true,
      followWeActive: true,
      followWeMonitor: 'Monitor0',
    };
    const putRes = await reqRaw(port, 'PUT', '/wallpaper-engine/settings', {
      headers: {
        'Content-Type': 'application/json',
        'X-Sidecar-Token': UI_TOKEN,
      },
      body: JSON.stringify(payload),
    });
    assert.equal(putRes.status, 200);

    const getRes = await reqRaw(port, 'GET', '/wallpaper-engine/settings', {
      headers: { 'X-Sidecar-Token': UI_TOKEN },
    });
    assert.equal(getRes.status, 200);
    const s = getRes.json().settings;
    assert.equal(s.hostOverlayEnabled, true);
    assert.equal(s.glassEnabled, true);
    assert.equal(s.glassBlur, 24);
    assert.equal(s.glassAlpha, 42, 'glassAlpha must not be rescaled by v4 migration');
    assert.equal(s.glassFidelity, 85);
    assert.equal(s.glassSheenStrength, 70);
    assert.equal(s.sidebarGlass, false);
    assert.equal(s.chatVeil, 25);
    assert.equal(s.border, 0.45);
    assert.equal(s.glassTintLight, '#eef2ff');
    assert.equal(s.glassTintDark, '#091124');
    assert.equal(s.pauseOnBlur, true);
    assert.equal(s.followWeActive, true);
    assert.equal(s.followWeMonitor, 'Monitor0');

    // Partial PUT omitting settingsVersion on a v8 disk config must NOT rescale glassAlpha
    const partialPut = await reqRaw(port, 'PUT', '/wallpaper-engine/settings', {
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
      body: JSON.stringify({ glassAlpha: 40 }),
    });
    assert.equal(partialPut.status, 200);
    const sAfterPartial = (await reqRaw(port, 'GET', '/wallpaper-engine/settings', {
      headers: { 'X-Sidecar-Token': UI_TOKEN },
    })).json().settings;
    assert.equal(sAfterPartial.glassAlpha, 40);
  });

  it('pushes real-time SSE updates and tracks ?client=host overlay connection in /health', async () => {
    const panelSse = await openSse(port, '/wallpaper-engine/events?client=panel');
    const panelHello = await panelSse.waitForEvent('hello');
    assert.equal(panelHello.data.role, 'panel');

    // Host SSE requires token
    const hostSseNoAuth = await reqRaw(port, 'GET', '/wallpaper-engine/events?client=host');
    assert.equal(hostSseNoAuth.status, 401);

    const hostSse = await openSse(port, `/wallpaper-engine/events?client=host&token=${encodeURIComponent(UI_TOKEN)}`);
    const hostHello = await hostSse.waitForEvent('hello');
    assert.equal(hostHello.data.role, 'host');

    const hostStatusEv = await panelSse.waitForEvent('host-status');
    assert.equal(hostStatusEv.data.connected, true);
    assert.equal(hostStatusEv.data.count, 1);

    const healthOn = (await reqRaw(port, 'GET', '/wallpaper-engine/health', {
      headers: { 'X-Sidecar-Token': UI_TOKEN },
    })).json();
    assert.equal(healthOn.hostOverlayConnected, true);
    assert.equal(healthOn.hostOverlayCount, 1);

    const putRes = await reqRaw(port, 'PUT', '/wallpaper-engine/settings', {
      headers: {
        'Content-Type': 'application/json',
        'X-Sidecar-Token': UI_TOKEN,
      },
      body: JSON.stringify({ settingsVersion: 8, glassBlur: 30 }),
    });
    assert.equal(putRes.status, 200);

    const hostSettingsEv = await hostSse.waitForEvent('settings');
    assert.equal(hostSettingsEv.data.settings.glassBlur, 30);

    await hostSse.close();
    await new Promise((r) => setTimeout(r, 80));
    const healthOff = (await reqRaw(port, 'GET', '/wallpaper-engine/health', {
      headers: { 'X-Sidecar-Token': UI_TOKEN },
    })).json();
    assert.equal(healthOff.hostOverlayConnected, false);
    assert.equal(healthOff.hostOverlayCount, 0);

    await panelSse.close();
  });

  it('extends loopback CSP headers cleanly in host/agy-we-host.cjs without stripping plugin: or duplicating origins', () => {
    const origin = 'http://127.0.0.1:43210';
    const raw = "default-src 'self' plugin:; img-src 'self' data: agy-favicon:; style-src 'self'; script-src 'self'";
    const ext = hostBridge.extendCspHeader(raw, origin);
    assert.match(ext, /default-src 'self' plugin: http:\/\/127\.0\.0\.1:\* http:\/\/127\.0\.0\.1:43210 blob:/);
    assert.match(ext, /img-src 'self' data: agy-favicon: http:\/\/127\.0\.0\.1:\* http:\/\/127\.0\.0\.1:43210 blob:/);
    assert.match(ext, /style-src 'self' http:\/\/127\.0\.0\.1:\* http:\/\/127\.0\.0\.1:43210 'unsafe-inline'/);
    // Must NOT synthesize a restrictive frame-src that drops `plugin:` from default-src!
    assert.equal(ext.includes('frame-src'), false);

    // Cold boot (empty origin) still allows loopback wildcard http://127.0.0.1:*
    const cold = hostBridge.extendCspHeader(raw, '');
    assert.match(cold, /default-src 'self' plugin: http:\/\/127\.0\.0\.1:\* blob:/);

    // Calling again should be idempotent (no duplicate origin)
    const ext2 = hostBridge.extendCspHeader(ext, origin);
    assert.equal(ext2, ext);
  });

  it('patches, re-patches idempotently, and uninstalls isolated mock app.asar while preserving antigravity-context-viewer and unpacked entries', () => {
    const asarDir = path.join(tmpRoot, 'mock-resources');
    const mockAsar = path.join(asarDir, 'app.asar');
    const meterStart = '// --- Antigravity Context Meter utils Injection Start ---';
    const meterEnd = '// --- Antigravity Context Meter utils Injection End ---';
    const meterMainCode = 'exports.installContextMeter = function(win) { return "meter-intact"; };\n';
    const nativePayload = Buffer.from('FAKE_NATIVE_NODE_BINARY_0123456789');

    const mockUtils = [
      '"use strict";',
      'async function createWindow(url, opts) {',
      '    const win = { id: 1 };',
      '    const skipBootstrapMint = Boolean(opts && opts.skipBootstrapMint);',
      meterStart,
      '    require("./meter-main").installContextMeter(win);',
      meterEnd,
      '    void loadHubWindowUrl(win, url, { skipBootstrapMint });',
      '    return win;',
      '}',
      'module.exports = { createWindow };',
      '',
    ].join('\n');

    buildSyntheticAsar(mockAsar, {
      'package.json': JSON.stringify({ name: 'antigravity-mock', main: 'dist/main.js' }),
      [UTILS_ENTRY_REL]: mockUtils,
      'dist/meter-main.js': meterMainCode,
      'native/helper.node': { content: nativePayload, unpacked: true, executable: true },
    });

    // 1. Inspect before install
    const s0 = inspectAsarStatus(mockAsar);
    assert.equal(s0.exists, true);
    assert.equal(s0.weInstalled, false);
    assert.equal(s0.contextViewerPresent, true);
    assert.equal(s0.anchorFound, 'loadHubWindowUrl');

    // 2. First install
    const r1 = patchAsar(mockAsar, { skipHostConfig: true });
    assert.equal(r1.ok, true);
    assert.equal(r1.anchor, 'loadHubWindowUrl');
    assert.equal(r1.statusAfter.weInstalled, true);
    assert.equal(r1.statusAfter.contextViewerPresent, true);
    assert.equal(fs.existsSync(`${mockAsar}${BACKUP_SUFFIX}`), true);

    const utilsAfter1 = readAsarFile(mockAsar, UTILS_ENTRY_REL).toString('utf8');
    assert.equal(utilsAfter1.includes(meterStart), true);
    assert.equal(utilsAfter1.includes(meterEnd), true);
    assert.equal(utilsAfter1.includes(WE_START_MARKER), true);
    assert.equal(utilsAfter1.includes(WE_END_MARKER), true);
    assert.equal(readAsarFile(mockAsar, 'dist/meter-main.js').toString('utf8'), meterMainCode);
    assert.ok(readAsarFile(mockAsar, HOST_ENTRY_REL).toString('utf8').includes('installWallpaperEngine'));

    // Verify unpacked metadata & file survive untouched
    const { header: h1 } = readAsarHeader(mockAsar);
    const unpackedNode = getAsarNode(h1, 'native/helper.node');
    assert.equal(unpackedNode.unpacked, true);
    assert.equal(unpackedNode.executable, true);
    assert.deepEqual(readAsarFile(mockAsar, 'native/helper.node'), nativePayload);

    // 3. Re-install (idempotency — must not duplicate markers)
    const r2 = patchAsar(mockAsar, { skipHostConfig: true });
    assert.equal(r2.ok, true);
    const utilsAfter2 = readAsarFile(mockAsar, UTILS_ENTRY_REL).toString('utf8');
    assert.equal(utilsAfter2.split(WE_START_MARKER).length - 1, 1);
    assert.equal(utilsAfter2.split(WE_END_MARKER).length - 1, 1);
    assert.equal(utilsAfter2.split(meterStart).length - 1, 1);

    // 4. Uninstall — only WE markers & dist/agy-we-host.js removed; context-viewer untouched
    const u1 = unpatchAsar(mockAsar);
    assert.equal(u1.ok, true);
    assert.equal(u1.changed, true);
    assert.equal(u1.statusAfter.weInstalled, false);
    assert.equal(u1.statusAfter.weMarkersPresent, false);
    assert.equal(u1.statusAfter.weHostModulePresent, false);
    assert.equal(u1.statusAfter.contextViewerPresent, true);

    const utilsFinal = readAsarFile(mockAsar, UTILS_ENTRY_REL).toString('utf8');
    assert.equal(utilsFinal, mockUtils, 'dist/utils.js should restore cleanly with antigravity-context-viewer intact');
    assert.equal(readAsarFile(mockAsar, 'dist/meter-main.js').toString('utf8'), meterMainCode);
    const { header: hFinal } = readAsarHeader(mockAsar);
    assert.equal(getAsarNode(hFinal, HOST_ENTRY_REL), null);
    assert.equal(getAsarNode(hFinal, 'native/helper.node').unpacked, true);
  });

  it('persists zoned font colors and textShadow with hex sanitization and syntax-highlight guards', async () => {
    const putOk = await reqRaw(port, 'PUT', '/wallpaper-engine/settings', {
      headers: {
        'Content-Type': 'application/json',
        'X-Sidecar-Token': UI_TOKEN,
      },
      body: JSON.stringify({
        settingsVersion: 8,
        textColorEnabled: true,
        sidebarTextColor: '#e0f2fe',
        chatTextColor: '#fef3c7',
        inlineCodeTextColor: '#fbbf24',
        inlineCodeBgAlpha: 15,
        sidebarHighlightAlpha: 20,
        textShadow: true,
      }),
    });
    assert.equal(putOk.status, 200);

    const saved = (await reqRaw(port, 'GET', '/wallpaper-engine/settings', {
      headers: { 'X-Sidecar-Token': UI_TOKEN },
    })).json().settings;
    assert.equal(saved.textColorEnabled, true);
    assert.equal(saved.sidebarTextColor, '#e0f2fe');
    assert.equal(saved.chatTextColor, '#fef3c7');
    assert.equal(saved.inlineCodeTextColor, '#fbbf24');
    assert.equal(saved.inlineCodeBgAlpha, 15);
    assert.equal(saved.sidebarHighlightAlpha, 20);
    assert.equal(saved.textShadow, true);

    const putBad = await reqRaw(port, 'PUT', '/wallpaper-engine/settings', {
      headers: {
        'Content-Type': 'application/json',
        'X-Sidecar-Token': UI_TOKEN,
      },
      body: JSON.stringify({
        settingsVersion: 8,
        sidebarTextColor: 'javascript:alert(1)',
        chatTextColor: 'not-a-hex',
        inlineCodeTextColor: 'rgb(1,2,3)',
        inlineCodeBgAlpha: 180,
        sidebarHighlightAlpha: -25,
      }),
    });
    assert.equal(putBad.status, 200);
    const cleaned = (await reqRaw(port, 'GET', '/wallpaper-engine/settings', {
      headers: { 'X-Sidecar-Token': UI_TOKEN },
    })).json().settings;
    assert.equal(cleaned.sidebarTextColor, '#e5e1e1');
    assert.equal(cleaned.chatTextColor, '#ffffff');
    assert.equal(cleaned.inlineCodeTextColor, '#14a4e1');
    assert.equal(cleaned.inlineCodeBgAlpha, 20);
    assert.equal(cleaned.sidebarHighlightAlpha, 15);

    const putBounds = await reqRaw(port, 'PUT', '/wallpaper-engine/settings', {
      headers: {
        'Content-Type': 'application/json',
        'X-Sidecar-Token': UI_TOKEN,
      },
      body: JSON.stringify({
        settingsVersion: 8,
        inlineCodeBgAlpha: 0,
        sidebarHighlightAlpha: 100,
        settingsWindowBlur: 32,
        settingsWindowTransparency: 65,
      }),
    });
    assert.equal(putBounds.status, 200);
    const bounded = (await reqRaw(port, 'GET', '/wallpaper-engine/settings', {
      headers: { 'X-Sidecar-Token': UI_TOKEN },
    })).json().settings;
    assert.equal(bounded.inlineCodeBgAlpha, 0);
    assert.equal(bounded.sidebarHighlightAlpha, 100);
    assert.equal(bounded.settingsWindowBlur, 32);
    assert.equal(bounded.settingsWindowTransparency, 65);

    const putSettingsBad = await reqRaw(port, 'PUT', '/wallpaper-engine/settings', {
      headers: {
        'Content-Type': 'application/json',
        'X-Sidecar-Token': UI_TOKEN,
      },
      body: JSON.stringify({
        settingsVersion: 8,
        settingsWindowBlur: 999,
        settingsWindowTransparency: -10,
      }),
    });
    assert.equal(putSettingsBad.status, 200);
    const settingsFallback = (await reqRaw(port, 'GET', '/wallpaper-engine/settings', {
      headers: { 'X-Sidecar-Token': UI_TOKEN },
    })).json().settings;
    assert.equal(settingsFallback.settingsWindowBlur, 60);
    assert.equal(settingsFallback.settingsWindowTransparency, 5);

    const css = fs.readFileSync(path.resolve('host/liquid-glass.css'), 'utf8');
    assert.equal(css.includes('html[data-agy-we-text-color="on"]'), true);
    assert.equal(css.includes('html[data-agy-we-text-shadow="on"]'), true);
    assert.equal(css.includes(':not(pre):not(pre *):not(code):not(code *)'), true);
    assert.equal(css.includes('code:not(pre *)'), true);
    assert.equal(css.includes('--agy-we-inline-code-text'), true);
    assert.equal(css.includes('--agy-we-inline-code-bg-alpha'), true);
    assert.equal(css.includes('--agy-we-sidebar-pill-alpha'), true);
    assert.equal(css.includes('--agy-we-settings-blur'), true);
    assert.equal(css.includes('--agy-we-settings-alpha'), false);
    const panelHtml = fs.readFileSync(path.resolve('sidecars/wallpaper/public/index.html'), 'utf8');
    assert.equal(panelHtml.includes('ctl-settings-alpha'), false);
    assert.equal(css.includes('[data-agy-we-surface="dialog-clear"]'), true);
    assert.equal(css.includes('[data-agy-we-surface="dialog-nav"]'), true);
    assert.equal(css.includes('[data-testid="new-conversation-button"]'), true);
    assert.equal(css.includes('[data-slot="toggle-group"]'), true);
    assert.equal(css.includes(':not([data-ag-meter])'), true);
    assert.equal(css.includes(':not([data-testid="sidecar-iframe-slot"])'), true);
  });

  it('manages visual appearance presets (seed default, create, rename/overwrite, setDefault, delete, auth)', async () => {
    const noAuthList = await reqRaw(port, 'GET', '/wallpaper-engine/presets');
    assert.equal(noAuthList.status, 401);

    // 1. Auto-seeds default preset with user's tuned visual snapshot
    const list1 = await reqRaw(port, 'GET', '/wallpaper-engine/presets', {
      headers: { 'X-Sidecar-Token': UI_TOKEN },
    });
    assert.equal(list1.status, 200);
    const d1 = list1.json();
    assert.equal(d1.ok, true);
    assert.equal(d1.defaultPresetId, 'default');
    const def = d1.presets.find((p) => p.id === 'default');
    assert.ok(def, 'default preset must exist');
    assert.equal(def.values.glassBlur, 0);
    assert.equal(def.values.glassAlpha, 25);
    assert.equal(def.values.glassFidelity, 0);
    assert.equal(def.values.inlineCodeBgAlpha, 20);
    assert.equal(def.values.sidebarHighlightAlpha, 15);
    assert.equal(def.values.settingsWindowBlur, 60);
    assert.equal('settingsWindowTransparency' in def.values, false);
    assert.equal(def.values.sidebarTextColor, '#e5e1e1');
    assert.equal(def.values.chatTextColor, '#ffffff');
    assert.equal(def.values.inlineCodeTextColor, '#14a4e1');
    assert.equal(def.values.scrim, 0.3);

    // 2. Rejects unauthenticated mutations
    const noAuth = await reqRaw(port, 'POST', '/wallpaper-engine/presets', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Unauthorized', values: {} }),
    });
    assert.equal(noAuth.status, 401);

    // 3. Creates a new preset and strips non-visual keys (such as wallpaper id)
    const createdRes = await reqRaw(port, 'POST', '/wallpaper-engine/presets', {
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
      body: JSON.stringify({
        name: '夜景通透',
        values: { id: 'should-be-stripped', glassBlur: 8, glassAlpha: 30, inlineCodeTextColor: '#38bdf8' },
      }),
    });
    assert.equal(createdRes.status, 201);
    const created = createdRes.json().preset;
    assert.equal(created.name, '夜景通透');
    assert.equal(created.values.glassBlur, 8);
    assert.equal(created.values.inlineCodeTextColor, '#38bdf8');
    assert.equal('id' in created.values, false, 'presets must not store wallpaper id');

    // 4. Overwrites values, renames, and sets as default
    const updRes = await reqRaw(port, 'PUT', `/wallpaper-engine/presets/${encodeURIComponent(created.id)}`, {
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
      body: JSON.stringify({
        name: '夜景通透 v2',
        values: { glassBlur: 12, sidebarHighlightAlpha: 35 },
        setDefault: true,
      }),
    });
    assert.equal(updRes.status, 200);
    const upd = updRes.json();
    assert.equal(upd.defaultPresetId, created.id);
    assert.equal(upd.preset.name, '夜景通透 v2');
    assert.equal(upd.preset.values.glassBlur, 12);
    assert.equal(upd.preset.values.sidebarHighlightAlpha, 35);

    // 5. Rejects invalid preset IDs
    const badId = await reqRaw(port, 'PUT', '/wallpaper-engine/presets/bad$id', {
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
      body: JSON.stringify({ name: 'x' }),
    });
    assert.equal(badId.status, 400);

    // 6. Deletes custom preset and falls back defaultPresetId cleanly to 'default'
    const delRes = await reqRaw(port, 'DELETE', `/wallpaper-engine/presets/${encodeURIComponent(created.id)}`, {
      headers: { 'X-Sidecar-Token': UI_TOKEN },
    });
    assert.equal(delRes.status, 200);
    const afterDel = delRes.json();
    assert.equal(afterDel.defaultPresetId, 'default');
    assert.equal(afterDel.presets.some((p) => p.id === created.id), false);
  });

  it('contains zero mascot or desktop-pet UI hooks in Sidecar & Host overlay', () => {
    const filesToCheck = [
      path.resolve('sidecars/wallpaper/public/index.html'),
      path.resolve('sidecars/wallpaper/public/app.js'),
      path.resolve('host/renderer-overlay.js'),
      path.resolve('host/liquid-glass.css'),
    ];
    for (const file of filesToCheck) {
      const content = fs.readFileSync(file, 'utf8');
      assert.equal(/pet-link|petLink|mascotEnabled|mascotRope|mascotUrl|mascotImg|桌宠|吉祥物/i.test(content), false, `Unexpected mascot/pet hook in ${file}`);
    }
  });

  it('prefers bundled portable runtime/node.exe and restores process.noAsar across ASAR inspection', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-we-portable-rt-'));
    const origNoAsar = process.noAsar;
    try {
      const binName = process.platform === 'win32' ? 'node.exe' : 'node';
      const runtimeDir = path.join(tmpDir, 'runtime');
      fs.mkdirSync(runtimeDir, { recursive: true });
      const fakePortableNode = path.join(runtimeDir, binName);
      fs.writeFileSync(fakePortableNode, 'stub', 'utf8');

      const resolved = hostBridge.resolveNodeExecutable(tmpDir);
      assert.equal(resolved.exe, fakePortableNode);
      assert.equal(resolved.runAsNode, false);

      // Verify withNoAsar restores prior process.noAsar flag cleanly
      const asarPath = path.join(tmpDir, 'synthetic.asar');
      buildSyntheticAsar(asarPath, {
        [UTILS_ENTRY_REL]: 'function createWindow(win, url) {\n    void loadHubWindowUrl(win, url, {});\n    return win;\n}\n',
      });
      process.noAsar = false;
      const st = inspectAsarStatus(asarPath);
      assert.equal(st.exists, true);
      assert.equal(st.anchorFound, 'loadHubWindowUrl');
      assert.equal(process.noAsar, false);
    } finally {
      process.noAsar = origNoAsar;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces GPU optimization defaults (30fps, sceneRenderDpr=0.75, pauseOnBlur=true) and zero-blur backdrop bypass', async () => {
    const { sanitizeFromSchema } = await import('../engine/settings-schema.js');
    const defaults = sanitizeFromSchema({});
    assert.equal(defaults.sceneLiveFps, 30);
    assert.equal(defaults.sceneRenderDpr, 0.75);
    assert.equal(defaults.pauseOnBlur, true);
    assert.equal(defaults.videoAudioEnabled, false);
    assert.equal(defaults.videoVolume, 0.5);

    // Valid DPR tiers round-trip via PUT /settings; invalid values fall back to default 0.75
    for (const dpr of [0.5, 1, 0, 0.75]) {
      const res = await reqRaw(port, 'PUT', '/wallpaper-engine/settings', {
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({ settingsVersion: 8, sceneRenderDpr: dpr, sceneLiveFps: 30, pauseOnBlur: true }),
      });
      assert.equal(res.status, 200);
      assert.equal(res.json().settings.sceneRenderDpr, dpr);
    }
    const invalidRes = await reqRaw(port, 'PUT', '/wallpaper-engine/settings', {
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
      body: JSON.stringify({ settingsVersion: 8, sceneRenderDpr: 4 }),
    });
    assert.equal(invalidRes.status, 200);
    assert.equal(invalidRes.json().settings.sceneRenderDpr, 0.75);

    const css = fs.readFileSync(path.resolve('host/liquid-glass.css'), 'utf8');
    assert.equal(css.includes('[data-agy-we-glass-blur="0"]'), true);
    assert.equal(css.includes('[data-agy-we-settings-blur="0"]'), true);
    assert.equal(
      css.includes('[data-agy-we-surface="floater"]:not([data-agy-we-settings-dialog="1"]):not([data-ag-cs-settings-dlg="1"])'),
      true,
      'zero-blur floater rule must exclude Settings dialog so independent settings frosting survives glassBlur=0',
    );

    const overlayJs = fs.readFileSync(path.resolve('host/renderer-overlay.js'), 'utf8');
    assert.equal(overlayJs.includes("params.set('renderDpr'"), true);
    assert.equal(overlayJs.includes('data-agy-we-glass-blur'), true);

    const panelHtml = fs.readFileSync(path.resolve('sidecars/wallpaper/public/index.html'), 'utf8');
    const panelJs = fs.readFileSync(path.resolve('sidecars/wallpaper/public/app.js'), 'utf8');
    assert.equal(panelHtml.includes('id="stage-media"'), false, 'top preview stage should be removed from Sidecar UI');
    assert.equal(panelJs.includes('/scene-live/index.html'), false, 'Sidecar panel must not mount duplicate WebWallGL iframes');
  });

  it('broadcasts transient playback pause/resume over SSE and cleans up panel UI controls', async () => {
    const noAuth = await reqRaw(port, 'POST', '/wallpaper-engine/playback', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paused: true }),
    });
    assert.equal(noAuth.status, 401);

    const nullPlay = await reqRaw(port, 'POST', '/wallpaper-engine/playback', {
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
      body: 'null',
    });
    assert.equal(nullPlay.status, 400);

    const hostSse = await openSse(port, `/wallpaper-engine/events?client=host&token=${encodeURIComponent(UI_TOKEN)}`);
    try {
      const helloHost = await hostSse.waitForEvent('hello');
      assert.equal(helloHost.data.paused, false);

      const pauseRes = await reqRaw(port, 'POST', '/wallpaper-engine/playback', {
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({ paused: true }),
      });
      assert.equal(pauseRes.status, 200);
      assert.equal(pauseRes.json().paused, true);

      const evPaused = await hostSse.waitForEvent('playback');
      assert.equal(evPaused.data.paused, true);

      const panelSse = await openSse(port, '/wallpaper-engine/events?client=panel');
      try {
        const helloPanel = await panelSse.waitForEvent('hello');
        assert.equal(helloPanel.data.paused, true);
      } finally {
        await panelSse.close();
      }

      const toggleRes = await reqRaw(port, 'POST', '/wallpaper-engine/playback', {
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({ toggle: true }),
      });
      assert.equal(toggleRes.status, 200);
      assert.equal(toggleRes.json().paused, false);
    } finally {
      await hostSse.close();
    }

    const panelHtml = fs.readFileSync(path.resolve('sidecars/wallpaper/public/index.html'), 'utf8');
    assert.equal(panelHtml.includes('id="glass-presets"'), false, 'duplicate glass preset bar should be removed');
    assert.equal(panelHtml.includes('id="btn-pause"'), true, 'top bar should include main-window pause button');
    assert.equal((panelHtml.match(/<details class="card-section card-collapsible">/g) || []).length, 3);
  });

  it('auto-generates random uiToken when omitted and supports cli.js --help', async () => {
    const { createWallpaperSidecarServer } = await import('../sidecars/wallpaper/server.mjs');
    const prevA = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
    const prevB = process.env.AGY_WE_UI_TOKEN;
    delete process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
    delete process.env.AGY_WE_UI_TOKEN;
    const ephemeral = createWallpaperSidecarServer();
    try {
      assert.match(ephemeral.uiToken, /^[0-9a-f]{64}$/);
    } finally {
      if (prevA !== undefined) process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = prevA;
      if (prevB !== undefined) process.env.AGY_WE_UI_TOKEN = prevB;
      await ephemeral.close();
    }

    const { execFileSync } = await import('node:child_process');
    const helpOut = execFileSync(process.execPath, [path.resolve('cli.js'), '--help'], { encoding: 'utf8' });
    assert.match(helpOut, /--skip-host-config/);
  });

  it('persists draggable #agy-we-launcher coordinates cleanly and enforces CSS/overlay drag hooks', async () => {
    const { sanitizeFromSchema } = await import('../engine/settings-schema.js');

    // 1. Defaults & direct schema edge cases
    const defaults = sanitizeFromSchema({});
    assert.equal(defaults.launcherX, null);
    assert.equal(defaults.launcherY, null);

    const nonFinite = sanitizeFromSchema({ launcherX: NaN, launcherY: Infinity });
    assert.equal(nonFinite.launcherX, null);
    assert.equal(nonFinite.launcherY, null);

    const negZero = sanitizeFromSchema({ launcherX: -0.4, launcherY: 0 });
    assert.equal(Object.is(negZero.launcherX, 0), true);
    assert.equal(Object.is(negZero.launcherY, 0), true);

    // 2. Unauthenticated PUT must be rejected
    const unauthPut = await reqRaw(port, 'PUT', '/wallpaper-engine/settings', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ launcherX: 100, launcherY: 100 }),
    });
    assert.equal(unauthPut.status, 401);

    // 3. Seed v8 glassAlpha, then partial PUT launcher coords without settingsVersion (must not v4-rescale)
    const seedRes = await reqRaw(port, 'PUT', '/wallpaper-engine/settings', {
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
      body: JSON.stringify({ settingsVersion: 8, glassAlpha: 42 }),
    });
    assert.equal(seedRes.status, 200);

    const putValid = await reqRaw(port, 'PUT', '/wallpaper-engine/settings', {
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
      body: JSON.stringify({ launcherX: 240.4, launcherY: 180.6 }),
    });
    assert.equal(putValid.status, 200);

    const savedValid = (await reqRaw(port, 'GET', '/wallpaper-engine/settings', {
      headers: { 'X-Sidecar-Token': UI_TOKEN },
    })).json().settings;
    assert.equal(savedValid.launcherX, 240);
    assert.equal(savedValid.launcherY, 181);
    assert.equal(savedValid.glassAlpha, 42, 'partial launcher PUT must not rescale v8 glassAlpha');

    // 4. Out-of-range numbers clamp to [0..16384]; invalid types sanitize to null
    const putClamp = await reqRaw(port, 'PUT', '/wallpaper-engine/settings', {
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
      body: JSON.stringify({ launcherX: -50, launcherY: 99999 }),
    });
    assert.equal(putClamp.status, 200);
    const savedClamp = (await reqRaw(port, 'GET', '/wallpaper-engine/settings', {
      headers: { 'X-Sidecar-Token': UI_TOKEN },
    })).json().settings;
    assert.equal(savedClamp.launcherX, 0);
    assert.equal(savedClamp.launcherY, 16384);

    const putInvalid = await reqRaw(port, 'PUT', '/wallpaper-engine/settings', {
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
      body: JSON.stringify({ launcherX: 'bad', launcherY: '' }),
    });
    assert.equal(putInvalid.status, 200);
    const savedInvalid = (await reqRaw(port, 'GET', '/wallpaper-engine/settings', {
      headers: { 'X-Sidecar-Token': UI_TOKEN },
    })).json().settings;
    assert.equal(savedInvalid.launcherX, null);
    assert.equal(savedInvalid.launcherY, null);

    // 5. Explicit reset back to null after setting coordinates
    const putSet = await reqRaw(port, 'PUT', '/wallpaper-engine/settings', {
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
      body: JSON.stringify({ launcherX: 320, launcherY: 220 }),
    });
    assert.equal(putSet.status, 200);
    assert.equal(putSet.json().settings.launcherX, 320);
    assert.equal(putSet.json().settings.launcherY, 220);

    const putReset = await reqRaw(port, 'PUT', '/wallpaper-engine/settings', {
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
      body: JSON.stringify({ launcherX: null, launcherY: null }),
    });
    assert.equal(putReset.status, 200);
    const savedReset = (await reqRaw(port, 'GET', '/wallpaper-engine/settings', {
      headers: { 'X-Sidecar-Token': UI_TOKEN },
    })).json().settings;
    assert.equal(savedReset.launcherX, null);
    assert.equal(savedReset.launcherY, null);

    // 6. CSS & overlay Pointer Events drag hooks
    const css = fs.readFileSync(path.resolve('host/liquid-glass.css'), 'utf8');
    assert.equal(css.includes('#agy-we-launcher[data-dragging="1"]'), true);
    assert.equal(css.includes('data-agy-we-launcher-dragging'), true);

    const overlayJs = fs.readFileSync(path.resolve('host/renderer-overlay.js'), 'utf8');
    assert.equal(overlayJs.includes('setPointerCapture'), true);
    assert.equal(overlayJs.includes('pointerdown'), true);
    assert.equal(overlayJs.includes('agy-we-launcher-pos-v1'), true);
  });
});
