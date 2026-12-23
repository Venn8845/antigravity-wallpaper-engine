import { statSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
// 提取本体 `extractSceneVideoFromDir` / `extractSceneVideoFromPkgFile` 来自主包
// `lib/scene-manifest.js`（**纯符号库**，不是 `apply` 的状态；该叶子因主包内核
// `lib/media/scene-probe.js` 的 import 面留主包）⇒ 经调用点显式给的 `schema` 面拿
//（主包纯符号视图），本文件不再 import 主包；路由模块对新 import 的依赖越少越难与门面漂开
//（见 verify-module-layout ⑤）。


export const DEPS = ['disposers', 'base', 'mediaMap', 'serveFile', 'ensureFrameCacheDir', 'sceneVideoProbeKey', 'sceneVideoProbeSet', 'atomicWriteFileP', 'ensureSceneAudio', 'SCENE_VIDEO_INFLIGHT', 'extractSceneVideoFromDir', 'extractSceneVideoFromPkgFile', 'cacheKeyFor'];

export function registerSceneMediaRoutes(webServer, c) {
  const {
    disposers, base: BASE, mediaMap, serveFile,
    ensureFrameCacheDir, sceneVideoProbeKey, sceneVideoProbeSet,
    atomicWriteFileP, ensureSceneAudio, SCENE_VIDEO_INFLIGHT,
    extractSceneVideoFromDir, extractSceneVideoFromPkgFile, cacheKeyFor,
  } = c;

  // 3e. Scene MP4 video: extract the scene's embedded animation and serve it as
  //     a hardware-decodable <video> source. Cached like scene-frame. Scenes
  //     without an embedded video answer 404. This is the second source in the
  //     out-figure chain — live WebWallGL rendering comes first (a scene's own
  //     MP4 is a cheap hardware-decoded layer, not a replacement for it).
  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${BASE}/scene-video`,
    handler: (req, res) => {
      // GET 流式返回（支持 Range，<video> 拖动/循环用）；HEAD 只返回头。
      const method = (req.method || 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        res.statusCode = 405;
        res.setHeader('Allow', 'GET, HEAD');
        res.end('method not allowed');
        return;
      }
      const pathname = new URL(req.url || '/', 'http://x').pathname;
      const token = decodeURIComponent(pathname.slice(`${BASE}/scene-video/`.length));
      const abs = mediaMap.get(token);
      if (!abs) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: 'unknown-token' }));
        return;
      }
      (async () => {
        let mtime = 0;
        try { mtime = statSync(abs).mtimeMs; } catch {  }
        const key = cacheKeyFor('sv1', abs, mtime);
        const mp4Path = join(ensureFrameCacheDir(), key + '.mp4');
        // 机会式缓存：真实请求的结果回填探测缓存（与 inventory 同键：路径+mtime），
        // 让一次真实请求（含客户端拿到的 404）也「教会」缓存。状态码/响应体不变。
        const probeKey = sceneVideoProbeKey(abs, mtime);
        const cachedMp4 = existsSync(mp4Path);
        // 已有抽好的 mp4 = 该 abs+mtime 曾成功提取过 → 正向回填，不必重提取。
        if (cachedMp4) sceneVideoProbeSet(probeKey, true);
        if (!cachedMp4) {
          // in-flight 去重：同一 key 的并发请求共享一次提取 + 一次缓存写入
          // （按槽位键登记在途任务，落地后只摘自己那一条）。
          let inflight = SCENE_VIDEO_INFLIGHT.get(key);
          if (!inflight) {
            inflight = (async () => {
              try {
                // 异步读盘：scene.pkg 可达几百 MB，readFileSync 会阻塞事件循环。
                // pkg 走文件版提取（只读索引 + 前缀 + 命中条目，不再整包读）。
                const bytes = abs.toLowerCase().endsWith('.json')
                  ? extractSceneVideoFromDir(dirname(abs))
                  : await extractSceneVideoFromPkgFile(abs);
                // 确实没有内嵌 MP4（返回空）→ 记否：后续 inventory 不再为该 pkg
                // 给 URL，后台也不再重复探测。
                if (!bytes || bytes.length === 0) { sceneVideoProbeSet(probeKey, false); return null; }
                // 异步原子发布（.tmp+rename）：写入中途崩溃不留半截缓存文件。
                await atomicWriteFileP(mp4Path, bytes);
                sceneVideoProbeSet(probeKey, true); // 产物已发布 → 正向回填
                return mp4Path;
              } catch (e) {
                // 提取失败记否（客户端 404 从此教会缓存）。
                sceneVideoProbeSet(probeKey, false);
                throw e;
              }
            })();
            SCENE_VIDEO_INFLIGHT.set(key, inflight);
            // 无论成败都摘除（失败允许后续请求重试）。
            inflight.then(
              () => SCENE_VIDEO_INFLIGHT.delete(key),
              () => SCENE_VIDEO_INFLIGHT.delete(key),
            );
          }
          const produced = await inflight;
          if (!produced) {
            res.statusCode = 404;
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.end(JSON.stringify({ error: 'no-scene-video' }));
            return;
          }
        }
        // serveFile：Range 三分支 + HEAD + 流式（与 /media 同一条路径）。
        serveFile(mp4Path, req, res, method === 'HEAD');
      })().catch((err) => {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: String(err && err.message ? err.message : err) }));
      });
    },
  }));

  // 场景包内独立音频：GET/HEAD 流式返回（Range 与 /media 同路径）；无音频 404。
  // 客户端选中场景壁纸时 HEAD 探测此路由，决定卡片音乐按钮与 <audio> 播放。
  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${BASE}/scene-audio`,
    handler: (req, res) => {
      const method = (req.method || 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        res.statusCode = 405; res.end('method not allowed'); return;
      }
      const pathname = new URL(req.url || '/', 'http://x').pathname;
      const token = decodeURIComponent(pathname.slice(`${BASE}/scene-audio/`.length));
      const abs = mediaMap.get(token);
      if (!abs) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: 'unknown-token' }));
        return;
      }
      (async () => {
        const file = await ensureSceneAudio(abs);
        if (!file) {
          res.statusCode = 404;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ error: 'no-scene-audio' }));
          return;
        }
        serveFile(file, req, res, method === 'HEAD');
      })().catch(() => {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: 'scene-audio failed' }));
      });
    },
  }));
}
