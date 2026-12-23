#!/usr/bin/env node
/**
 * Antigravity Wallpaper Engine — Official Sidecar & Standalone HTTP Server.
 *
 * Serves:
 *   - `/` & static assets from `./public/` (Aux Pane Web UI)
 *   - `/preload.js` (Antigravity `sidecar_sdk/preload.js`, or standalone stub)
 *   - `/wallpaper-engine/*` & `/api/local-assets/*` & `/diag` (via `engine/boot.js`)
 *
 * Uses native `node:http` directly rather than `SidecarApp.run()` so large
 * videos (HTTP Range / mp4-vfs), 300MB `scene.pkg` streams, and streaming
 * multipart/raw uploads work at full loopback speed with zero memory buffering.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWallpaperEngineBackend } from '../../engine/boot.js';
import { createHostLivenessGuard } from './host-liveness.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');
const PUBLIC_DIR = path.join(__dirname, 'public');
const LOGO_PATH = path.join(PLUGIN_ROOT, 'assets', 'logo.svg');

const STANDALONE_PRELOAD_JS = `(function(){
  var params = new URLSearchParams(window.location.search || '');
  var token = params.get('token') || '';
  function secureFetch(url, options) {
    var opts = Object.assign({}, options || {});
    var headers = new Headers(opts.headers || {});
    if (token) headers.set('X-Sidecar-Token', token);
    opts.headers = headers;
    return fetch(url, opts);
  }
  window.sidecar = {
    standalone: true,
    conversationId: null,
    fetch: secureFetch,
    getWorkspaceUris: function(){ return Promise.resolve([]); },
    onWorkspaceChange: function(){ return function(){}; },
    ui: {
      setTabTitle: function(title){ if (title) document.title = String(title); },
      toggleAuxPane: function(){},
    },
  };
})();\n`;

function resolvePreloadJs() {
  const home = os.homedir();
  const candidates = [
    path.join(PLUGIN_ROOT, '..', '..', 'node_modules', 'sidecar_sdk', 'preload.js'),
    path.join(home, '.gemini', 'config', 'node_modules', 'sidecar_sdk', 'preload.js'),
    path.join(home, '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return fs.readFileSync(candidate, 'utf8');
      }
    } catch { /* try next */ }
  }
  return STANDALONE_PRELOAD_JS;
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

const PUBLIC_MEDIA_PREFIXES = [
  '/wallpaper-engine/scene-files',
  '/wallpaper-engine/scene-live',
  '/wallpaper-engine/media',
  '/wallpaper-engine/preview',
  '/wallpaper-engine/video-preview',
  '/wallpaper-engine/slides',
  '/api/local-assets',
];

const SENSITIVE_READ_PREFIXES = [
  '/wallpaper-engine/cache-dir/browse',
  '/wallpaper-engine/settings',
  '/wallpaper-engine/diag-log',
  '/wallpaper-engine/custom-roots',
  '/wallpaper-engine/we-active',
  '/wallpaper-engine/presets',
  '/wallpaper-engine/we-assets-dir',
  '/wallpaper-engine/upload-dir',
];

function isPublicMediaPath(pathname) {
  return PUBLIC_MEDIA_PREFIXES.some((p) => pathname === p || pathname.startsWith(p + '/'));
}

function requiresTokenForRead(pathname, url) {
  if (SENSITIVE_READ_PREFIXES.some((p) => pathname === p || pathname.startsWith(p + '/'))) {
    return true;
  }
  if (pathname === '/wallpaper-engine/events' && url.searchParams.get('client') === 'host') {
    return true;
  }
  return false;
}

function isAllowedCorsOrigin(originHeader, pathname, method) {
  if (!originHeader) return false;
  const o = String(originHeader).trim();
  if (o === 'null') {
    return (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') && isPublicMediaPath(pathname);
  }
  if (/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(o)) return true;
  if (/^(?:plugin|vscode-webview|antigravity|app|file):\/\//i.test(o)) return true;
  return false;
}

function writeRuntimeState(dataDir, payload) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const file = path.join(dataDir, 'runtime.json');
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    return file;
  } catch {
    return null;
  }
}

function removeRuntimeStateIfOwned(file, pid) {
  if (!file) return;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && raw.pid === pid) fs.unlinkSync(file);
  } catch { /* ignore */ }
}

function isLoopbackHostHeader(hostHeader) {
  if (!hostHeader) return true;
  const h = String(hostHeader).trim().toLowerCase();
  if (/^127\.0\.0\.1(?::\d+)?$/.test(h)) return true;
  if (/^localhost(?::\d+)?$/.test(h)) return true;
  if (/^\[::1\](?::\d+)?$/.test(h)) return true;
  return false;
}

function hasRawTraversalSegment(rawUrl) {
  const pathPart = String(rawUrl || '').split(/[?#]/, 1)[0];
  const segments = pathPart.split(/[/\\]|%2f|%5c/i);
  for (const seg of segments) {
    let decoded;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      continue;
    }
    if (decoded === '..') return true;
  }
  return false;
}

/**
 * Lightweight route registry compatible with `engine/boot.js`:
 * supports `{ kind: 'exact' | 'prefix', path, handler }` and returns disposers.
 */
export function createLocalWebServer() {
  const exactRoutes = new Map(); // path -> handler
  const prefixRoutes = [];       // [{ path, handler }]

  return {
    register(route) {
      if (!route || typeof route.path !== 'string' || typeof route.handler !== 'function') {
        throw new Error('Invalid route registration');
      }
      const kind = route.kind === 'prefix' ? 'prefix' : 'exact';
      if (kind === 'exact') {
        exactRoutes.set(route.path, route.handler);
        return () => {
          if (exactRoutes.get(route.path) === route.handler) {
            exactRoutes.delete(route.path);
          }
        };
      }
      const entry = { path: route.path, handler: route.handler };
      prefixRoutes.push(entry);
      return () => {
        const idx = prefixRoutes.indexOf(entry);
        if (idx >= 0) prefixRoutes.splice(idx, 1);
      };
    },
    match(pathname) {
      if (exactRoutes.has(pathname)) return exactRoutes.get(pathname);
      for (const entry of prefixRoutes) {
        if (pathname === entry.path || pathname.startsWith(entry.path + '/')) {
          return entry.handler;
        }
      }
      return null;
    },
  };
}

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

export function createWallpaperSidecarServer({
  uiToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN
    || process.env.AGY_WE_UI_TOKEN
    || crypto.randomBytes(32).toString('hex'),
  logger = null,
} = {}) {
  const preloadJs = resolvePreloadJs();
  const webServer = createLocalWebServer();
  const backend = createWallpaperEngineBackend({ webServer, logger });
  let runtimeFilePath = null;

  const validateToken = (req, url) => {
    if (!uiToken) return true;
    const provided = req.headers['x-sidecar-token'] || url.searchParams.get('token') || '';
    return timingSafeEqualStr(provided, uiToken);
  };

  const serveStaticFile = (absPath, req, res, { noStore = false, isHead = false } = {}) => {
    let st;
    try {
      st = fs.statSync(absPath);
      if (!st.isFile()) throw new Error('not-file');
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(isHead ? undefined : 'Not Found');
      return;
    }
    const etag = `W/"${st.size}-${Math.trunc(st.mtimeMs)}"`;
    const cacheControl = noStore ? 'no-store' : 'no-cache';
    if (!noStore && req && req.headers['if-none-match'] === etag) {
      res.writeHead(304, {
        'Cache-Control': cacheControl,
        ETag: etag,
        'X-Content-Type-Options': 'nosniff',
      });
      res.end();
      return;
    }
    let data;
    try {
      data = fs.readFileSync(absPath);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(isHead ? undefined : 'Not Found');
      return;
    }
    const ext = path.extname(absPath).toLowerCase();
    const contentType = STATIC_MIME[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': data.length,
      'Cache-Control': cacheControl,
      ETag: etag,
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(isHead ? undefined : data);
  };

  const server = http.createServer((req, res) => {
    if (!isLoopbackHostHeader(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'forbidden-host' }));
      return;
    }

    if (hasRawTraversalSegment(req.url)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'forbidden-path' }));
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'bad-request-url' }));
      return;
    }

    const method = (req.method || 'GET').toUpperCase();
    const pathname = url.pathname;

    // Loopback CORS for Antigravity main-window overlay (Route B) & sandboxed web wallpapers
    const reqOrigin = req.headers.origin;
    if (isAllowedCorsOrigin(reqOrigin, pathname, method)) {
      const isOpaque = String(reqOrigin).trim() === 'null';
      res.setHeader('Access-Control-Allow-Origin', isOpaque ? '*' : reqOrigin);
      res.setHeader('Vary', 'Origin');
      res.setHeader(
        'Access-Control-Allow-Methods',
        isOpaque ? 'GET, HEAD, OPTIONS' : 'GET, HEAD, POST, PUT, DELETE, OPTIONS',
      );
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Sidecar-Token, Range');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges, X-WE-GPU, X-WE-GPU-W, X-WE-GPU-H, X-WE-GPU-AR');
    }
    if (method === 'OPTIONS') {
      res.writeHead(204, { 'Cache-Control': 'no-store', 'Access-Control-Max-Age': '600' });
      res.end();
      return;
    }

    // 1. Preload bridge for Antigravity host theme & token injection
    if ((method === 'GET' || method === 'HEAD') && pathname === '/preload.js') {
      const buf = Buffer.from(preloadJs, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Content-Length': buf.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(method === 'HEAD' ? undefined : buf);
      return;
    }

    // 2. Enforce X-Sidecar-Token on all state-mutating requests and sensitive read routes
    const authed = validateToken(req, url);
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' && !authed) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      return;
    }
    if ((method === 'GET' || method === 'HEAD') && requiresTokenForRead(pathname, url) && !authed) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      return;
    }
    req._agyWeAuthed = authed;

    // 2b. Stub Antigravity preload.js boot metadata probe so it finishes cleanly over keep-alive
    if (method === 'POST' && pathname === '/_sidecar/get-conversation-metadata') {
      const reply = () => {
        if (res.writableEnded) return;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('{}');
      };
      if (req.readableEnded) {
        reply();
      } else {
        req.resume();
        req.once('end', reply);
        req.once('error', reply);
      }
      return;
    }

    // 3. Wallpaper Engine API / Media / WebWallGL routes
    const routeHandler = webServer.match(pathname);
    if (routeHandler) {
      Promise.resolve(routeHandler(req, res)).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, error: String(err && err.message ? err.message : err) }));
        } else if (!res.writableEnded) {
          res.end();
        }
      });
      return;
    }

    // 4. Static Sidecar Web UI files
    if (method === 'GET' || method === 'HEAD') {
      const isHead = method === 'HEAD';
      if (pathname === '/' || pathname === '/index.html') {
        serveStaticFile(path.join(PUBLIC_DIR, 'index.html'), req, res, { isHead });
        return;
      }
      if (pathname === '/logo.svg') {
        serveStaticFile(LOGO_PATH, req, res, { isHead });
        return;
      }
      const rel = pathname.replace(/^\/+/, '');
      if (rel && !rel.includes('..') && !rel.includes('\\')) {
        const candidate = path.resolve(PUBLIC_DIR, rel);
        if (candidate.startsWith(PUBLIC_DIR + path.sep) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          serveStaticFile(candidate, req, res, { isHead });
          return;
        }
      }
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: false, error: 'not-found', path: pathname }));
  });

  // Keep idle keep-alive sockets alive longer than short proxy reuse gaps to avoid EOF races
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;

  server.on('clientError', (_err, socket) => {
    try { socket.destroy(); } catch { /* ignore */ }
  });

  server.on('listening', () => {
    const addr = server.address();
    const boundPort = addr && typeof addr === 'object' ? addr.port : 0;
    if (boundPort > 0) {
      runtimeFilePath = writeRuntimeState(backend.kernel.pluginDataDir(), {
        pid: process.pid,
        port: boundPort,
        url: `http://127.0.0.1:${boundPort}`,
        token: uiToken || '',
        runtime: process.env.ANTIGRAVITY_SIDECAR_WEB_PORT ? 'antigravity-sidecar' : 'standalone',
        startedAt: new Date().toISOString(),
      });
    }
  });

  let closed = false;
  const close = () => {
    if (closed) return Promise.resolve();
    closed = true;
    removeRuntimeStateIfOwned(runtimeFilePath, process.pid);
    try { backend.dispose(); } catch { /* ignore */ }
    return new Promise((resolve) => {
      if (!server.listening) { resolve(); return; }
      server.close(() => resolve());
      try { server.closeAllConnections?.(); } catch { /* ignore */ }
    });
  };

  return { server, backend, webServer, close, uiToken, getRuntimeFile: () => runtimeFilePath };
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  const norm = (p) => {
    const resolved = path.resolve(p);
    let real = resolved;
    try { real = fs.realpathSync(resolved); } catch { /* ignore */ }
    return process.platform === 'win32' ? real.toLowerCase() : real;
  };
  return norm(process.argv[1]) === norm(fileURLToPath(import.meta.url));
}

if (isDirectRun()) {
  const envPortRaw = process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.AGY_WE_PORT || '0';
  const parsedPort = Number.parseInt(envPortRaw, 10);
  const port = Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 0;

  const hasEnvToken = Boolean(process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || process.env.AGY_WE_UI_TOKEN);
  const runtime = createWallpaperSidecarServer();
  let shuttingDown = false;
  let liveness = null;

  const shutdown = async (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    liveness?.stop();
    await runtime.close();
    process.exit(code);
  };

  process.once('SIGTERM', () => { void shutdown(0); });
  process.once('SIGINT', () => { void shutdown(0); });

  if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.AGY_WE_DISABLE_LIVENESS_GUARD !== '1') {
    liveness = createHostLivenessGuard({
      lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS,
      onHostGone: () => { void shutdown(0); },
    });
    liveness.start();
  }

  runtime.server.listen(port, '127.0.0.1', () => {
    const addr = runtime.server.address();
    const boundPort = addr && typeof addr === 'object' ? addr.port : port;
    console.log(`[antigravity-wallpaper-engine] listening on http://127.0.0.1:${boundPort}`);
    if (!hasEnvToken && runtime.uiToken) {
      console.log(`[antigravity-wallpaper-engine] standalone UI: http://127.0.0.1:${boundPort}/?token=${runtime.uiToken}`);
    }
  });
}
