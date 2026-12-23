/**
 * routes/we-link.js — Wallpaper Engine live linkage + SSE real-time broadcast.
 *
 * Routes:
 *   - GET  ${BASE}/we-active   → current WE Monitor0/Monitor1 active wallpapers mapped to inventory
 *   - POST ${BASE}/we-sync     → sync active WE monitor wallpaper into Antigravity settings.id
 *   - GET  ${BASE}/events      → Server-Sent Events (SSE) stream pushing settings/inventory/we-active updates
 */
import { bodyReader, CONTROL_JSON_MAX_BYTES } from '../http-body.js';
import { sendJson } from '../json-response.js';
import { readWeActiveWallpapers } from '../we-active.js';

export function registerWeLinkRoutes(webServer, c) {
  const {
    disposers,
    base: BASE,
    buildInventory,
    readSettings,
    mergeSettings,
    armBodyIdleTimeout,
    lingerClose,
  } = c;

  const eventClients = new Set();     // Set<{ res, role }>
  const hostOverlayClients = new Set(); // Set<res>
  let manualPaused = false;

  const broadcastEvent = (eventName, payload) => {
    if (!eventClients.size) return;
    const data = `event: ${eventName}\ndata: ${JSON.stringify(payload ?? {})}\n\n`;
    for (const client of [...eventClients]) {
      try {
        if (client.res.writableEnded || client.res.destroyed) {
          eventClients.delete(client);
          hostOverlayClients.delete(client.res);
          continue;
        }
        client.res.write(data);
      } catch {
        eventClients.delete(client);
        hostOverlayClients.delete(client.res);
      }
    }
  };

  // Heartbeat keeps SSE connections healthy across proxies/idle windows
  const heartbeat = setInterval(() => {
    for (const client of [...eventClients]) {
      try {
        if (client.res.writableEnded || client.res.destroyed) {
          eventClients.delete(client);
          hostOverlayClients.delete(client.res);
        } else {
          client.res.write(': ping\n\n');
        }
      } catch {
        eventClients.delete(client);
        hostOverlayClients.delete(client.res);
      }
    }
  }, 25_000);
  heartbeat.unref?.();

  disposers.push(() => {
    clearInterval(heartbeat);
    for (const client of [...eventClients]) {
      try { client.res.end(); } catch { /* ignore */ }
    }
    eventClients.clear();
    hostOverlayClients.clear();
  });

  // 1. SSE real-time stream (main window overlay + Sidecar panel)
  disposers.push(webServer.register({
    kind: 'exact',
    path: `${BASE}/events`,
    handler: (req, res) => {
      const method = (req.method || 'GET').toUpperCase();
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
        return;
      }
      let role = 'panel';
      try {
        role = new URL(req.url || '/', 'http://x').searchParams.get('client') || 'panel';
      } catch { /* ignore */ }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(`event: hello\ndata: ${JSON.stringify({ ok: true, role, hostOverlayCount: hostOverlayClients.size, paused: manualPaused })}\n\n`);

      const entry = { res, role };
      eventClients.add(entry);
      if (role === 'host') {
        hostOverlayClients.add(res);
        broadcastEvent('host-status', { connected: true, count: hostOverlayClients.size });
      }

      const cleanup = () => {
        eventClients.delete(entry);
        if (hostOverlayClients.delete(res)) {
          broadcastEvent('host-status', { connected: hostOverlayClients.size > 0, count: hostOverlayClients.size });
        }
      };
      req.once('close', cleanup);
      res.once('close', cleanup);
    },
  }));

  // 2. Read current active Wallpaper Engine monitors
  disposers.push(webServer.register({
    kind: 'exact',
    path: `${BASE}/we-active`,
    handler: async (req, res) => {
      if ((req.method || 'GET').toUpperCase() !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
        return;
      }
      try {
        const inv = await buildInventory(false);
        const s = readSettings() || {};
        const monitor = typeof s.followWeMonitor === 'string' && s.followWeMonitor ? s.followWeMonitor : 'Monitor0';
        const info = readWeActiveWallpapers(inv.installDir, inv.wallpapers || [], monitor);
        sendJson(res, 200, {
          ...info,
          followWeActive: Boolean(s.followWeActive),
          followWeMonitor: monitor,
        });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: String(err && err.message ? err.message : err) });
      }
    },
  }));

  // 3. One-click sync active Wallpaper Engine wallpaper to Antigravity
  disposers.push(webServer.register({
    kind: 'exact',
    path: `${BASE}/we-sync`,
    handler: (req, res) => {
      if ((req.method || 'GET').toUpperCase() !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
        return;
      }
      let settled = false;
      const fail = (code, payload) => {
        if (settled) return;
        settled = true;
        sendJson(res, code, payload);
        lingerClose(req, res);
      };
      armBodyIdleTimeout(req, () => fail(408, { ok: false, error: 'request timeout' }));
      const reader = bodyReader(req, {
        maxBytes: CONTROL_JSON_MAX_BYTES,
        shouldStop: () => settled,
        onOverflow: () => fail(413, { ok: false, error: 'payload too large' }),
      });
      req.on('data', reader.onData);
      req.on('end', async () => {
        if (settled) return;
        let parsed = {};
        try {
          const raw = reader.text();
          if (raw && raw.trim()) parsed = JSON.parse(raw);
        } catch {
          fail(400, { ok: false, error: 'invalid JSON body' });
          return;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          fail(400, { ok: false, error: 'body must be a JSON object' });
          return;
        }
        try {
          let inv = await buildInventory(false);
          const cur = readSettings() || {};
          const wantMonitor = (typeof parsed.monitor === 'string' && parsed.monitor.trim())
            ? parsed.monitor.trim()
            : (cur.followWeMonitor || 'Monitor0');
          let info = readWeActiveWallpapers(inv.installDir, inv.wallpapers || [], wantMonitor);
          if (info.ok && info.active && !info.active.matched) {
            inv = await buildInventory(true);
            info = readWeActiveWallpapers(inv.installDir, inv.wallpapers || [], wantMonitor);
          }
          if (!info.ok || !info.active || !info.active.matched || !info.active.wallpaperId) {
            sendJson(res, 404, {
              ok: false,
              error: info.ok ? '未在壁纸库中匹配到 Wallpaper Engine 当前壁纸' : '未检测到 Wallpaper Engine 配置',
              info,
            });
            return;
          }
          const nextSettings = await mergeSettings({
            id: info.active.wallpaperId,
            followWeMonitor: info.active.monitor,
          });
          broadcastEvent('we-active', info);
          sendJson(res, 200, { ok: true, synced: info.active, settings: nextSettings, info });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err && err.message ? err.message : err) });
        }
      });
      req.on('error', () => fail(400, { ok: false, error: 'request error' }));
    },
  }));

  // 4. Transient manual pause/resume broadcast (main window overlay <-> Sidecar panel)
  disposers.push(webServer.register({
    kind: 'exact',
    path: `${BASE}/playback`,
    handler: (req, res) => {
      const method = (req.method || 'GET').toUpperCase();
      if (method === 'GET') {
        sendJson(res, 200, { ok: true, paused: manualPaused });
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
        lingerClose(req, res);
      };
      armBodyIdleTimeout(req, () => fail(408, { ok: false, error: 'request timeout' }));
      const reader = bodyReader(req, {
        maxBytes: CONTROL_JSON_MAX_BYTES,
        shouldStop: () => settled,
        onOverflow: () => fail(413, { ok: false, error: 'payload too large' }),
      });
      req.on('data', reader.onData);
      req.on('end', () => {
        if (settled) return;
        let parsed = {};
        try {
          const raw = reader.text();
          if (raw && raw.trim()) parsed = JSON.parse(raw);
        } catch {
          fail(400, { ok: false, error: 'invalid JSON body' });
          return;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          fail(400, { ok: false, error: 'body must be a JSON object' });
          return;
        }
        if (parsed && parsed.toggle === true) {
          manualPaused = !manualPaused;
        } else if (parsed && typeof parsed.paused === 'boolean') {
          manualPaused = parsed.paused;
        } else {
          fail(400, { ok: false, error: 'expected boolean paused or toggle: true' });
          return;
        }
        broadcastEvent('playback', { paused: manualPaused });
        sendJson(res, 200, { ok: true, paused: manualPaused });
      });
      req.on('error', () => fail(400, { ok: false, error: 'request error' }));
    },
  }));

  return {
    broadcastEvent,
    getHostOverlayCount: () => hostOverlayClients.size,
  };
}
