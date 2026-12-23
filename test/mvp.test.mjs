import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

// Minimal valid 1x1 PNG (67 bytes)
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489' +
  '0000000d49444154789c6360f8cf0000000400012734270a0000000049454e44ae426082',
  'hex',
);

// Minimal valid MP4 header bytes (`ftypisom` + `mdat`) for Range & magic tests
const TINY_MP4 = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypisom', 'ascii'),
  Buffer.from([0x00, 0x00, 0x02, 0x00]),
  Buffer.from('isommp41', 'ascii'),
  Buffer.from([0x00, 0x00, 0x00, 0x10]),
  Buffer.from('mdat', 'ascii'),
  Buffer.from('01234567', 'ascii'),
]);

const UI_TOKEN = 'test-sidecar-token-12345';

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
        resolve({
          status: res.statusCode,
          headers: res.headers,
          buf: Buffer.concat(chunks),
          text() { return Buffer.concat(chunks).toString('utf8'); },
          json() { return JSON.parse(Buffer.concat(chunks).toString('utf8')); },
        });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

describe('Antigravity Wallpaper Engine — Route A MVP', () => {
  let tmpRoot;
  let dataDir;
  let cacheDir;
  let uploadDir;
  let steamRoot;
  let extraProjectsDir;
  let runtime;
  let port;
  let inventory;

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-we-mvp-'));
    dataDir = path.join(tmpRoot, 'data');
    cacheDir = path.join(tmpRoot, 'cache');
    uploadDir = path.join(tmpRoot, 'uploads');
    steamRoot = path.join(tmpRoot, 'steam');
    extraProjectsDir = path.join(tmpRoot, 'extra-projects');

    // Isolate all runtime directories BEFORE importing server/engine
    process.env.AGY_WE_DATA_DIR = dataDir;
    process.env.AGY_WE_CACHE_DIR = cacheDir;
    process.env.AGY_WE_UPLOAD_DIR = uploadDir;
    process.env.AGY_WE_STEAM_ROOT = steamRoot;
    delete process.env.DSH_WE_DATA_DIR;
    delete process.env.DSH_WE_CACHE_DIR;
    delete process.env.DSH_WE_UPLOAD_DIR;
    delete process.env.DSH_WE_STEAM_ROOT;

    // Create mock Steam + Wallpaper Engine fixture with Scene, Web, Video, and Picture Slideshow
    const weRoot = path.join(steamRoot, 'steamapps', 'common', 'wallpaper_engine');
    const projectsRoot = path.join(weRoot, 'projects', 'defaultprojects');
    fs.mkdirSync(projectsRoot, { recursive: true });
    fs.writeFileSync(path.join(weRoot, 'wallpaper64.exe'), 'MZ');
    fs.writeFileSync(path.join(weRoot, 'secret.txt'), 'TOP_SECRET');

    // 1. Scene wallpaper (loose scene.json + project.json with user properties)
    const sceneDir = path.join(projectsRoot, 'scene_demo');
    fs.mkdirSync(sceneDir, { recursive: true });
    fs.writeFileSync(path.join(sceneDir, 'preview.png'), TINY_PNG);
    fs.writeFileSync(path.join(sceneDir, 'scene.json'), JSON.stringify({ objects: [] }));
    fs.writeFileSync(path.join(sceneDir, 'project.json'), JSON.stringify({
      title: 'Neon City Scene',
      type: 'scene',
      file: 'scene.json',
      preview: 'preview.png',
      contentrating: 'Everyone',
      general: {
        properties: {
          schemecolor: { order: 0, text: '主色调', type: 'color', value: '0.2 0.4 0.9' },
          speed: { order: 1, text: '动画速度', type: 'slider', min: 0, max: 5, step: 0.5, value: 1.5 },
          glow: { order: 2, text: '泛光效果', type: 'bool', value: true },
        },
      },
    }));

    // 2. Web wallpaper
    const webDir = path.join(projectsRoot, 'web_demo');
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(path.join(webDir, 'preview.png'), TINY_PNG);
    fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><html><head><title>Web</title></head><body><h1>Clock</h1></body></html>');
    fs.writeFileSync(path.join(webDir, 'project.json'), JSON.stringify({
      title: 'Cyber Clock Web',
      type: 'web',
      file: 'index.html',
      preview: 'preview.png',
      contentrating: 'Everyone',
      general: {
        properties: {
          use24h: { order: 0, text: '24小时制', type: 'bool', value: true },
        },
      },
    }));

    // 3. Video wallpaper
    const videoDir = path.join(projectsRoot, 'video_demo');
    fs.mkdirSync(videoDir, { recursive: true });
    fs.writeFileSync(path.join(videoDir, 'preview.png'), TINY_PNG);
    fs.writeFileSync(path.join(videoDir, 'loop.mp4'), TINY_MP4);
    fs.writeFileSync(path.join(videoDir, 'project.json'), JSON.stringify({
      title: 'Ocean Loop Video',
      type: 'video',
      file: 'loop.mp4',
      preview: 'preview.png',
      contentrating: 'Everyone',
    }));

    // 4. Picture slideshow wallpaper (natural ordering: 1, 2, 10)
    const picDir = path.join(projectsRoot, 'pic_demo');
    fs.mkdirSync(path.join(picDir, 'pics'), { recursive: true });
    fs.writeFileSync(path.join(picDir, 'preview.png'), TINY_PNG);
    fs.writeFileSync(path.join(picDir, 'pics', '1.png'), TINY_PNG);
    fs.writeFileSync(path.join(picDir, 'pics', '2.png'), TINY_PNG);
    fs.writeFileSync(path.join(picDir, 'pics', '10.png'), TINY_PNG);
    fs.writeFileSync(path.join(picDir, 'project.json'), JSON.stringify({
      title: 'Gallery Slideshow',
      type: 'picture',
      file: 'preset',
      preview: 'preview.png',
      contentrating: 'Everyone',
      preset: {
        wallpapermode: 2,
        customdirectory: 'pics',
        imageswitchtimes: 1,
      },
    }));

    // 5. Extra custom directory fixture (added dynamically via /custom-roots later)
    const extraSceneDir = path.join(extraProjectsDir, 'extra_scene');
    fs.mkdirSync(extraSceneDir, { recursive: true });
    fs.writeFileSync(path.join(extraSceneDir, 'preview.png'), TINY_PNG);
    fs.writeFileSync(path.join(extraSceneDir, 'scene.json'), JSON.stringify({ objects: [] }));
    fs.writeFileSync(path.join(extraSceneDir, 'project.json'), JSON.stringify({
      title: 'Custom Dir Starfield',
      type: 'scene',
      file: 'scene.json',
      preview: 'preview.png',
      contentrating: 'Everyone',
    }));

    const { createWallpaperSidecarServer } = await import('../sidecars/wallpaper/server.mjs');
    runtime = createWallpaperSidecarServer({ uiToken: UI_TOKEN });
    await new Promise((resolve) => {
      runtime.server.listen(0, '127.0.0.1', () => {
        port = runtime.server.address().port;
        resolve();
      });
    });
  });

  after(async () => {
    if (runtime) await runtime.close();
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('serves Sidecar UI assets, HEAD, and /preload.js', async () => {
    const htmlRes = await reqRaw(port, 'GET', '/');
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers['content-type'], /text\/html/);
    assert.match(htmlRes.text(), /\/preload\.js/);
    assert.match(htmlRes.text(), /\/app\.js/);

    const headRes = await reqRaw(port, 'HEAD', '/');
    assert.equal(headRes.status, 200);
    assert.equal(headRes.buf.length, 0);

    for (const asset of ['/preload.js', '/styles.css', '/app.js', '/logo.svg']) {
      const r = await reqRaw(port, 'GET', asset);
      assert.equal(r.status, 200, `${asset} should return 200`);
      assert.ok(r.buf.length > 50, `${asset} should be non-empty`);
    }

    const appRes = await reqRaw(port, 'GET', '/app.js');
    assert.ok(appRes.headers.etag, '/app.js should emit ETag');
    assert.equal(appRes.headers['cache-control'], 'no-cache');
    const app304 = await reqRaw(port, 'GET', '/app.js', { headers: { 'If-None-Match': appRes.headers.etag } });
    assert.equal(app304.status, 304);
    assert.equal(app304.buf.length, 0);
  });

  it('enforces X-Sidecar-Token on mutations, sensitive reads, Origin: null CORS, and loopback Host guard', async () => {
    const noToken = await reqRaw(port, 'PUT', '/wallpaper-engine/settings', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scrim: 0.3 }),
    });
    assert.equal(noToken.status, 401);

    for (const p of ['/wallpaper-engine/settings', '/wallpaper-engine/diag-log', '/wallpaper-engine/cache-dir/browse', '/wallpaper-engine/custom-roots']) {
      const r = await reqRaw(port, 'GET', p);
      assert.equal(r.status, 401, `unauthenticated GET ${p} must return 401`);
    }

    // Minimal unauthenticated /health (old app.asar compat without leaking local paths)
    const minHealth = await reqRaw(port, 'GET', '/wallpaper-engine/health');
    assert.equal(minHealth.status, 200);
    assert.deepEqual(minHealth.json(), { ok: true });

    // Origin: null must NOT receive CORS headers on API routes, only on read-only media/scene paths
    const nullApi = await reqRaw(port, 'OPTIONS', '/wallpaper-engine/settings', {
      headers: { Origin: 'null' },
    });
    assert.equal(nullApi.status, 204);
    assert.equal(nullApi.headers['access-control-allow-origin'], undefined);
    assert.equal(nullApi.headers['access-control-max-age'], '600');

    const nullMedia = await reqRaw(port, 'GET', '/wallpaper-engine/scene-live/index.html', {
      headers: { Origin: 'null' },
    });
    assert.equal(nullMedia.status, 200);
    assert.equal(nullMedia.headers['access-control-allow-origin'], '*');
    assert.equal(nullMedia.headers['access-control-allow-methods'], 'GET, HEAD, OPTIONS');

    const badHost = await reqRaw(port, 'GET', '/wallpaper-engine/health', {
      headers: { Host: 'evil.example.com:80' },
    });
    assert.equal(badHost.status, 403);
  });

  it('reports healthy backend and serves bundled WebWallGL engine with path fence', async () => {
    const h = await reqRaw(port, 'GET', '/wallpaper-engine/health', {
      headers: { 'X-Sidecar-Token': UI_TOKEN },
    });
    assert.equal(h.status, 200);
    const data = h.json();
    assert.equal(data.ok, true);
    assert.equal(data.webwallglReady, true);
    assert.equal(path.resolve(data.dataDir), path.resolve(dataDir));
    assert.ok(data.installDir, 'should detect mock WE install');

    const liveHtml = await reqRaw(port, 'GET', '/wallpaper-engine/scene-live/index.html');
    assert.equal(liveHtml.status, 200);
    assert.match(liveHtml.text(), /occlusion-bridge\.js/);

    const engineJs = await reqRaw(port, 'GET', '/wallpaper-engine/scene-live/engine/webwallgl.global.min.js');
    assert.equal(engineJs.status, 200);
    assert.ok(engineJs.buf.length > 50_000, 'webwallgl global bundle should be > 50KB');

    const traversal = await reqRaw(port, 'GET', '/wallpaper-engine/scene-live/%2e%2e/%2e%2e/package.json');
    assert.equal(traversal.status, 403);
  });

  it('scans Scene, Web, Video, and Picture Slideshow wallpapers with props, Range, shim, and fence', async () => {
    const invRes = await reqRaw(port, 'GET', '/wallpaper-engine/inventory?refresh=1');
    assert.equal(invRes.status, 200);
    inventory = invRes.json();

    const byTitle = new Map(inventory.wallpapers.map((w) => [w.title, w]));
    const scene = byTitle.get('Neon City Scene');
    const web = byTitle.get('Cyber Clock Web');
    const video = byTitle.get('Ocean Loop Video');
    const pic = byTitle.get('Gallery Slideshow');

    assert.ok(scene && scene.type === 'scene' && scene.sceneLive && scene.sceneLiveSrc && scene.propsUrl);
    assert.equal(scene.frameUrl, null, 'scene without cached custom frame must not emit a 404 frameUrl');
    assert.ok(web && web.type === 'web' && web.webLive && web.webLiveSrc && web.propsUrl);
    assert.ok(video && video.type === 'video' && video.media);
    assert.ok(pic && pic.type === 'image' && pic.slidesUrl && pic.slideCount === 3);

    // WE properties route
    const propsRes = await reqRaw(port, 'GET', scene.propsUrl);
    assert.equal(propsRes.status, 200);
    const propsJson = propsRes.json();
    assert.equal(propsJson.ok, true);
    assert.deepEqual(propsJson.props.map((p) => p.name), ['schemecolor', 'speed', 'glow']);

    // Picture slideshow natural order (1.png, 2.png, 10.png)
    const slidesRes = await reqRaw(port, 'GET', pic.slidesUrl);
    assert.equal(slidesRes.status, 200);
    const slidesJson = slidesRes.json();
    assert.deepEqual(slidesJson.images.map((i) => i.name), ['1.png', '2.png', '10.png']);

    // Video HTTP Range 206 streaming
    const rangeRes = await reqRaw(port, 'GET', video.media, {
      headers: { Range: 'bytes=0-15' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.buf.length, 16);
    assert.match(String(rangeRes.headers['content-range']), /^bytes 0-15\//);

    // Web wallpaper HTML served via /scene-files with WE API shim injected
    const webHtmlRes = await reqRaw(port, 'GET', web.webLiveSrc);
    assert.equal(webHtmlRes.status, 200);
    assert.match(webHtmlRes.text(), /wallpaperRegisterAudioListener|wallpaperPropertyListener/);

    // Directory traversal fence on /scene-files must return 403
    const sceneFence = await reqRaw(port, 'GET', `/wallpaper-engine/scene-files/${scene.sceneLiveSrc}/%2e%2e/%2e%2e/secret.txt`);
    assert.equal(sceneFence.status, 403);
  });

  it('supports adding custom wallpaper project directories via /custom-roots', async () => {
    const badRes = await reqRaw(port, 'POST', '/wallpaper-engine/custom-roots', {
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
      body: JSON.stringify({ customDirs: [path.join(tmpRoot, 'does-not-exist')] }),
    });
    assert.equal(badRes.status, 400);

    const saveRes = await reqRaw(port, 'POST', '/wallpaper-engine/custom-roots', {
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
      body: JSON.stringify({ customDirs: [extraProjectsDir] }),
    });
    assert.equal(saveRes.status, 200);
    assert.deepEqual(saveRes.json().customDirs, [path.normalize(extraProjectsDir)]);

    const invAfter = (await reqRaw(port, 'GET', '/wallpaper-engine/inventory?refresh=1')).json();
    assert.ok(invAfter.wallpapers.some((w) => w.title === 'Custom Dir Starfield'));
  });

  it('validates upload magic bytes, serves uploaded media, and safely deletes own uploads', async () => {
    const spoofed = await reqRaw(port, 'POST', '/wallpaper-engine/upload?title=spoof', {
      headers: { 'Content-Type': 'image/png', 'X-Sidecar-Token': UI_TOKEN },
      body: Buffer.from('<html>not a png</html>'),
    });
    assert.ok(spoofed.status === 400 || spoofed.status === 415, `expected 400/415, got ${spoofed.status}`);

    const up = await reqRaw(port, 'POST', '/wallpaper-engine/upload?title=MyTestPic', {
      headers: { 'Content-Type': 'image/png', 'X-Sidecar-Token': UI_TOKEN },
      body: TINY_PNG,
    });
    assert.equal(up.status, 200);
    const upJson = up.json();
    assert.match(upJson.id, /^up-/);

    // Preload.js Content-Type: application/json override falls back cleanly to ?mime= with magic check
    const upViaPreload = await reqRaw(port, 'POST', '/wallpaper-engine/upload?title=MyTestPic&mime=image%2Fpng', {
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
      body: TINY_PNG,
    });
    assert.equal(upViaPreload.status, 200);
    assert.equal(upViaPreload.json().id, upJson.id);

    const invWithUpload = (await reqRaw(port, 'GET', '/wallpaper-engine/inventory?refresh=1')).json();
    const item = invWithUpload.wallpapers.find((w) => w.id === upJson.id);
    assert.ok(item && item.own === true && item.media);

    const mediaRes = await reqRaw(port, 'GET', item.media);
    assert.equal(mediaRes.status, 200);
    assert.deepEqual(mediaRes.buf, TINY_PNG);

    const delRes = await reqRaw(port, 'POST', '/wallpaper-engine/remove', {
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
      body: JSON.stringify({ id: upJson.id }),
    });
    assert.equal(delRes.status, 200);

    const invAfterDel = (await reqRaw(port, 'GET', '/wallpaper-engine/inventory?refresh=1')).json();
    assert.equal(invAfterDel.wallpapers.some((w) => w.id === upJson.id), false);
  });

  it('persists and round-trips MVP settings accurately', async () => {
    const putPayload = {
      id: 'scene_demo',
      wallpaperBlur: 8,
      scrim: 0.35,
      wallpaperOpacity: 20,
      objectFit: 'contain',
      flip: true,
      sceneLive: true,
      sceneLiveFps: 60,
      playbackRate: 1.5,
      videoAudioEnabled: true,
      videoVolume: 0.75,
      pauseOnHidden: false,
      rotationEnabled: true,
      rotationSeconds: 60,
      rotationOrder: 'random',
      pictureSlideSeconds: 10,
      userProps: { fakeToken: { speed: 2.5, glow: false } },
    };

    const putRes = await reqRaw(port, 'PUT', '/wallpaper-engine/settings', {
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
      body: JSON.stringify(putPayload),
    });
    assert.equal(putRes.status, 200);

    const getRes = await reqRaw(port, 'GET', '/wallpaper-engine/settings', {
      headers: { 'X-Sidecar-Token': UI_TOKEN },
    });
    assert.equal(getRes.status, 200);
    const saved = getRes.json().settings;
    for (const [k, v] of Object.entries(putPayload)) {
      assert.deepEqual(saved[k], v, `setting ${k} should round-trip`);
    }
  });

  it('records renderer diagnostics, lists directories, rejects UNC paths, and handles 0-byte/dir serveFile safely', async () => {
    const diagHit = await reqRaw(port, 'GET', '/diag?msg=mvp-diag-probe&lvl=info');
    assert.equal(diagHit.status, 204);

    const diagLog = await reqRaw(port, 'GET', '/wallpaper-engine/diag-log', {
      headers: { 'X-Sidecar-Token': UI_TOKEN },
    });
    assert.equal(diagLog.status, 200);
    assert.ok(diagLog.json().entries.some((e) => String(e.msg).includes('mvp-diag-probe')));

    const browse = await reqRaw(port, 'GET', '/wallpaper-engine/cache-dir/browse', {
      headers: { 'X-Sidecar-Token': UI_TOKEN },
    });
    assert.equal(browse.status, 200);
    assert.ok(Array.isArray(browse.json().dirs) && browse.json().dirs.length > 0);

    const uncBrowse = await reqRaw(port, 'GET', '/wallpaper-engine/cache-dir/browse?path=' + encodeURIComponent('\\\\127.0.0.1\\c$'), {
      headers: { 'X-Sidecar-Token': UI_TOKEN },
    });
    assert.equal(uncBrowse.status, 400);

    // Direct serveFile safety: 0-byte file (200 / 416 on Range) and directory (404)
    const { createServeKit } = await import('../engine/serve.js');
    const { serveFile } = createServeKit({ activeStreams: new Set() });
    const emptyPath = path.join(tmpRoot, 'empty.png');
    fs.writeFileSync(emptyPath, Buffer.alloc(0));
    const subDir = path.join(tmpRoot, 'not-a-file');
    fs.mkdirSync(subDir, { recursive: true });
    const miniSrv = http.createServer((req, res) => {
      if (req.url === '/empty') serveFile(emptyPath, req, res);
      else serveFile(subDir, req, res);
    });
    await new Promise((r) => miniSrv.listen(0, '127.0.0.1', r));
    try {
      const mp = miniSrv.address().port;
      const zOk = await reqRaw(mp, 'GET', '/empty');
      assert.equal(zOk.status, 200);
      assert.equal(zOk.headers['content-length'], '0');
      assert.equal(zOk.buf.length, 0);

      const zRange = await reqRaw(mp, 'GET', '/empty', { headers: { Range: 'bytes=0-1' } });
      assert.equal(zRange.status, 416);

      const dNotFound = await reqRaw(mp, 'GET', '/dir');
      assert.equal(dNotFound.status, 404);
    } finally {
      miniSrv.close();
      miniSrv.closeAllConnections?.();
    }
  });
});
