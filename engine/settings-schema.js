/** v0.2 settings v8. KINDS is the persistence whitelist. */
const RATING_TIER_VALUES = ['everyone', 'pg13', 'mature', 'unrated'];

const TYPE_TIER_VALUES = ['video', 'web', 'image', 'scene'];

const ORIENTATION_FILTER_VALUES = ['all', 'landscape', 'portrait'];

const LEGACY_RATING_SETS = {
  all: RATING_TIER_VALUES.slice(),
  everyone: ['everyone'],
  pg13: ['everyone', 'pg13'],
  mature: ['everyone', 'pg13', 'mature'],
  unrated: ['unrated'],
};
const LEGACY_TYPE_FILTERS = Object.assign({ all: TYPE_TIER_VALUES.slice() },
  Object.fromEntries(TYPE_TIER_VALUES.map((t) => [t, [t]])));
const OBJECT_FIT_VALUES = ['cover', 'contain', 'center', 'fill'];
const PICKER_LAYOUT_VALUES = ['classic', 'fixed'];

const SIDEBAR_CORNER_RADIUS_VALUES = ['native', '6', '12', '20'];

const EXTRA_GLASS_SELECTOR_MAX = 120;
const EXTRA_GLASS_SELECTOR_COUNT = 8;
const EXTRA_GLASS_SELECTORS_MAX = EXTRA_GLASS_SELECTOR_COUNT * EXTRA_GLASS_SELECTOR_MAX
  + 2 * (EXTRA_GLASS_SELECTOR_COUNT - 1);
const EXTRA_GLASS_SELECTOR_CHAR_RE = /[A-Za-z0-9\s.#_:*>()\[\]=+~|-]/;

function isExtraGlassSelector(s) {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      if (depth === 0) return false;
      let closed = false;
      for (i++; i < s.length; i++) {
        const c = s[i];
        if (c === '\\') return false;
        if (c === ch) { closed = true; break; }
        const other = ch === '"' ? "'" : '"';
        if (!EXTRA_GLASS_SELECTOR_CHAR_RE.test(c) && c !== other) return false;
      }
      if (!closed) return false;
      continue;
    }
    if (ch === '[') depth++;
    else if (ch === ']') { if (depth === 0) return false; depth--; }
    else if (!EXTRA_GLASS_SELECTOR_CHAR_RE.test(ch)) return false;
  }
  return depth === 0;
}

function sanitizeExtraGlassSelectors(v) {
  if (typeof v !== 'string') return '';
  const parts = [];
  for (const raw of v.split(/[,\n]/)) {
    const s = raw.trim();
    if (!s || s.length > EXTRA_GLASS_SELECTOR_MAX) continue;
    if (!isExtraGlassSelector(s)) continue;
    if (parts.includes(s)) continue;
    parts.push(s);
    if (parts.length >= EXTRA_GLASS_SELECTOR_COUNT) break;
  }
  const joined = parts.join(', ');

  return joined.length > EXTRA_GLASS_SELECTORS_MAX ? '' : joined;
}

const FPS_CAP_VALUES = [0, 60, 30];
const SCENE_LIVE_FPS_VALUES = [15, 30, 60];

const SCENE_RENDER_DPR_VALUES = [0, 0.5, 0.75, 1];

const SWITCH_TRANSITION_VALUES = ['cut', 'fade', 'push', 'wipe', 'iris', 'zoom', 'bars', 'random'];
const SWITCH_DIRS = ['left', 'right', 'up', 'down', 'random'];
const SWITCH_SPEED_VALUES = ['fast', 'normal', 'slow'];

const ADAPTER_TARGET_VALUES = ['auto', 'browser', 'desktop-community', 'desktop-official'];

const THEME_MODE_VALUES = ['light', 'dark', 'glass'];
const GLASS_THEME_BASE_VALUES = ['pure', 'starry-violet', 'emerald-stars', 'sakura-drift', 'ocean-caustics', 'gilded-lunar'];
const THINKING_INDICATOR_MODE_VALUES = ['default', 'custom'];
const THINKING_INDICATOR_SIZE_MIN = 28, THINKING_INDICATOR_SIZE_MAX = 48;
const THINKING_FILE_RE = /^thinking-[a-z0-9]{4,16}\.(gif|png|webp)$/;

const GLASS_COLOR_DEFAULT = '#ffffff';

const GLASS_COLOR_DEFAULTS = { light: GLASS_COLOR_DEFAULT, dark: GLASS_COLOR_DEFAULT };

const GLASS_CHILDREN = [
  {
    id: 'settingsWindow', label: '设置窗口玻璃',
    hint: '整个设置窗口（含全部原生分区）',

    params: { transparency: 100, blur: 60 },
    defaults: { transparency: 5, blur: 60 },
  },
  {
    id: 'conversation', label: '对话框玻璃',
    hint: '输入卡片 / 消息气泡 / 工具弹卡',

    params: { color: 0, fidelity: 100 },
    keyOverrides: { fidelity: 'chatGlassFidelity' },
  },
  {

    id: 'thinkingTrigger', label: '思考触发条玻璃',
    hint: '对话里「思考过程」那一行的入口条',
    master: 'thinkingGlass',

    params: { transparency: 100, blur: 60 },
  },
  {
    id: 'floaters', label: '浮层玻璃',
    hint: '插件自己的更新提示 / 壁纸仓库抽屉',

    params: { transparency: 100, blur: 60 },
  },
  {

    id: 'filePreview', label: '文件预览玻璃',
    hint: '编辑文件悬停时的改动预览浮层',
    params: { transparency: 100, blur: 60 },
    defaults: { transparency: 10, blur: 24 },
  },
  {

    id: 'hoverCard', label: '悬停卡玻璃',
    hint: '鼠标悬停时宿主弹出的信息卡（提交行详情等）',
    params: { transparency: 100, blur: 60 },
    defaults: { transparency: 39, blur: 16 },
  },
  {

    id: 'leftSidebar', label: '左侧栏玻璃',
    hint: '宿主原生左栏（会话列表 / 工作区那一列）',
    panelOff: true,

    params: { transparency: 100, blur: 60 },
  },
  {

    id: 'titlebar', label: '标题栏玻璃',
    hint: '桌面壳顶栏（拖拽区 / 窗口按钮那一行）',
    panelOff: true,
    params: { transparency: 100, blur: 60 },
  },
];

const GLASS_CHILD_BY_ID = Object.fromEntries(GLASS_CHILDREN.map((c) => [c.id, c]));
const childGlassKey = (id, param) => {
  const ov = GLASS_CHILD_BY_ID[id] && GLASS_CHILD_BY_ID[id].keyOverrides;
  if (ov && ov[param]) return ov[param];
  return id + param.charAt(0).toUpperCase() + param.slice(1);
};

const PROFILE_PRESET_SCHEMA_TAG = 'dsh-we/profile-preset@1';

const GLASS_PRESET_TOMBSTONE_TAG = 'dsh-we/glass-preset-tombstone@1';

const PRESET_EXCLUDED_KEYS = [

  'id',                        // 当前壁纸
  'hiddenIds',                // 隐藏了哪些壁纸（软删除清单）
  'rotationGroups',           // 轮播列表
  'rotationGroupId',          // 轮播游标（指向上面那张表的一项）
  'rotationSeeded',           // 轮播播种标记
  'userProps',                // 按壁纸 token 索引的属性（token 是本机绝对路径的摘要）

  'folderFilter',

  'sceneLiveFailures',        // 实时渲染失败记忆（恢复了就永远走降级链）
  'noticeSeen',               // 「新功能」提示的已读版本（恢复了就不再提示）
  'presetGuideDismissed',     // #219 首次应用预设的引导「不再提示」（恢复了就又开始拦）
  'skinYieldRestoreId',       // 皮肤让路前的壁纸（让路是临时态，不是配置）
  'skinYieldRestoreRotation', // 皮肤让路前的轮播开关
  'thinkingIndicatorFile',    // 本机导入的思考态动图文件名（指向本机数据目录，跨机不通用）
  'thinkingIndicatorMeta',    // 本机思考态动图压缩统计文案（随本机文件走）

  'settingsVersion',
];

function isGlassPresetId(v) {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v) && v !== 'import' && v !== 'export';
}

const GLASS_MODE_DEFAULTS = Object.fromEntries([
  ['sidebar', 'inherit'], ['sidebarContent', 'inherit'],   // 既有面：语义迁移后同样默认跟随全局
  ...GLASS_CHILDREN.filter((c) => !c.panelOff).map((c) => [c.id, 'inherit']),
]);

const SETTINGS_VERSION = 8;

const DEFAULTS = {
  "settingsWindowTransparency": 5,
  "scrim": 0.3,
  "border": 0,
  "wallpaperBlur": 0,
  "wallpaperOpacity": 0,
  "chatVeil": 0,
  "rotationEnabled": false,
  "rotationSeconds": 300,
  "rotationOrder": "sequential",
  "hostOverlayEnabled": true,
  "glassEnabled": true,
  "glassBlur": 0,
  "glassTintLight": "#ffffff",
  "glassTintDark": "#0d1524",
  "sidebarGlass": false,
  "textColorEnabled": true,
  "sidebarTextColor": "#e5e1e1",
  "chatTextColor": "#ffffff",
  "inlineCodeTextColor": "#14a4e1",
  "inlineCodeBgAlpha": 20,
  "sidebarHighlightAlpha": 15,
  "followWeActive": false,
  "followWeMonitor": "Monitor0",
  "launcherHidden": false,
  "launcherX": null,
  "launcherY": null,
  "pictureSlideSeconds": 0,
  "rotationGroups": [],
  "playbackRate": 1,
  "videoVolume": 0.5,
  "videoAudioEnabled": false,
  "sceneLive": true,
  "sceneLiveFps": 30,
  "sceneRenderDpr": 0.75,
  "sceneAutoQuality": true,
  "adapterTarget": "auto",
  "userProps": {},
  "pauseOnHidden": true,
  "pauseOnBlur": true,
  "flip": false,
  "objectFit": "cover",
  "glassAlpha": 25,
  "glassFidelity": 0,
  "glassSheenStrength": 15,
  "textShadow": false,
  "settingsVersion": 8,
  "settingsWindowBlur": 60
};

const DEFAULTS_ONLY = [];

function panelDefaults() {
  const out = {};
  for (const key of DEFAULTS_ONLY) out[key] = DEFAULTS[key];
  return out;
}

const CLIENT_ONLY = [];

const KINDS = {
  "settingsWindowTransparency": { "kind": "num", "min": 0, "max": 100 },
  "id": {
    "kind": "str"
  },
  "scrim": {
    "kind": "num",
    "min": 0,
    "max": 1
  },
  "border": {
    "kind": "num",
    "min": 0,
    "max": 1
  },
  "wallpaperBlur": {
    "kind": "num",
    "min": 0,
    "max": 60
  },
  "wallpaperOpacity": {
    "kind": "num",
    "min": 0,
    "max": 90
  },
  "chatVeil": {
    "kind": "num",
    "min": 0,
    "max": 90
  },
  "rotationEnabled": {
    "kind": "boolFalse"
  },
  "rotationSeconds": {
    "kind": "num",
    "min": 10,
    "max": 86400
  },
  "rotationOrder": {
    "kind": "enum",
    "values": [
      "sequential",
      "random"
    ]
  },
  "hostOverlayEnabled": {
    "kind": "boolTrue"
  },
  "glassEnabled": {
    "kind": "boolTrue"
  },
  "glassBlur": {
    "kind": "num",
    "min": 0,
    "max": 40
  },
  "glassTintLight": {
    "kind": "hex"
  },
  "glassTintDark": {
    "kind": "hex"
  },
  "sidebarGlass": {
    "kind": "boolFalse"
  },
  "textColorEnabled": {
    "kind": "boolTrue"
  },
  "sidebarTextColor": {
    "kind": "hex"
  },
  "chatTextColor": {
    "kind": "hex"
  },
  "inlineCodeTextColor": {
    "kind": "hex"
  },
  "inlineCodeBgAlpha": {
    "kind": "num",
    "min": 0,
    "max": 100
  },
  "sidebarHighlightAlpha": {
    "kind": "num",
    "min": 0,
    "max": 100
  },
  "followWeActive": {
    "kind": "boolFalse"
  },
  "followWeMonitor": {
    "kind": "str"
  },
  "launcherHidden": {
    "kind": "boolFalse"
  },
  "launcherX": {
    "kind": "nullableInt",
    "min": 0,
    "max": 16384
  },
  "launcherY": {
    "kind": "nullableInt",
    "min": 0,
    "max": 16384
  },
  "pictureSlideSeconds": {
    "kind": "num",
    "min": 0,
    "max": 3600
  },
  "rotationGroups": {
    "kind": "groups"
  },
  "playbackRate": {
    "kind": "num",
    "min": 0.5,
    "max": 2
  },
  "videoVolume": {
    "kind": "num",
    "min": 0,
    "max": 1
  },
  "videoAudioEnabled": {
    "kind": "boolFalse"
  },
  "sceneLive": {
    "kind": "boolTrue"
  },
  "sceneLiveFps": {
    "kind": "enum",
    "values": [
      15,
      30,
      60
    ]
  },
  "sceneRenderDpr": {
    "kind": "enum",
    "values": [
      0,
      0.5,
      0.75,
      1
    ]
  },
  "sceneAutoQuality": {
    "kind": "boolTrue"
  },
  "adapterTarget": {
    "kind": "enum",
    "values": [
      "auto",
      "browser",
      "desktop-community",
      "desktop-official"
    ]
  },
  "userProps": {
    "kind": "props"
  },
  "pauseOnHidden": {
    "kind": "boolTrue"
  },
  "pauseOnBlur": {
    "kind": "boolTrue"
  },
  "flip": {
    "kind": "boolFalse"
  },
  "objectFit": {
    "kind": "enum",
    "values": [
      "cover",
      "contain",
      "center",
      "fill"
    ]
  },
  "glassAlpha": {
    "kind": "num",
    "min": 0,
    "max": 100
  },
  "glassFidelity": {
    "kind": "num",
    "min": 0,
    "max": 100
  },
  "glassSheenStrength": {
    "kind": "num",
    "min": 0,
    "max": 100
  },
  "textShadow": {
    "kind": "boolFalse"
  },
  "settingsVersion": {
    "kind": "const"
  },
  "settingsWindowBlur": {
    "kind": "num",
    "min": 0,
    "max": 60
  }
};

const PROFILE_PRESET_KEYS = Object.keys(KINDS).filter((k) => !DEFAULTS_ONLY.includes(k)
  && !CLIENT_ONLY.includes(k) && !PRESET_EXCLUDED_KEYS.includes(k));

const RESET_MODULES = {
  "perf": [],
  "assistantBubble": [],
  "theme": [],
  "detail": [
    "border"
  ],
  "glass": [
    "glassAlpha",
    "glassFidelity",
    "glassSheenStrength",
    "settingsWindowBlur",
    "sidebarGlass"
  ],
  "corners": [],
  "font": [
    "textShadow"
  ]
};

const RESET_TABS = {
  "library": [
    "rotationEnabled",
    "rotationGroups",
    "pictureSlideSeconds"
  ],
  "appearance": [
    "settingsWindowTransparency",
    "border",
    "glassAlpha",
    "glassFidelity",
    "glassSheenStrength",
    "textShadow",
    "settingsWindowBlur",
    "sidebarGlass"
  ],
  "playback": [
    "scrim",
    "wallpaperBlur",
    "wallpaperOpacity",
    "chatVeil",
    "flip",
    "objectFit",
    "playbackRate",
    "sceneLive",
    "sceneLiveFps",
    "sceneRenderDpr",
    "sceneAutoQuality",
    "videoVolume",
    "videoAudioEnabled"
  ],
  "system": [
    "adapterTarget",
    "pauseOnHidden",
    "pauseOnBlur"
  ],
  "extensions": []
};

const RESET_TABS_EXCLUDED = [
  "id",
  "rotationSeconds",
  "rotationOrder",
  "hostOverlayEnabled",
  "glassEnabled",
  "glassBlur",
  "glassTintLight",
  "glassTintDark",
  "textColorEnabled",
  "sidebarTextColor",
  "chatTextColor",
  "inlineCodeTextColor",
  "inlineCodeBgAlpha",
  "sidebarHighlightAlpha",
  "followWeActive",
  "followWeMonitor",
  "launcherHidden",
  "launcherX",
  "launcherY",
  "userProps",
  "settingsVersion"
];

function sanitizePresetValues(raw) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const full = sanitizeFromSchema(Object.assign({}, src, { settingsVersion: SETTINGS_VERSION }), 'host');
  const out = {};
  for (const key of PROFILE_PRESET_KEYS) out[key] = full[key];
  return out;
}

const HEX_RE = /^#[0-9a-f]{6}$/i;

function readGlassColors(raw) {
  const out = { light: GLASS_COLOR_DEFAULT, dark: GLASS_COLOR_DEFAULT };
  if (typeof raw === 'string') {
    const v = raw.trim();
    if (HEX_RE.test(v)) { out.light = v; out.dark = v; }
    return out;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const light = typeof raw.light === 'string' && HEX_RE.test(raw.light.trim()) ? raw.light.trim() : null;
  const dark = typeof raw.dark === 'string' && HEX_RE.test(raw.dark.trim()) ? raw.dark.trim() : null;
  out.light = light || dark || out.light;
  out.dark = dark || light || out.dark;
  return out;
}

function panelGlassPair(sel) {
  const clean = (v) => (typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v.trim()) ? v.trim() : "");
  const raw = sel && sel.glassColor;
  if (typeof raw === "string") { const v = clean(raw); return { light: v, dark: v }; }
  if (!raw || typeof raw !== "object") return { light: "", dark: "" };
  const light = clean(raw.light) || clean(raw.dark);
  const dark = clean(raw.dark) || light;
  return { light, dark };
}

function clampNum(v, lo, hi, fallback) {
  return typeof v === 'number' && v >= lo && v <= hi ? v : fallback;
}

const ROTATION_INTERVAL_MIN = 1, ROTATION_INTERVAL_MAX = 1440;

const ROTATION_TRIGGER_VALUES = ['interval', 'videoEnd'];

function readRotationGroups(raw, fallbackInterval) {
  if (!Array.isArray(raw)) return [];
  const groups = [];
  for (const g of raw) {
    if (!g || typeof g !== 'object') continue;
    const id = typeof g.id === 'string' && g.id ? g.id : '';
    if (!id) continue;
    groups.push({
      id,
      name: typeof g.name === 'string' && g.name.trim() ? g.name.trim() : '轮播列表',
      interval: clampNum(g.interval, ROTATION_INTERVAL_MIN, ROTATION_INTERVAL_MAX, fallbackInterval),
      order: g.order === 'random' ? 'random' : 'sequence',

      trigger: ROTATION_TRIGGER_VALUES.includes(g.trigger) ? g.trigger : 'interval',
      wallpaperIds: Array.isArray(g.wallpaperIds)
        ? g.wallpaperIds.filter((x) => typeof x === 'string' && x)
        : [],
    });
  }
  return groups;
}

function readModeMap(raw, def) {
  const base = (def && typeof def === 'object' && !Array.isArray(def)) ? Object.assign({}, def) : {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof k !== 'string' || !k || k.length > 64) continue;
    if (v === 'inherit' || v === 'custom') base[k] = v;
  }
  return base;
}

function readUserProps(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof k !== 'string' || !k || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    const inner = {};
    for (const [n, val] of Object.entries(v)) {
      if (typeof n !== 'string' || !n) continue;
      if (typeof val === 'string') inner[n] = val.slice(0, 2000);
      else if (typeof val === 'number' || typeof val === 'boolean') inner[n] = val;
    }
    out[k] = inner;
  }
  return out;
}

function readLiveFailures(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof k === 'string' && k && (v === true || v === 'timeout' || v === 'stall')) out[k] = v;
  }
  return out;
}

function readOne(meta, raw, key, def) {
  const v = raw ? raw[key] : undefined;
  switch (meta.kind) {
    case 'num': return clampNum(v, meta.min, meta.max, def);
    case 'nullableInt': {
      if (typeof v !== 'number' || !Number.isFinite(v)) return def;
      const n = Math.min(meta.max, Math.max(meta.min, Math.round(v)));
      return n === 0 ? 0 : n;
    }
    case 'enum': return meta.values.includes(v) ? v : def;
    case 'boolTrue': return v !== false;
    case 'boolFalse': return v === true;
    case 'const': return def;
    case 'hex': return typeof v === 'string' && HEX_RE.test(v) ? v : def;
    case 'glassColors': return readGlassColors(v);
    case 'str': return typeof v === 'string' ? v : def;

    case 'extraSelectors': return sanitizeExtraGlassSelectors(v);
    case 'strArray': return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : def;

    case 'ratingSet': {

      if (typeof v === 'string') return (LEGACY_RATING_SETS[v] || def.slice()).slice();
      if (!Array.isArray(v)) return def.slice();
      const picked = RATING_TIER_VALUES.filter((tier) => v.includes(tier));
      return picked.length ? picked : def.slice();
    }

    case 'typeSet': {

      if (typeof v === 'string') return (LEGACY_TYPE_FILTERS[v] || def.slice()).slice();
      if (!Array.isArray(v)) return def.slice();
      const picked = TYPE_TIER_VALUES.filter((tier) => v.includes(tier));
      return picked.length ? picked : def.slice();
    }

    case 'thinkingFile': return typeof v === 'string' && THINKING_FILE_RE.test(v) ? v : def;
    case 'map': return (v && typeof v === 'object' && !Array.isArray(v)) ? Object.assign({}, v) : {};

    case 'modeMap': return readModeMap(v, def);
    case 'surfacePolicy': return Object.fromEntries(meta.ids.flatMap(id =>
      v && typeof v === 'object' && !Array.isArray(v) && Object.prototype.hasOwnProperty.call(v, id)
        && (v[id] === 'auto' || v[id] === 'native') ? [[id, v[id]]] : []));
    case 'disabledMap': return Object.fromEntries(meta.ids.flatMap(id =>
      v && typeof v === 'object' && !Array.isArray(v) && Object.prototype.hasOwnProperty.call(v, id)
        && v[id] === false ? [[id, false]] : []));
    case 'props': return readUserProps(v);
    case 'failures': return readLiveFailures(v);
    case 'groups': return readRotationGroups(v, 30);
    default: throw new Error('settings-schema: 未知 kind ' + meta.kind + '（键 ' + key + '）');
  }
}

function migrateSettings(raw) { return raw; }

function sanitizeFromSchema(raw, side) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {

    return side === 'host' ? null : Object.assign({ id: '' }, DEFAULTS);
  }
  const src = migrateSettings(raw);
  const out = {};
  for (const [key, meta] of Object.entries(KINDS)) {
    if (side === 'host' && CLIENT_ONLY.includes(key)) continue;
    const def = key === 'id' ? '' : DEFAULTS[key];
    out[key] = readOne(meta, src, key, def);
  }
  return out;
}

function serializeSettings(sel) {
  const s = sel && typeof sel === 'object' ? sel : {};
  const out = { id: typeof s.id === 'string' ? s.id : '' };
  for (const key of Object.keys(KINDS)) {
    if (key === 'id') continue;
    out[key] = s[key];
  }
  return out;
}

const SETTINGS_NAMESPACES = {
  "core": [
    "id",
    "rotationEnabled",
    "rotationGroups",
    "pictureSlideSeconds",
    "playbackRate",
    "videoVolume",
    "videoAudioEnabled",
    "sceneLive",
    "sceneLiveFps",
    "sceneRenderDpr",
    "sceneAutoQuality",
    "pauseOnHidden",
    "pauseOnBlur",
    "flip",
    "objectFit",
    "userProps",
    "rotationSeconds",
    "rotationOrder",
    "hostOverlayEnabled",
    "glassEnabled",
    "glassBlur",
    "glassTintLight",
    "glassTintDark",
    "textColorEnabled",
    "sidebarTextColor",
    "chatTextColor",
    "inlineCodeTextColor",
    "inlineCodeBgAlpha",
    "sidebarHighlightAlpha",
    "followWeActive",
    "followWeMonitor",
    "launcherHidden",
    "launcherX",
    "launcherY"
  ],
  "appearance": [
    "settingsWindowTransparency",
    "scrim",
    "chatVeil",
    "border",
    "wallpaperBlur",
    "wallpaperOpacity",
    "glassAlpha",
    "glassFidelity",
    "glassSheenStrength",
    "settingsWindowBlur",
    "sidebarGlass"
  ],
  "typeColor": [
    "textShadow"
  ],
  "media": [
    "adapterTarget"
  ]
};

const SETTINGS_NAMESPACE_NAMES = Object.keys(SETTINGS_NAMESPACES);

const SETTINGS_META_NAMESPACE = 'meta';
const SETTINGS_META_KEYS = ['settingsVersion'];

const SETTINGS_NAMESPACE_BY_KEY = (() => {
  const map = new Map();
  for (const ns of SETTINGS_NAMESPACE_NAMES) for (const key of SETTINGS_NAMESPACES[ns]) map.set(key, ns);
  for (const key of SETTINGS_META_KEYS) map.set(key, SETTINGS_META_NAMESPACE);
  return map;
})();

function settingsNamespaceOf(key) {
  return SETTINGS_NAMESPACE_BY_KEY.get(key) || '';
}
export {
  DEFAULTS, KINDS, DEFAULTS_ONLY, CLIENT_ONLY, RESET_MODULES, RESET_TABS, RESET_TABS_EXCLUDED,
  SIDEBAR_CORNER_RADIUS_VALUES,
  ADAPTER_TARGET_VALUES,

  sanitizeExtraGlassSelectors,
  FPS_CAP_VALUES, SCENE_LIVE_FPS_VALUES, SCENE_RENDER_DPR_VALUES,
  SWITCH_TRANSITION_VALUES, SWITCH_DIRS, SWITCH_SPEED_VALUES,
  ROTATION_INTERVAL_MIN, ROTATION_INTERVAL_MAX,
  clampNum,
  sanitizeFromSchema, serializeSettings, panelDefaults,

  GLASS_CHILDREN, childGlassKey, GLASS_MODE_DEFAULTS,

  panelGlassPair,

  PROFILE_PRESET_SCHEMA_TAG, GLASS_PRESET_TOMBSTONE_TAG,
  PROFILE_PRESET_KEYS, PRESET_EXCLUDED_KEYS,
  sanitizePresetValues, isGlassPresetId,
  SETTINGS_NAMESPACES, SETTINGS_NAMESPACE_NAMES, SETTINGS_META_NAMESPACE, SETTINGS_META_KEYS, settingsNamespaceOf,
};
