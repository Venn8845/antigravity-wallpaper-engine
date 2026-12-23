/** On-demand local video preview. Missing ffmpeg leaves a placeholder card. */
export const DEPS = ['disposers', 'base', 'mediaMap', 'serveFile', 'generateVideoPreview'];
export function registerMediaDerivedRoutes(webServer, c) {
  const { disposers, base: BASE, mediaMap, serveFile, generateVideoPreview } = c;
  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${BASE}/video-preview`,
    handler: (req, res) => {
      const method = (req.method || 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        res.statusCode = 405;
        res.setHeader('Allow', 'GET, HEAD');
        res.end('method not allowed');
        return;
      }
      const pathname = new URL(req.url || '/', 'http://x').pathname;
      const token = decodeURIComponent(pathname.slice(`${BASE}/video-preview/`.length));
      const abs = mediaMap.get(token);
      if (!abs || !/\.(mp4|m4v|mov|webm|mkv|avi)$/i.test(abs)) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: 'unknown-token' }));
        return;
      }
      (async () => {
        const out = await generateVideoPreview(abs);
        // The URL only carries the path while the frame is keyed by
        // path+size+mtime: no-store stops a replaced source video from serving
        // a stale frame through the same URL.
        res.setHeader('Cache-Control', 'no-store');
        serveFile(out, req, res, method === 'HEAD');
      })().catch((err) => {
        res.statusCode = 422;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: String(err && err.message ? err.message : err) }));
      });
    },
  }));
}
