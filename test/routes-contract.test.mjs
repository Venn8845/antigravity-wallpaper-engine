import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { registerMediaDerivedRoutes } from '../engine/routes/media-derived.js';
import { registerWeLinkRoutes } from '../engine/routes/we-link.js';
import { readWeActiveWallpapers } from '../engine/we-active.js';
function invoke(handler, method, url, body) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter(); Object.assign(req, { method, url, headers: {} });
    const res = { req, headers: {}, statusCode: 200, setHeader(k, v) { this.headers[k] = v; }, end(data = '') { resolve({ status: this.statusCode, headers: this.headers, data: Buffer.from(data).toString() }); } };
    try { Promise.resolve(handler(req, res)).catch(reject); if (body !== undefined) { req.emit('data', Buffer.from(body)); req.emit('end'); } } catch (err) { reject(err); }
  });
}
test('/video-preview retains GET/HEAD output and missing-tool/unknown-token/method refusal; retired derived routes are absent', async () => {
  const routes = [], calls = [];
  registerMediaDerivedRoutes({ register: route => { routes.push(route); return () => {}; } }, {
    disposers: [], base: '/wallpaper-engine', mediaMap: new Map([['video', 'clip.mp4'], ['image', 'image.png'], ['missing', 'missing.mp4']]),
    generateVideoPreview: async file => { calls.push(file); if (file === 'missing.mp4') throw new Error('local ffmpeg unavailable'); return 'preview.jpg'; },
    serveFile: (file, req, res, head) => { assert.equal(file, 'preview.jpg'); res.end(head ? '' : 'jpeg-fixture'); },
  });
  assert.deepEqual(routes.map(r => r.path), ['/wallpaper-engine/video-preview']);
  const get = await invoke(routes[0].handler, 'GET', '/wallpaper-engine/video-preview/video'); assert.equal(get.status, 200); assert.equal(get.data, 'jpeg-fixture'); assert.equal(get.headers['Cache-Control'], 'no-store');
  const head = await invoke(routes[0].handler, 'HEAD', '/wallpaper-engine/video-preview/video'); assert.equal(head.status, 200); assert.equal(head.data, '');
  const missing = await invoke(routes[0].handler, 'GET', '/wallpaper-engine/video-preview/missing'); assert.equal(missing.status, 422); assert.match(JSON.parse(missing.data).error, /unavailable/);
  for (const token of ['unknown', 'image']) { const r = await invoke(routes[0].handler, 'GET', '/wallpaper-engine/video-preview/' + token); assert.equal(r.status, 404); }
  assert.equal((await invoke(routes[0].handler, 'POST', '/wallpaper-engine/video-preview/video')).status, 405);
  assert.equal(calls.length, 3);
});

test('WE sync and watcher perform exactly one forced scan on cache miss, none on hit, and retain refusal on unresolved wallpapers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-we-rescan-'));
  const routes = [], disposers = [], scans = [], saves = [], broadcasts = [];
  const wallpaper = { id: 'target', title: 'Target', type: 'scene', fileAbs: path.join(dir, 'target', 'scene.json') };
  let mode = 'found-after-refresh';
  const buildInventory = async force => { scans.push(force); return { installDir: dir, wallpapers: mode === 'hit' || (force && mode === 'found-after-refresh') ? [wallpaper] : [] }; };
  try {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ selectedwallpapers: { Monitor0: { file: wallpaper.fileAbs } } }));
    registerWeLinkRoutes({ register: route => { routes.push(route); return () => {}; } }, {
      disposers, base: '/wallpaper-engine', buildInventory, readSettings: () => ({}), mergeSettings: async patch => { saves.push(patch); return patch; }, armBodyIdleTimeout() {}, lingerClose() {},
    });
    const handler = routes.find(r => r.path === '/wallpaper-engine/we-sync').handler;
    for (const [nextMode, expected, status] of [['found-after-refresh', [false, true], 200], ['hit', [false], 200], ['unresolved', [false, true], 404]]) {
      mode = nextMode; scans.length = 0; const result = await invoke(handler, 'POST', '/wallpaper-engine/we-sync', '{}'); assert.equal(result.status, status); assert.deepEqual(scans, expected);
    }
    assert.equal(saves.length, 2);
    let watcher;
    const context = vm.createContext({ createWeActiveWatcher: opts => { watcher = opts; return { start() {}, stop() {} }; }, kernel: { readSettings: () => ({ followWeActive: true }), locateWallpaperEngineP: () => dir },
      buildInventory, readWeActiveWallpapers, broadcastEvent: (...args) => broadcasts.push(args), mergeSettingsWithBroadcast: async patch => saves.push(patch), disposers: [],
    });
    const source = fs.readFileSync(new URL('../engine/boot.js', import.meta.url), 'utf8');
    vm.runInContext(source.slice(source.indexOf('  const weWatcher ='), source.indexOf('  registerCacheDirRoutes', source.indexOf('  const weWatcher ='))), context);
    for (const [nextMode, expected, added] of [['found-after-refresh', [false, true], 1], ['hit', [false], 1], ['unresolved', [false, true], 0]]) {
      mode = nextMode; scans.length = 0; const before = saves.length; await watcher.onChange(dir); assert.deepEqual(scans, expected); assert.equal(saves.length - before, added);
    }
    assert.equal(broadcasts.length, 3); assert.equal(broadcasts.at(-1)[1].active.matched, false);
  } finally { for (const dispose of disposers) dispose(); fs.rmSync(dir, { recursive: true, force: true }); }
});
