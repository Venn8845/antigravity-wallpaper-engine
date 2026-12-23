/**
 * Antigravity Wallpaper Engine — Aux Pane Sidecar Controller (Route B).
 *
 * Manages:
 *   - Host theme synchronization (via /preload.js `theme-change` CSS variables)
 *   - Real-time SSE sync with Antigravity main-window behind-UI overlay & WE watcher
 *   - Wallpaper Engine active monitor sync & auto-follow
 *   - Full-UI iOS Liquid Glass controls (blur, alpha, WCAG fidelity, sheen, tint, veil)
 *   - Live Wallpaper Stage (Scene via WebWallGL, Web via sandboxed WE shim,
 *     Video via Range/faststart <video>, Image & Picture Slideshow)
 *   - Theater / Ambient Mode with auto-dimming frosted HUD
 *   - Library filtering, pagination, drag-and-drop upload, 2-step delete
 *   - Appearance & playback settings persistence (GET/PUT /wallpaper-engine/settings)
 *   - WE project.json user properties editor (GET /wallpaper-engine/props/<token>)
 *   - Custom directory configuration & diagnostics viewer
 */
(() => {
'use strict';

/**
 * 面板的「API 源」必须是真正的 http 源，不能是宿主自定义协议。
 *
 * Aux Pane 面板被 Antigravity 以 `plugin://<plugin>--<name>-<port>/?token=…` 打开，
 * 这个 scheme 只服务插件包内的静态文件，**不会把请求代理到 sidecar 端口**：
 * 任何经它发出的 fetch/XHR/Image/EventSource 都会永久挂起（不报错、不超时，
 * 直到调用方自己 abort）。因此绝不能用 `location.origin` 当 API 源。
 *
 * 端口以 `<name>-<port>` 的形式编码在 plugin 主机名末尾（如
 * `antigravity-wallpaper-engine--wallpaper-52765` → 52765），据此还原回环地址。
 * 优先级：URL 显式 base → preload 注入的 sidecar 配置 → 同源 http(s) →
 * plugin 主机名端口 → 空（相对路径，仅静态托管场景可用）。
 *
 * @returns {string} 形如 `http://127.0.0.1:52765`，无法判定时为空串
 */
function resolveApiOrigin() {
  const isHttpOrigin = (o) => /^https?:\/\//i.test(String(o || ''));
  const fromPluginHost = (host) => {
    const m = /[-.](\d{2,5})$/i.exec(String(host || ''));
    return m ? `http://127.0.0.1:${m[1]}` : '';
  };
  try {
    const search = new URLSearchParams(window.location.search || '');
    const explicit = search.get('base') || search.get('origin') || '';
    if (isHttpOrigin(explicit)) return new URL(explicit).origin;
  } catch { /* ignore */ }
  try {
    const cfg = window.__ANTIGRAVITY_SIDECAR_CONFIG__;
    const cfgUrl = cfg && (cfg.url || cfg.origin || cfg.baseUrl);
    if (isHttpOrigin(cfgUrl)) return new URL(cfgUrl).origin;
  } catch { /* ignore */ }
  try {
    const loc = window.location;
    if (isHttpOrigin(loc.origin)) return loc.origin;
    // plugin://<plugin>--<name>-<port>/ → 还原 sidecar 回环端口
    if (loc.protocol === 'plugin:') {
      // `plugin:` 是自定义 scheme，不保证解析 hostname，故从 href 里取。
      const m = /^plugin:\/\/([^/?#]+)/i.exec(loc.href || '');
      const host = (loc.hostname || (m && m[1]) || '').replace(/:\d+$/, '');
      const origin = fromPluginHost(host);
      if (origin) return origin;
    }
  } catch { /* ignore */ }
  try {
    const cur = document.currentScript && document.currentScript.src;
    if (cur && isHttpOrigin(cur)) return new URL(cur).origin;
    if (document.baseURI && isHttpOrigin(document.baseURI)) return new URL(document.baseURI).origin;
  } catch { /* ignore */ }
  return '';
}

const API_ORIGIN = resolveApiOrigin();
const BASE = `${API_ORIGIN}/wallpaper-engine`;
const PAGE_SIZE = 24;

function resolveUrl(u) {
  if (!u) return '';
  if (/^(?:https?:|plugin:|data:|blob:)/i.test(u)) return u;
  return `${API_ORIGIN}${u.startsWith('/') ? '' : '/'}${u}`;
}

const TYPE_LABELS = {
  scene: '场景',
  video: '视频',
  web: '网页',
  image: '图片',
};

const DEFAULT_SETTINGS = {
  settingsVersion: 8,
  id: null,
  paused: false,
  hostOverlayEnabled: true,
  glassEnabled: true,
  glassBlur: 0,
  glassAlpha: 25,
  glassFidelity: 0,
  glassSheenStrength: 15,
  sidebarGlass: false,
  chatVeil: 0,
  border: 0,
  glassTintLight: '#ffffff',
  glassTintDark: '#0d1524',
  textColorEnabled: true,
  sidebarTextColor: '#e5e1e1',
  chatTextColor: '#ffffff',
  inlineCodeTextColor: '#14a4e1',
  inlineCodeBgAlpha: 20,
  sidebarHighlightAlpha: 15,
  settingsWindowBlur: 60,
  textShadow: false,
  followWeActive: false,
  followWeMonitor: 'Monitor0',
  wallpaperBlur: 0,
  scrim: 0.3,
  wallpaperOpacity: 0,
  objectFit: 'cover',
  flip: false,
  sceneLive: true,
  sceneLiveFps: 30,
  sceneRenderDpr: 0.75,
  playbackRate: 1,
  videoAudioEnabled: false,
  videoVolume: 0.5,
  pauseOnHidden: true,
  pauseOnBlur: true,
  rotationEnabled: false,
  rotationSeconds: 300,
  rotationOrder: 'sequential',
  pictureSlideSeconds: 0,
  userProps: {},
  launcherHidden: false,
  launcherX: null,
  launcherY: null,
};

const PRESET_VISUAL_KEYS = [
  'glassEnabled', 'sidebarGlass', 'glassBlur', 'glassAlpha', 'glassFidelity',
  'glassSheenStrength', 'chatVeil', 'border', 'inlineCodeBgAlpha', 'sidebarHighlightAlpha',
  'settingsWindowBlur', 'glassTintLight', 'glassTintDark',
  'textColorEnabled', 'sidebarTextColor', 'chatTextColor', 'inlineCodeTextColor', 'textShadow',
  'wallpaperBlur', 'scrim', 'wallpaperOpacity', 'objectFit', 'flip',
];

const TEXT_COLOR_PRESETS = {
  pureWhite: { textColorEnabled: true, sidebarTextColor: '#e5e7eb', chatTextColor: '#ffffff', inlineCodeTextColor: '#38bdf8', textShadow: true },
  warmIvory: { textColorEnabled: true, sidebarTextColor: '#e7e5e4', chatTextColor: '#f5f5f4', inlineCodeTextColor: '#fb923c', textShadow: true },
  iceBlue: { textColorEnabled: true, sidebarTextColor: '#e2e8f0', chatTextColor: '#f8fafc', inlineCodeTextColor: '#34d399', textShadow: true },
  darkInk: { textColorEnabled: true, sidebarTextColor: '#1e293b', chatTextColor: '#0f172a', inlineCodeTextColor: '#2563eb', textShadow: true },
};

const state = {
  settings: { ...DEFAULT_SETTINGS },
  inventory: { wallpapers: [], total: 0, installDir: null, uploadDir: '', cacheDir: '', weAssetsAvailable: false },
  health: null,
  weActive: null,
  hostOverlayConnected: false,
  hostOverlayCount: 0,
  manualPaused: false,
  sseConnected: false,
  healthInputsInit: false,
  healthPollTimer: 0,
  sse: null,
  sseReconnectTimer: 0,
  lastLocalSaveAt: 0,
  pendingPatch: null,
  customDirs: [],
  filter: 'all',
  search: '',
  searchTimer: 0,
  libraryRenderKey: null,
  page: 0,
  activeTab: 'library',
  armedDeleteId: null,
  armedDeleteTimer: 0,
  presets: [],
  defaultPresetId: 'default',
  selectedPresetId: 'default',
  armedPresetDeleteId: null,
  armedPresetDeleteTimer: 0,
  rotationTimer: 0,
  saveTimer: 0,
  unloading: false,
  propsData: null,
  dirModalTarget: null,
  dirModalCurrent: '',
  dirModalParent: null,
};

// ── Auth-aware fetch helpers ─────────────────────────────────────────────────
function sidecarToken() {
  try {
    const cfg = window.__ANTIGRAVITY_SIDECAR_CONFIG__;
    if (cfg && typeof cfg.token === 'string' && cfg.token) return cfg.token;
    const rawSearch = typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__
      ? window.__ANTIGRAVITY_SIDECAR_SEARCH__
      : window.location.search || '';
    const q = rawSearch.startsWith('?') ? rawSearch : `?${rawSearch}`;
    return new URLSearchParams(q).get('token') || '';
  } catch {
    return '';
  }
}

function fetchWithTimeout(fn, url, options = {}, timeoutMs = 8000) {
  if (options.signal || typeof AbortController !== 'function' || !timeoutMs) {
    return fn(url, options);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  return Promise.resolve(fn(url, { ...options, signal: ctrl.signal }))
    .finally(() => clearTimeout(timer));
}

async function apiFetch(url, options = {}) {
  const opts = { ...options };
  const timeoutMs = opts.timeoutMs === undefined ? 8000 : opts.timeoutMs;
  delete opts.timeoutMs;
  const headers = new Headers(opts.headers || {});
  const token = sidecarToken();
  if (token && !headers.has('X-Sidecar-Token')) {
    headers.set('X-Sidecar-Token', token);
  }
  opts.headers = headers;
  return fetchWithTimeout(fetch, resolveUrl(url), opts, timeoutMs);
}

async function apiJson(url, options = {}) {
  const opts = { ...options };
  const timeoutMs = opts.timeoutMs === undefined ? 8000 : opts.timeoutMs;
  delete opts.timeoutMs;
  const resolved = resolveUrl(url);
  const headers = new Headers(opts.headers || {});
  if (opts.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json; charset=utf-8');
  }
  opts.headers = headers;
  // Prefer official preload.js `window.sidecar.fetch` so closed-over X-Sidecar-Token
  // is attached on both mutations and authenticated GET routes under `plugin://`.
  const runner = (window.sidecar && typeof window.sidecar.fetch === 'function')
    ? (u, o) => window.sidecar.fetch(u, o)
    : (u, o) => apiFetch(u, o);
  const res = await fetchWithTimeout(runner, resolved, opts, timeoutMs);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) {
    const msg = (data && (data.error || data.message)) || `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

// ── Host Theme Sync (Antigravity /preload.js) ────────────────────────────────
function parseRgbColor(str) {
  const s = String(str || '').trim();
  if (!s || s === 'transparent') return null;
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(s);
  if (hex) {
    let h = hex[1];
    if (h.length === 3 || h.length === 4) {
      h = h.split('').map((c) => c + c).join('');
    }
    const alpha = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
    if (alpha < 0.2) return null;
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  const rgb = /rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?/i.exec(s);
  if (rgb) {
    let alpha = 1;
    if (rgb[4] !== undefined) {
      alpha = rgb[4].endsWith('%') ? parseFloat(rgb[4]) / 100 : Number(rgb[4]);
    }
    if (Number.isFinite(alpha) && alpha < 0.2) return null;
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  }
  return null;
}

function resolveCssColorToRgb(raw) {
  const direct = parseRgbColor(raw);
  if (direct) return direct;
  if (!raw || !document.body) return null;
  try {
    const probe = document.createElement('span');
    probe.style.display = 'none';
    probe.style.color = raw;
    document.body.appendChild(probe);
    const computed = getComputedStyle(probe).color;
    probe.remove();
    return parseRgbColor(computed);
  } catch {
    return null;
  }
}

let hostPanelGlassOverride = null;

function isEmbeddedPanel() {
  try {
    const q = new URLSearchParams(window.location.search || '');
    if (q.get('embed') === 'glass') return true;
  } catch { /* ignore */ }
  try {
    return Boolean(window.top && window.self !== window.top);
  } catch {
    return true;
  }
}

function syncPanelGlassAppearance() {
  const html = document.documentElement;
  if (!html || typeof html.setAttribute !== 'function') return;
  const embedded = isEmbeddedPanel();
  const glassAllowed = state.settings.hostOverlayEnabled !== false && state.settings.glassEnabled !== false;
  const enabled = hostPanelGlassOverride !== null ? Boolean(hostPanelGlassOverride) : Boolean(embedded && glassAllowed);
  if (enabled) html.setAttribute('data-panel-glass', 'on');
  else html.removeAttribute('data-panel-glass');
  const isLight = html.getAttribute('data-color-scheme') === 'light';
  const tint = isLight
    ? (state.settings.glassTintLight || DEFAULT_SETTINGS.glassTintLight)
    : (state.settings.glassTintDark || DEFAULT_SETTINGS.glassTintDark);
  if (/^#[0-9a-f]{6}$/i.test(tint) && html.style && typeof html.style.setProperty === 'function') {
    html.style.setProperty('--we-glass-tint', tint);
  }
}

function syncColorSchemeFromHost() {
  try {
    const hostBg = document.documentElement.style.getPropertyValue('--background').trim();
    const rgb = hostBg ? resolveCssColorToRgb(hostBg) : null;
    if (!rgb) {
      let queryTheme = '';
      try {
        queryTheme = new URLSearchParams(window.location.search || '').get('theme') || '';
      } catch { /* ignore */ }
      if (queryTheme === 'dark' || queryTheme === 'light') {
        document.documentElement.setAttribute('data-color-scheme', queryTheme);
        syncPanelGlassAppearance();
        return;
      }
      const dark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
      document.documentElement.setAttribute('data-color-scheme', dark ? 'dark' : 'light');
      syncPanelGlassAppearance();
      return;
    }
    const lum = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
    document.documentElement.setAttribute('data-color-scheme', lum < 0.5 ? 'dark' : 'light');
  } catch { /* keep default */ }
  syncPanelGlassAppearance();
}

window.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'theme-change') {
    if (event.source && window.parent && event.source !== window.parent) return;
    if (event.origin && event.origin !== 'null' && event.origin !== window.location.origin &&
        !(API_ORIGIN && event.origin === API_ORIGIN) &&
        !/^(?:https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$|(?:plugin|antigravity|app|file|vscode-webview):\/\/)/i.test(event.origin)) {
      return;
    }
    const payload = event.data.payload;
    if (payload && typeof payload.panelGlass === 'boolean') {
      hostPanelGlassOverride = payload.panelGlass;
    }
    if (payload && !state.saveTimer) {
      if (/^#[0-9a-f]{6}$/i.test(payload.tintDark || '')) {
        state.settings.glassTintDark = payload.tintDark;
      }
      if (/^#[0-9a-f]{6}$/i.test(payload.tintLight || '')) {
        state.settings.glassTintLight = payload.tintLight;
      }
    }
    setTimeout(syncColorSchemeFromHost, 0);
  }
});

// ── DOM References ───────────────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);
const els = {
  app: $('app'),
  stageDisc: $('stage-disc'),
  stageDiscCover: $('stage-disc-cover'),
  stageDiscImg: $('stage-disc-img'),
  stageDiscEmpty: $('stage-disc-empty'),
  stageTitle: $('stage-title'),
  stageSub: $('stage-sub'),
  btnPrev: $('btn-prev'),
  btnPause: $('btn-pause'),
  btnNext: $('btn-next'),
  btnMute: $('btn-mute'),
  btnClear: $('btn-clear'),
  hostDot: $('host-dot'),
  hostBarText: $('host-bar-text'),
  ctlHostOverlay: $('ctl-host-overlay'),
  weActiveSummary: $('we-active-summary'),
  ctlWeMonitor: $('ctl-we-monitor'),
  btnWeSync: $('btn-we-sync'),
  ctlWeFollow: $('ctl-we-follow'),
  searchInput: $('search-input'),
  btnRefresh: $('btn-refresh'),
  btnUpload: $('btn-upload'),
  uploadInput: $('upload-file-input'),
  typeFilters: $('type-filters'),
  libraryMeta: $('library-meta'),
  libraryGrid: $('library-grid'),
  libraryEmpty: $('library-empty'),
  libraryEmptyHint: $('library-empty-hint'),
  btnEmptyUpload: $('btn-empty-upload'),
  btnEmptySettings: $('btn-empty-settings'),
  libraryPager: $('library-pager'),
  btnPagePrev: $('btn-page-prev'),
  btnPageNext: $('btn-page-next'),
  pagerInfo: $('pager-info'),
  presetChips: $('preset-chips'),
  inputPresetName: $('input-preset-name'),
  btnPresetSaveNew: $('btn-preset-save-new'),
  btnPresetOverwrite: $('btn-preset-overwrite'),
  btnPresetSetDefault: $('btn-preset-set-default'),
  btnPresetDelete: $('btn-preset-delete'),
  presetHint: $('preset-hint'),
  ctlGlassOn: $('ctl-glass-on'),
  ctlSidebarGlass: $('ctl-sidebar-glass'),
  ctlGlassBlur: $('ctl-glass-blur'),
  valGlassBlur: $('val-glass-blur'),
  ctlGlassAlpha: $('ctl-glass-alpha'),
  valGlassAlpha: $('val-glass-alpha'),
  ctlGlassFidelity: $('ctl-glass-fidelity'),
  valGlassFidelity: $('val-glass-fidelity'),
  ctlGlassSheen: $('ctl-glass-sheen'),
  valGlassSheen: $('val-glass-sheen'),
  ctlChatVeil: $('ctl-chat-veil'),
  valChatVeil: $('val-chat-veil'),
  ctlGlassBorder: $('ctl-glass-border'),
  valGlassBorder: $('val-glass-border'),
  ctlInlineCodeBgAlpha: $('ctl-inline-code-bg-alpha'),
  valInlineCodeBgAlpha: $('val-inline-code-bg-alpha'),
  ctlSidebarHighlightAlpha: $('ctl-sidebar-highlight-alpha'),
  valSidebarHighlightAlpha: $('val-sidebar-highlight-alpha'),
  ctlSettingsBlur: $('ctl-settings-blur'),
  valSettingsBlur: $('val-settings-blur'),
  ctlTintLight: $('ctl-tint-light'),
  ctlTintDark: $('ctl-tint-dark'),
  ctlTextColorOn: $('ctl-text-color-on'),
  ctlSidebarTextColor: $('ctl-sidebar-text-color'),
  ctlChatTextColor: $('ctl-chat-text-color'),
  ctlInlineCodeTextColor: $('ctl-inline-code-text-color'),
  textColorPresets: $('text-color-presets'),
  ctlTextShadow: $('ctl-text-shadow'),
  ctlBlur: $('ctl-blur'),
  valBlur: $('val-blur'),
  ctlScrim: $('ctl-scrim'),
  valScrim: $('val-scrim'),
  ctlOpacity: $('ctl-opacity'),
  valOpacity: $('val-opacity'),
  ctlFit: $('ctl-fit'),
  ctlFlip: $('ctl-flip'),
  ctlSceneLive: $('ctl-scene-live'),
  ctlSceneFps: $('ctl-scene-fps'),
  ctlSceneDpr: $('ctl-scene-dpr'),
  ctlRate: $('ctl-rate'),
  ctlMuted: $('ctl-muted'),
  ctlVolume: $('ctl-volume'),
  valVolume: $('val-volume'),
  ctlPauseHidden: $('ctl-pause-hidden'),
  ctlPauseBlur: $('ctl-pause-blur'),
  ctlRotateOn: $('ctl-rotate-on'),
  ctlRotateSec: $('ctl-rotate-sec'),
  ctlRotateOrder: $('ctl-rotate-order'),
  ctlSlideSec: $('ctl-slide-sec'),
  btnResetAppearance: $('btn-reset-appearance'),
  propsContainer: $('props-container'),
  healthList: $('health-list'),
  inputSteamRoot: $('input-steam-root'),
  btnBrowseSteam: $('btn-browse-steam'),
  inputCustomDir: $('input-custom-dir'),
  btnBrowseCustom: $('btn-browse-custom'),
  btnAddCustom: $('btn-add-custom'),
  customDirsList: $('custom-dirs-list'),
  btnSaveRoots: $('btn-save-roots'),
  inputWeAssets: $('input-we-assets'),
  btnBrowseAssets: $('btn-browse-assets'),
  btnSaveAssets: $('btn-save-assets'),
  weAssetsHint: $('we-assets-hint'),
  btnRefreshDiag: $('btn-refresh-diag'),
  diagOutput: $('diag-output'),
  dirModal: $('dir-modal'),
  dirModalTitle: $('dir-modal-title'),
  dirModalClose: $('dir-modal-close'),
  dirModalUp: $('dir-modal-up'),
  dirModalCurrent: $('dir-modal-current'),
  dirModalList: $('dir-modal-list'),
  dirModalCancel: $('dir-modal-cancel'),
  dirModalSelect: $('dir-modal-select'),
  dropOverlay: $('drop-overlay'),
  toast: $('toast'),
};

let toastTimer = 0;
function showToast(msg, ms = 2400) {
  els.toast.textContent = String(msg || '');
  els.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.add('hidden'), ms);
}

function currentWallpaper() {
  if (!state.settings.id) return null;
  return (state.inventory.wallpapers || []).find((w) => w.id === state.settings.id) || null;
}

function filteredWallpapers() {
  const list = state.inventory.wallpapers || [];
  const q = state.search.trim().toLowerCase();
  return list.filter((w) => {
    if (state.filter === 'own' && !w.own) return false;
    if (!['all', 'own'].includes(state.filter) && w.type !== state.filter) return false;
    if (!q) return true;
    return String(w.title || '').toLowerCase().includes(q) || String(w.id || '').toLowerCase().includes(q);
  });
}

// ── Settings Persistence ─────────────────────────────────────────────────────
const ROTATION_KEYS = new Set(['rotationEnabled', 'rotationSeconds', 'rotationOrder', 'hostOverlayEnabled']);

function clampSettingsPatch(rawPatch) {
  const payload = { settingsVersion: 8 };
  const clamp = (v, lo, hi, fb) => Math.max(lo, Math.min(hi, Number.isFinite(Number(v)) ? Number(v) : fb));
  for (const [k, v] of Object.entries(rawPatch)) {
    switch (k) {
      case 'launcherHidden': payload.launcherHidden = v === true; break;
      case 'launcherX': case 'launcherY':
        payload[k] = typeof v === 'number' && Number.isFinite(v) ? Math.round(clamp(v, 0, 16384, 0)) : null; break;
      case 'id': payload.id = v ? String(v) : ''; break;
      case 'hostOverlayEnabled': payload.hostOverlayEnabled = v !== false; break;
      case 'glassEnabled': payload.glassEnabled = v !== false; break;
      case 'sidebarGlass': payload.sidebarGlass = Boolean(v); break;
      case 'glassBlur': payload.glassBlur = clamp(v, 0, 40, DEFAULT_SETTINGS.glassBlur); break;
      case 'glassAlpha': payload.glassAlpha = clamp(v, 0, 100, DEFAULT_SETTINGS.glassAlpha); break;
      case 'glassFidelity': payload.glassFidelity = clamp(v, 0, 100, DEFAULT_SETTINGS.glassFidelity); break;
      case 'glassSheenStrength': payload.glassSheenStrength = clamp(v, 0, 100, DEFAULT_SETTINGS.glassSheenStrength); break;
      case 'chatVeil': payload.chatVeil = clamp(v, 0, 90, DEFAULT_SETTINGS.chatVeil); break;
      case 'border': payload.border = clamp(v, 0, 1, DEFAULT_SETTINGS.border); break;
      case 'glassTintLight': payload.glassTintLight = v || DEFAULT_SETTINGS.glassTintLight; break;
      case 'glassTintDark': payload.glassTintDark = v || DEFAULT_SETTINGS.glassTintDark; break;
      case 'textColorEnabled': payload.textColorEnabled = Boolean(v); break;
      case 'sidebarTextColor': payload.sidebarTextColor = v || DEFAULT_SETTINGS.sidebarTextColor; break;
      case 'chatTextColor': payload.chatTextColor = v || DEFAULT_SETTINGS.chatTextColor; break;
      case 'inlineCodeTextColor': payload.inlineCodeTextColor = v || DEFAULT_SETTINGS.inlineCodeTextColor; break;
      case 'inlineCodeBgAlpha': payload.inlineCodeBgAlpha = clamp(v, 0, 100, DEFAULT_SETTINGS.inlineCodeBgAlpha); break;
      case 'sidebarHighlightAlpha': payload.sidebarHighlightAlpha = clamp(v, 0, 100, DEFAULT_SETTINGS.sidebarHighlightAlpha); break;
      case 'settingsWindowBlur': payload.settingsWindowBlur = clamp(v, 0, 60, DEFAULT_SETTINGS.settingsWindowBlur); break;
      case 'textShadow': payload.textShadow = Boolean(v); break;
      case 'followWeActive': payload.followWeActive = Boolean(v); break;
      case 'followWeMonitor': payload.followWeMonitor = v || 'Monitor0'; break;
      case 'wallpaperBlur': payload.wallpaperBlur = clamp(v, 0, 60, 0); break;
      case 'scrim': payload.scrim = clamp(v, 0, 1, DEFAULT_SETTINGS.scrim); break;
      case 'wallpaperOpacity': payload.wallpaperOpacity = clamp(v, 0, 90, 0); break;
      case 'objectFit': payload.objectFit = v || 'cover'; break;
      case 'flip': payload.flip = Boolean(v); break;
      case 'sceneLive': payload.sceneLive = Boolean(v); break;
      case 'sceneLiveFps': payload.sceneLiveFps = Number(v) || 30; break;
      case 'sceneRenderDpr': payload.sceneRenderDpr = [0, 0.5, 0.75, 1].includes(Number(v)) ? Number(v) : 0.75; break;
      case 'playbackRate': payload.playbackRate = clamp(v, 0.5, 2, 1); break;
      case 'videoAudioEnabled': payload.videoAudioEnabled = Boolean(v); break;
      case 'videoVolume': payload.videoVolume = clamp(v, 0, 1, DEFAULT_SETTINGS.videoVolume); break;
      case 'pauseOnHidden': payload.pauseOnHidden = Boolean(v); break;
      case 'pauseOnBlur': payload.pauseOnBlur = Boolean(v); break;
      case 'rotationEnabled': payload.rotationEnabled = Boolean(v); break;
      case 'rotationSeconds': payload.rotationSeconds = clamp(v, 10, 86400, 300); break;
      case 'rotationOrder': payload.rotationOrder = v === 'random' ? 'random' : 'sequential'; break;
      case 'pictureSlideSeconds': payload.pictureSlideSeconds = clamp(v, 0, 3600, 0); break;
      case 'userProps': payload.userProps = v && typeof v === 'object' ? v : {}; break;
      default: break;
    }
  }
  return payload;
}

function flushPendingSettings({ keepalive = false } = {}) {
  clearTimeout(state.saveTimer);
  state.saveTimer = 0;
  const rawPatch = state.pendingPatch;
  state.pendingPatch = null;
  if (!rawPatch || !Object.keys(rawPatch).length) return Promise.resolve(null);
  state.lastLocalSaveAt = Date.now();
  const payload = clampSettingsPatch(rawPatch);
  if (keepalive) {
    const resolved = resolveUrl(`${BASE}/settings`);
    const body = JSON.stringify(payload);
    const headers = { 'Content-Type': 'application/json; charset=utf-8' };
    const token = sidecarToken();
    if (token) headers['X-Sidecar-Token'] = token;
    const runner = (window.sidecar && typeof window.sidecar.fetch === 'function')
      ? (u, o) => window.sidecar.fetch(u, o)
      : (u, o) => fetch(u, o);
    return Promise.resolve(runner(resolved, { method: 'PUT', headers, body, keepalive: true })).catch(() => null);
  }
  return apiJson(`${BASE}/settings`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

function queueSaveSettings(patch, opts = {}) {
  Object.assign(state.settings, patch);
  state.pendingPatch = Object.assign(state.pendingPatch || {}, patch);
  if (opts.valEl && opts.valText !== undefined) {
    opts.valEl.textContent = opts.valText;
  }
  if (!opts.skipFullSync) {
    syncControlsFromState();
  }
  if (Object.keys(patch).some((k) => ROTATION_KEYS.has(k))) {
    syncRotationTimer();
  }

  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(() => {
    void flushPendingSettings().catch((err) => {
      showToast(`保存设置失败：${err.message}`);
    });
  }, 180);
}

async function saveSettingsNow(patch) {
  Object.assign(state.settings, patch);
  state.pendingPatch = Object.assign(state.pendingPatch || {}, patch);
  syncControlsFromState();
  if (Object.keys(patch).some((k) => ROTATION_KEYS.has(k))) {
    syncRotationTimer();
  }
  return flushPendingSettings();
}

function syncControlsFromState() {
  const s = state.settings;
  const blurPx = Math.round(Number(s.wallpaperBlur) || 0);
  const scrimPct = Math.round(Math.max(0, Math.min(1, Number(s.scrim) || 0)) * 100);
  const opacityPct = Math.round(100 - Math.max(0, Math.min(90, Number(s.wallpaperOpacity) || 0)));
  const volPct = Math.round(Math.max(0, Math.min(1, Number(s.videoVolume) || 0)) * 100);
  const isMuted = !s.videoAudioEnabled;

  const glassBlurPx = Math.round(Math.max(0, Math.min(40, Number(s.glassBlur ?? DEFAULT_SETTINGS.glassBlur))));
  const glassAlphaPct = Math.round(Math.max(0, Math.min(100, Number(s.glassAlpha ?? DEFAULT_SETTINGS.glassAlpha))));
  const glassFidelityPct = Math.round(Math.max(0, Math.min(100, Number(s.glassFidelity ?? DEFAULT_SETTINGS.glassFidelity))));
  const glassSheenPct = Math.round(Math.max(0, Math.min(100, Number(s.glassSheenStrength ?? DEFAULT_SETTINGS.glassSheenStrength))));
  const chatVeilPct = Math.round(Math.max(0, Math.min(90, Number(s.chatVeil ?? DEFAULT_SETTINGS.chatVeil))));
  const borderPct = Math.round(Math.max(0, Math.min(1, Number(s.border ?? DEFAULT_SETTINGS.border))) * 100);
  const inlineCodeBgPct = Math.round(Math.max(0, Math.min(100, Number(s.inlineCodeBgAlpha ?? DEFAULT_SETTINGS.inlineCodeBgAlpha))));
  const sidebarHighlightPct = Math.round(Math.max(0, Math.min(100, Number(s.sidebarHighlightAlpha ?? DEFAULT_SETTINGS.sidebarHighlightAlpha))));
  const settingsBlurPx = Math.round(Math.max(0, Math.min(60, Number(s.settingsWindowBlur ?? DEFAULT_SETTINGS.settingsWindowBlur))));

  $('ctl-launcher-visible').checked = !s.launcherHidden;
  els.ctlHostOverlay.checked = s.hostOverlayEnabled !== false;
  els.ctlWeFollow.checked = Boolean(s.followWeActive);
  if (s.followWeMonitor && Array.from(els.ctlWeMonitor.options).some((o) => o.value === s.followWeMonitor)) {
    els.ctlWeMonitor.value = s.followWeMonitor;
  }

  els.ctlGlassOn.checked = s.glassEnabled !== false;
  els.ctlSidebarGlass.checked = Boolean(s.sidebarGlass);
  els.ctlGlassBlur.value = String(glassBlurPx);
  els.valGlassBlur.textContent = `${glassBlurPx} px`;
  els.ctlGlassAlpha.value = String(glassAlphaPct);
  els.valGlassAlpha.textContent = `${glassAlphaPct}%`;
  els.ctlGlassFidelity.value = String(glassFidelityPct);
  els.valGlassFidelity.textContent = `${glassFidelityPct}%`;
  els.ctlGlassSheen.value = String(glassSheenPct);
  els.valGlassSheen.textContent = `${glassSheenPct}%`;
  els.ctlChatVeil.value = String(chatVeilPct);
  els.valChatVeil.textContent = `${chatVeilPct}%`;
  els.ctlGlassBorder.value = String(borderPct);
  els.valGlassBorder.textContent = `${borderPct}%`;
  els.ctlInlineCodeBgAlpha.value = String(inlineCodeBgPct);
  els.valInlineCodeBgAlpha.textContent = `${inlineCodeBgPct}%`;
  els.ctlSidebarHighlightAlpha.value = String(sidebarHighlightPct);
  els.valSidebarHighlightAlpha.textContent = `${sidebarHighlightPct}%`;
  els.ctlSettingsBlur.value = String(settingsBlurPx);
  els.valSettingsBlur.textContent = `${settingsBlurPx} px`;
  els.ctlTintLight.value = /^#[0-9a-f]{6}$/i.test(s.glassTintLight || '') ? s.glassTintLight : DEFAULT_SETTINGS.glassTintLight;
  els.ctlTintDark.value = /^#[0-9a-f]{6}$/i.test(s.glassTintDark || '') ? s.glassTintDark : DEFAULT_SETTINGS.glassTintDark;
  els.ctlTextColorOn.checked = Boolean(s.textColorEnabled);
  els.ctlSidebarTextColor.value = /^#[0-9a-f]{6}$/i.test(s.sidebarTextColor || '') ? s.sidebarTextColor : DEFAULT_SETTINGS.sidebarTextColor;
  els.ctlChatTextColor.value = /^#[0-9a-f]{6}$/i.test(s.chatTextColor || '') ? s.chatTextColor : DEFAULT_SETTINGS.chatTextColor;
  els.ctlInlineCodeTextColor.value = /^#[0-9a-f]{6}$/i.test(s.inlineCodeTextColor || '') ? s.inlineCodeTextColor : DEFAULT_SETTINGS.inlineCodeTextColor;
  els.ctlTextShadow.checked = Boolean(s.textShadow);

  els.ctlBlur.value = String(blurPx);
  els.valBlur.textContent = `${blurPx} px`;
  els.ctlScrim.value = String(scrimPct);
  els.valScrim.textContent = `${scrimPct}%`;
  els.ctlOpacity.value = String(opacityPct);
  els.valOpacity.textContent = `${opacityPct}%`;
  els.ctlFit.value = s.objectFit || 'cover';
  els.ctlFlip.checked = Boolean(s.flip);
  els.ctlSceneLive.checked = Boolean(s.sceneLive);
  els.ctlSceneFps.value = String(s.sceneLiveFps || 30);
  if (els.ctlSceneDpr) els.ctlSceneDpr.value = String(s.sceneRenderDpr ?? 0.75);
  els.ctlRate.value = String(s.playbackRate || 1);
  els.ctlMuted.checked = isMuted;
  els.ctlVolume.value = String(volPct);
  els.valVolume.textContent = `${volPct}%`;
  els.ctlPauseHidden.checked = Boolean(s.pauseOnHidden);
  els.ctlPauseBlur.checked = Boolean(s.pauseOnBlur);
  els.ctlRotateOn.checked = Boolean(s.rotationEnabled);
  els.ctlRotateSec.value = String(s.rotationSeconds || 300);
  els.ctlRotateOrder.value = s.rotationOrder || 'sequential';
  els.ctlSlideSec.value = String(s.pictureSlideSeconds || 0);

  els.btnMute.textContent = isMuted ? '🔇' : '🔊';
  syncPanelGlassAppearance();
  renderPauseButton();
  renderHostBar();
}

function renderPauseButton() {
  if (!els.btnPause) return;
  const paused = Boolean(state.manualPaused);
  els.btnPause.textContent = paused ? '▶' : '⏸';
  els.btnPause.classList.toggle('active', paused);
  els.btnPause.title = paused
    ? '恢复主窗口动态壁纸 (Ctrl+Shift+Alt+W)'
    : '暂停主窗口动态壁纸 (Ctrl+Shift+Alt+W)';
  syncStagePlaybackState();
}

async function toggleMainPlaybackPause() {
  const next = !state.manualPaused;
  state.manualPaused = next;
  renderPauseButton();
  try {
    const res = await apiJson(`${BASE}/playback`, {
      method: 'POST',
      body: JSON.stringify({ paused: next }),
    });
    if (res && typeof res.paused === 'boolean') {
      state.manualPaused = res.paused;
      renderPauseButton();
    }
    showToast(state.manualPaused ? '已暂停主窗口动态壁纸' : '已恢复主窗口动态壁纸');
  } catch (err) {
    state.manualPaused = !next;
    renderPauseButton();
    showToast(`暂停切换失败：${err.message}`);
  }
}

function syncHealthPollTimer() {
  if (state.hostOverlayConnected || state.sseConnected) {
    if (state.healthPollTimer) {
      clearInterval(state.healthPollTimer);
      state.healthPollTimer = 0;
    }
    return;
  }
  if (!state.healthPollTimer) {
    state.healthPollTimer = setInterval(() => {
      if (!document.hidden) void loadHealth(false);
    }, 2500);
  }
}

function renderHostBar() {
  const connected = Boolean(state.hostOverlayConnected);
  const enabled = state.settings.hostOverlayEnabled !== false;
  els.hostDot.classList.toggle('ok', connected && enabled);
  els.hostDot.classList.toggle('warn', !(connected && enabled));
  if (connected) {
    els.hostBarText.textContent = enabled
      ? `主窗口壁纸与毛玻璃已生效（${state.hostOverlayCount || 1} 窗口）`
      : '主窗口已连接（已临时关闭背景显示）';
    els.hostBarText.title = '';
  } else {
    els.hostBarText.textContent = '主窗口未注入（运行安装器点「立即安装」启用）';
    els.hostBarText.title = '双击「Antigravity壁纸引擎安装器.exe」点击「立即安装」，即可自动部署并启用全界面壁纸与液态玻璃';
  }
  syncHealthPollTimer();
}

function renderWeLinkCard() {
  const info = state.weActive;
  if (!info || !info.ok || !Array.isArray(info.monitors) || !info.monitors.length) {
    els.weActiveSummary.textContent = '未检测到 Wallpaper Engine 正在使用的壁纸配置';
    els.btnWeSync.disabled = true;
    return;
  }

  const wantMonitor = state.settings.followWeMonitor || (info.active && info.active.monitor) || info.monitors[0].monitor;
  const prevVal = els.ctlWeMonitor.value;
  els.ctlWeMonitor.innerHTML = '';
  for (const m of info.monitors) {
    const opt = document.createElement('option');
    opt.value = m.monitor;
    opt.textContent = m.monitor;
    els.ctlWeMonitor.appendChild(opt);
  }
  const chosen = info.monitors.find((m) => m.monitor === wantMonitor)
    || info.monitors.find((m) => m.monitor === prevVal)
    || info.monitors[0];
  els.ctlWeMonitor.value = chosen.monitor;

  if (chosen.matched) {
    els.weActiveSummary.textContent = `${chosen.monitor}: ${chosen.title || chosen.wallpaperId}`;
    els.weActiveSummary.title = chosen.rawPath || '';
    els.btnWeSync.disabled = false;
  } else {
    els.weActiveSummary.textContent = `${chosen.monitor}: 未在本地库中匹配（${chosen.folderKey || '未知'}）`;
    els.weActiveSummary.title = chosen.rawPath || '';
    els.btnWeSync.disabled = true;
  }
}

async function loadWeActive() {
  try {
    state.weActive = await apiJson(`${BASE}/we-active`);
    renderWeLinkCard();
  } catch {
    state.weActive = null;
    renderWeLinkCard();
  }
}

async function syncWeActive(silent = false) {
  const monitor = els.ctlWeMonitor.value || state.settings.followWeMonitor || 'Monitor0';
  els.btnWeSync.disabled = true;
  try {
    const data = await apiJson(`${BASE}/we-sync`, {
      method: 'POST',
      body: JSON.stringify({ monitor }),
    });
    if (data && data.info) state.weActive = data.info;
    if (data && data.settings) {
      const partial = {};
      if (data.settings.id !== undefined) partial.id = data.settings.id;
      if (data.settings.followWeMonitor !== undefined) partial.followWeMonitor = data.settings.followWeMonitor;
      Object.assign(state.settings, partial);
      syncControlsFromState();
      renderStage();
      renderLibrary();
      if (state.activeTab === 'props') void loadWallpaperProps();
    }
    renderWeLinkCard();
    if (!silent) showToast(`已同步 WE ${monitor}：${data.synced?.title || data.synced?.wallpaperId || '成功'}`);
  } catch (err) {
    if (!silent) showToast(`同步失败：${err.message}`);
  } finally {
    renderWeLinkCard();
  }
}

function connectSse() {
  if (state.unloading) return;
  if (state.sse) {
    try { state.sse.close(); } catch { /* ignore */ }
    state.sse = null;
  }
  const es = new EventSource(`${BASE}/events?client=panel`);
  state.sse = es;

  es.addEventListener('hello', (ev) => {
    state.sseConnected = true;
    try {
      const data = JSON.parse(ev.data || '{}');
      const cnt = Number(data.hostOverlayCount) || 0;
      const prev = state.hostOverlayConnected;
      state.hostOverlayConnected = cnt > 0;
      state.hostOverlayCount = cnt;
      if (typeof data.paused === 'boolean') {
        state.manualPaused = data.paused;
        renderPauseButton();
      }
      renderHostBar();
      if (state.hostOverlayConnected !== prev) {
        syncRotationTimer();
        renderStage();
      }
    } catch { /* ignore */ }
  });

  es.addEventListener('playback', (ev) => {
    try {
      const data = JSON.parse(ev.data || '{}');
      if (typeof data.paused === 'boolean') {
        state.manualPaused = data.paused;
        renderPauseButton();
      }
    } catch { /* ignore */ }
  });

  es.addEventListener('host-status', (ev) => {
    try {
      const data = JSON.parse(ev.data || '{}');
      const prev = state.hostOverlayConnected;
      state.hostOverlayConnected = Boolean(data.connected);
      state.hostOverlayCount = Number(data.count) || 0;
      renderHostBar();
      if (state.hostOverlayConnected !== prev) {
        syncRotationTimer();
        renderStage();
      }
      if (state.activeTab === 'settings') void loadHealth(false);
    } catch { /* ignore */ }
  });

  es.addEventListener('settings', (ev) => {
    if (state.saveTimer || Date.now() - state.lastLocalSaveAt < 450) return;
    try {
      const data = JSON.parse(ev.data || '{}');
      if (data && data.settings && typeof data.settings === 'object') {
        const prevId = state.settings.id;
        state.settings = { ...DEFAULT_SETTINGS, ...state.settings, ...data.settings };
        syncControlsFromState();
        syncRotationTimer();
        renderStage();
        if (state.settings.id !== prevId) {
          renderLibrary();
          if (state.activeTab === 'props') void loadWallpaperProps();
        }
      }
    } catch { /* ignore */ }
  });

  es.addEventListener('we-active', (ev) => {
    try {
      const info = JSON.parse(ev.data || '{}');
      if (info && typeof info === 'object') {
        state.weActive = info;
        renderWeLinkCard();
      }
    } catch { /* ignore */ }
  });

  es.addEventListener('inventory', () => {
    void loadInventory(false).then(() => loadWeActive());
  });

  es.addEventListener('presets', (ev) => {
    try {
      const data = JSON.parse(ev.data || '{}');
      if (data && Array.isArray(data.presets)) {
        state.presets = data.presets;
        if (typeof data.defaultPresetId === 'string') state.defaultPresetId = data.defaultPresetId;
        renderPresets();
      }
    } catch { /* ignore */ }
  });

  es.onerror = () => {
    state.sseConnected = false;
    syncHealthPollTimer();
    try { es.close(); } catch { /* ignore */ }
    if (state.sse === es) state.sse = null;
    if (state.unloading) return;
    clearTimeout(state.sseReconnectTimer);
    state.sseReconnectTimer = setTimeout(connectSse, 3000);
  };
}

// ── Compact Now-Playing Bar (Sidecar renders zero duplicate media) ───────────
function effectivePaused() {
  return Boolean(state.manualPaused || (state.settings.pauseOnHidden && document.hidden));
}

function syncStagePlaybackState() {
  const wp = currentWallpaper();
  if (!wp) {
    els.stageDisc?.classList?.remove('is-playing');
    if (els.stageSub) els.stageSub.textContent = '未选择壁纸';
    return;
  }
  const typeLabel = TYPE_LABELS[wp.type] || wp.type || '壁纸';
  const overlayOff = state.settings.hostOverlayEnabled === false;
  const paused = effectivePaused();
  const isPlaying = !overlayOff && !paused;
  const statusText = overlayOff ? '已隐藏' : (paused ? '已暂停' : '播放中');
  els.stageDisc?.classList?.toggle('is-playing', isPlaying);
  if (els.stageSub) els.stageSub.textContent = `${typeLabel} · ${statusText}`;
}

function renderStage() {
  const wp = currentWallpaper();
  if (!wp) {
    if (els.stageTitle) {
      els.stageTitle.textContent = '未播放';
      els.stageTitle.title = '未播放';
    }
    if (els.stageDiscImg) {
      els.stageDiscImg.classList.add('hidden');
      els.stageDiscImg.removeAttribute('src');
      els.stageDiscImg.dataset.src = '';
      els.stageDiscImg.dataset.failed = '';
    }
    if (els.stageDiscCover && els.stageDiscCover.style) {
      els.stageDiscCover.style.background = '';
    }
    els.stageDiscEmpty?.classList?.remove('hidden');
    syncStagePlaybackState();
    window.sidecar?.ui?.setTabTitle?.('壁纸引擎');
    return;
  }

  const titleText = wp.title || wp.id;
  if (els.stageTitle) {
    els.stageTitle.textContent = titleText;
    els.stageTitle.title = titleText;
  }
  if (els.stageDiscCover && els.stageDiscCover.style) {
    els.stageDiscCover.style.background = wp.schemeColor || '';
  }
  const coverSrc = resolveUrl(wp.preview || (wp.type === 'image' ? wp.media : ''));
  if (els.stageDiscImg) {
    if (coverSrc) {
      if (els.stageDiscImg.dataset.src !== coverSrc) {
        els.stageDiscImg.dataset.src = coverSrc;
        els.stageDiscImg.dataset.retried = '';
        els.stageDiscImg.dataset.failed = '';
        els.stageDiscImg.alt = titleText;
        els.stageDiscImg.onload = () => {
          els.stageDiscImg.dataset.failed = '';
          els.stageDiscImg.classList.remove('hidden');
          els.stageDiscEmpty?.classList?.add('hidden');
        };
        els.stageDiscImg.onerror = () => {
          if (!els.stageDiscImg.dataset.retried) {
            els.stageDiscImg.dataset.retried = '1';
            els.stageDiscImg.src = `${coverSrc}${coverSrc.includes('?') ? '&' : '?'}r=1`;
            return;
          }
          els.stageDiscImg.dataset.failed = '1';
          els.stageDiscImg.classList.add('hidden');
          els.stageDiscEmpty?.classList?.remove('hidden');
        };
        els.stageDiscImg.src = coverSrc;
      }
      if (els.stageDiscImg.dataset.failed === '1') {
        els.stageDiscImg.classList.add('hidden');
        els.stageDiscEmpty?.classList?.remove('hidden');
      } else {
        els.stageDiscImg.classList.remove('hidden');
        els.stageDiscEmpty?.classList?.add('hidden');
      }
    } else {
      els.stageDiscImg.classList.add('hidden');
      els.stageDiscImg.removeAttribute('src');
      els.stageDiscImg.dataset.src = '';
      els.stageDiscImg.dataset.failed = '';
      els.stageDiscEmpty?.classList?.remove('hidden');
    }
  }
  syncStagePlaybackState();
  window.sidecar?.ui?.setTabTitle?.(`壁纸引擎 · ${titleText.slice(0, 14)}`);
}

function syncLibrarySelection() {
  for (const card of els.libraryGrid.querySelectorAll('.wp-card')) {
    card.classList.toggle('active', card.dataset.id === state.settings.id);
  }
}

// ── Library Grid Rendering ───────────────────────────────────────────────────
function renderLibrary() {
  const list = filteredWallpapers();
  const totalPages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  if (state.page >= totalPages) state.page = totalPages - 1;
  if (state.page < 0) state.page = 0;

  const start = state.page * PAGE_SIZE;
  const slice = list.slice(start, start + PAGE_SIZE);

  const totalAll = (state.inventory.wallpapers || []).length;
  const weHint = state.inventory.installDir ? '已探测 WE 安装' : '未探测到默认 Steam WE';
  els.libraryMeta.textContent = `共 ${totalAll} 个壁纸（当前筛选 ${list.length} 个）· ${weHint}`;

  const renderKey = `${state.page}|${totalPages}|${state.armedDeleteId || ''}|${slice.map((w) => `${w.id}\0${w.title || ''}\0${w.type || ''}\0${w.preview || ''}\0${w.schemeColor || ''}\0${w.own ? 1 : 0}\0${w.slideCount || 0}`).join('\x01')}`;
  if (state.libraryRenderKey === renderKey) { syncLibrarySelection(); return; }
  state.libraryRenderKey = renderKey;
  els.libraryGrid.innerHTML = '';
  if (!slice.length) {
    els.libraryEmpty.classList.remove('hidden');
    els.libraryPager.classList.add('hidden');
    return;
  }
  els.libraryEmpty.classList.add('hidden');

  const frag = document.createDocumentFragment();
  let cardIdx = 0;
  for (const w of slice) {
    const card = document.createElement('div');
    card.className = `wp-card${state.settings.id === w.id ? ' active' : ''}`;
    card.dataset.id = w.id;
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.setAttribute('aria-label', w.title || w.id);

    const thumbWrap = document.createElement('div');
    thumbWrap.className = 'wp-thumb-wrap';
    if (w.schemeColor) thumbWrap.style.background = w.schemeColor;

    const previewSrc = resolveUrl(w.preview || (w.type === 'image' ? w.media : ''));
    if (previewSrc) {
      const img = document.createElement('img');
      img.className = 'wp-thumb';
      img.decoding = 'async';
      if (cardIdx >= 6) img.loading = 'lazy';
      img.src = previewSrc;
      img.alt = w.title || '';
      let retried = false;
      img.onerror = () => {
        if (!retried) {
          retried = true;
          img.src = `${previewSrc}${previewSrc.includes('?') ? '&' : '?'}r=1`;
          return;
        }
        img.remove();
      };
      thumbWrap.appendChild(img);
    } else {
      const fb = document.createElement('div');
      fb.className = 'wp-thumb-fallback';
      fb.textContent = TYPE_LABELS[w.type] || w.type;
      thumbWrap.appendChild(fb);
    }

    const badge = document.createElement('span');
    badge.className = 'badge badge-type';
    badge.textContent = TYPE_LABELS[w.type] || w.type;
    thumbWrap.appendChild(badge);

    if (w.own) {
      const delBtn = document.createElement('button');
      const isArmed = state.armedDeleteId === w.id;
      delBtn.className = `wp-card-delete${isArmed ? ' armed' : ''}`;
      delBtn.type = 'button';
      delBtn.textContent = isArmed ? '确认删除' : '删除';
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        handleDeleteWallpaper(w);
      });
      thumbWrap.appendChild(delBtn);
    }

    const body = document.createElement('div');
    body.className = 'wp-card-body';
    const title = document.createElement('div');
    title.className = 'wp-card-title';
    title.textContent = w.title || w.id;
    const sub = document.createElement('div');
    sub.className = 'wp-card-sub';
    sub.textContent = w.own ? '本地上传' : (w.slideCount > 1 ? `幻灯片 · ${w.slideCount} 张` : 'Wallpaper Engine');
    body.appendChild(title);
    body.appendChild(sub);

    card.appendChild(thumbWrap);
    card.appendChild(body);
    card.addEventListener('click', () => selectWallpaper(w.id));
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        selectWallpaper(w.id);
      }
    });
    frag.appendChild(card);
    cardIdx += 1;
  }
  els.libraryGrid.appendChild(frag);
  syncLibrarySelection();

  if (totalPages > 1) {
    els.libraryPager.classList.remove('hidden');
    els.pagerInfo.textContent = `第 ${state.page + 1} / ${totalPages} 页`;
    els.btnPagePrev.disabled = state.page <= 0;
    els.btnPageNext.disabled = state.page >= totalPages - 1;
  } else {
    els.libraryPager.classList.add('hidden');
  }
}

function selectWallpaper(id) {
  state.armedDeleteId = null;
  queueSaveSettings({ id });
  renderStage();
  renderLibrary();
  if (state.activeTab === 'props') void loadWallpaperProps();
}

function stepWallpaper(delta) {
  const list = filteredWallpapers();
  if (!list.length) return;
  if (state.settings.rotationOrder === 'random' && list.length > 1) {
    const others = list.filter((w) => w.id !== state.settings.id);
    const pick = others[Math.floor(Math.random() * others.length)];
    selectWallpaper(pick.id);
    return;
  }
  const idx = list.findIndex((w) => w.id === state.settings.id);
  const nextIdx = idx < 0 ? 0 : (idx + delta + list.length) % list.length;
  selectWallpaper(list[nextIdx].id);
}

function syncRotationTimer() {
  clearInterval(state.rotationTimer);
  state.rotationTimer = 0;
  // Main window overlay owns rotation when connected so both timers never double-step.
  if (!state.settings.rotationEnabled || state.hostOverlayConnected) return;
  const sec = Math.max(15, Number(state.settings.rotationSeconds) || 300);
  state.rotationTimer = setInterval(() => {
    if (effectivePaused()) return;
    stepWallpaper(1);
  }, sec * 1000);
}

// ── Upload & Two-Step Delete ─────────────────────────────────────────────────
async function handleDeleteWallpaper(wp) {
  if (state.armedDeleteId !== wp.id) {
    state.armedDeleteId = wp.id;
    clearTimeout(state.armedDeleteTimer);
    state.armedDeleteTimer = setTimeout(() => {
      state.armedDeleteId = null;
      renderLibrary();
    }, 3500);
    renderLibrary();
    return;
  }
  state.armedDeleteId = null;
  try {
    await apiJson(`${BASE}/remove`, {
      method: 'POST',
      body: JSON.stringify({ id: wp.id }),
    });
    if (state.settings.id === wp.id) {
      queueSaveSettings({ id: null });
      renderStage();
    }
    showToast(`已删除：${wp.title || wp.id}`);
    await loadInventory(true);
  } catch (err) {
    showToast(`删除失败：${err.message}`);
  }
}

async function uploadFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  let uploaded = 0;
  let lastId = null;
  for (const file of files) {
    const mime = file.type || (file.name.toLowerCase().endsWith('.mp4') ? 'video/mp4'
      : file.name.toLowerCase().endsWith('.png') ? 'image/png'
        : file.name.toLowerCase().endsWith('.webp') ? 'image/webp' : 'image/jpeg');
    const title = file.name.replace(/\.[^.]+$/, '').slice(0, 80);
    try {
      const uploadUrl = resolveUrl(`${BASE}/upload?title=${encodeURIComponent(title)}&mime=${encodeURIComponent(mime)}`);
      const runner = (!sidecarToken() && window.sidecar && typeof window.sidecar.fetch === 'function')
        ? (u, o) => window.sidecar.fetch(u, o)
        : (u, o) => apiFetch(u, { ...o, timeoutMs: 0 });
      const res = await runner(uploadUrl, {
        method: 'POST',
        headers: { 'Content-Type': mime },
        body: file,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      uploaded += 1;
      if (data.id) lastId = data.id;
    } catch (err) {
      showToast(`上传 ${file.name} 失败：${err.message}`);
    }
  }
  if (uploaded > 0) {
    showToast(`已上传 ${uploaded} 个壁纸`);
    await loadInventory(true);
    if (lastId) selectWallpaper(lastId);
  }
}

// ── Wallpaper Engine User Properties (`project.json`) ────────────────────────
function weColorToHex(val) {
  const parts = String(val || '').trim().split(/\s+/).map(Number);
  if (parts.length < 3 || parts.slice(0, 3).some((n) => !Number.isFinite(n))) return '#4f46e5';
  const toHex = (v) => Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, '0');
  return `#${toHex(parts[0])}${toHex(parts[1])}${toHex(parts[2])}`;
}

function hexToWeColor(hex) {
  const rgb = parseRgbColor(hex);
  if (!rgb) return '1 1 1';
  return rgb.map((c) => (c / 255).toFixed(3)).join(' ');
}

function applyPropOverride(token, name, value) {
  const all = { ...(state.settings.userProps || {}) };
  const cur = { ...(all[token] || {}) };
  cur[name] = value;
  all[token] = cur;
  queueSaveSettings({ userProps: all });
}

async function loadWallpaperProps() {
  const wp = currentWallpaper();
  if (!wp || !wp.propsUrl) {
    els.propsContainer.innerHTML = '<div class="empty-desc">当前未选中 Scene 或 Web 壁纸，暂无可编辑的 WE 属性。</div>';
    return;
  }
  els.propsContainer.innerHTML = '<div class="empty-desc">正在读取壁纸属性...</div>';
  try {
    const data = await apiJson(wp.propsUrl);
    state.propsData = data;
    renderPropsForm(wp, data);
  } catch (err) {
    els.propsContainer.innerHTML = '';
    const div = document.createElement('div');
    div.className = 'empty-desc';
    div.textContent = `读取属性失败：${err.message}`;
    els.propsContainer.appendChild(div);
  }
}

function renderPropsForm(wp, data) {
  const container = els.propsContainer;
  container.innerHTML = '';
  const visibleProps = (data.props || []).filter((p) => !p.hidden);

  const head = document.createElement('div');
  head.className = 'section-head-row';
  const title = document.createElement('div');
  title.className = 'section-title';
  title.textContent = `${wp.title || wp.id} · 属性`;
  const actions = document.createElement('div');
  actions.style.display = 'flex';
  actions.style.gap = '6px';

  if (data.we && data.we.ok && data.we.values) {
    const importBtn = document.createElement('button');
    importBtn.className = 'btn btn-secondary btn-sm';
    importBtn.type = 'button';
    importBtn.textContent = '导入 WE 当前值';
    importBtn.addEventListener('click', async () => {
      const all = { ...(state.settings.userProps || {}) };
      all[data.token] = { ...(all[data.token] || {}), ...data.we.values };
      try {
        await saveSettingsNow({ userProps: all });
        renderStage();
        await loadWallpaperProps();
        showToast('已导入 WE 当前属性值');
      } catch (err) {
        showToast(`导入属性失败：${err.message}`);
      }
    });
    actions.appendChild(importBtn);
  }

  const resetBtn = document.createElement('button');
  resetBtn.className = 'btn btn-secondary btn-sm';
  resetBtn.type = 'button';
  resetBtn.textContent = '重置属性';
  resetBtn.addEventListener('click', async () => {
    const all = { ...(state.settings.userProps || {}) };
    delete all[data.token];
    try {
      await saveSettingsNow({ userProps: all });
      renderStage();
      await loadWallpaperProps();
      showToast('已重置壁纸属性');
    } catch (err) {
      showToast(`重置属性失败：${err.message}`);
    }
  });
  actions.appendChild(resetBtn);
  head.appendChild(title);
  head.appendChild(actions);
  container.appendChild(head);

  if (!visibleProps.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-desc';
    empty.textContent = '该壁纸的 project.json 未声明可调用户属性。';
    container.appendChild(empty);
    return;
  }

  for (const prop of visibleProps) {
    if (prop.ptype === 'text' || prop.ptype === 'group') {
      const h = document.createElement('div');
      h.className = 'prop-heading';
      h.textContent = prop.text || prop.name;
      container.appendChild(h);
      continue;
    }

    if (prop.ptype === 'bool') {
      const row = document.createElement('label');
      row.className = 'field-switch';
      const span = document.createElement('span');
      span.textContent = prop.text || prop.name;
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = Boolean(prop.value);
      input.addEventListener('change', () => applyPropOverride(data.token, prop.name, input.checked));
      row.appendChild(span);
      row.appendChild(input);
      container.appendChild(row);
      continue;
    }

    if (prop.ptype === 'slider') {
      const row = document.createElement('label');
      row.className = 'field-slider';
      const headRow = document.createElement('div');
      headRow.className = 'field-head';
      const lbl = document.createElement('span');
      lbl.textContent = prop.text || prop.name;
      const valEl = document.createElement('span');
      valEl.className = 'field-val';
      valEl.textContent = String(prop.value ?? 0);
      headRow.appendChild(lbl);
      headRow.appendChild(valEl);
      const input = document.createElement('input');
      input.type = 'range';
      const minVal = prop.min ?? 0;
      const maxVal = prop.max ?? 100;
      const precision = Number.isInteger(prop.precision) && prop.precision > 0 ? prop.precision : 0;
      const computedStep = Number.isFinite(prop.step) && prop.step > 0
        ? prop.step
        : (precision > 0
          ? Number((10 ** -precision).toFixed(precision))
          : (maxVal - minVal <= 2 ? 0.01 : 1));
      input.min = String(minVal);
      input.max = String(maxVal);
      input.step = String(computedStep);
      input.value = String(prop.value ?? 0);
      input.addEventListener('input', () => {
        valEl.textContent = input.value;
        applyPropOverride(data.token, prop.name, Number(input.value));
      });
      row.appendChild(headRow);
      row.appendChild(input);
      container.appendChild(row);
      continue;
    }

    if (prop.ptype === 'color') {
      const row = document.createElement('div');
      row.className = 'prop-color-row';
      const lbl = document.createElement('span');
      lbl.className = 'field-label';
      lbl.textContent = prop.text || prop.name;
      const input = document.createElement('input');
      input.type = 'color';
      input.value = weColorToHex(prop.value);
      input.addEventListener('input', () => applyPropOverride(data.token, prop.name, hexToWeColor(input.value)));
      row.appendChild(lbl);
      row.appendChild(input);
      container.appendChild(row);
      continue;
    }

    if (prop.ptype === 'combo' && Array.isArray(prop.options) && prop.options.length) {
      const row = document.createElement('div');
      row.className = 'field-row';
      const lbl = document.createElement('span');
      lbl.className = 'field-label';
      lbl.textContent = prop.text || prop.name;
      const sel = document.createElement('select');
      sel.className = 'select';
      prop.options.forEach((opt, i) => {
        const o = document.createElement('option');
        o.value = String(i);
        o.textContent = opt.label;
        if (opt.value === prop.value) o.selected = true;
        sel.appendChild(o);
      });
      sel.addEventListener('change', () => {
        const picked = prop.options[Number(sel.value)];
        if (picked) applyPropOverride(data.token, prop.name, picked.value);
      });
      row.appendChild(lbl);
      row.appendChild(sel);
      container.appendChild(row);
      continue;
    }

    const row = document.createElement('div');
    row.className = 'field-block';
    const lbl = document.createElement('label');
    lbl.className = 'field-label';
    lbl.textContent = prop.text || prop.name;
    const input = document.createElement('input');
    input.className = 'input';
    input.type = 'text';
    input.value = prop.value == null ? '' : String(prop.value);
    input.addEventListener('change', () => applyPropOverride(data.token, prop.name, input.value));
    row.appendChild(lbl);
    row.appendChild(input);
    container.appendChild(row);
  }
}

// ── Settings, Custom Roots, Directory Browser & Diagnostics ──────────────────
function renderHealth(syncInputs = false) {
  const h = state.health;
  if (!h) return;
  const prevConnected = state.hostOverlayConnected;
  state.hostOverlayConnected = Boolean(h.hostOverlayConnected);
  state.hostOverlayCount = Number(h.hostOverlayCount) || 0;
  renderHostBar();
  if (state.hostOverlayConnected !== prevConnected) {
    syncRotationTimer();
    renderStage();
  }
  const modeLabel = h.runtime === 'antigravity-sidecar'
    ? (h.hostOverlayConnected ? 'Antigravity 官方 Sidecar + 主窗口底层注入' : 'Antigravity 官方 Sidecar（主窗口尚未注入）')
    : '独立浏览器预览模式';
  const rows = [
    ['运行模式', modeLabel, ''],
    ['主窗口底层注入', h.hostOverlayConnected
      ? `已连接（${h.hostOverlayCount || 1} 个窗口）`
      : '未注入（运行安装器点「立即安装」启用）', h.hostOverlayConnected ? 'status-ok' : 'status-warn'],
    ['WebWallGL 引擎', h.webwallglReady ? '已就绪' : '未安装 webwallgl', h.webwallglReady ? 'status-ok' : 'status-warn'],
    ['WE 安装目录', h.installDir || '未自动探测到（可在下方手动配置）', ''],
    ['数据目录', h.dataDir || '—', ''],
    ['上传目录', h.uploadDir || '—', ''],
    ['缓存目录', h.cacheDir || '—', ''],
  ];
  els.healthList.innerHTML = '';
  for (const [k, v, cls] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    if (cls) {
      const span = document.createElement('span');
      span.className = cls;
      span.textContent = String(v);
      dd.appendChild(span);
    } else {
      dd.textContent = String(v);
    }
    els.healthList.appendChild(dt);
    els.healthList.appendChild(dd);
  }
  if (syncInputs || !state.healthInputsInit) {
    state.healthInputsInit = true;
    els.inputSteamRoot.value = h.steamRoot || '';
    state.customDirs = Array.isArray(h.customDirs) ? [...h.customDirs] : [];
    renderCustomDirsList();
    els.inputWeAssets.value = h.weAssetsDir || '';
  }
  els.weAssetsHint.textContent = h.weAssetsAvailable
    ? '状态：已就绪，动态场景将优先使用 WE 官方贴图素材'
    : '状态：未配置（动态场景将自动使用内置替代材质）';
}

function renderCustomDirsList() {
  els.customDirsList.innerHTML = '';
  for (const dir of state.customDirs) {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = dir;
    const btn = document.createElement('button');
    btn.className = 'btn btn-danger btn-sm';
    btn.type = 'button';
    btn.textContent = '移除';
    btn.addEventListener('click', () => {
      state.customDirs = state.customDirs.filter((d) => d !== dir);
      renderCustomDirsList();
    });
    li.appendChild(span);
    li.appendChild(btn);
    els.customDirsList.appendChild(li);
  }
}

async function openDirBrowser(targetInput, title) {
  state.dirModalTarget = targetInput;
  els.dirModalTitle.textContent = title || '选择目录';
  els.dirModal.classList.remove('hidden');
  await loadDirBrowserPath(targetInput.value.trim());
}

async function loadDirBrowserPath(dirPath) {
  els.dirModalList.innerHTML = '<div style="padding:12px;color:var(--we-muted)">正在读取目录...</div>';
  try {
    const q = dirPath ? `?path=${encodeURIComponent(dirPath)}` : '';
    const data = await apiJson(`${BASE}/cache-dir/browse${q}`);
    state.dirModalCurrent = data.current || '';
    state.dirModalParent = data.parent || null;
    els.dirModalCurrent.textContent = state.dirModalCurrent || '计算机 / 磁盘根目录';
    els.dirModalUp.disabled = !state.dirModalCurrent;
    els.dirModalSelect.disabled = !state.dirModalCurrent;
    els.dirModalList.innerHTML = '';
    const entries = data.dirs || [];
    if (!entries.length) {
      els.dirModalList.innerHTML = '<div style="padding:12px;color:var(--we-muted)">此目录下没有子目录</div>';
      return;
    }
    for (const ent of entries) {
      const btn = document.createElement('button');
      btn.className = 'dir-item';
      btn.type = 'button';
      btn.textContent = `📁 ${ent.name}`;
      btn.addEventListener('click', () => { void loadDirBrowserPath(ent.path); });
      els.dirModalList.appendChild(btn);
    }
  } catch (err) {
    if (dirPath) {
      await loadDirBrowserPath('');
      return;
    }
    els.dirModalList.innerHTML = '';
    const errDiv = document.createElement('div');
    errDiv.style.padding = '12px';
    errDiv.style.color = 'var(--we-danger)';
    errDiv.textContent = `读取失败：${err.message}`;
    els.dirModalList.appendChild(errDiv);
  }
}

async function refreshDiagnostics() {
  try {
    const data = await apiJson(`${BASE}/diag-log`);
    const lines = (data.entries || []).slice(-40).map((e) => {
      const ts = new Date(e.t).toLocaleTimeString();
      return `[${ts}] ${e.msg}`;
    });
    els.diagOutput.textContent = lines.length ? lines.join('\n') : '暂无渲染器诊断日志（一切正常）。';
  } catch (err) {
    els.diagOutput.textContent = `读取诊断日志失败：${err.message}`;
  }
}

// ── Data Bootstrapping ───────────────────────────────────────────────────────
function currentVisualSnapshot() {
  const out = {};
  for (const k of PRESET_VISUAL_KEYS) {
    out[k] = state.settings[k] !== undefined ? state.settings[k] : DEFAULT_SETTINGS[k];
  }
  return out;
}

function selectedPreset() {
  return state.presets.find((p) => p.id === state.selectedPresetId) || state.presets[0] || null;
}

function renderPresets() {
  if (!els.presetChips) return;
  if (!state.presets.some((p) => p.id === state.selectedPresetId)) {
    state.selectedPresetId = state.presets.some((p) => p.id === state.defaultPresetId)
      ? state.defaultPresetId
      : (state.presets[0]?.id || 'default');
  }
  els.presetChips.innerHTML = '';
  for (const p of state.presets) {
    const btn = document.createElement('button');
    const isSel = p.id === state.selectedPresetId;
    const isDef = p.id === state.defaultPresetId;
    btn.type = 'button';
    btn.className = `chip${isSel ? ' active' : ''}`;
    btn.textContent = isDef ? `★ ${p.name}` : p.name;
    btn.title = isDef ? `${p.name}（当前默认预设）` : `点击应用预设：${p.name}`;
    btn.addEventListener('click', () => {
      state.selectedPresetId = p.id;
      state.armedPresetDeleteId = null;
      if (els.inputPresetName) els.inputPresetName.value = p.name;
      applyPresetValues(p);
      renderPresets();
    });
    els.presetChips.appendChild(btn);
  }

  const cur = selectedPreset();
  if (cur && els.inputPresetName && document.activeElement !== els.inputPresetName) {
    els.inputPresetName.value = cur.name;
  }
  if (els.btnPresetOverwrite) els.btnPresetOverwrite.disabled = !cur;
  if (els.btnPresetSetDefault) {
    els.btnPresetSetDefault.disabled = !cur || cur.id === state.defaultPresetId;
  }
  if (els.btnPresetDelete) {
    const isArmed = Boolean(cur && state.armedPresetDeleteId === cur.id);
    els.btnPresetDelete.disabled = !cur || state.presets.length <= 1;
    els.btnPresetDelete.textContent = isArmed ? '确认删除' : '删除';
  }
}

function applyPresetValues(preset) {
  if (!preset || !preset.values) return;
  const patch = {};
  for (const k of PRESET_VISUAL_KEYS) {
    if (preset.values[k] !== undefined) patch[k] = preset.values[k];
  }
  queueSaveSettings(patch);
  showToast(`已应用预设：${preset.name}`);
}

async function loadPresets() {
  try {
    const data = await apiJson(`${BASE}/presets`);
    if (data && Array.isArray(data.presets)) {
      state.presets = data.presets;
      state.defaultPresetId = data.defaultPresetId || 'default';
      if (!state.presets.some((p) => p.id === state.selectedPresetId)) {
        state.selectedPresetId = state.defaultPresetId;
      }
      renderPresets();
    }
  } catch { /* fallback if older sidecar running before restart */ }
}

async function saveNewPreset() {
  const name = String(els.inputPresetName?.value || '').trim() || `自定义预设 ${state.presets.length + 1}`;
  try {
    const data = await apiJson(`${BASE}/presets`, {
      method: 'POST',
      body: JSON.stringify({ name, values: currentVisualSnapshot() }),
    });
    if (data && Array.isArray(data.presets)) {
      state.presets = data.presets;
      state.defaultPresetId = data.defaultPresetId || state.defaultPresetId;
      if (data.preset?.id) state.selectedPresetId = data.preset.id;
      renderPresets();
      showToast(`已保存新预设：${data.preset?.name || name}`);
    }
  } catch (err) {
    showToast(`保存预设失败：${err.message}`);
  }
}

async function overwriteSelectedPreset() {
  const cur = selectedPreset();
  if (!cur) return;
  const name = String(els.inputPresetName?.value || '').trim() || cur.name;
  try {
    const data = await apiJson(`${BASE}/presets/${encodeURIComponent(cur.id)}`, {
      method: 'PUT',
      body: JSON.stringify({ name, values: currentVisualSnapshot() }),
    });
    if (data && Array.isArray(data.presets)) {
      state.presets = data.presets;
      state.defaultPresetId = data.defaultPresetId || state.defaultPresetId;
      state.selectedPresetId = cur.id;
      renderPresets();
      showToast(`已用当前参数更新预设：${data.preset?.name || name}`);
    }
  } catch (err) {
    showToast(`更新预设失败：${err.message}`);
  }
}

async function setSelectedPresetAsDefault() {
  const cur = selectedPreset();
  if (!cur) return;
  try {
    const data = await apiJson(`${BASE}/presets/${encodeURIComponent(cur.id)}`, {
      method: 'PUT',
      body: JSON.stringify({ setDefault: true }),
    });
    if (data && Array.isArray(data.presets)) {
      state.presets = data.presets;
      state.defaultPresetId = data.defaultPresetId || cur.id;
      renderPresets();
      showToast(`已设为默认预设：${cur.name}`);
    }
  } catch (err) {
    showToast(`设置默认失败：${err.message}`);
  }
}

async function deleteSelectedPreset() {
  const cur = selectedPreset();
  if (!cur || state.presets.length <= 1) return;
  if (state.armedPresetDeleteId !== cur.id) {
    state.armedPresetDeleteId = cur.id;
    clearTimeout(state.armedPresetDeleteTimer);
    state.armedPresetDeleteTimer = setTimeout(() => {
      state.armedPresetDeleteId = null;
      renderPresets();
    }, 3500);
    renderPresets();
    showToast(`再点一次「确认删除」将删除预设：${cur.name}`);
    return;
  }
  state.armedPresetDeleteId = null;
  clearTimeout(state.armedPresetDeleteTimer);
  try {
    const data = await apiJson(`${BASE}/presets/${encodeURIComponent(cur.id)}`, {
      method: 'DELETE',
    });
    if (data && Array.isArray(data.presets)) {
      state.presets = data.presets;
      state.defaultPresetId = data.defaultPresetId || state.presets[0]?.id || 'default';
      state.selectedPresetId = state.defaultPresetId;
      renderPresets();
      showToast(`已删除预设：${cur.name}`);
    }
  } catch (err) {
    showToast(`删除预设失败：${err.message}`);
  }
}

async function loadHealth(syncInputs = false) {
  try {
    state.health = await apiJson(`${BASE}/health`);
    renderHealth(syncInputs);
  } catch { /* ignore */ }
}

async function loadInventory(forceRefresh = false) {
  try {
    const url = forceRefresh ? `${BASE}/inventory?refresh=1` : `${BASE}/inventory`;
    state.inventory = await apiJson(url);
    renderLibrary();
    renderStage();
  } catch (err) {
    els.libraryMeta.textContent = `扫描失败：${err.message}`;
  }
}

async function loadSettings() {
  try {
    const data = await apiJson(`${BASE}/settings`);
    const saved = data && data.settings && typeof data.settings === 'object' ? data.settings : {};
    state.settings = { ...DEFAULT_SETTINGS, ...saved };
  } catch {
    state.settings = { ...DEFAULT_SETTINGS };
  }
  syncControlsFromState();
  syncRotationTimer();
}

// ── Event Binding ────────────────────────────────────────────────────────────
function switchTab(tabId) {
  state.activeTab = tabId;
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    const on = btn.dataset.tab === tabId;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  document.querySelectorAll('.tab-pane').forEach((pane) => {
    pane.classList.toggle('active', pane.id === `tab-${tabId}`);
  });
  if (tabId === 'props') void loadWallpaperProps();
  if (tabId === 'settings') {
    void loadHealth();
    void refreshDiagnostics();
  }
}

function bindEvents() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  els.btnPrev.addEventListener('click', () => stepWallpaper(-1));
  els.btnPause?.addEventListener('click', () => void toggleMainPlaybackPause());
  els.btnNext.addEventListener('click', () => stepWallpaper(1));
  els.btnMute.addEventListener('click', () => queueSaveSettings({ videoAudioEnabled: !state.settings.videoAudioEnabled }));
  els.btnClear.addEventListener('click', () => {
    queueSaveSettings({ id: null });
    renderStage();
    renderLibrary();
  });

  $('ctl-launcher-visible').addEventListener('change', () => {
    queueSaveSettings({ launcherHidden: !$('ctl-launcher-visible').checked });
  });
  $('btn-reset-launcher').addEventListener('click', () => {
    queueSaveSettings({ launcherX: null, launcherY: null });
    showToast('浮标位置已重置');
  });

  // Library toolbar & filters
  els.searchInput.addEventListener('input', () => {
    state.search = els.searchInput.value;
    state.page = 0;
    clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(renderLibrary, 180);
  });
  els.typeFilters.querySelectorAll('.chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      state.filter = chip.dataset.filter || 'all';
      state.page = 0;
      els.typeFilters.querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === chip));
      renderLibrary();
    });
  });
  els.btnRefresh.addEventListener('click', async () => {
    els.btnRefresh.disabled = true;
    await loadInventory(true);
    await Promise.all([loadHealth(), loadWeActive()]);
    els.btnRefresh.disabled = false;
    showToast('已刷新壁纸库');
  });

  // Route B: Host overlay toggle & Wallpaper Engine live linkage
  els.ctlHostOverlay.addEventListener('change', () => {
    queueSaveSettings({ hostOverlayEnabled: els.ctlHostOverlay.checked });
    renderStage();
  });
  els.ctlWeMonitor.addEventListener('change', () => {
    queueSaveSettings({ followWeMonitor: els.ctlWeMonitor.value });
    renderWeLinkCard();
  });
  els.btnWeSync.addEventListener('click', () => void syncWeActive(false));
  els.ctlWeFollow.addEventListener('change', async () => {
    const on = els.ctlWeFollow.checked;
    const monitor = els.ctlWeMonitor.value || 'Monitor0';
    try {
      await saveSettingsNow({ followWeActive: on, followWeMonitor: monitor });
      if (on) await syncWeActive(true);
      showToast(on ? '已开启自动跟随 Wallpaper Engine 切换' : '已关闭自动跟随');
    } catch (err) {
      showToast(`保存自动跟随失败：${err.message}`);
    }
  });

  const triggerUpload = () => els.uploadInput.click();
  els.btnUpload.addEventListener('click', triggerUpload);
  els.btnEmptyUpload.addEventListener('click', triggerUpload);
  els.btnEmptySettings.addEventListener('click', () => switchTab('settings'));
  els.uploadInput.addEventListener('change', () => {
    void uploadFiles(els.uploadInput.files);
    els.uploadInput.value = '';
  });

  els.btnPagePrev.addEventListener('click', () => { state.page -= 1; renderLibrary(); });
  els.btnPageNext.addEventListener('click', () => { state.page += 1; renderLibrary(); });

  // Appearance Preset Manager (save, overwrite/rename, set default, delete)
  els.btnPresetSaveNew?.addEventListener('click', () => void saveNewPreset());
  els.btnPresetOverwrite?.addEventListener('click', () => void overwriteSelectedPreset());
  els.btnPresetSetDefault?.addEventListener('click', () => void setSelectedPresetAsDefault());
  els.btnPresetDelete?.addEventListener('click', () => void deleteSelectedPreset());

  // Full-UI Liquid Glass controls (Route B)
  els.ctlGlassOn.addEventListener('change', () => queueSaveSettings({ glassEnabled: els.ctlGlassOn.checked }));
  els.ctlSidebarGlass.addEventListener('change', () => queueSaveSettings({ sidebarGlass: els.ctlSidebarGlass.checked }));
  els.ctlGlassBlur.addEventListener('input', () => {
    const v = Number(els.ctlGlassBlur.value);
    queueSaveSettings({ glassBlur: v }, { skipFullSync: true, valEl: els.valGlassBlur, valText: `${Math.round(v)} px` });
  });
  els.ctlGlassAlpha.addEventListener('input', () => {
    const v = Number(els.ctlGlassAlpha.value);
    queueSaveSettings({ glassAlpha: v }, { skipFullSync: true, valEl: els.valGlassAlpha, valText: `${Math.round(v)}%` });
  });
  els.ctlGlassFidelity.addEventListener('input', () => {
    const v = Number(els.ctlGlassFidelity.value);
    queueSaveSettings({ glassFidelity: v }, { skipFullSync: true, valEl: els.valGlassFidelity, valText: `${Math.round(v)}%` });
  });
  els.ctlGlassSheen.addEventListener('input', () => {
    const v = Number(els.ctlGlassSheen.value);
    queueSaveSettings({ glassSheenStrength: v }, { skipFullSync: true, valEl: els.valGlassSheen, valText: `${Math.round(v)}%` });
  });
  els.ctlChatVeil.addEventListener('input', () => {
    const v = Number(els.ctlChatVeil.value);
    queueSaveSettings({ chatVeil: v }, { skipFullSync: true, valEl: els.valChatVeil, valText: `${Math.round(v)}%` });
  });
  els.ctlGlassBorder.addEventListener('input', () => {
    const v = Number(els.ctlGlassBorder.value);
    queueSaveSettings({ border: v / 100 }, { skipFullSync: true, valEl: els.valGlassBorder, valText: `${Math.round(v)}%` });
  });
  els.ctlInlineCodeBgAlpha.addEventListener('input', () => {
    const v = Number(els.ctlInlineCodeBgAlpha.value);
    queueSaveSettings({ inlineCodeBgAlpha: v }, { skipFullSync: true, valEl: els.valInlineCodeBgAlpha, valText: `${Math.round(v)}%` });
  });
  els.ctlSidebarHighlightAlpha.addEventListener('input', () => {
    const v = Number(els.ctlSidebarHighlightAlpha.value);
    queueSaveSettings({ sidebarHighlightAlpha: v }, { skipFullSync: true, valEl: els.valSidebarHighlightAlpha, valText: `${Math.round(v)}%` });
  });
  els.ctlSettingsBlur.addEventListener('input', () => {
    const v = Number(els.ctlSettingsBlur.value);
    queueSaveSettings({ settingsWindowBlur: v }, { skipFullSync: true, valEl: els.valSettingsBlur, valText: `${Math.round(v)} px` });
  });
  els.ctlTintLight.addEventListener('input', () => queueSaveSettings({ glassTintLight: els.ctlTintLight.value }, { skipFullSync: true }));
  els.ctlTintDark.addEventListener('input', () => queueSaveSettings({ glassTintDark: els.ctlTintDark.value }, { skipFullSync: true }));

  // Zoned Typography & Text Shadow controls (Route B)
  els.ctlTextColorOn.addEventListener('change', () => {
    queueSaveSettings({ textColorEnabled: els.ctlTextColorOn.checked });
  });
  els.ctlSidebarTextColor.addEventListener('input', () => {
    els.ctlTextColorOn.checked = true;
    queueSaveSettings({ textColorEnabled: true, sidebarTextColor: els.ctlSidebarTextColor.value }, { skipFullSync: true });
  });
  els.ctlChatTextColor.addEventListener('input', () => {
    els.ctlTextColorOn.checked = true;
    queueSaveSettings({ textColorEnabled: true, chatTextColor: els.ctlChatTextColor.value }, { skipFullSync: true });
  });
  els.ctlInlineCodeTextColor.addEventListener('input', () => {
    els.ctlTextColorOn.checked = true;
    queueSaveSettings({ textColorEnabled: true, inlineCodeTextColor: els.ctlInlineCodeTextColor.value }, { skipFullSync: true });
  });
  els.ctlTextShadow.addEventListener('change', () => {
    queueSaveSettings({ textShadow: els.ctlTextShadow.checked });
  });
  els.textColorPresets.querySelectorAll('[data-text-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = TEXT_COLOR_PRESETS[btn.dataset.textPreset];
      if (!preset) return;
      queueSaveSettings({ ...preset });
      showToast(`已应用文字配色：${btn.textContent}`);
    });
  });

  // Appearance & Playback controls
  els.ctlBlur.addEventListener('input', () => {
    const v = Number(els.ctlBlur.value);
    queueSaveSettings({ wallpaperBlur: v }, { skipFullSync: true, valEl: els.valBlur, valText: `${Math.round(v)} px` });
  });
  els.ctlScrim.addEventListener('input', () => {
    const v = Number(els.ctlScrim.value);
    queueSaveSettings({ scrim: v / 100 }, { skipFullSync: true, valEl: els.valScrim, valText: `${Math.round(v)}%` });
  });
  els.ctlOpacity.addEventListener('input', () => {
    const v = Number(els.ctlOpacity.value);
    queueSaveSettings(
      { wallpaperOpacity: Math.max(0, Math.min(90, 100 - v)) },
      { skipFullSync: true, valEl: els.valOpacity, valText: `${Math.round(v)}%` },
    );
  });
  els.ctlFit.addEventListener('change', () => queueSaveSettings({ objectFit: els.ctlFit.value }));
  els.ctlFlip.addEventListener('change', () => queueSaveSettings({ flip: els.ctlFlip.checked }));
  els.ctlSceneLive.addEventListener('change', () => {
    queueSaveSettings({ sceneLive: els.ctlSceneLive.checked });
    renderStage(true);
  });
  els.ctlSceneFps.addEventListener('change', () => {
    queueSaveSettings({ sceneLiveFps: Number(els.ctlSceneFps.value) });
    renderStage(true);
  });
  els.ctlSceneDpr?.addEventListener('change', () => {
    queueSaveSettings({ sceneRenderDpr: Number(els.ctlSceneDpr.value) });
    renderStage(true);
  });
  els.ctlRate.addEventListener('change', () => queueSaveSettings({ playbackRate: Number(els.ctlRate.value) }));
  els.ctlMuted.addEventListener('change', () => queueSaveSettings({ videoAudioEnabled: !els.ctlMuted.checked }));
  els.ctlVolume.addEventListener('input', () => {
    const v = Number(els.ctlVolume.value);
    els.ctlMuted.checked = false;
    els.btnMute.textContent = '🔊';
    queueSaveSettings(
      { videoVolume: v / 100, videoAudioEnabled: true },
      { skipFullSync: true, valEl: els.valVolume, valText: `${Math.round(v)}%` },
    );
  });
  els.ctlPauseHidden.addEventListener('change', () => queueSaveSettings({ pauseOnHidden: els.ctlPauseHidden.checked }));
  els.ctlPauseBlur.addEventListener('change', () => queueSaveSettings({ pauseOnBlur: els.ctlPauseBlur.checked }));
  els.ctlRotateOn.addEventListener('change', () => queueSaveSettings({ rotationEnabled: els.ctlRotateOn.checked }));
  els.ctlRotateSec.addEventListener('change', () => queueSaveSettings({ rotationSeconds: Number(els.ctlRotateSec.value) }));
  els.ctlRotateOrder.addEventListener('change', () => queueSaveSettings({ rotationOrder: els.ctlRotateOrder.value }));
  els.ctlSlideSec.addEventListener('change', () => {
    queueSaveSettings({ pictureSlideSeconds: Number(els.ctlSlideSec.value) });
    renderStage(true);
  });
  els.btnResetAppearance.addEventListener('click', () => {
    const keepId = state.settings.id;
    const keepProps = state.settings.userProps;
    const keepOverlay = state.settings.hostOverlayEnabled;
    const keepFollow = state.settings.followWeActive;
    const keepMonitor = state.settings.followWeMonitor;
    const keepLauncherHidden = state.settings.launcherHidden;
    const keepLauncherX = state.settings.launcherX;
    const keepLauncherY = state.settings.launcherY;
    const defPreset = state.presets.find((p) => p.id === state.defaultPresetId);
    const defVisual = defPreset && defPreset.values ? defPreset.values : {};
    queueSaveSettings({
      ...DEFAULT_SETTINGS,
      ...defVisual,
      id: keepId,
      userProps: keepProps,
      hostOverlayEnabled: keepOverlay,
      followWeActive: keepFollow,
      followWeMonitor: keepMonitor,
      launcherHidden: keepLauncherHidden,
      launcherX: keepLauncherX,
      launcherY: keepLauncherY,
    });
    if (defPreset) {
      state.selectedPresetId = defPreset.id;
      renderPresets();
    }
    renderStage(true);
    showToast(`已恢复默认预设：${defPreset ? defPreset.name : '默认预设'}`);
  });

  // Settings & Custom Directories
  els.btnBrowseSteam.addEventListener('click', () => void openDirBrowser(els.inputSteamRoot, '选择 Steam 或 Wallpaper Engine 目录'));
  els.btnBrowseCustom.addEventListener('click', () => void openDirBrowser(els.inputCustomDir, '选择本地壁纸项目目录'));
  els.btnBrowseAssets.addEventListener('click', () => void openDirBrowser(els.inputWeAssets, '选择 WE assets 目录'));
  els.btnAddCustom.addEventListener('click', () => {
    const val = els.inputCustomDir.value.trim();
    if (!val) return;
    if (!state.customDirs.includes(val)) {
      state.customDirs.push(val);
      renderCustomDirsList();
    }
    els.inputCustomDir.value = '';
  });
  els.btnSaveRoots.addEventListener('click', async () => {
    const pending = els.inputCustomDir.value.trim();
    if (pending && !state.customDirs.includes(pending)) {
      state.customDirs.push(pending);
      els.inputCustomDir.value = '';
    }
    try {
      await apiJson(`${BASE}/custom-roots`, {
        method: 'POST',
        body: JSON.stringify({
          steamRoot: els.inputSteamRoot.value.trim(),
          customDirs: state.customDirs,
        }),
      });
      showToast('目录配置已保存，正在重新扫描...');
      await loadHealth(true);
      await loadInventory(true);
    } catch (err) {
      showToast(`保存目录失败：${err.message}`);
    }
  });
  els.btnSaveAssets.addEventListener('click', async () => {
    try {
      await apiJson(`${BASE}/we-assets-dir`, {
        method: 'POST',
        body: JSON.stringify({ dir: els.inputWeAssets.value.trim() }),
      });
      showToast('WE 素材目录已更新');
      await loadHealth(true);
      await loadInventory(true);
    } catch (err) {
      showToast(`保存素材目录失败：${err.message}`);
    }
  });
  els.btnRefreshDiag.addEventListener('click', () => void refreshDiagnostics());

  // Directory browser modal
  const closeModal = () => els.dirModal.classList.add('hidden');
  els.dirModalClose.addEventListener('click', closeModal);
  els.dirModalCancel.addEventListener('click', closeModal);
  els.dirModalUp.addEventListener('click', () => void loadDirBrowserPath(state.dirModalParent || ''));
  els.dirModalSelect.addEventListener('click', () => {
    if (state.dirModalTarget && state.dirModalCurrent) {
      state.dirModalTarget.value = state.dirModalCurrent;
    }
    closeModal();
  });

  // Drag & drop upload
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
    dragDepth += 1;
    els.dropOverlay.classList.remove('hidden');
  });
  window.addEventListener('dragover', (e) => {
    if (dragDepth > 0) e.preventDefault();
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) els.dropOverlay.classList.add('hidden');
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    els.dropOverlay.classList.add('hidden');
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
      void uploadFiles(e.dataTransfer.files);
    }
  });
  document.addEventListener('visibilitychange', syncStagePlaybackState);
}

// ── Init & Lifecycle Cleanup ─────────────────────────────────────────────────
function teardownPanelRuntime() {
  if (state.unloading) return;
  if (state.pendingPatch && Object.keys(state.pendingPatch).length) {
    void flushPendingSettings({ keepalive: true });
  }
  state.unloading = true;
  document.removeEventListener('visibilitychange', syncStagePlaybackState);
  clearTimeout(state.searchTimer);
  clearTimeout(state.sseReconnectTimer);
  state.sseReconnectTimer = 0;
  clearInterval(state.healthPollTimer);
  state.healthPollTimer = 0;
  clearInterval(state.rotationTimer);
  state.rotationTimer = 0;
  clearTimeout(state.saveTimer);
  state.saveTimer = 0;
  clearTimeout(state.armedDeleteTimer);
  state.armedDeleteTimer = 0;
  clearTimeout(state.armedPresetDeleteTimer);
  state.armedPresetDeleteTimer = 0;
  if (state.sse) {
    try { state.sse.close(); } catch { /* ignore */ }
    state.sse = null;
  }
}

window.addEventListener('pagehide', teardownPanelRuntime);
window.addEventListener('beforeunload', teardownPanelRuntime);

async function init() {
  if (state.unloading) return;
  try {
    await Promise.all([loadSettings(), loadHealth()]);
    if (state.unloading) return;
    await Promise.all([loadInventory(false), loadPresets()]);
    if (state.unloading) return;
    await loadWeActive();
    if (state.unloading) return;
    clearTimeout(state.sseReconnectTimer);
    state.sseReconnectTimer = setTimeout(connectSse, 120);
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    if (els.hostBarText) els.hostBarText.textContent = `初始化异常：${msg}`;
    if (els.libraryMeta) els.libraryMeta.textContent = `加载异常：${msg}`;
  }
}

syncColorSchemeFromHost();
bindEvents();

// Defer all API/media/iframe mounts until after `window.onload` so Chromium fires the
// outer Sidecar iframe `load` event immediately (clearing Antigravity's spinner).
let booted = false;
function bootAfterLoad() {
  if (booted || state.unloading) return;
  booted = true;
  setTimeout(() => { void init(); }, 0);
}
if (document.readyState === 'complete') {
  bootAfterLoad();
} else {
  window.addEventListener('load', bootAfterLoad, { once: true });
  setTimeout(bootAfterLoad, 400);
}
})();
