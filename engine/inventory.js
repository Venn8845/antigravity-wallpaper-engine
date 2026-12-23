import { statSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { mediaSizeOf } from './media/media-size.js';

export function createInventoryBuilder(c) {
  const {
    log, BASE, tokenFor, mediaOriginApi, warmFaststart,
    locateWallpaperEngineP, owningLibrariesP, enumerateWallpapersAsync, scanSignatureP, wallpaperMachineRootsP,
    pathKey, pathExistsP, mtimeOrNullP, extOf,
    ensureUploadDir, readUploadMeta, enumerateUploadsP, metaEntry,
    weAssetsAvailable,
    sceneVideoProbeKey, sceneVideoProbeGet, scheduleSceneVideoProbe,
    getUploadDir, getWeAssetsDir, adoptWeAssetsDir, getWeAssetsSource, cacheBaseDir,
  } = c;

  function sceneFieldsFor(w, hasFrame, sceneMtime) {
    const isScene = Boolean(w.type === 'scene' && hasFrame && w.fileAbs);
    // WebWallGL 2.1.0 起 httpSource 原生支持「松散目录」形态：站点根两种形态一致
    // （<mediaBase>/<token>/，token = 主文件绝对路径，根 = 其所在目录），渲染器先拉
    // project.json、按 file 后缀自动判形态（.json 结尾 → loose：拉入口 json 与同级
    // 素材；否则回退 scene.pkg 容器），auto 档 sceneDir 先试、scenePkg 兜底。所以 token
    // 一律发放、形态判定交给渲染器 —— 宿主不按扩展名关死松散目录的实时渲染。isPkg
    // 只剩一个用途：scenePkgBytes 只对单文件容器有意义（松散目录没有"整包"，预算走基准）。
    const isPkg = isScene && !w.fileAbs.toLowerCase().endsWith('.json');
    // sceneVideo 诚实化: 只有探测缓存确认该 pkg 真的内嵌 MP4 才给 URL;
    // 未知 (无缓存项) → null 并投递后台探测, 绝不猜 —— 拿 hasFrame 冒充
    // 「内嵌视频」客户端请求必然 404 (字段在说谎)。
    const svKey = isScene ? sceneVideoProbeKey(w.fileAbs, sceneMtime) : null;
    const svKnown = svKey === null ? undefined : sceneVideoProbeGet(svKey);
    if (svKey !== null && svKnown === undefined) scheduleSceneVideoProbe(w.fileAbs, svKey);
    // `scene.pkg` 的体积：客户端拿它把**首帧预算**按"这份载荷至少要传多久"放大
    //（见 `src/live-layer.js` 的 liveFirstFrameBudget）—— 首帧必须等整包到齐，
    // 而 100–336MB 的包在饿死的传输下远超固定 15s。取不到就 0（=退回基准预算，
    // 绝不因为"量不出体积"把壁纸判失败）。
    let scenePkgBytes = 0;
    if (isPkg) {
      try { scenePkgBytes = statSync(w.fileAbs).size || 0; } catch { scenePkgBytes = 0; }
    }
    return {
      frameUrl: null,
      sceneLive: isScene,
      sceneLiveSrc: isScene ? tokenFor(w.fileAbs) : null,
      scenePkgBytes,
      sceneVideo: svKnown === true ? `${BASE}/scene-video/${tokenFor(w.fileAbs)}` : null,
      sceneAudio: isScene ? `${BASE}/scene-audio/${tokenFor(w.fileAbs)}` : null,
    };
  }

  function webFieldsFor(w, entryOk, mediaBase) {
    const isWeb = Boolean(w.type === 'web' && entryOk && w.fileAbs);
    return {
      webLive: isWeb,
      // 绝对 URL（壁纸媒体源）——不透明源的沙箱 iframe 只有在这个源上才能把
      // 入口 HTML 与其子资源取回来；媒体源不可用时回落成应用源相对路径
      //（浏览器形态照旧，Desktop 上会 403）。
      webLiveSrc: isWeb
        ? `${mediaBase || ''}${BASE}/scene-files/${tokenFor(w.fileAbs)}/${basename(w.fileAbs)}`
        : null,
    };
  }

  // ── 三级缓存（见文件头）─────────────────────────────────────────────────────
  const INVENTORY_TTL_MS = 3000;

  const INDEX_VERSION = 2;
  const INDEX_FILE = 'inventory-index.json';

  const INVENTORY_REVALIDATE_MS = 30000;

  const PROBE_CHUNK = 24;

  let inventoryCache = null;   // { t, payload }
  let indexLoaded = false;     // 磁盘索引一个 apply 只读一次
  let indexState = null;       // { builtAt, sig, installDir, libraryDirs, we, probes }
  let rebuildInFlight = null;  // stale-while-revalidate 的在途重扫（并发请求共用）

  function indexPath() {
    try {
      const dir = cacheBaseDir();
      return dir ? join(dir, INDEX_FILE) : '';
    } catch { return ''; }
  }

  async function loadIndex() {
    if (indexLoaded) return indexState;
    indexLoaded = true;
    const file = indexPath();
    if (!file) return null;
    try {
      const raw = JSON.parse(await readFile(file, 'utf8'));
      if (!raw || raw.v !== INDEX_VERSION || typeof raw.sig !== 'string'
        || !Array.isArray(raw.we) || !raw.probes || typeof raw.probes !== 'object') return null;
      // 逐元素形状：索引是**磁盘上的持久状态**（可被手改、可被半截写入毁坏），而
      // `we: [null]` 这种内容会一路走到 `assembleInventory` 里的 `w.fileAbs` 并抛
      // TypeError —— 调用方 catch 成 500，且索引一旦锁存就不再重读 ⇒ **跨重启永久 500**，
      // 只能靠用户手删索引文件。形状不对就按这条函数的老规矩当"没有索引"，照旧全扫，
      // 重扫后 `saveIndex` 会重写一份干净的（自愈）。见判据 A3-F3。
      if (!raw.we.every((w) => w && typeof w === 'object')) return null;
      indexState = {
        builtAt: Number(raw.builtAt) || 0,
        sig: raw.sig,
        installDir: typeof raw.installDir === 'string' ? raw.installDir : null,
        libraryDirs: Array.isArray(raw.libraryDirs) ? raw.libraryDirs : [],
        we: raw.we,
        probes: raw.probes,
      };
      return indexState;
    } catch { return null; }
  }

  async function saveIndex(entry) {
    indexState = entry;
    indexLoaded = true;
    const file = indexPath();
    if (!file) return;
    try {
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      await writeFile(tmp, JSON.stringify({
        v: INDEX_VERSION,
        builtAt: entry.builtAt,
        sig: entry.sig,
        installDir: entry.installDir,
        libraryDirs: entry.libraryDirs,
        we: entry.we,
        probes: entry.probes,
      }), 'utf8');
      await rename(tmp, file);
    } catch {  }
  }

  function liveEntries(list) {
    return (Array.isArray(list) ? list : []).filter((w) => w && typeof w === 'object');
  }

  async function assembleInventory(we, probes, installDir, libraryDirs, revalidate) {
    // 兜一道元素形状：`we` 可能来自磁盘索引（见 loadIndex 的逐元素校验）。这里再守一次是
    // 因为"清单字段的唯一产出点"不该依赖调用方守规矩 —— 半个坏条目就抛 TypeError 的话，
    // 症状是整条 /inventory 500（判据 A3-F3）。**今天两个入口（loadIndex 的逐元素校验、
    // rescan 的 liveEntries）都已经先过滤了，这一道是纯函数的自保**（不被调用方是否守规矩绑住）。
    const items = liveEntries(we);
    const wallpapers = [];
    // 有界并发分块（见 PROBE_CHUNK 的注释）。分块只影响 I/O 并发度：`push(...rows)`
    // 保持顺序，与原 `Promise.all(we.map(...))` 的元素次序逐字一致。
    for (let i = 0; i < items.length; i += PROBE_CHUNK) {
      const rows = await Promise.all(items.slice(i, i + PROBE_CHUNK).map(async (w) => {
        const probeKey = w.fileAbs ? pathKey(w.fileAbs) : '';
        // 记忆表的失效键 = 项目目录 mtime（`mtimeOrNullP` 一次 stat）。**只在重扫路径上付**。
        const stamp = revalidate && w.dirAbs ? await mtimeOrNullP(w.dirAbs) : undefined;
        const known = probeKey ? probes[probeKey] : undefined;
        let reused = null;
        if (known && Array.isArray(known.v) && known.v.length === 3) {
          if (!revalidate) reused = known;
          else if (stamp !== undefined && known.m === stamp) reused = known;
        }
        // 三次存在性探测并发（串行在慢盘上是 3× 延迟）；命中记忆表则一次 fs 都不发。
        const [hasMedia, hasPreview, sceneMtime] = reused ? reused.v : await Promise.all([
          w.type === 'video' || w.type === 'web' || w.type === 'image' ? pathExistsP(w.fileAbs) : Promise.resolve(false),
          w.previewAbs ? pathExistsP(w.previewAbs) : Promise.resolve(false),
          // Scenes: fileAbs points at the resolved scene main file (scene.pkg /
          // scene.json); frameUrl serves the live-captured frame or the
          // user-imported 自定义画面 (there is no extraction step any more).
          // 用 stat 取 mtime：一次异步探测同时给出 mtime ——
          // 兼作存在性（hasFrame）与 sceneVideo 探测缓存（路径+mtime）的键。
          w.type === 'scene' && w.fileAbs ? mtimeOrNullP(w.fileAbs) : Promise.resolve(null),
        ]);
        if (probeKey && !reused) {
          // eslint-disable-next-line require-atomic-updates -- 每个 probeKey 只被本次迭代写一次（并发迭代写的是不同键）⇒ 无读-改-写丢失。
          probes[probeKey] = { m: stamp === undefined ? null : stamp, v: [hasMedia, hasPreview, sceneMtime] };
        }
        const hasFrame = sceneMtime !== null;
        // 方向筛选的尺寸（图片读文件头 / MP4 读 tkhd；scene/web 没有"原生方向" ⇒ null）。
        // 缓存进 probes[probeKey].s，避免 3s TTL 过期后的快路径对每张壁纸重复 stat。
        let size;
        if (reused && Object.hasOwn(reused, 's')) {
          size = Array.isArray(reused.s) && reused.s.length === 2 ? { width: reused.s[0], height: reused.s[1] } : null;
        } else {
          size = await mediaSizeOf(w.fileAbs, w.type);
          if (probeKey && probes[probeKey]) {
            probes[probeKey].s = size ? [size.width, size.height] : null;
          }
        }
        // 只有真的存在网页条目时才按需起媒体源监听（懒启动，失败回落空串）。
        const webMediaBase = w.type === 'web' && hasMedia ? await mediaOriginApi.mediaOriginBase() : '';
        return {
          id: w.id,
          title: w.title,
          type: w.type,
          contentrating: w.contentrating,
          // URL 导入只属于单文件上传（见下面上传存储分支）；WE 库条目恒为 null。
          urlSource: null,
          // 方向筛选用的真实像素尺寸；无法确定时为 null（正方形 / scene / web 同理）。
          width: size ? size.width : null,
          height: size ? size.height : null,
          playable: hasMedia,
          media: hasMedia ? `${BASE}/media/${tokenFor(w.fileAbs)}` : null,
          // 真实容器后缀（小写、不含点）。**为什么必须由宿主给**：媒体 URL 是 token 形态
          //（`/media/<base64url>`），路径里没有扩展名 —— 客户端靠 URL 猜容器只会恒判"不可解"，
          // 于是"原生可解的源不整片重编码"这条治理永远不生效。客户端同样保留 URL 兜底，
          // 以便夹具/旧宿主没有这个字段时行为不变。
          mediaExt: w.fileAbs ? extOf(w.fileAbs) : null,
          // 图片 / 幻灯片壁纸（WE `preset` 型项目）：图集只有一张时没有过场可放 ⇒ `slidesUrl`
          // 为 null（客户端因此不会多发一次 `/slides` 请求）；`slideIntervalMs` 是 WE 里设的
          // 周期，设置里的 `pictureSlideSeconds` 覆盖它（0 = 跟随壁纸）。
          slideCount: w.type === 'image' && Array.isArray(w.slides) ? w.slides.length : 0,
          slidesUrl: w.type === 'image' && hasMedia && Array.isArray(w.slides) && w.slides.length > 1
            ? `${BASE}/slides/${tokenFor(w.fileAbs)}`
            : null,
          slideIntervalMs: w.type === 'image' && typeof w.slideIntervalMs === 'number'
            ? w.slideIntervalMs
            : null,
          preview: hasPreview ? `${BASE}/preview/${tokenFor(w.previewAbs)}` : null,
          // 加载期占位底色（主题色）：尚无抽帧图时的兜底，避免一上来就是黑屏。
          schemeColor: w.schemeColor || null,
          // Scene fields — WebWallGL live render,
          // embedded MP4, packaged audio, 自定义画面 (see sceneFieldsFor).
          ...sceneFieldsFor(w, hasFrame, sceneMtime),
          // Web wallpapers: WebWallGL live render (entry HTML + injected shim) +
          // the automatic first-frame cache (可能还没有 → GET 204 空响应 → 用主题色)。
          ...webFieldsFor(w, hasMedia, webMediaBase),
          // 「壁纸属性」面板入口：只有场景/网页壁纸的项目目录才有 project.json
          // 用户属性。**必须在这里统一给一次** —— 上面两个字段函数都返回过
          // propsUrl，webFieldsFor 的 null 会把场景壁纸的值盖掉（实测口径见文件头：
          // 场景壁纸会一张都拿不到，按钮因此不显示）。
          propsUrl: (w.type === 'scene' || w.type === 'web') && w.fileAbs
            ? `${BASE}/props/${tokenFor(w.fileAbs)}`
            : null,
        };
      }));
      wallpapers.push(...rows);
    }
    // ── 上传存储：每次请求都现扫（read-A storage，见 lib/upload-store.js 的注释）──
    // 它**不进索引**：目录小、变化自由，而且"上传了什么"必须立刻可见。
    // Custom storage: scanned fresh each request (read-A storage), appended
    // AFTER the WE wallpapers. Two shapes come out of enumerateUploadsP —
    // `up-*` single-file uploads (images / MP4) and `up-dir-*` WE project
    // directories (scene.pkg / index.html / *.mp4 with a project.json), i.e.
    // a WallpaperEM-style downloads folder. Both get the same scene fields as
    // the Steam scan, so a scene from either source plays identically
    // (live WebWallGL / static frame / embedded video / packaged audio).
    const uploadsDir = ensureUploadDir();
    const uploadMeta = readUploadMeta();
    const uploads = await Promise.all((await enumerateUploadsP(uploadsDir)).map(async (w) => {
      const isDirProject = w.id.startsWith('up-dir-');
      const me = metaEntry(uploadMeta, w.id);
      // URL 源刷新后内容会原地覆盖：把 lastFetchedAt 带进 URL 当版本号，清单重新加载时
      // 客户端的层键（含 URL）随之变化 ⇒ 正在显示的壁纸会真的换图，而不是继续看旧缓存。
      const mediaVersion = !isDirProject && me.source && me.source.lastFetchedAt
        ? '?v=' + encodeURIComponent(me.source.lastFetchedAt)
        : '';
      const size = await mediaSizeOf(w.fileAbs, w.type);
      const [hasMedia, hasPreview, sceneMtime] = await Promise.all([
        (w.type === 'video' || w.type === 'web' || w.type === 'image') && w.fileAbs
          ? pathExistsP(w.fileAbs) : Promise.resolve(false),
        w.previewAbs ? pathExistsP(w.previewAbs) : Promise.resolve(false),
        // 同 Steam 扫描：mtime 兼作存在性与 sceneVideo 探测缓存键。
        w.type === 'scene' && w.fileAbs ? mtimeOrNullP(w.fileAbs) : Promise.resolve(null),
      ]);
      const hasFrame = sceneMtime !== null;
      const webMediaBase = w.type === 'web' && hasMedia ? await mediaOriginApi.mediaOriginBase() : '';
      return {
        id: w.id,
        // 「自己的」= 存储位置目录里的条目（单文件 up-* 与工坊下载 / 手工拷入的 WE 工程
        // up-dir-*）。它是客户端删除入口的唯一判据：WE 库里的壁纸没有这个字段，
        // 删除时只能提示「请到 Wallpaper Engine 删除」—— 插件对 WE 目录只读。
        own: true,
        // Project directories carry their own project.json title/rating;
        // single-file uploads use uploads/.meta.json (written by the upload route).
        title: isDirProject ? (w.title || w.id) : (me.title || w.id),
        contentrating: isDirProject ? (w.contentrating || null) : me.contentrating,
        // 图片 URL 源（Bing 每日一图 / 用户粘贴的直链）：只挂在单文件上传上。
        urlSource: isDirProject ? null : (me.source || null),
        width: size ? size.width : null,
        height: size ? size.height : null,
        type: w.type,
        // Single-file uploads exist by construction (they came from readdir);
        // directory entries report real existence. Scenes need no media —
        // they go through frameUrl / live render.
        playable: isDirProject ? hasMedia : true,
        media: w.type === 'scene' ? null : `${BASE}/media/${tokenFor(w.fileAbs)}${mediaVersion}`,
        // 同 Steam 扫描：真实容器后缀（见那里的注释）。
        mediaExt: w.fileAbs ? extOf(w.fileAbs) : null,
        // 同 Steam 扫描：图片 / 幻灯片的图集字段（见那里的注释）。
        slideCount: w.type === 'image' && Array.isArray(w.slides) ? w.slides.length : 0,
        slidesUrl: w.type === 'image' && hasMedia && Array.isArray(w.slides) && w.slides.length > 1
          ? `${BASE}/slides/${tokenFor(w.fileAbs)}`
          : null,
        slideIntervalMs: w.type === 'image' && typeof w.slideIntervalMs === 'number'
          ? w.slideIntervalMs
          : null,
        // URL 稳定指向源图；可淘汰的缩略图只由 /preview 按需选择或重建。
        preview: hasPreview
          ? `${BASE}/preview/${tokenFor(w.previewAbs)}${mediaVersion}`
          : w.type === 'video'
            ? `${BASE}/video-preview/${tokenFor(w.fileAbs)}`
            : null,
        schemeColor: w.schemeColor || null,
        ...sceneFieldsFor(w, hasFrame, sceneMtime),
        // Directory-shaped web wallpapers (project.json + index.html) get the
        // same live render path as scene directories.
        ...webFieldsFor(w, hasMedia, webMediaBase),
        // 同上：propsUrl 只在条目里给一次（见 Steam 扫描处的注释）。
        propsUrl: (w.type === 'scene' || w.type === 'web') && w.fileAbs
          ? `${BASE}/props/${tokenFor(w.fileAbs)}`
          : null,
      };
    }));
    wallpapers.push(...uploads);
    // 场景壁纸渲染页的 mediaBase（**宿主是唯一真源**，客户端不得自己拼 `location.origin`）。
    // **不按适配器形态门控**：网页壁纸要独立源是为了绕能力头栅栏，而场景壁纸要它是为了
    // **带宽**（`scene.pkg` 实测到 336MB；走应用源那条路挤不过首帧预算）—— 这个理由与
    // "是不是桌面壳"无关，浏览器形态同样成立。库里有可实时渲染的场景才起监听（懒启动）。
    // 起不来（`mediaOriginDead`）仍返回 '' ⇒ 客户端据此回落应用源（慢但可见），而不是空白。
    const sceneMediaBase = wallpapers.some((w) => w.sceneLive) ? await mediaOriginApi.ensureSceneMediaOrigin() : '';
    return {
      installDir,
      uploadDir: getUploadDir(),
      // 当前生效的**缓存根**（解析链 env → config.cacheDir → 默认，见 lib/kernel/data-dir.js
      // 的 cacheBaseDir）：设置页「高级 → 缓存位置」把它显示出来，`/cache-dir` 改完也靠
      // 重拉清单回显。这里给的就是解析链的答案 —— 设了 DSH_WE_CACHE_DIR 时它不等于
      // 用户填的值，客户端据此提示"当前由环境变量覆盖"。
      cacheDir: cacheBaseDir(),
      // WE 官方素材（local-assets）：客户端据此决定 scene-live URL 是否带
      // localAssets=1，并在设置面板展示配置状态。
      weAssetsDir: getWeAssetsDir(),
      weAssetsAvailable: weAssetsAvailable(),
      // 当前值是显式配置还是 #386 自动从安装目录带出的（'env' / 'config' / 'auto' / null）：
      // 设置面板据此标「自动探测」，客户端不必自己猜"为什么没填过却有路径"。
      weAssetsSource: getWeAssetsSource(),
      // 场景渲染页的 mediaBase（独立壁纸媒体源的 origin；'' = 回落应用源）。
      // 客户端把它拼上 `${BASE}/scene-files` 后交给渲染页 —— 见 `src/live-layer.js` 的
      // liveRenderUrl（**不要再**在那里拼 location.origin，那会把大 pkg 推回应用源那条路）。
      sceneMediaBase,
      // 这台机器上**真实存在**的 WallpaperMachine 库根数（macOS 的 WE 移植版）。客户端据此
      // 决定要不要周期刷新清单 —— 不要用「installDir 为空」当代理：探测不到 Steam 的 Windows
      // 用户会因此每 30s 重拉一个大库（评审）。
      wallpaperMachineRoots: (await wallpaperMachineRootsP()).length,
      total: wallpapers.length,
      portableCount: wallpapers.filter((w) => w.playable).length,
      wallpapers,
    };
  }

  async function rescan() {
    const installDir = await locateWallpaperEngineP();
    // #386：探测到安装目录就地补默认素材目录（显式 env/config 优先，见 adoptWeAssetsDir）。
    // 必须在 assembleInventory **之前** —— 载荷里的 weAssetsDir/weAssetsAvailable 读的是同一份状态。
    adoptWeAssetsDir(installDir);
    const libraryDirs = await owningLibrariesP();
    const sig = await scanSignatureP(installDir, libraryDirs);
    const we = liveEntries(await enumerateWallpapersAsync(installDir, libraryDirs));
    // 探测记忆**跨扫描延续**：上一次索引里的条目只要项目目录 mtime 没变就不重探
    // （`assembleInventory` 的 revalidate 那一支）—— 于是"库里新增一张壁纸"只探测新的那一条。
    const prev = (await loadIndex())?.probes;
    const probes = prev && typeof prev === 'object' ? { ...prev } : {};
    const payload = await assembleInventory(we, probes, installDir, libraryDirs, true);
    // 丢掉已经不在库里的条目：索引不该随删除无限长（也不该把早已删除的路径当"记得"）。
    const live = new Set(we.map((w) => (w.fileAbs ? pathKey(w.fileAbs) : '')).filter(Boolean));
    for (const key of Object.keys(probes)) {
      if (!live.has(key)) delete probes[key];
    }
    await saveIndex({ builtAt: Date.now(), sig, installDir, libraryDirs, we, probes });
    // 视频壁纸先排队生成 faststart 变体（轮换列表优先）：第一次切就该快，而不是"用过一次才快"。
    // 串行、只排一次、单张失败不影响其它；见 warmFaststartFavorites。
    // ⚠️ **只挂在重扫这条路上**：它是真扫描的收尾（磁盘上的变体本来就跨重启保留），
    // 签名快路径每次请求都跑一遍就变成"每次重读一遍视频头"了。
    warmFaststart(payload.wallpapers, log).catch(() => {  });
    return payload;
  }

  function rescanOnce() {
    if (rebuildInFlight) return rebuildInFlight;
    const p = rescan()
      .then((payload) => { inventoryCache = { t: Date.now(), payload }; return payload; })
      .finally(() => { if (rebuildInFlight === p) rebuildInFlight = null; });
    rebuildInFlight = p;
    return p;
  }

  function scheduleRescan() {
    rescanOnce().catch(() => null);
  }

  // Build the inventory (async scan chain — fs.promises, event-loop friendly).
  // The browser half refetches live each load, so freshness semantics are
  // unchanged; only the blocking behavior is gone.
  async function buildInventory(forceRefresh = false) {
    if (!forceRefresh && inventoryCache && Date.now() - inventoryCache.t < INVENTORY_TTL_MS) {
      return inventoryCache.payload;
    }
    if (forceRefresh) {
      inventoryCache = null;
      return rescanOnce();
    }
    // 扫描输入本身很便宜（`steamProbeDirsP` 自带 60s TTL，见 lib/steam-discovery.js）：
    // 定位 + 签名一共十几次 stat，对手是冷扫那一万多次 fs 操作。
    const installDir = await locateWallpaperEngineP();
    // #386：快路径也要走一次（同一个判据、十几次 stat 之外多半只是两次探测），否则重启后
    // 第一次请求拿到的是索引里没有的旧状态：自动带出的目录要等下一次真扫描才出现。
    adoptWeAssetsDir(installDir);
    const libraryDirs = await owningLibrariesP();
    const sig = await scanSignatureP(installDir, libraryDirs);
    const index = await loadIndex();
    if (index && sig && index.sig === sig) {
      // ② 快路径：库没动 ⇒ 零 fs 探测，照既有原料重组（token 重新铸造、mediaMap 重播）。
      const payload = await assembleInventory(index.we, index.probes, installDir, libraryDirs, false);
      // eslint-disable-next-line require-atomic-updates -- 写的是本次现组装的新载荷（不是对旧值的读-改-写）；并发调用各写各的结果。
      inventoryCache = { t: Date.now(), payload };
      if (Date.now() - index.builtAt > INVENTORY_REVALIDATE_MS) scheduleRescan();
      return payload;
    }
    // ③' 索引对不上（或磁盘上还没有索引）：**这一次必须同步扫完**。
    //     对不上 = 库变了（见文件头的 ⚠️），回旧载荷会把别的库端出去；冷启动那一次躲不掉。
    return rescanOnce();
  }

  return buildInventory;
}
