/**
 * Antigravity Wallpaper Engine — Cordis-free MVP Backend Bootstrap.
 *
 * Mounts the core Wallpaper Engine scanning, WebWallGL live rendering, video
 * streaming (Range + mp4-vfs faststart), Picture slideshow, WE user-properties,
 * local upload, settings persistence, custom directory configuration, and
 * diagnostics routes onto any `{ register({ kind, path, handler }) }` server.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHostKernel } from './kernel/host-kernel.js';
import { createHostSession } from './kernel/host-session.js';
import { payloadProgress } from './serve.js';
import { bodyReader, CONTROL_JSON_MAX_BYTES } from './http-body.js';
import { sendJson } from './json-response.js';
import { clampNum, sanitizeFromSchema } from './settings-schema.js';
import { cacheKeyFor } from './cache-keys.js';
import { extractSceneVideoFromDir, extractSceneVideoFromPkgFile } from './scene-manifest.js';
import { entryDirPrefix, filterKnownOverrides, parseUserPropDefs } from './we-props.js';
import { registerInventoryRoutes } from './routes/inventory.js';
import { registerMediaDerivedRoutes } from './routes/media-derived.js';
import { registerMediaBytesRoutes } from './routes/media-bytes.js';
import { registerSlidesRoutes } from './routes/slides.js';
import { registerPropsRoutes } from './routes/props.js';
import { registerSceneServeRoutes } from './routes/scene-serve.js';
import { registerSceneMediaRoutes } from './routes/scene-media.js';
import { registerUploadRoutes } from './routes/upload.js';
import { registerWeAssetsRoutes } from './routes/we-assets.js';
import { registerSettingsRoutes } from './routes/settings.js';
import { registerCacheDirRoutes } from './routes/cache-dir.js';
import { registerDiagRoutes } from './routes/diag.js';
import { registerWeLinkRoutes } from './routes/we-link.js';
import { registerPresetRoutes } from './routes/presets.js';
import { createWeActiveWatcher, readWeActiveWallpapers } from './we-active.js';

export const BASE = '/wallpaper-engine';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')).version || '0.1.0';
  } catch {
    return '0.1.0';
  }
})();

function sanitizeSettings(raw) {
  return sanitizeFromSchema(raw, 'host');
}

export function createWallpaperEngineBackend({ webServer, logger = null } = {}) {
  if (!webServer || typeof webServer.register !== 'function') {
    throw new Error('createWallpaperEngineBackend requires a webServer with register()');
  }

  const kernel = createHostKernel();
  const ctx = { logger };
  const session = createHostSession(kernel, { base: BASE, ctx });
  const http = Object.freeze({ bodyReader, sendJson });
  const {
    log, notice, mediaMap, tokenFor, serveFile, serveLayout, handleSceneFiles,
    faststartVariant, pinnedFaststartVariant, trackStream, disposers, mediaOriginApi,
    buildInventory, SCENE_VIDEO_INFLIGHT, dispose,
  } = session;

  const componentsProbe = () => ({
    builtin: ['media-bridge'],
    declared: ['media-bridge'],
    loaded: ['media-bridge'],
    started: ['media-bridge'],
    failed: {},
  });

  let broadcastEvent = () => {};
  let getHostOverlayCount = () => 0;

  const mergeSettingsWithBroadcast = async (patch) => {
    const next = await kernel.mergeSettings(patch);
    broadcastEvent('settings', { settings: next });
    return next;
  };

  // 1. Diagnostics
  registerDiagRoutes(webServer, {
    disposers,
    appendDiagLine: kernel.appendDiagLine,
    base: BASE,
    log,
    notice,
    onHandleDiag: mediaOriginApi.setDiagHandler,
    componentsProbe,
  });

  // 2. Inventory & media routes (derived previews register before media bytes)
  registerInventoryRoutes(webServer, {
    disposers,
    base: BASE,
    mediaOriginApi,
    buildInventory,
    componentsProbe,
  });

  registerMediaDerivedRoutes(webServer, {
    disposers,
    base: BASE,
    mediaMap,
    serveFile,
    log,
    generateVideoPreview: kernel.generateVideoPreview,
  });

  registerMediaBytesRoutes(webServer, {
    disposers,
    base: BASE,
    serveFile,
    serveLayout,
    mediaMap,
    log,
    pinnedFaststartVariant,
    ensureImagePreview: kernel.ensureImagePreview,
  });

  registerSlidesRoutes(webServer, {
    disposers,
    base: BASE,
    mediaMap,
    tokenFor,
    listImages: kernel.listImages,
    getUploadDir: kernel.getUploadDir,
    http,
  });

  // 3. Scene / Web live rendering (WebWallGL) + frame cache + embedded media + props
  registerSceneServeRoutes(webServer, {
    disposers,
    base: BASE,
    WEBWALLGL_DIR: kernel.WEBWALLGL_DIR,
    webwallglPkgDir: kernel.webwallglPkgDir,
    appendDiagLine: kernel.appendDiagLine,
    traceRequests: kernel.traceRequests,
    serveFile,
    handleSceneFiles,
    mediaOriginInfo: mediaOriginApi.mediaOriginInfo,
    payloadProgress,
    log,
  });

  registerSceneMediaRoutes(webServer, {
    disposers,
    base: BASE,
    mediaMap,
    serveFile,
    ensureFrameCacheDir: kernel.ensureFrameCacheDir,
    sceneVideoProbeKey: kernel.sceneVideoProbeKey,
    sceneVideoProbeSet: kernel.sceneVideoProbeSet,
    atomicWriteFileP: kernel.atomicWriteFileP,
    ensureSceneAudio: kernel.ensureSceneAudio,
    SCENE_VIDEO_INFLIGHT,
    extractSceneVideoFromDir,
    extractSceneVideoFromPkgFile,
    cacheKeyFor,
  });

  registerPropsRoutes(webServer, {
    disposers,
    base: BASE,
    mediaMap,
    userPropsFor: kernel.userPropsFor,
    parseUserPropDefs,
    entryDirPrefix,
    filterKnownOverrides,
    getWeConfigRoots: async () => {
      const roots = [];
      const cfg = kernel.readConfig();
      if (typeof cfg.steamRoot === 'string' && cfg.steamRoot.trim()) roots.push(cfg.steamRoot.trim());
      const installDir = await kernel.locateWallpaperEngineP().catch(() => null);
      if (installDir) roots.push(installDir);
      return roots;
    },
    http,
  });

  registerWeAssetsRoutes(webServer, {
    disposers,
    base: BASE,
    serveFile,
    CONTROL_JSON_MAX_BYTES,
    normalizeUserDir: kernel.normalizeUserDir,
    setWeAssetsDir: kernel.setWeAssetsDir,
    listWeAssetNames: kernel.listWeAssetNames,
    weAssetsAvailable: kernel.weAssetsAvailable,
    WE_ASSETS_SOURCE_ID: kernel.WE_ASSETS_SOURCE_ID,
    getWeAssetsDir: kernel.getWeAssetsDir,
    http,
  });

  // 4. Local uploads, settings persistence, cache-dir browser
  registerUploadRoutes(webServer, {
    disposers,
    base: BASE,
    tokenFor,
    UPLOAD_EXT: kernel.UPLOAD_EXT,
    UPLOAD_MAX_BYTES: kernel.UPLOAD_MAX_BYTES,
    CONTROL_JSON_MAX_BYTES,
    ensureUploadDir: kernel.ensureUploadDir,
    readUploadMeta: kernel.readUploadMeta,
    metaEntry: kernel.metaEntry,
    setUploadMeta: kernel.setUploadMeta,
    removeUploadMeta: kernel.removeUploadMeta,
    resolveUploadFile: kernel.resolveUploadFile,
    setUploadDir: kernel.setUploadDir,
    normalizeUserDir: kernel.normalizeUserDir,
    armBodyIdleTimeout: kernel.armBodyIdleTimeout,
    lingerClose: kernel.lingerClose,
    broadcastEvent: (event, data) => broadcastEvent(event, data),
    http,
  });

  registerSettingsRoutes(webServer, {
    disposers,
    base: BASE,
    mediaOriginApi,
    readSettings: kernel.readSettings,
    sanitizeSettings,
    mergeSettings: mergeSettingsWithBroadcast,
    armBodyIdleTimeout: kernel.armBodyIdleTimeout,
    lingerClose: kernel.lingerClose,
  });

  const weLink = registerWeLinkRoutes(webServer, {
    disposers,
    base: BASE,
    buildInventory,
    readSettings: kernel.readSettings,
    mergeSettings: mergeSettingsWithBroadcast,
    armBodyIdleTimeout: kernel.armBodyIdleTimeout,
    lingerClose: kernel.lingerClose,
  });
  broadcastEvent = weLink.broadcastEvent;
  getHostOverlayCount = weLink.getHostOverlayCount;

  registerPresetRoutes(webServer, {
    disposers,
    base: BASE,
    glassPresetsDir: kernel.glassPresetsDir,
    sanitizeSettings,
    broadcastEvent,
    armBodyIdleTimeout: kernel.armBodyIdleTimeout,
    lingerClose: kernel.lingerClose,
  });

  // Live watcher: auto-follow Wallpaper Engine config.json active wallpaper when enabled
  const weWatcher = createWeActiveWatcher({
    getInstallDir: () => kernel.locateWallpaperEngineP(),
    onChange: async (installDir) => {
      const s = kernel.readSettings() || {};
      let inv = await buildInventory(false);
      const wantMonitor = (typeof s.followWeMonitor === 'string' && s.followWeMonitor) || 'Monitor0';
      let info = readWeActiveWallpapers(installDir, inv.wallpapers || [], wantMonitor);
      if (info.ok && info.active && !info.active.matched) {
        inv = await buildInventory(true);
        info = readWeActiveWallpapers(installDir, inv.wallpapers || [], wantMonitor);
      }
      broadcastEvent('we-active', info);
      if (s.followWeActive && info.ok && info.active && info.active.matched && info.active.wallpaperId) {
        if (s.id !== info.active.wallpaperId) {
          await mergeSettingsWithBroadcast({ id: info.active.wallpaperId });
        }
      }
    },
  });
  weWatcher.start();
  disposers.push(() => weWatcher.stop());

  registerCacheDirRoutes(webServer, {
    disposers,
    base: BASE,
    CONTROL_JSON_MAX_BYTES,
    normalizeUserDir: kernel.normalizeUserDir,
    cacheBaseDir: kernel.cacheBaseDir,
    setCacheDir: kernel.setCacheDir,
    armBodyIdleTimeout: kernel.armBodyIdleTimeout,
  });

  // 5. Antigravity-native convenience routes: /health and /custom-roots
  disposers.push(webServer.register({
    kind: 'exact',
    path: `${BASE}/health`,
    handler: async (req, res) => {
      if ((req.method || 'GET').toUpperCase() !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
        return;
      }
      if (req._agyWeAuthed === false) {
        sendJson(res, 200, { ok: true });
        return;
      }
      const cfg = kernel.readConfig();
      const pkgDir = kernel.webwallglPkgDir();
      const installDir = await kernel.locateWallpaperEngineP().catch(() => null);
      sendJson(res, 200, {
        ok: true,
        version: PKG_VERSION,
        runtime: process.env.ANTIGRAVITY_SIDECAR_WEB_PORT ? 'antigravity-sidecar' : 'standalone',
        dataDir: kernel.pluginDataDir(),
        cacheDir: kernel.cacheBaseDir(),
        uploadDir: kernel.getUploadDir(),
        installDir,
        steamRoot: typeof cfg.steamRoot === 'string' ? cfg.steamRoot : '',
        customDirs: Array.isArray(cfg.customDirs) ? cfg.customDirs : [],
        weAssetsDir: kernel.getWeAssetsDir(),
        weAssetsAvailable: kernel.weAssetsAvailable(),
        webwallglReady: Boolean(pkgDir),
        hostOverlayConnected: getHostOverlayCount() > 0,
        hostOverlayCount: getHostOverlayCount(),
      });
    },
  }));

  disposers.push(webServer.register({
    kind: 'exact',
    path: `${BASE}/custom-roots`,
    handler: (req, res) => {
      const method = (req.method || 'GET').toUpperCase();
      if (method === 'GET') {
        const cfg = kernel.readConfig();
        sendJson(res, 200, {
          ok: true,
          steamRoot: typeof cfg.steamRoot === 'string' ? cfg.steamRoot : '',
          customDirs: Array.isArray(cfg.customDirs) ? cfg.customDirs : [],
        });
        return;
      }
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
        return;
      }
      let settled = false;
      const fail = (code, payload) => {
        if (settled) return;
        settled = true;
        sendJson(res, code, payload);
        kernel.lingerClose(req, res);
      };
      kernel.armBodyIdleTimeout(req, () => fail(408, { ok: false, error: 'request timeout' }));
      const reader = bodyReader(req, {
        maxBytes: CONTROL_JSON_MAX_BYTES,
        shouldStop: () => settled,
        onOverflow: () => fail(413, { ok: false, error: 'payload too large' }),
      });
      req.on('data', reader.onData);
      req.on('end', () => {
        if (settled) return;
        let parsed;
        try {
          parsed = JSON.parse(reader.text() || '{}');
        } catch {
          fail(400, { ok: false, error: 'invalid JSON body' });
          return;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          fail(400, { ok: false, error: 'body must be a JSON object' });
          return;
        }
        const validateDir = (raw) => {
          const norm = kernel.normalizeUserDir(raw);
          if (!norm) return { ok: false, error: `无效的绝对路径：${String(raw || '')}` };
          try {
            if (!statSync(norm).isDirectory()) return { ok: false, error: `路径不是目录：${norm}` };
          } catch {
            return { ok: false, error: `目录不存在或无权读取：${norm}` };
          }
          return { ok: true, dir: norm };
        };

        let nextSteamRoot;
        if ('steamRoot' in parsed) {
          const raw = typeof parsed.steamRoot === 'string' ? parsed.steamRoot.trim() : '';
          if (!raw) {
            nextSteamRoot = '';
          } else {
            const checked = validateDir(raw);
            if (!checked.ok) { fail(400, { ok: false, error: checked.error }); return; }
            nextSteamRoot = checked.dir;
          }
        }

        let nextCustomDirs;
        if ('customDirs' in parsed) {
          if (!Array.isArray(parsed.customDirs)) {
            fail(400, { ok: false, error: 'customDirs 必须是路径数组' });
            return;
          }
          nextCustomDirs = [];
          for (const raw of parsed.customDirs) {
            const s = typeof raw === 'string' ? raw.trim() : '';
            if (!s) continue;
            const checked = validateDir(s);
            if (!checked.ok) { fail(400, { ok: false, error: checked.error }); return; }
            if (!nextCustomDirs.includes(checked.dir)) nextCustomDirs.push(checked.dir);
          }
        }

        kernel.enqueueConfigWrite(() => {
          const cfg = kernel.readConfig();
          if (nextSteamRoot !== undefined) {
            if (nextSteamRoot) cfg.steamRoot = nextSteamRoot;
            else delete cfg.steamRoot;
          }
          if (nextCustomDirs !== undefined) {
            if (nextCustomDirs.length) cfg.customDirs = nextCustomDirs;
            else delete cfg.customDirs;
          }
          kernel.writeConfig(cfg);
          return {
            steamRoot: typeof cfg.steamRoot === 'string' ? cfg.steamRoot : '',
            customDirs: Array.isArray(cfg.customDirs) ? cfg.customDirs : [],
          };
        }).then((saved) => {
          broadcastEvent('inventory', { reason: 'custom-roots' });
          sendJson(res, 200, { ok: true, ...saved });
        }, (err) => {
          sendJson(res, 500, { ok: false, error: String(err && err.message ? err.message : err) });
        });
      });
      req.on('error', () => fail(400, { ok: false, error: 'request error' }));
    },
  }));

  return { base: BASE, kernel, session, dispose, broadcastEvent, getHostOverlayCount };
}
