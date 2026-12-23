'use strict';
/**
 * agy-we-host.cjs — Ultra-thin Electron Main bridge for Antigravity Desktop (Route B).
 *
 * Bundled into `app.asar` as `dist/agy-we-host.js` via paired markers in `dist/utils.js`.
 * Designed for 100% coexistence with `antigravity-context-viewer`:
 *   - Never disables `contextIsolation` or `webSecurity`.
 *   - Discovers the running Sidecar backend via `~/.antigravity-wallpaper-engine/runtime.json`
 *     (or lazily spawns a managed loopback backend if Sidecar has not booted yet).
 *   - Safely extends loopback Hub CSP headers to permit `http://127.0.0.1:<wePort>` media/frames/SSE.
 *   - Hot-loads `host/liquid-glass.css` and `host/renderer-overlay.js` directly from disk
 *     on `dom-ready` / `did-finish-load`, so UI & glass updates never require repacking `app.asar`.
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

let electronApp = null;
try {
  const electron = require('electron');
  if (electron && electron.app) electronApp = electron.app;
} catch { /* non-electron test environment */ }

const DATA_DIR = (() => {
  const envDir = process.env.AGY_WE_DATA_DIR || process.env.DSH_WE_DATA_DIR;
  return envDir && envDir.trim()
    ? path.resolve(envDir.trim())
    : path.join(os.homedir(), '.antigravity-wallpaper-engine');
})();
const RUNTIME_JSON = path.join(DATA_DIR, 'runtime.json');
const HOST_CONFIG_JSON = path.join(DATA_DIR, 'host-config.json');

const boundWindows = new WeakSet();
const injectingWindows = new WeakSet();
const cspPatchedSessions = new WeakSet();
let managedChild = null;
let backendState = null; // { url, port, token, pid, managed }
let backendPromise = null;
let activeBackendOrigin = '';

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function resolvePluginRoot() {
  const candidates = [];
  try {
    if (fs.existsSync(HOST_CONFIG_JSON)) {
      const cfg = JSON.parse(fs.readFileSync(HOST_CONFIG_JSON, 'utf8'));
      if (cfg && typeof cfg.pluginRoot === 'string' && cfg.pluginRoot.trim()) {
        candidates.push(cfg.pluginRoot.trim());
      }
      if (cfg && typeof cfg.sourceRoot === 'string' && cfg.sourceRoot.trim()) {
        candidates.push(cfg.sourceRoot.trim());
      }
    }
  } catch { /* ignore */ }
  candidates.push(path.join(os.homedir(), '.gemini', 'config', 'plugins', 'antigravity-wallpaper-engine'));
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, 'host', 'renderer-overlay.js'))) return dir;
    } catch { /* next */ }
  }
  return null;
}

function probeHealth(baseUrl, timeoutMs = 1200, token = '') {
  return new Promise((resolve) => {
    try {
      const headers = token ? { 'X-Sidecar-Token': token } : {};
      const req = http.get(`${baseUrl}/wallpaper-engine/health`, { timeout: timeoutMs, headers }, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on('timeout', () => { req.destroy(); resolve(false); });
      req.on('error', () => resolve(false));
    } catch {
      resolve(false);
    }
  });
}

async function readLiveRuntimeJson() {
  try {
    if (!fs.existsSync(RUNTIME_JSON)) return null;
    const raw = JSON.parse(fs.readFileSync(RUNTIME_JSON, 'utf8'));
    if (!raw || typeof raw.url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(raw.url)) return null;
    if (raw.pid && !isPidAlive(Number(raw.pid))) return null;
    const token = typeof raw.token === 'string' ? raw.token : '';
    const ok = await probeHealth(raw.url, 1200, token);
    if (!ok) return null;
    return {
      url: raw.url,
      port: Number(raw.port) || Number(new URL(raw.url).port),
      token,
      pid: Number(raw.pid) || 0,
      managed: false,
    };
  } catch {
    return null;
  }
}

function resolveNodeExecutable(pluginRoot = '') {
  const binName = process.platform === 'win32' ? 'node.exe' : 'node';
  try {
    if (pluginRoot) {
      const bundled = path.join(pluginRoot, 'runtime', binName);
      if (fs.existsSync(bundled)) return { exe: bundled, runAsNode: false };
    }
  } catch { /* ignore */ }
  try {
    if (fs.existsSync(HOST_CONFIG_JSON)) {
      const cfg = JSON.parse(fs.readFileSync(HOST_CONFIG_JSON, 'utf8'));
      if (cfg && typeof cfg.nodePath === 'string' && fs.existsSync(cfg.nodePath)) {
        const isNativeNode = /^node(?:\.exe)?$/i.test(path.basename(cfg.nodePath));
        return { exe: cfg.nodePath, runAsNode: !isNativeNode };
      }
    }
  } catch { /* ignore */ }
  if (process.versions && process.versions.electron && process.execPath && fs.existsSync(process.execPath)) {
    return { exe: process.execPath, runAsNode: true };
  }
  return { exe: binName, runAsNode: false };
}

async function spawnManagedBackend(pluginRoot) {
  const serverEntry = path.join(pluginRoot, 'sidecars', 'wallpaper', 'server.mjs');
  if (!fs.existsSync(serverEntry)) return null;
  const nodeSpec = resolveNodeExecutable(pluginRoot);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const timer = setTimeout(() => finish(null), 6000);
    let child;
    const token = crypto.randomBytes(32).toString('hex');
    try {
      child = spawn(nodeSpec.exe, [serverEntry], {
        cwd: path.dirname(serverEntry),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: {
          ...process.env,
          ...(nodeSpec.runAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
          AGY_WE_PORT: '0',
          AGY_WE_UI_TOKEN: token,
          AGY_WE_DATA_DIR: DATA_DIR,
          AGY_WE_DISABLE_LIVENESS_GUARD: '1',
        },
      });
    } catch {
      clearTimeout(timer);
      finish(null);
      return;
    }
    managedChild = child;
    let buf = '';
    const onStdout = (chunk) => {
      buf += chunk.toString('utf8');
      if (buf.length > 8192) buf = buf.slice(-4096);
      const m = /(http:\/\/127\.0\.0\.1:(\d+))/.exec(buf);
      if (m) {
        clearTimeout(timer);
        buf = '';
        child.stdout.off('data', onStdout);
        child.stdout.resume();
        finish({
          url: m[1],
          port: Number(m[2]),
          token,
          pid: child.pid || 0,
          managed: true,
        });
      }
    };
    child.stdout.on('data', onStdout);
    child.once('exit', () => {
      if (managedChild === child) managedChild = null;
      clearTimeout(timer);
      finish(null);
    });
    child.once('error', () => {
      if (managedChild === child) managedChild = null;
      clearTimeout(timer);
      finish(null);
    });
  });
}

async function ensureBackend(pluginRoot) {
  // 1. Prefer live runtime.json (Antigravity Sidecar if already running)
  const live = await readLiveRuntimeJson();
  if (live) {
    // If Sidecar booted later while our temporary fallback child was alive, hand over cleanly
    if (managedChild && live.pid && live.pid !== managedChild.pid) {
      try { managedChild.kill(); } catch { /* ignore */ }
      managedChild = null;
    }
    backendState = live;
    activeBackendOrigin = live.url;
    return live;
  }

  // 2. If we already have a healthy managed state, keep it
  if (backendState && await probeHealth(backendState.url, 800, backendState.token || '')) {
    activeBackendOrigin = backendState.url;
    return backendState;
  }

  // 3. Serialize startup so multiple windows share one backend
  if (backendPromise) return backendPromise;
  backendPromise = (async () => {
    // Brief grace window so Antigravity's native Sidecar gets first chance to bind
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setTimeout(r, 350));
      const found = await readLiveRuntimeJson();
      if (found) {
        backendState = found;
        activeBackendOrigin = found.url;
        return found;
      }
    }
    const spawned = await spawnManagedBackend(pluginRoot);
    if (spawned) {
      backendState = spawned;
      activeBackendOrigin = spawned.url;
    }
    return spawned;
  })().finally(() => {
    backendPromise = null;
  });
  return backendPromise;
}

function extendCspHeader(rawCsp, origin) {
  if (!rawCsp) return rawCsp;
  const loopbackWildcard = 'http://127.0.0.1:*';
  const allowTokens = [loopbackWildcard];
  if (origin && !allowTokens.includes(origin)) allowTokens.push(origin);

  // Never synthesize brand-new frame-src/img-src/media-src/connect-src directives when omitted:
  // doing so narrows default-src and strips host schemes such as `plugin:` (breaking Sidecars)
  // or `agy-favicon:`. Extending `default-src` + any already-present target directives preserves
  // 100% of host schemes while allowing local wallpaper media/frames/SSE even on cold boot.
  const targets = new Set(['default-src', 'img-src', 'media-src', 'frame-src', 'child-src', 'connect-src', 'style-src']);
  const directives = String(rawCsp).split(';').map((s) => s.trim()).filter(Boolean);
  const updated = directives.map((dir) => {
    const spaceIdx = dir.search(/\s/);
    const name = (spaceIdx < 0 ? dir : dir.slice(0, spaceIdx)).toLowerCase();
    if (!targets.has(name)) return dir;
    let out = dir;
    for (const tok of allowTokens) {
      if (!out.includes(tok)) out += ` ${tok}`;
    }
    if ((name === 'default-src' || name === 'img-src' || name === 'media-src') && !out.includes('blob:')) {
      out += ' blob:';
    }
    if (name === 'style-src' && !out.includes("'unsafe-inline'")) {
      out += " 'unsafe-inline'";
    }
    return out;
  });
  return updated.join('; ');
}

function patchSessionCspOnce(wc) {
  try {
    const sess = wc && wc.session;
    if (!sess || !sess.webRequest || cspPatchedSessions.has(sess)) return;
    cspPatchedSessions.add(sess);
    sess.webRequest.onHeadersReceived(
      { urls: ['http://127.0.0.1:*/*', 'http://localhost:*/*', 'https://127.0.0.1:*/*', 'https://localhost:*/*'] },
      (details, callback) => {
        try {
          if (details.resourceType && details.resourceType !== 'mainFrame') {
            callback({ cancel: false });
            return;
          }
          const headers = details.responseHeaders;
          if (!headers || typeof headers !== 'object') {
            callback({ cancel: false });
            return;
          }
          let changed = false;
          const nextHeaders = { ...headers };
          for (const key of Object.keys(nextHeaders)) {
            if (key.toLowerCase() === 'content-security-policy') {
              const vals = Array.isArray(nextHeaders[key]) ? nextHeaders[key] : [nextHeaders[key]];
              nextHeaders[key] = vals.map((v) => extendCspHeader(v, activeBackendOrigin));
              changed = true;
            }
          }
          callback(changed ? { responseHeaders: nextHeaders } : { cancel: false });
        } catch {
          callback({ cancel: false });
        }
      },
    );
  } catch { /* ignore */ }
}

function resolveHubWebContents(win) {
  if (!win || win.isDestroyed?.()) return null;
  try {
    const utils = require('./utils');
    if (typeof utils.getHubWebContents === 'function') {
      const wc = utils.getHubWebContents(win);
      if (wc && !wc.isDestroyed?.()) return wc;
    }
  } catch { /* ignore */ }
  if (win.webContents && !win.webContents.isDestroyed?.()) return win.webContents;
  return null;
}

async function injectWallpaperOverlay(win) {
  if (!win || win.isDestroyed?.()) return false;
  if (injectingWindows.has(win)) return false;
  injectingWindows.add(win);
  try {
    const wc = resolveHubWebContents(win);
    if (!wc || wc.isDestroyed?.()) return false;
    const currentUrl = typeof wc.getURL === 'function' ? wc.getURL() : '';
    if (!/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\//i.test(currentUrl)) {
      return false;
    }

    const pluginRoot = resolvePluginRoot();
    if (!pluginRoot) return false;
    const backend = await ensureBackend(pluginRoot);
    if (!backend || !backend.url) return false;

    patchSessionCspOnce(wc);

    let cssText = '';
    let overlayJs = '';
    try {
      cssText = fs.readFileSync(path.join(pluginRoot, 'host', 'liquid-glass.css'), 'utf8');
      overlayJs = fs.readFileSync(path.join(pluginRoot, 'host', 'renderer-overlay.js'), 'utf8');
    } catch {
      return false;
    }

    const bootstrap = {
      baseUrl: backend.url,
      token: backend.token || '',
      cssText,
      pluginRoot,
    };
    const payloadScript = `(() => {
    try {
      window.__AGY_WE_BOOTSTRAP__ = ${JSON.stringify(bootstrap)};
      ${overlayJs}
    } catch (e) {
      if (typeof console !== 'undefined' && console.warn) {
        console.warn('[AGY-WE] Overlay bootstrap error:', e);
      }
    }
  })();`;

    try {
      await wc.executeJavaScript(payloadScript, true);
      return true;
    } catch {
      return false;
    }
  } finally {
    injectingWindows.delete(win);
  }
}

function installWallpaperEngine(win) {
  if (!win || win.isDestroyed?.()) return;
  if (boundWindows.has(win)) return;
  boundWindows.add(win);

  let lastInjectAt = 0;
  const runInject = (force = false) => {
    if (!force && Date.now() - lastInjectAt < 1500) return;
    void injectWallpaperOverlay(win).then((ok) => {
      if (ok) lastInjectAt = Date.now();
    });
  };
  const bindWebContents = () => {
    const wc = resolveHubWebContents(win);
    if (!wc) return false;
    patchSessionCspOnce(wc);
    wc.on('dom-ready', () => runInject(true));
    wc.on('did-finish-load', () => runInject(false));
    return true;
  };

  if (!bindWebContents()) {
    setTimeout(() => { bindWebContents(); runInject(false); }, 400);
  }
  win.on?.('ready-to-show', () => runInject(false));
  win.on?.('focus', () => {
    // Re-sync if Sidecar came up on a new port
    void readLiveRuntimeJson().then((live) => {
      if (live && live.url !== activeBackendOrigin) {
        activeBackendOrigin = live.url;
        runInject(true);
      }
    });
  });
}

if (electronApp && typeof electronApp.once === 'function') {
  electronApp.once('before-quit', () => {
    if (managedChild) {
      try { managedChild.kill(); } catch { /* ignore */ }
      managedChild = null;
    }
  });
}

module.exports = {
  installWallpaperEngine,
  injectWallpaperOverlay,
  extendCspHeader,
  resolvePluginRoot,
  resolveNodeExecutable,
};
