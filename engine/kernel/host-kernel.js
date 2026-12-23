import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { access, stat } from 'node:fs/promises';

// 配置 / 数据目录内核（本目录）。
import { createConfigKit } from './config.js';
import { createDataDir, configPath, pluginDataDir } from './data-dir.js';
// Steam/WE discovery and wallpaper scanning.
import { createSteamDiscoveryKit } from '../steam-discovery.js';
import { createWallpaperScanKit } from '../wallpaper-scan.js';
// Upload storage and cache migration.
import { createUploadStoreKit } from '../upload-store.js';
// 上传目录的运行期状态与迁移（上游把它们留在门面私有位置）—— 见 lib/upload-dir.js 文件头。
import { createUploadDirKit, createUploadDirResolution } from '../upload-dir.js';
// 用户目录归一 + 跨卷安全移动 + 容器后缀：上游把它们留在门面**私有**位置，本分支抽成叶子模块共用
// （从门面 import 会成 `内核 → 门面` 的环，见 lib/fs-paths.js 文件头）。
import { extOf, normalizeUserDir, moveFileP, ensureDirOnce, clearEnsuredDirs } from '../fs-paths.js';
import { createCacheDirKit } from '../cache-dir.js';
// 随包 WE 资源族 / mediaDirs / shim-seed / diag-trace / http-lifecycle。
import { createWeAssetsKit } from '../we-assets.js';
import { createMediaDirsKit } from '../media/media-dirs.js';
import { createShimSeedKit } from '../shim-seed.js';
import { createDiagTraceKit } from '../diag-trace.js';
import { createHttpLifecycleKit } from '../http-lifecycle.js';
// Local scene probes and optional image/video previews.
import { createSceneProbeKit, createFrameCacheDir } from '../media/scene-probe.js';
import { createVideoPreviewKit } from '../media/video-preview.js';
import { createImagePreviewKit } from '../media/image-preview.js';
import { createLocalFfmpegKit } from '../media/local-ffmpeg.js';

const WE_APPID = '431960';

function webwallglPkgDir() {
  try {
    return dirname(createRequire(import.meta.url).resolve('webwallgl'));
  } catch {
    return null;
  }
}

function schemeToCss(v) {
  if (typeof v !== 'string') return null;
  const parts = v.trim().split(/\s+/).map(Number);
  if (parts.length < 3 || parts.slice(0, 3).some((x) => !Number.isFinite(x))) return null;
  const c = parts.slice(0, 3).map((x) => Math.max(0, Math.min(255, Math.round(x * 255))));
  return `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
}

// ── 内核租约（D5）─────────────────────────────────────────────────────────────

const KERNEL_LEASES = new WeakMap(); // kernel → 未释放的会话数

export function acquireKernelLease(kernel) {
  KERNEL_LEASES.set(kernel, (KERNEL_LEASES.get(kernel) || 0) + 1);
}

export function releaseKernelLease(kernel) {
  const n = KERNEL_LEASES.get(kernel) || 0;
  if (n <= 0) return false;
  if (n > 1) { KERNEL_LEASES.set(kernel, n - 1); return false; }
  KERNEL_LEASES.delete(kernel);
  kernel.ffmpegKit.dispose();
  clearEnsuredDirs();
  return true;
}

export function createHostKernel() {
  // ── 数据目录 / config 内核（`lib/kernel/data-dir.js` + `lib/kernel/config.js`）──
  const configKit = createConfigKit();
  const {
    readConfig, atomicWriteFileSync, atomicWriteFileP,
    writeConfig, enqueueConfigWrite, readSettings, writeSettings, mergeSettings,
    glassPresetsDir,
  } = configKit;
  const { cacheBaseDir } = createDataDir({ normalizeUserDir, readConfig });

  const getCustomSteamRoots = () => {
    const cfg = readConfig();
    return typeof cfg.steamRoot === 'string' && cfg.steamRoot.trim() ? [cfg.steamRoot.trim()] : [];
  };
  const getCustomScanRoots = () => {
    const cfg = readConfig();
    const out = [];
    if (Array.isArray(cfg.customDirs)) {
      for (const d of cfg.customDirs) {
        if (typeof d === 'string' && d.trim()) out.push(d.trim());
      }
    }
    return out;
  };

  // ── Steam / WE 发现与扫描（`lib/steam-discovery.js` + `lib/wallpaper-scan.js`）──
  const pathExistsP = async (p) => { try { await access(p); return true; } catch { return false; } };
  const isFileP = async (p) => { try { return (await stat(p)).isFile(); } catch { return false; } };
  const isDirectoryP = async (p) => { try { return (await stat(p)).isDirectory(); } catch { return false; } };

  const mtimeOrNullP = async (p) => { try { return (await stat(p)).mtimeMs; } catch { return null; } };
  const { locateWallpaperEngineP, owningLibrariesP } = createSteamDiscoveryKit({ WE_APPID, pathExistsP, getCustomSteamRoots });
  const {
    readProjectP, resolveSceneMainFileP, scanSignatureP, wallpaperMachineRootsP,
    enumerateWallpapersAsync, pathKey,
    listImages,
    SCAN_CHUNK,
  } = createWallpaperScanKit({ WE_APPID, pathExistsP, isFileP, isDirectoryP, extOf, schemeToCss, getCustomScanRoots });

  // ── Scene 独立音频（BGM/音效，WE 音频组件引用）`lib/media/scene-probe.js` ──────
  const ensureFrameCacheDir = createFrameCacheDir(cacheBaseDir);
  const sceneProbeKit = createSceneProbeKit({ ensureFrameCacheDir, atomicWriteFileP });
  const {
    ensureSceneAudio, sceneVideoProbeKey, sceneVideoProbeGet, sceneVideoProbeSet, scheduleSceneVideoProbe,
  } = sceneProbeKit;

  const ffmpegKit = createLocalFfmpegKit({ pluginDataDir });

  // ── 上传目录的运行期状态与迁移 `lib/upload-dir.js` ──────────────────────────────
  // 上游把这三样（`UPLOAD_DIR` 状态 / `resolveUploadFile` / `setUploadDir`）留在**门面内**，
  // 本分支收进叶子模块 `lib/upload-dir.js`：解析链由它的
  // `createUploadDirResolution()` 给出（默认值的唯一真源在那里），这里只 import + 注入。
  // 本分支门面是薄适配层 ⇒ 收进叶子模块，由这里在**模块加载期**建一次
  // （env 解析时点被 test/verify-adapter.mjs 钉住）。
  // ⚠️ 必须**先于**上传库 kit 建：上游 `createUploadStoreKit` 把 `getUploadDir` 当**注入项**
  // （它的 `ensureUploadDir()` / `uploadMetaPath()` 内部调用该访问器）—— 少传这一项会在
  // 第一次取上传元数据时抛 `getUploadDir is not a function`（本轮实测的装配期错误）。
  const { defaultUploadDir, resolveUploadDir } = createUploadDirResolution({ pluginDataDir, readConfig });
  const uploadDirKit = createUploadDirKit({
    defaultUploadDir, resolveUploadDir,
    ensureDir: ensureDirOnce, pathExistsP, moveFileP, enqueueConfigWrite,
    readConfig, writeConfig,
    readProjectP, resolveSceneMainFileP, SCAN_CHUNK,
    previewCandidates: () => uploadStoreKit.PREVIEW_CANDIDATES || [],
  });

  // ── 上传库（上传 meta 与上传文件枚举）`lib/upload-store.js` ─────────────────────
  // 实例必须在**模块加载期**建：`UPLOAD_DIR` 的 env 解析发生在模块加载时。
  const uploadStoreKit = createUploadStoreKit({
    getUploadDir: uploadDirKit.getUploadDir,
    ensureDirOnce, enqueueConfigWrite, atomicWriteFileSync,
  });
  const {
    ensureUploadDir, readUploadMeta, metaEntry, setUploadMeta,
    removeUploadMeta,
  } = uploadStoreKit;
  const {
    resolveUploadFile, setUploadDir, getUploadDir, UPLOAD_MAX_BYTES, enumerateUploadsP,
  } = uploadDirKit;

  // ── weAssets 套件（随包内建目录）`lib/we-assets.js` ────────────────────────────
  // pluginRoot = bundle 的 `lib/`（门面原式 `dirname(fileURLToPath(import.meta.url))`）。
  const weAssetsKit = createWeAssetsKit({
    pluginRoot: join(dirname(fileURLToPath(import.meta.url)), '..'),
    readConfig, writeConfig, enqueueConfigWrite,
  });
  const {
    // ⚠️ `WEBWALLGL_PKG_DIR` **不在这里解构**：它是本文件模块级常量（we-assets kit 不提供它 ——
    // 它是 npm 依赖 webwallgl 的包目录）。在这里解构会把它影子化成 `undefined`（同类陷阱第二次踩）。
    WEBWALLGL_DIR,
    WE_ASSETS_SOURCE_ID, weAssetsAvailable, getWeAssetsDir, getWeAssetsSource,
    adoptWeAssetsDir, setWeAssetsDir, listWeAssetNames,
  } = weAssetsKit;

  // ── web shim / 属性 seed `lib/shim-seed.js` ─────────────────
  // `WEBWALLGL_DIR` 由上方 we-assets 套件以值常量提供（① 先建，无初始化环）。
  const shimSeedKit = createShimSeedKit({
    webwallglPkgDir, readSettings });
  const {
    readWebShim, userPropsFor, buildSeedScript,
  } = shimSeedKit;

  // ── Custom-upload video thumbnails（按需 ffmpeg 抽帧）`lib/media/video-preview.js` ──
  const videoPreviewKit = createVideoPreviewKit({ cacheBaseDir, ensureDirOnce, ffmpegKit });
  const {
    pruneVideoPreviewCache,
    generateVideoPreview,
  } = videoPreviewKit;

  // ── Custom-upload image thumbnails（按需 ffmpeg 缩放）`lib/media/image-preview.js` ──
  // 图片壁纸不能把自己当 preview：卡片会直接下载 + 解码整张原图（43 MP × 24 张/页 卡死
  // 整个渲染进程）。本套件把缩略图生成到 `<数据目录>/thumbs/`，路由与清单只在**存在时**用。
  const imagePreviewKit = createImagePreviewKit({ pluginDataDir, ensureDirOnce, ffmpegKit });
  const {
    imageThumbDir, imageThumbPath, ensureImagePreview, pruneImagePreviewCache,
    IMAGE_PREVIEW_WIDTH,
  } = imagePreviewKit;

  const { UPLOAD_EXT } = createMediaDirsKit();

  // ── 诊断日志与请求追踪 `lib/diag-trace.js` ────────────────────────────────────
  const diagTraceKit = createDiagTraceKit({ configPath });
  const {
    appendDiagLine, traceRequests, traceMediaRequests,
  } = diagTraceKit;

  // ── 缓存根迁移 `lib/cache-dir.js`（POST /cache-dir 消费 `setCacheDir`）──────────
  const cacheDirKit = createCacheDirKit({
    cacheBaseDir, readConfig, writeConfig, enqueueConfigWrite,
    pathExistsP, ensureDirOnce, moveFileP,
  });
  const { setCacheDir } = cacheDirKit;

  // ── HTTP 生命周期：空闲超时 / linger 收口 `lib/http-lifecycle.js` ──────────────
  const httpLifecycleKit = createHttpLifecycleKit();
  const {
    armBodyIdleTimeout, lingerClose,
  } = httpLifecycleKit;

  // ══════════════════════════════════════════════════════════════════════════════
  // 返回契约：门面解构用的**平坦**对象（族别见文件头"稳定面 / 内部面"）。
  // 只把门面真正消费的字段交出去；族内其余实现细节（`SCAN_CHUNK` / `atomicTmpPath` /
  // `resolveFfmpeg` / `spawnFfmpeg` / `writeConfig` / `enqueueConfigWrite` /
  // `readProjectP` / `resolveSceneMainFileP` / `videoPreviewCacheDir`）留在内核内，
  // 属内部面 —— 门面不再看到它们。**例外是 `listImages`**：门面不消费它，媒体桥的
  // `/slides` 路由经键表 `kernel:` 源消费 —— 交出来是它的唯一来路（内部面不等于"只能门面取"）。
  // ══════════════════════════════════════════════════════════════════════════════
  return {
    // 发现族
    pathExistsP, mtimeOrNullP, locateWallpaperEngineP, owningLibrariesP, pathKey, scanSignatureP, enumerateWallpapersAsync,
    wallpaperMachineRootsP,
    // 图片 / 幻灯片族（重写）：`/slides` 路由的数据源。属内部面 —— 只被媒体桥的
    // slides 路由经键表 `kernel:listImages` 消费（见 `lib/subpackage-boot.js` 的同名注释）。
    listImages,
    // 配置族
    readConfig, writeConfig, enqueueConfigWrite, atomicWriteFileSync, atomicWriteFileP, readSettings, writeSettings, mergeSettings,
    glassPresetsDir,
    // 数据目录（`pluginDataDir` 是模块级路径函数，随内核以**值**传出 —— 见文件头「值/引用」：
    // 会话段 `host-session.js` 从 kernel 解构它来拼旧版清扫根 `legacyCacheBaseDir`。
    // ⚠️ 漏掉这一个键不会抛在装配期：解构得到 `undefined`，直到 `join(pluginDataDir(), 'cache')`
    //    被调用时才抛 TypeError，且 `lib/faststart.js` 的 try/catch 会把它吞成"只扫当前根"
    //    ⇒ 旧版 faststart 副本永不回收。判据 test/verify-mp4-vfs.mjs 的 G2。）
    cacheBaseDir, pluginDataDir,
    // 场景探测族
    ensureSceneAudio, sceneVideoProbeKey, sceneVideoProbeGet, sceneVideoProbeSet, scheduleSceneVideoProbe,
    ensureDirOnce, ffmpegKit,
    // 上传库族（`normalizeUserDir` 是 `lib/fs-paths.js` 的模块级导出，这里以稳定面身份透传）
    ensureUploadDir, readUploadMeta, enumerateUploadsP, metaEntry, setUploadMeta, removeUploadMeta,
    resolveUploadFile, setUploadDir, getUploadDir, UPLOAD_MAX_BYTES, normalizeUserDir,
    // 随包 WE 资源族
    WEBWALLGL_DIR, webwallglPkgDir, WE_ASSETS_SOURCE_ID,
    weAssetsAvailable, getWeAssetsDir, getWeAssetsSource, adoptWeAssetsDir, setWeAssetsDir, listWeAssetNames,
    // shim-seed 族
    readWebShim, userPropsFor, buildSeedScript,
    ensureFrameCacheDir,
    // 视频预览族
    pruneVideoPreviewCache, generateVideoPreview,
    // 图片缩略图族
    imageThumbDir, imageThumbPath, ensureImagePreview, pruneImagePreviewCache,
    IMAGE_PREVIEW_WIDTH,
    UPLOAD_EXT,
    // diag 族
    appendDiagLine, traceRequests, traceMediaRequests,
    // 缓存根迁移 / HTTP 生命周期
    setCacheDir, armBodyIdleTimeout, lingerClose,
  };
}
