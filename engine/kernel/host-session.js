import { statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configPath } from './data-dir.js';
// 内核租约（D5）：内核是模块级单例、可能被**多行**共享 ⇒ 释放要经引用计数，
// 只有最后一个卸载的会话才真的 dispose 共享资源。host-kernel.js 不反向 import 本文件（无环）。
import { acquireKernelLease, releaseKernelLease } from './host-kernel.js';
import { createInventoryBuilder } from '../inventory.js';
import { createServeKit } from '../serve.js';
import { createMp4VfsKit } from '../mp4-vfs.js';
import { createFaststartKit } from '../faststart.js';
import { createStartupSweepKit } from '../startup-sweep.js';
import { createLog } from '../log.js';
import { createNotice } from '../notice.js';
import { createMediaOrigin } from '../media-origin.js';
// 容器后缀判据（清单构建族用）：唯一真源在叶子模块 `lib/fs-paths.js` ——
// 放在这里而不是扫描族工厂里，是为了不出现 `host-session → 门面（index.js）` 那条环边。
import { extOf } from '../fs-paths.js';

const PLUGIN_NAME = 'wallpaper-engine';

export function createHostSession(kernel, c) {
  const { base, ctx } = c;

  // 登记一次、下面 teardown 里释放一次；只有**最后一个**释放的会话才真的 dispose。
  //
  // ⚠️ **必须一登记就 `try`**：本工厂在 acquire 之后还有**一整段**装配（日志 / 版本戳 / mp4-vfs /
  // faststart / 清扫 / 出站套件 / 媒体源 / 清单构建）。其中任何一处抛错，`dispose()` 就从未被构造
  // 出来、也从没交给 `ctx.effect` ⇒ 租约计数**永久 >0**，此后本进程内**所有**后续会话的正常卸载

  // 单行（现状）下这不是"暂缓释放"，而是**永久泄漏**。所以装配期抛错必须在这里原样退还租约、
  // 再把原始错误往外抛（绝不吞错：装载失败必须仍然是红的）。
  acquireKernelLease(kernel);
  let session;
  try {
    session = buildHostSession(kernel, { base, ctx });
  } catch (error) {
    releaseKernelLease(kernel);
    throw error;
  }
  return session;
}

function buildHostSession(kernel, c) {
  const { base, ctx } = c;
  const {
    appendDiagLine, cacheBaseDir, readConfig, traceRequests, traceMediaRequests, readWebShim,
    buildSeedScript, atomicWriteFileSync, pluginDataDir, readSettings,
    pruneVideoPreviewCache,
    locateWallpaperEngineP, owningLibrariesP, enumerateWallpapersAsync, scanSignatureP, pathKey,
    wallpaperMachineRootsP,
    pathExistsP, mtimeOrNullP, ensureUploadDir, readUploadMeta, enumerateUploadsP,
    metaEntry, weAssetsAvailable,
    adoptWeAssetsDir, getWeAssetsSource, sceneVideoProbeKey,
    sceneVideoProbeGet, scheduleSceneVideoProbe, getUploadDir, getWeAssetsDir,
    pruneImagePreviewCache,
  } = kernel;

  // 版本戳：host 每次启动记录一次「加载的是哪份代码」，用于排查
  //「桌面端/CLI 到底跑的是哪个版本」（node_modules 里的 link 目标 + mtime）。
  try {
    const self = fileURLToPath(import.meta.url);
    atomicWriteFileSync(
      join(dirname(configPath()), 'build-stamp.json'),
      JSON.stringify({
        at: new Date().toISOString(),
        hostFile: self,
        hostMtime: statSync(self).mtimeMs,
      }, null, 2) + '\n',
    );
  } catch {  }

  // 宿主日志的唯一入口（三档 + 终端镜像，见 lib/log.js 的文件头）。平台侧取一个具名
  // logger，这样 Desktop 的运行日志里每行都带 `[wallpaper-engine]`，而不是只有 fiber 名。
  const log = createLog(
    typeof ctx.logger === 'function' ? ctx.logger(PLUGIN_NAME) : ctx.logger,
    PLUGIN_NAME,
  );
  // 成功提示通道（sink 甲：终端一行，详见 lib/notice.js）。会话作用域 —— HMR 重挂后
  // `seen` 随之重建，所以"每 kind 每会话至多一条"与 `apply` 的生命周期严格对齐。
  const notice = createNotice(log, PLUGIN_NAME);

  // Token → absolute path map. Tokens are base64url of the abs path, so the
  // route never exposes an arbitrary filesystem string the client could not
  // otherwise obtain from the inventory.
  const mediaMap = new Map();
  const tokenFor = (absPath) => {
    const token = Buffer.from(absPath, 'utf8').toString('base64url');
    mediaMap.set(token, absPath);
    return token;
  };

  // 虚拟 faststart：布局分析器（有界内存缓存）→ lib/mp4-vfs.js；布局钉子 / 预热 / 旧副本清扫
  // → lib/faststart.js。这一族全部实现都在那两个文件里；`c` 只装它们**用到但不属于它们**的东西
  //（见各自文件头）。⚠️ 顺序：分析器先建 —— faststart 吃它的 `layoutFor`。
  const { layoutFor } = createMp4VfsKit({ appendDiagLine });
  // 旧版（≤ v1.3.1）的 faststart 副本写死在**数据目录**下的 `cache/faststart` —— 那条
  // `faststartCacheDir()` 不认 `DSH_WE_CACHE_DIR`，也不认设置里的「缓存位置」。所以搬过缓存根
  // 的用户那几 GB 只可能留在它下面：清扫要连它一起扫（见 lib/faststart.js 的 `legacyFaststartDirs`）。
  const legacyCacheBaseDir = () => join(pluginDataDir(), 'cache');
  const {
    faststartVariant, pinnedFaststartVariant, warmFaststartFavorites, sweepLegacyFaststartVariants,
  } = createFaststartKit({ layoutFor, cacheBaseDir, legacyCacheBaseDir, readConfig, mediaMap });

  // Only active preview caches and legacy faststart copies are swept.
  const startupSweepKit = createStartupSweepKit({
    log, pruneVideoPreviewCache,
    sweepLegacyFaststartVariants,
    pruneImagePreviewCache,
  });

  const disposers = [];
  disposers.push(startupSweepKit.dispose);

  // 在途流台账：被 serveFile 登记的每条流都进这里，teardown（文件末尾的 fiber disposer）
  // 逐流 destroy。登记/三层收尾的实现都在 lib/serve.js（那边是闭包，这边只给引用）。
  const activeStreams = new Set();

  // 2/3. 媒体 + 预览字节直出（Range / HEAD / 条件 GET）与壁纸自有文件服务 → lib/serve.js。
  //      套件（trackStream / serveFile / handleSceneFiles）与载荷账本都在那个文件里。
  //      ⚠️ 调用点必须早于下面 createMediaOrigin —— 它吃 handleSceneFiles（原靠函数声明提升）。
  const { trackStream, serveFile, serveLayout, handleSceneFiles } = createServeKit({
    activeStreams, BASE: base, mediaMap, log, appendDiagLine,
    traceRequests, traceMediaRequests, readWebShim, buildSeedScript,
  });

  // 壁纸媒体源 + 适配器形态观测：整块收进 lib/media-origin.js（见该文件头）。
  // 依赖显式传入；返回的访问器供扫描链 / /inventory / /settings / 诊断族 / 场景载荷族共用。
  const mediaOriginApi = createMediaOrigin({
    base, log, notice, appendDiagLine, disposers, handleSceneFiles, readSettings,
  });

  // ── 清单构建族（`sceneFieldsFor` / `webFieldsFor` / `buildInventory` ＋ 3s TTL 缓存）
  //    → lib/inventory.js 的工厂 `createInventoryBuilder`（见该文件头）。这不是路由族而是
  //    工厂：TTL 缓存是**跨请求状态**，工厂形式让它与"apply() 的一次调用"同生命周期
  //    （做成模块级单例就会让两次 apply 共用缓存）。
  //    ⚠️ `getUploadDir` / `getWeAssetsDir` 传的是**访问器**不是值：这两个目录会被
  //       /upload-dir 与 /we-assets-dir 在运行时改写，传值快照会让清单一直报旧目录。
  //    `warmFaststartFavorites` 是下方（function 声明，hoisted）的预热器，此处只取引用；
  //    调用点必须在 `mediaOriginApi` 之后 —— 工厂要**立即读**它（const 非 hoist）。
  const buildInventory = createInventoryBuilder({
    log, BASE: base, tokenFor, mediaOriginApi, warmFaststart: warmFaststartFavorites,
    locateWallpaperEngineP, owningLibrariesP, enumerateWallpapersAsync,
    // ⚠️ 上一行必须**逐字**保持这个顺序与换行：test/verify-we-install-probe.mjs 的 D8 按
    //    字面量断言这三者仍是清单载荷的消费面（扫描签名是并列的第四项，另起一行）。
    scanSignatureP,
    // 本机「有没有 WallpaperMachine 库」的实测结果（评审）：客户端只在这个数 > 0 时轮询清单。
    wallpaperMachineRootsP,
    pathKey, pathExistsP, mtimeOrNullP, extOf,
    ensureUploadDir, readUploadMeta, enumerateUploadsP, metaEntry,
    weAssetsAvailable,
    sceneVideoProbeKey, sceneVideoProbeGet, scheduleSceneVideoProbe,
    getUploadDir, getWeAssetsDir, adoptWeAssetsDir, getWeAssetsSource, cacheBaseDir,
  });

  // 3e. 场景内嵌媒资族路由（场景包自带的动画 MP4 + 独立音频）→ packages/media-bridge/lib/routes/scene-media.js。
  //     两条注册、提取去重账本与提取链都在那个文件里；这里只声明它的依赖。
  //     ⚠️ `SCENE_VIDEO_INFLIGHT` 声明在**本文件**、以引用进 `c` —— 保持"本 fiber 单例"，
  //        生命周期与一次 apply 一致。
  const SCENE_VIDEO_INFLIGHT = new Map();

  return {
    log,
    notice,
    mediaMap,
    tokenFor,
    faststartVariant,
    pinnedFaststartVariant,
    warmFaststartFavorites,
    sweepLegacyFaststartVariants,
    disposers,
    activeStreams,
    trackStream,
    serveFile,
    serveLayout,
    handleSceneFiles,
    mediaOriginApi,
    buildInventory,
    SCENE_VIDEO_INFLIGHT,
    dispose: () => {
      for (const d of disposers) { try { d(); } catch {  } }

      // 这里经租约释放：多行共享内核时，只有计数归零的那次 release 才真的 dispose。
      releaseKernelLease(kernel);
      // Destroy every in-flight media stream so the fiber (HMR / plugin stop)
      // releases all file descriptors — zero residue.
      for (const s of activeStreams) {
        if (!s.destroyed) { try { s.destroy(); } catch {  } }
      }
      activeStreams.clear();
      mediaMap.clear();
    },
  };
}
