/**
 * Antigravity Wallpaper Engine — Main Window Overlay & Full-UI Liquid Glass Runtime (Route B).
 *
 * Injected into Antigravity 2.0's main Hub WebContents by `dist/agy-we-host.js`.
 * Features:
 *   - Full-window behind-UI live wallpaper (Scene via WebWallGL, Web via strict-sandbox WE shim,
 *     Video via Range/mp4-vfs faststart, Image & Picture Slideshow).
 *   - Full-UI iOS Liquid Glass with WCAG >= 4.5:1 readability floor & adaptive surface classifier.
 *   - Real-time SSE synchronization (<5ms latency) with the Sidecar Control Panel & WE auto-follow.
 *   - Passive mouse pointer forwarding for interactive Scene/Web wallpapers.
 *   - Power-saving pause on window hidden / blur.
 *   - Zero mascot, zero pet, 100% non-destructive preservation of `antigravity-context-viewer`.
 */
(() => {
  const BOOT = window.__AGY_WE_BOOTSTRAP__;
  try { if (!delete window.__AGY_WE_BOOTSTRAP__) window.__AGY_WE_BOOTSTRAP__ = undefined; }
  catch { window.__AGY_WE_BOOTSTRAP__ = undefined; }
  if (!BOOT || !BOOT.baseUrl) return;

  // Clean up any previous overlay instance on hot-reload
  if (window.__AGY_WE_OVERLAY__ && typeof window.__AGY_WE_OVERLAY__.dispose === 'function') {
    try { window.__AGY_WE_OVERLAY__.dispose(); } catch { /* ignore */ }
  }

  const BASE_URL = String(BOOT.baseUrl).replace(/\/+$/, '');
  const BASE_ORIGIN = new URL(BASE_URL).origin;
  const API_BASE = `${BASE_URL}/wallpaper-engine`;
  const TOKEN = String(BOOT.token || '');
  const CSS_TEXT = String(BOOT.cssText || '');
  const STYLE_ID = 'agy-we-glass-style';
  const LAYER_ID = 'agy-we-layer';
  const SCRIM_ID = 'agy-we-scrim';
  const LAUNCHER_ID = 'agy-we-launcher';
  const LAUNCHER_POS_KEY = 'agy-we-launcher-pos-v1';
  const LAUNCHER_MARGIN = 8;
  const LAUNCHER_DRAG_THRESHOLD = 5;
  const DRAWER_ID = 'agy-we-drawer';

  const DEFAULTS = {
    id: '',
    hostOverlayEnabled: true,
    glassEnabled: true,
    glassBlur: 0,
    glassAlpha: 25,
    glassFidelity: 0,
    glassTintLight: '#ffffff',
    glassTintDark: '#0d1524',
    glassSheenStrength: 15,
    sidebarGlass: false,
    chatVeil: 0,
    border: 0,
    textColorEnabled: true,
    sidebarTextColor: '#e5e1e1',
    chatTextColor: '#ffffff',
    inlineCodeTextColor: '#14a4e1',
    inlineCodeBgAlpha: 20,
    sidebarHighlightAlpha: 15,
    settingsWindowBlur: 60,
    textShadow: false,
    wallpaperBlur: 0,
    scrim: 0.3,
    wallpaperOpacity: 0,
    objectFit: 'cover',
    flip: false,
    sceneLive: true,
    sceneAutoQuality: true,
    launcherHidden: false,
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
    launcherX: null,
    launcherY: null,
  };

  const state = {
    disposed: false,
    settings: { ...DEFAULTS },
    inventory: { wallpapers: [], weAssetsAvailable: false, sceneMediaBase: '' },
    activeStageKey: '',
    liveFrame: null,
    liveBootTuning: null,
    lastLiveTuning: null,
    liveReady: false,
    liveWatchTimer: 0,
    liveRevealTimer: 0,
    liveMsgHandler: null,
    lastPropsJson: '',
    slideTimer: 0,
    rotationTimer: 0,
    sse: null,
    sseReconnectTimer: 0,
    scanTimer: 0,
    scanIdleId: 0,
    dirtyFull: true,
    dirtySidebar: true,
    dirtyTopbar: true,
    dirtyDialogs: true,
    dirtyRoots: new Set(),
    lastThemeDark: null,
    observer: null,
    themeObserver: null,
    windowBlurred: typeof document.hasFocus === 'function' ? !document.hasFocus() : false,
    blurCheckTimer: 0,
    manualPause: false,
    lastPointerSentAt: 0,
    drawerFrame: null,
    launcherDragging: false,
    launcherDragCleanup: null,
  };

  function authHeaders(extra = {}) {
    const h = { ...extra };
    if (TOKEN) h['X-Sidecar-Token'] = TOKEN;
    return h;
  }

  async function apiJson(pathSuffix, options = {}) {
    const res = await fetch(`${API_BASE}${pathSuffix}`, {
      ...options,
      headers: authHeaders(options.headers || {}),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  // ── Color & Luminance Helpers (WCAG Readability Clamping) ──────────────────
  function parseColorRgb(str) {
    const s = String(str || '').trim();
    const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
    if (hex) {
      let h = hex[1];
      if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
      return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
    }
    const rgb = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?/i.exec(s);
    if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), rgb[4] === undefined ? 1 : Number(rgb[4])];
    return null;
  }

  function relLum(r, g, b) {
    const lin = (c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  }

  /**
   * Clamp user-selected tint toward readable theme floor so text maintains contrast.
   * Mirrors dsh-wallpaper-engine's weClampSurfaceColor semantics.
   */
  function clampTintForTheme(hex, isDark, fidelity01) {
    const rgb = parseColorRgb(hex);
    if (!rgb) return isDark ? '#0d1524' : '#ffffff';
    const anchor = isDark ? [13, 21, 36] : [255, 255, 255];
    const mixWeight = 0.22 + 0.52 * fidelity01;
    const out = [0, 1, 2].map((i) => Math.round(rgb[i] * (1 - mixWeight) + anchor[i] * mixWeight));
    return `rgb(${out[0]}, ${out[1]}, ${out[2]})`;
  }

  function detectHostDarkTheme() {
    const html = document.documentElement;
    const body = document.body;
    const cls = `${html.className || ''} ${body ? body.className || '' : ''}`.toLowerCase();
    if (/\bdark\b/.test(cls) || html.getAttribute('data-theme') === 'dark' || html.getAttribute('data-color-scheme') === 'dark') {
      return true;
    }
    if (/\blight\b/.test(cls) || html.getAttribute('data-theme') === 'light' || html.getAttribute('data-color-scheme') === 'light') {
      return false;
    }
    try {
      const cs = getComputedStyle(html);
      const bgVar = cs.getPropertyValue('--background').trim() || cs.getPropertyValue('--color-background-primary').trim();
      const rgb = parseColorRgb(bgVar);
      if (rgb) return relLum(rgb[0], rgb[1], rgb[2]) < 0.45;
      const bodyRgb = body ? parseColorRgb(getComputedStyle(body).backgroundColor) : null;
      if (bodyRgb && (bodyRgb[3] === undefined || bodyRgb[3] > 0.2)) {
        return relLum(bodyRgb[0], bodyRgb[1], bodyRgb[2]) < 0.45;
      }
    } catch { /* fallback */ }
    return window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)').matches : true;
  }

  // ── DOM Layer & Style Mounting ─────────────────────────────────────────────
  function ensureStyleTag() {
    let style = document.getElementById(STYLE_ID);
    if (!style) {
      style = document.createElement('style');
      style.id = STYLE_ID;
      style.setAttribute('data-agy-we-owned', '1');
      (document.head || document.documentElement).appendChild(style);
    }
    if (style.textContent !== CSS_TEXT) style.textContent = CSS_TEXT;
    return style;
  }

  function ensureBackdropNodes() {
    if (!document.body) return null;
    let layer = document.getElementById(LAYER_ID);
    let scrim = document.getElementById(SCRIM_ID);
    if (!layer) {
      layer = document.createElement('div');
      layer.id = LAYER_ID;
      layer.setAttribute('aria-hidden', 'true');
      layer.setAttribute('data-agy-we-owned', '1');
      document.body.prepend(layer);
    }
    if (!scrim) {
      scrim = document.createElement('div');
      scrim.id = SCRIM_ID;
      scrim.setAttribute('aria-hidden', 'true');
      scrim.setAttribute('data-agy-we-owned', '1');
      layer.insertAdjacentElement('afterend', scrim);
    }
    return { layer, scrim };
  }

  function removeBackdropNodes() {
    document.getElementById(LAYER_ID)?.remove();
    document.getElementById(SCRIM_ID)?.remove();
  }

  function clearSurfaceMarks() {
    for (const el of document.querySelectorAll('[data-agy-we-surface]')) {
      el.removeAttribute('data-agy-we-surface');
    }
    for (const el of document.querySelectorAll('[data-agy-we-app-root]')) {
      el.removeAttribute('data-agy-we-app-root');
    }
    for (const el of document.querySelectorAll('[data-agy-we-settings-dialog]')) {
      el.removeAttribute('data-agy-we-settings-dialog');
    }
  }

  // ── Adaptive Full-UI Surface Classifier (Zero Hardcoded Hashes) ────────────
  const PROTECTED_ANCESTOR_SEL = [
    '[data-ag-meter]',
    '[id*="ag-context-meter"]',
    '[data-agy-we-preserve]',
    '[data-testid="title-menu-bar"]',
    '[class*="@container/titlebar"]',
    '[data-testid="window-controls"]',
    '[data-testid*="window-control"]',
    '[class*="window-controls"]',
    '[data-testid="sidecar-iframe-slot"]',
  ].join(', ');

  function isProtectedNode(el) {
    if (!el || el.nodeType !== 1) return true;
    const id = String(el.id || '').toLowerCase();
    const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
    const testId = String(el.getAttribute('data-testid') || '').toLowerCase();
    if (id.startsWith('agy-we-') || el.hasAttribute('data-agy-we-owned')) return true;
    if (id.includes('ag-context-meter') || id.includes('context-meter') || el.hasAttribute('data-ag-meter') || cls.includes('ag-meter')) {
      return true;
    }
    if (testId === 'title-menu-bar' || testId === 'sidecar-iframe-slot' || testId.includes('window-control')) return true;
    if (cls.includes('@container/titlebar') || cls.includes('window-controls')) return true;
    if (el.hasAttribute('data-agy-we-preserve')) return true;
    const tag = el.tagName;
    if (tag === 'WEBVIEW' || tag === 'IFRAME' || tag === 'CANVAS' || tag === 'VIDEO' || tag === 'IMG' || tag === 'SVG') {
      return true;
    }
    return false;
  }

  function containsSidecarOrWindowControls(el) {
    if (!el || typeof el.querySelector !== 'function') return false;
    return Boolean(el.querySelector(
      '[data-testid="sidecar-iframe-slot"], [data-testid="title-menu-bar"], [data-testid="window-controls"], [data-testid*="window-control"], [class*="window-controls"]'
    ));
  }

  function hasVisibleOpaqueBg(style) {
    const bg = style.backgroundColor;
    if (!bg || bg === 'transparent' || bg === 'rgba(0, 0, 0, 0)') return false;
    const rgb = parseColorRgb(bg);
    if (!rgb) return false;
    const alpha = rgb[3] === undefined ? 1 : rgb[3];
    if (alpha < 0.35) return false;
    // Do not overwrite vivid accent/brand/status buttons (high saturation)
    const maxC = Math.max(rgb[0], rgb[1], rgb[2]);
    const minC = Math.min(rgb[0], rgb[1], rgb[2]);
    const spread = maxC - minC;
    if (spread > 48) return false;
    return true;
  }

  function scanAndClassifySurfaces() {
    if (state.disposed || !document.body) return;
    const liveRoots = Array.from(state.dirtyRoots).filter((r) => r && r.isConnected !== false);
    const runFull = state.dirtyFull || (!state.dirtySidebar && !state.dirtyTopbar && !state.dirtyDialogs && liveRoots.length === 0);
    const runTopbar = runFull || state.dirtyTopbar;
    const runSidebar = runFull || state.dirtySidebar;
    const runDialogs = runFull || state.dirtyDialogs;
    const dirtyRoots = runFull ? [] : liveRoots;
    state.dirtyFull = false;
    state.dirtySidebar = false;
    state.dirtyTopbar = false;
    state.dirtyDialogs = false;
    state.dirtyRoots.clear();

    const html = document.documentElement;
    const wpActive = html.getAttribute('data-agy-we-wallpaper') === 'on';
    const glassActive = html.getAttribute('data-agy-we-glass') === 'on';
    // READ: stage decisions without touching DOM attributes. Pending marks
    // preserve same-scan ancestor semantics without forcing layout flushes.
    const marks = new Map();
    const stage = (el, name, value) => {
      if (!marks.has(el)) marks.set(el, new Map());
      marks.get(el).set(name, value);
    };
    const surfaceOf = (el) => marks.get(el)?.has('data-agy-we-surface')
      ? marks.get(el).get('data-agy-we-surface') : el.getAttribute('data-agy-we-surface');
    const surfaceAncestor = (el, types) => {
      for (let cur = el; cur; cur = cur.parentElement) {
        if (types.includes(surfaceOf(cur))) return cur;
      }
      return null;
    };
    if (!wpActive && !glassActive) {
      for (const name of ['data-agy-we-surface', 'data-agy-we-app-root', 'data-agy-we-settings-dialog']) {
        for (const el of document.querySelectorAll('[' + name + ']')) stage(el, name, null);
      }
    } else {

    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;

    // 1. Locate real Antigravity app roots (skipping our own prepended #agy-we-layer/#agy-we-scrim!)
    //    and clear opaque neutral wrappers along the shell + main pane chain so wallpaper shines through.
    if (runFull) {
    const queue = [];
    for (const child of document.body.children) {
      if (isProtectedNode(child)) continue;
      if (child.closest && child.closest(PROTECTED_ANCESTOR_SEL)) continue;
      const rect = child.getBoundingClientRect();
      if (rect.width >= vw * 0.7 && rect.height >= vh * 0.7) {
        const cs = getComputedStyle(child);
        if (cs.position !== 'fixed') {
          stage(child, 'data-agy-we-app-root', '1');
        }
        queue.push({ el: child, depth: 0 });
      }
    }

    while (queue.length) {
      const { el, depth } = queue.shift();
      if (isProtectedNode(el) || depth > 12) continue;
      if (el.closest && el.closest(PROTECTED_ANCESTOR_SEL)) continue;
      const rect = el.getBoundingClientRect();
      // Never glassify or tamper with the top 36px window titlebar strip
      if (rect.top < 36 && rect.height <= 48) continue;
      const isViewportShell = rect.width >= vw * 0.75 && rect.height >= vh * 0.75;
      const isTallSplitColumn = rect.height >= vh * 0.55 && rect.width >= vw * 0.25 && rect.left > 40 && !containsSidecarOrWindowControls(el);
      if (isViewportShell || isTallSplitColumn) {
        const cur = surfaceOf(el);
        if (!cur || cur === 'canvas') {
          stage(el, 'data-agy-we-surface', isViewportShell ? 'canvas' : 'chat-canvas');
        }
        for (const child of el.children) {
          if (!isProtectedNode(child)) queue.push({ el: child, depth: depth + 1 });
        }
      }
    }

    // 1b. Walk upward from key Antigravity content anchors so any deeply nested opaque wrapper
    //     between `body` and the conversation/home/composer column turns transparent cleanly.
    const anchorEls = document.querySelectorAll(
      '[data-testid="conversation-view"], .surface-composer, [data-testid="composer"], [data-testid="sidebar-split"], [data-testid="aux-pane-split"]'
    );
    for (const anchor of anchorEls) {
      let cur = anchor.parentElement;
      let hops = 0;
      while (cur && cur !== document.body && cur !== document.documentElement && hops < 14) {
        hops += 1;
        if (!isProtectedNode(cur) && !cur.closest(PROTECTED_ANCESTOR_SEL)) {
          const rect = cur.getBoundingClientRect();
          if (rect.height >= vh * 0.5 && !(rect.top < 36 && rect.height <= 56) && !surfaceOf(cur)) {
            const cs = getComputedStyle(cur);
            if (hasVisibleOpaqueBg(cs)) {
              stage(cur, 'data-agy-we-surface', 'canvas');
            }
          }
        }
        cur = cur.parentElement;
      }
    }

    // 2. Semantic + geometric classification for Sidebars, Chat Canvas, Composer, Code/Cards, Floaters
    }
    const CANDIDATE_SEL = 'aside, nav, main, form, pre, [role="dialog"], [role="menu"], [role="listbox"], [role="complementary"], [data-radix-popper-content-wrapper], [class*="sidebar" i], [class*="panel" i], [class*="card" i], [class*="bg-"]';
    let candidates;
    if (runFull) {
      candidates = document.querySelectorAll(CANDIDATE_SEL);
    } else {
      const seenCand = new Set();
      for (const root of dirtyRoots) {
        if (root.matches && root.matches(CANDIDATE_SEL)) seenCand.add(root);
        if (root.querySelectorAll) {
          for (const el of root.querySelectorAll(CANDIDATE_SEL)) seenCand.add(el);
        }
      }
      candidates = seenCand;
    }
    let visited = 0;
    for (const el of candidates) {
      if (visited > 500) break;
      if (isProtectedNode(el)) continue;
      if (el.closest(PROTECTED_ANCESTOR_SEL)) continue;
      visited += 1;

      const tag = el.tagName;
      const role = (el.getAttribute('role') || '').toLowerCase();
      const rect = el.getBoundingClientRect();
      if (rect.width < 24 || rect.height < 20) continue;

      // Never touch the top 38px titlebar / Windows caption-button strip
      if (rect.top < 36 && rect.height <= 56) continue;
      // Never wrap containers that host top titlebars, window controls, or Sidecar iframes in opaque glass
      if (containsSidecarOrWindowControls(el)) continue;
      // Floaters (checked before nested-surface guard so inline popovers/menus stay glassified)
      if (role === 'dialog' || role === 'menu' || role === 'listbox' || el.hasAttribute('data-radix-popper-content-wrapper')) {
        stage(el, 'data-agy-we-surface', 'floater');
        continue;
      }

      // Avoid stacking nested glass/backdrop-filter layers inside an already-glassified container
      if (el.parentElement && surfaceAncestor(el.parentElement, ['sidebar', 'composer', 'floater', 'surface'])) {
        if (surfaceOf(el) === 'surface') {
          stage(el, 'data-agy-we-surface', null);
        }
        continue;
      }

      // Composer / Prompt input wrapper
      if (tag === 'FORM' && (el.querySelector('textarea, [contenteditable="true"]') || rect.bottom >= vh * 0.72)) {
        stage(el, 'data-agy-we-surface', 'composer');
        continue;
      }

      // Left navigation sidebar (docked on left; never clobber right Sidecar iframe panel)
      const isLeftDocked = rect.height >= vh * 0.55 && rect.width >= 150 && rect.width <= Math.min(420, vw * 0.35) && rect.left <= 24;
      if (tag === 'ASIDE' || role === 'complementary' || (tag === 'NAV' && isLeftDocked) || (isLeftDocked && /sidebar|rail|pane|bg-/i.test(String(el.className || '')))) {
        stage(el, 'data-agy-we-surface', 'sidebar');
        continue;
      }

      // Code blocks: when Antigravity wraps a rounded card <div> inside <pre>,
      // keep <pre> transparent and glassify only the inner card so shading never stacks twice.
      if (tag === 'PRE') {
        const directDivs = el.querySelectorAll(':scope > div');
        const innerCard = !el.querySelector(':scope > code') && directDivs.length === 1 ? directDivs[0] : null;
        if (innerCard && !isProtectedNode(innerCard)) {
          stage(el, 'data-agy-we-surface', 'pre-clear');
          stage(innerCard, 'data-agy-we-surface', 'surface');
        } else {
          stage(el, 'data-agy-we-surface', 'surface');
        }
        continue;
      }

      // Main conversation column canvas (works even in 3-pane split where center is ~35-40% width)
      if (tag === 'MAIN' || (rect.width >= vw * 0.3 && rect.height >= vh * 0.6 && rect.left > 40)) {
        const cur = surfaceOf(el);
        if (!cur || cur === 'canvas') stage(el, 'data-agy-we-surface', 'chat-canvas');
        continue;
      }

      // Remaining opaque neutral surfaces: clear large opaque backgrounds or glassify card containers
      if (Boolean(surfaceOf(el))) continue;
      const cs = getComputedStyle(el);
      if (!hasVisibleOpaqueBg(cs)) continue;
      if (rect.width >= vw * 0.32 && rect.height >= vh * 0.55) {
        stage(el, 'data-agy-we-surface', 'canvas');
      } else if (rect.width >= 120 && rect.height >= 40) {
        if (el.querySelector('textarea, [contenteditable="true"]') && rect.bottom >= vh * 0.65) {
          stage(el, 'data-agy-we-surface', 'composer');
        } else {
          stage(el, 'data-agy-we-surface', 'surface');
        }
      }
    }

    // 3. Clear remaining opaque neutral plates in topbar strips (without altering drag regions or buttons)
    if (runTopbar) {
    const TOPBAR_SKIP_SEL = [
      '[data-ag-meter]',
      '[id*="ag-context-meter"]',
      '#ag-om-main-capsule-host',
      '#ag-classic-topbar-strip-host',
      '#ag-topbar-ws-controls',
      '[data-agy-we-preserve]',
      '[role="dialog"]',
      '[role="menu"]',
      '[role="listbox"]',
      '[role="tooltip"]',
      '[data-radix-popper-content-wrapper]',
      '[data-testid="sidecar-iframe-slot"]',
    ].join(', ');
    const topbarRoots = document.querySelectorAll(
      '.agy-shell > div:first-child, [data-testid="titlebar"], [data-testid="title-menu-bar"], [class*="@container/titlebar"], [data-testid="conversation-header"], [class*="shell-canvas"], header'
    );
    const topbarNodes = new Set();
    for (const root of topbarRoots) {
      topbarNodes.add(root);
      const r = root.getBoundingClientRect();
      if (r.top <= 16 && r.height >= 18 && r.height <= 64) {
        for (const sub of root.querySelectorAll('div, nav, header')) {
          if (topbarNodes.size >= 120) break;
          topbarNodes.add(sub);
        }
      }
    }
    for (const el of topbarNodes) {
      if (!el || el.nodeType !== 1) continue;
      const id = String(el.id || '').toLowerCase();
      if (id.startsWith('agy-we-') || el.hasAttribute('data-agy-we-owned')) continue;
      if (el.matches('.agy-inset-shell, button, a, input, select, textarea, [role="button"], [role="tab"]')) continue;
      if (el.closest(TOPBAR_SKIP_SEL)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.top > 16 || rect.height < 20 || rect.height > 64 || rect.width < 120) continue;
      const cur = surfaceOf(el);
      if (cur && cur !== 'canvas' && cur !== 'topbar-clear') continue;
      const cs = getComputedStyle(el);
      if (
        hasVisibleOpaqueBg(cs) ||
        el.matches('[data-testid="titlebar"], [data-testid="title-menu-bar"], [class*="@container/titlebar"], [data-testid="conversation-header"], [class*="shell-canvas"]')
      ) {
        stage(el, 'data-agy-we-surface', 'topbar-clear');
      }
    }

    // 4. Clear nested opaque neutral headers/plates inside the left sidebar (e.g. sticky Conversations/Idle bars)
    }
    if (runSidebar) {
    const SIDEBAR_SKIP_SEL = [
      '[data-ag-meter]',
      '[id*="ag-context-meter"]',
      '[data-agy-we-preserve]',
      '[role="dialog"]',
      '[role="menu"]',
      '[role="listbox"]',
      '[data-radix-popper-content-wrapper]',
      '[data-testid="conversation-row-sidebar"]',
      '.agy-sidebar-row',
      '.ag-sb-filter-wrap',
      '[data-ag-sidebar-filter="bar"]',
    ].join(', ');
    const sidebarRoots = new Set(document.querySelectorAll('[data-testid="sidebar-split"] > div:first-child, [data-agy-we-surface="sidebar"]'));
    for (const el of marks.keys()) if (surfaceOf(el) === 'sidebar') sidebarRoots.add(el);
    let sbVisited = 0;
    for (const sbRoot of sidebarRoots) {
      for (const el of sbRoot.querySelectorAll('div, header, nav, section, aside')) {
        if (sbVisited > 250) break;
        if (el === sbRoot || surfaceOf(el) === 'sidebar') continue;
        if (isProtectedNode(el) || el.closest(SIDEBAR_SKIP_SEL)) continue;
        if (el.matches('[data-selected="true"], [aria-selected="true"], [aria-current="page"], [role="button"], [role="menuitem"], [role="option"]')) continue;
        sbVisited += 1;
        const rect = el.getBoundingClientRect();
        if (rect.width < 100 || rect.height < 18) continue;
        const cs = getComputedStyle(el);
        const isSticky = cs.position === 'sticky';
        if (!isSticky && el.querySelector(':scope > input, :scope > textarea')) continue;
        const hasBg = hasVisibleOpaqueBg(cs) || (
          isSticky && (
            (cs.backgroundColor && cs.backgroundColor !== 'transparent' && cs.backgroundColor !== 'rgba(0, 0, 0, 0)') ||
            (cs.backgroundImage && cs.backgroundImage !== 'none')
          )
        );
        if (hasBg) {
          stage(el, 'data-agy-we-surface', 'sidebar-clear');
        }
      }
    }

    // 5. Inspect Settings / large modal dialogs: clear opaque neutral ancestor/self/child
    //    slabs inside the dialog (including the left navigation rail & sticky search/footer
    //    bars) so independent Settings frosting extends evenly across the entire modal.
    }
    if (runDialogs) {
    const DIALOG_SKIP_SEL = [
      '[data-agy-we-preserve]',
      '[data-ag-meter]',
      '[data-slot="toggle-group"]',
      '.agy-card',
      '[data-ag-cs-nav-active="1"]',
      '[data-selected="true"]',
      '[aria-selected="true"]',
      '[aria-current="page"]',
    ].join(', ');
    const dialogs = document.querySelectorAll('[role="dialog"]:not([data-agy-we-preserve]), [data-ag-cs-settings-dlg="1"]:not([data-agy-we-preserve])');
    for (const dlg of dialogs) {
      if (isProtectedNode(dlg)) continue;
      const dlgRect = dlg.getBoundingClientRect();
      const isSettingsDlg = dlg.getAttribute('data-ag-cs-settings-dlg') === '1'
        || Boolean(dlg.querySelector('[data-ag-cs-settings-nav="1"]'))
        || (dlgRect.width >= vw * 0.55 && dlgRect.height >= vh * 0.55);
      if (isSettingsDlg) {
        stage(dlg, 'data-agy-we-settings-dialog', '1');
      }
      if (dlgRect.width < 320 || dlgRect.height < 260) continue;

      let dlgVisited = 0;
      for (const el of dlg.querySelectorAll('div, aside, nav, section, header, footer')) {
        if (dlgVisited > 350) break;
        if (el === dlg || isProtectedNode(el)) continue;
        if (el.closest(DIALOG_SKIP_SEL)) continue;
        if (el.matches('button, input, select, textarea, [role="button"], [role="switch"], [role="tab"], [role="menuitem"], [role="option"]')) continue;
        dlgVisited += 1;

        const r = el.getBoundingClientRect();
        if (r.width < 120 || r.height < 28) continue;
        const isNavEl = el.getAttribute('data-ag-cs-settings-nav') === '1'
          || (isSettingsDlg && r.left <= dlgRect.left + 28 && r.width >= 150 && r.width <= 360 && r.height >= dlgRect.height * 0.55);
        if (isNavEl && !(el.parentElement && surfaceAncestor(el.parentElement, ['dialog-nav']))) {
          stage(el, 'data-agy-we-surface', 'dialog-nav');
          continue;
        }
        const cs = getComputedStyle(el);
        const insideNav = Boolean(el.closest('[data-ag-cs-settings-nav="1"]') || surfaceAncestor(el, ['dialog-nav']));
        if (hasVisibleOpaqueBg(cs) || (insideNav && cs.backgroundColor && cs.backgroundColor !== 'transparent' && cs.backgroundColor !== 'rgba(0, 0, 0, 0)')) {
          stage(el, 'data-agy-we-surface', 'dialog-clear');
        }
      }
    }
    }
    }
    // Complete attribute comparisons before the first mutation.
    const writes = [];
    for (const [el, attrs] of marks) {
      for (const [name, value] of attrs) {
        if (el.getAttribute(name) !== value) writes.push({ el, name, value });
      }
    }
    // WRITE: mutations only, no layout/style/selector/attribute reads.
    for (const { el, name, value } of writes) {
      if (value === null) el.removeAttribute(name);
      else el.setAttribute(name, value);
    }
  }

  function scheduleSurfaceScan(scope = 'full', rootEl = null) {
    if (scope === 'full') {
      state.dirtyFull = true;
      state.dirtyRoots.clear();
    } else if (scope === 'sidebar') {
      state.dirtySidebar = true;
      if (rootEl) state.dirtyRoots.add(rootEl);
    } else if (scope === 'topbar') {
      state.dirtyTopbar = true;
      if (rootEl) state.dirtyRoots.add(rootEl);
    } else if (scope === 'dialogs') {
      state.dirtyDialogs = true;
      if (rootEl) state.dirtyRoots.add(rootEl);
    } else if (scope === 'chat' && rootEl) {
      state.dirtyRoots.add(rootEl);
    }
    if (state.dirtyRoots.size > 16) {
      state.dirtyFull = true;
      state.dirtyRoots.clear();
    }
    if (state.disposed || document.hidden || state.scanTimer || state.scanIdleId) return;
    state.scanTimer = setTimeout(() => {
      state.scanTimer = 0;
      if (state.disposed || document.hidden) return;
      if (typeof requestIdleCallback === 'function') {
        state.scanIdleId = requestIdleCallback(() => {
          state.scanIdleId = 0;
          if (state.disposed || document.hidden) return;
          scanAndClassifySurfaces();
        }, { timeout: 800 });
      } else {
        scanAndClassifySurfaces();
      }
    }, 450);
  }

  // ── Visual & Glass CSS Variables Application ───────────────────────────────
  function applyEffects() {
    if (state.disposed) return;
    const html = document.documentElement;
    const s = state.settings;
    const overlayOn = s.hostOverlayEnabled !== false;
    const wp = currentWallpaper();
    const wpActive = Boolean(overlayOn && wp);
    const glassActive = Boolean(overlayOn && s.glassEnabled !== false);
    const isDark = detectHostDarkTheme();
    state.lastThemeDark = isDark;

    html.setAttribute('data-agy-we-theme', isDark ? 'dark' : 'light');

    if (!overlayOn) {
      html.removeAttribute('data-agy-we-wallpaper');
      html.removeAttribute('data-agy-we-glass');
      html.removeAttribute('data-agy-we-glass-blur');
      html.removeAttribute('data-agy-we-settings-blur');
      html.removeAttribute('data-agy-we-sidebar-glass');
      html.removeAttribute('data-agy-we-text-color');
      html.removeAttribute('data-agy-we-text-shadow');
      clearSurfaceMarks();
      removeBackdropNodes();
      syncDrawerTheme(isDark);
      return;
    }

    ensureStyleTag();
    if (wpActive) html.setAttribute('data-agy-we-wallpaper', 'on');
    else html.removeAttribute('data-agy-we-wallpaper');

    if (glassActive) html.setAttribute('data-agy-we-glass', 'on');
    else html.removeAttribute('data-agy-we-glass');

    if (Boolean(s.sidebarGlass)) html.setAttribute('data-agy-we-sidebar-glass', 'on');
    else html.removeAttribute('data-agy-we-sidebar-glass');

    const textColorOn = Boolean(s.textColorEnabled);
    const textShadowOn = Boolean(s.textShadow);

    const blurPx = Math.max(0, Math.min(60, Number(s.wallpaperBlur) || 0));
    const scrim = Math.max(0, Math.min(1, Number(s.scrim) || 0));
    const opacity = (100 - Math.max(0, Math.min(90, Number(s.wallpaperOpacity) || 0))) / 100;
    const fit = s.objectFit || 'cover';
    const scale = blurPx > 0 ? 1 + blurPx * 0.012 : 1;
    const flip = s.flip ? 'scaleX(-1)' : '';
    const transform = [scale > 1 ? `scale(${scale.toFixed(3)})` : '', flip].filter(Boolean).join(' ') || 'none';

    const glassBlur = Math.max(0, Math.min(40, Number(s.glassBlur ?? DEFAULTS.glassBlur)));
    const glassAlpha = Math.max(0, Math.min(100, Number(s.glassAlpha ?? DEFAULTS.glassAlpha))) / 100;
    const fidelity01 = Math.max(0, Math.min(100, Number(s.glassFidelity ?? DEFAULTS.glassFidelity))) / 100;
    const sheen01 = Math.max(0, Math.min(100, Number(s.glassSheenStrength ?? DEFAULTS.glassSheenStrength))) / 100;
    const chatVeil = Math.max(0, Math.min(90, Number(s.chatVeil ?? DEFAULTS.chatVeil))) / 100;
    const border = Math.max(0, Math.min(1, Number(s.border ?? DEFAULTS.border)));
    const inlineCodeBgAlpha = Math.max(0, Math.min(100, Number(s.inlineCodeBgAlpha ?? DEFAULTS.inlineCodeBgAlpha))) / 100;
    const sidebarPillAlpha = Math.max(0, Math.min(100, Number(s.sidebarHighlightAlpha ?? DEFAULTS.sidebarHighlightAlpha))) / 100;
    const settingsBlur = Math.max(0, Math.min(60, Number(s.settingsWindowBlur ?? DEFAULTS.settingsWindowBlur)));
    const tintLight = s.glassTintLight || DEFAULTS.glassTintLight;
    const tintDark = s.glassTintDark || DEFAULTS.glassTintDark;
    const sidebarText = /^#[0-9a-f]{6}$/i.test(s.sidebarTextColor || '') ? s.sidebarTextColor : DEFAULTS.sidebarTextColor;
    const chatText = /^#[0-9a-f]{6}$/i.test(s.chatTextColor || '') ? s.chatTextColor : DEFAULTS.chatTextColor;
    const inlineCodeText = /^#[0-9a-f]{6}$/i.test(s.inlineCodeTextColor || '') ? s.inlineCodeTextColor : DEFAULTS.inlineCodeTextColor;
    const isLightColor = (hex, fallbackLight) => {
      const rgb = parseColorRgb(hex);
      return rgb ? relLum(rgb[0], rgb[1], rgb[2]) >= 0.35 : fallbackLight;
    };
    // In Light Theme, automatically suppress dark-theme light/white text overrides so
    // Settings dialogs, white toggles, Analytics cards, and chat stay crisp dark ink.
    const hasLightCustomText = isLightColor(chatText, true) || isLightColor(sidebarText, true);
    const effectiveTextColorOn = isDark ? textColorOn : (textColorOn && !hasLightCustomText);
    if (effectiveTextColorOn) html.setAttribute('data-agy-we-text-color', 'on');
    else html.removeAttribute('data-agy-we-text-color');
    if (textShadowOn) html.setAttribute('data-agy-we-text-shadow', 'on');
    else html.removeAttribute('data-agy-we-text-shadow');

    const darkHalo = '0 1px 3px rgba(0, 0, 0, 0.85), 0 0 12px rgba(0, 0, 0, 0.55)';
    const sidebarIsLight = effectiveTextColorOn ? isLightColor(sidebarText, isDark) : isDark;
    const chatIsLight = effectiveTextColorOn ? isLightColor(chatText, isDark) : isDark;
    const sidebarPillBase = sidebarIsLight ? '#0d1524' : '#ffffff';

    const rootStyle = html.style;
    rootStyle.setProperty('--agy-we-blur-filter', blurPx > 0 ? `blur(${blurPx}px)` : 'none');
    rootStyle.setProperty('--agy-we-scrim', String(scrim));
    rootStyle.setProperty('--agy-we-opacity', String(opacity));
    rootStyle.setProperty('--agy-we-fit', fit);
    rootStyle.setProperty('--agy-we-transform', transform);
    rootStyle.setProperty('--agy-we-glass-blur', `${glassBlur}px`);
    const drawerBlur = glassBlur > 0 ? Math.max(12, Math.min(28, glassBlur)) : 16;
    rootStyle.setProperty('--agy-we-drawer-blur', `${drawerBlur}px`);
    if (glassBlur <= 0) html.setAttribute('data-agy-we-glass-blur', '0');
    else html.removeAttribute('data-agy-we-glass-blur');
    rootStyle.setProperty('--agy-we-glass-alpha', String(glassAlpha));
    rootStyle.setProperty('--agy-we-glass-fidelity', String(fidelity01));
    rootStyle.setProperty('--agy-we-glass-sheen', String(sheen01));
    rootStyle.setProperty('--agy-we-chat-veil', String(chatVeil));
    rootStyle.setProperty('--agy-we-border', String(border));
    rootStyle.setProperty('--agy-we-tint-light', tintLight);
    rootStyle.setProperty('--agy-we-tint-dark', tintDark);
    rootStyle.setProperty('--agy-we-tint-light-clamped', clampTintForTheme(tintLight, false, fidelity01));
    rootStyle.setProperty('--agy-we-tint-dark-clamped', clampTintForTheme(tintDark, true, fidelity01));
    rootStyle.setProperty('--agy-we-sidebar-text', sidebarText);
    rootStyle.setProperty('--agy-we-chat-text', chatText);
    rootStyle.setProperty('--agy-we-inline-code-text', inlineCodeText);
    rootStyle.setProperty('--agy-we-inline-code-bg-alpha', String(inlineCodeBgAlpha));
    rootStyle.setProperty('--agy-we-sidebar-pill-alpha', String(sidebarPillAlpha));
    rootStyle.setProperty('--agy-we-sidebar-pill-base', sidebarPillBase);
    rootStyle.setProperty('--agy-we-settings-blur', `${settingsBlur}px`);
    if (settingsBlur <= 0) html.setAttribute('data-agy-we-settings-blur', '0');
    else html.removeAttribute('data-agy-we-settings-blur');
    rootStyle.setProperty('--agy-we-sidebar-text-shadow', sidebarIsLight ? darkHalo : 'none');
    rootStyle.setProperty('--agy-we-sidebar-icon-shadow', sidebarIsLight
      ? 'drop-shadow(0 1px 2px rgba(0, 0, 0, 0.8))'
      : 'none');
    rootStyle.setProperty('--agy-we-chat-text-shadow', chatIsLight ? darkHalo : 'none');
    if (wp && wp.schemeColor) rootStyle.setProperty('--agy-we-underlay', wp.schemeColor);
    else rootStyle.removeProperty('--agy-we-underlay');

    syncDrawerTheme(isDark);
    scheduleSurfaceScan();
  }

  // ── Always-Available Fallback Launcher & Control Drawer ────────────────────
  function syncDrawerTheme(isDark = detectHostDarkTheme()) {
    const win = state.drawerFrame && state.drawerFrame.contentWindow;
    if (!win) return;
    const panelGlass = Boolean(state.settings.hostOverlayEnabled !== false && state.settings.glassEnabled !== false);
    try {
      win.postMessage({
        type: 'theme-change',
        payload: {
          cssVariables: isDark
            ? { '--background': '#0f172a', '--foreground': '#f8fafc' }
            : { '--background': '#ffffff', '--foreground': '#0f172a' },
          panelGlass,
          tintDark: state.settings.glassTintDark || DEFAULTS.glassTintDark,
          tintLight: state.settings.glassTintLight || DEFAULTS.glassTintLight,
        },
      }, BASE_ORIGIN);
    } catch { /* ignore */ }
  }

  function buildPanelUrl() {
    const params = new URLSearchParams();
    if (TOKEN) params.set('token', TOKEN);
    if (state.settings.hostOverlayEnabled !== false && state.settings.glassEnabled !== false) {
      params.set('embed', 'glass');
    }
    params.set('theme', detectHostDarkTheme() ? 'dark' : 'light');
    return `${BASE_URL}/?${params.toString()}`;
  }

  function closePanelDrawer() {
    const drawer = document.getElementById(DRAWER_ID);
    if (state.drawerFrame) {
      try { state.drawerFrame.src = 'about:blank'; } catch { /* ignore */ }
      state.drawerFrame = null;
    }
    drawer?.remove();
    const btn = document.getElementById(LAUNCHER_ID);
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  function openPanelDrawer() {
    if (state.disposed || !document.body) return;
    ensureStyleTag();
    ensureLauncher();
    if (document.getElementById(DRAWER_ID)) return;

    const drawer = document.createElement('section');
    drawer.id = DRAWER_ID;
    drawer.setAttribute('data-agy-we-owned', '1');
    drawer.setAttribute('data-agy-we-preserve', '1');
    drawer.setAttribute('aria-label', '壁纸引擎控制面板');

    const head = document.createElement('div');
    head.id = 'agy-we-drawer-head';
    head.setAttribute('data-agy-we-owned', '1');

    const titleWrap = document.createElement('div');
    titleWrap.id = 'agy-we-drawer-title';
    const icon = document.createElement('img');
    icon.src = `${BASE_URL}/logo.svg`;
    icon.alt = '';
    const label = document.createElement('span');
    label.textContent = '壁纸引擎';
    titleWrap.appendChild(icon);
    titleWrap.appendChild(label);

    const actions = document.createElement('div');
    actions.id = 'agy-we-drawer-actions';
    const btnReload = document.createElement('button');
    btnReload.type = 'button';
    btnReload.title = '重新加载控制面板';
    btnReload.textContent = '↻';
    btnReload.addEventListener('click', () => {
      if (state.drawerFrame) state.drawerFrame.src = buildPanelUrl();
    });
    const btnClose = document.createElement('button');
    btnClose.type = 'button';
    btnClose.title = '关闭面板 (Esc)';
    btnClose.textContent = '✕';
    btnClose.addEventListener('click', closePanelDrawer);
    actions.appendChild(btnReload);
    actions.appendChild(btnClose);

    head.appendChild(titleWrap);
    head.appendChild(actions);

    const iframe = document.createElement('iframe');
    iframe.id = 'agy-we-drawer-frame';
    iframe.setAttribute('data-agy-we-owned', '1');
    iframe.allow = 'autoplay';
    iframe.src = buildPanelUrl();
    iframe.addEventListener('load', () => syncDrawerTheme());
    state.drawerFrame = iframe;

    drawer.appendChild(head);
    drawer.appendChild(iframe);
    document.body.appendChild(drawer);

    const btn = document.getElementById(LAUNCHER_ID);
    if (btn) btn.setAttribute('aria-expanded', 'true');
  }

  function togglePanelDrawer() {
    if (document.getElementById(DRAWER_ID)) closePanelDrawer();
    else openPanelDrawer();
  }

  function clampLauncherPosition(btn, x, y) {
    const w = (btn && btn.offsetWidth) || 36;
    const h = (btn && btn.offsetHeight) || 36;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const maxX = Math.max(LAUNCHER_MARGIN, Math.floor(vw - w - LAUNCHER_MARGIN));
    const maxY = Math.max(LAUNCHER_MARGIN, Math.floor(vh - h - LAUNCHER_MARGIN));
    return {
      x: Math.round(Math.min(maxX, Math.max(LAUNCHER_MARGIN, x))),
      y: Math.round(Math.min(maxY, Math.max(LAUNCHER_MARGIN, y))),
    };
  }

  function applyLauncherPosition(btn, x, y) {
    if (!btn) return null;
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      btn.style.left = '';
      btn.style.top = '';
      btn.style.right = '';
      btn.style.bottom = '';
      return null;
    }
    const pos = clampLauncherPosition(btn, x, y);
    btn.style.left = `${pos.x}px`;
    btn.style.top = `${pos.y}px`;
    btn.style.right = 'auto';
    btn.style.bottom = 'auto';
    return pos;
  }

  function readCachedLauncherPosition() {
    try {
      const raw = window.localStorage.getItem(LAUNCHER_POS_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && Number.isFinite(parsed.x) && Number.isFinite(parsed.y)) {
        return { x: parsed.x, y: parsed.y };
      }
    } catch { /* ignore */ }
    return null;
  }

  function writeCachedLauncherPosition(x, y) {
    try {
      if (Number.isFinite(x) && Number.isFinite(y)) {
        window.localStorage.setItem(LAUNCHER_POS_KEY, JSON.stringify({ x, y }));
      } else {
        window.localStorage.removeItem(LAUNCHER_POS_KEY);
      }
    } catch { /* ignore */ }
  }

  function syncLauncherPositionFromSettings() {
    if (state.disposed || state.launcherDragging) return;
    const btn = document.getElementById(LAUNCHER_ID);
    if (btn) btn.hidden = state.settings.launcherHidden === true;
    const x = state.settings.launcherX;
    const y = state.settings.launcherY;
    if (Number.isFinite(x) && Number.isFinite(y)) {
      const rx = Math.round(x);
      const ry = Math.round(y);
      if (btn) applyLauncherPosition(btn, rx, ry);
      writeCachedLauncherPosition(rx, ry);
    } else {
      if (btn) applyLauncherPosition(btn, null, null);
      writeCachedLauncherPosition(null, null);
    }
  }

  function reclampLauncherOnResize() {
    if (state.disposed || state.launcherDragging) return;
    const btn = document.getElementById(LAUNCHER_ID);
    if (!btn) return;
    if (Number.isFinite(state.settings.launcherX) && Number.isFinite(state.settings.launcherY)) {
      applyLauncherPosition(btn, state.settings.launcherX, state.settings.launcherY);
      return;
    }
    if (btn.style.left && btn.style.top) {
      const left = Number.parseFloat(btn.style.left);
      const top = Number.parseFloat(btn.style.top);
      if (Number.isFinite(left) && Number.isFinite(top)) {
        applyLauncherPosition(btn, left, top);
      }
    }
  }

  function ensureLauncher() {
    if (state.disposed || !document.body) return null;
    ensureStyleTag();
    let btn = document.getElementById(LAUNCHER_ID);
    if (!btn) {
      btn = document.createElement('button');
      btn.id = LAUNCHER_ID;
      btn.type = 'button';
      btn.draggable = false;
      btn.setAttribute('data-agy-we-owned', '1');
      btn.setAttribute('data-agy-we-preserve', '1');
      btn.setAttribute('aria-label', '打开壁纸引擎控制面板');
      btn.setAttribute('aria-expanded', 'false');
      btn.title = '壁纸引擎控制面板（拖动可移动，Ctrl+Shift+Alt+P）';
      const img = document.createElement('img');
      img.src = `${BASE_URL}/logo.svg`;
      img.alt = '壁纸引擎';
      img.draggable = false;
      btn.appendChild(img);

      let activePointerId = null;
      let startX = 0;
      let startY = 0;
      let startLeft = 0;
      let startTop = 0;
      let dragging = false;
      let lastPos = null;
      let suppressClickUntil = 0;

      const clearDragListeners = () => {
        window.removeEventListener('pointermove', onDragMove);
        window.removeEventListener('pointerup', onDragEnd);
        window.removeEventListener('pointercancel', onDragEnd);
        window.removeEventListener('blur', cleanupDrag);
        if (state.launcherDragCleanup === cleanupDrag) {
          state.launcherDragCleanup = null;
        }
      };

      const cleanupDrag = () => {
        const pointerId = activePointerId;
        activePointerId = null;
        dragging = false;
        lastPos = null;
        clearDragListeners();
        state.launcherDragging = false;
        btn.removeAttribute('data-dragging');
        document.documentElement.removeAttribute('data-agy-we-launcher-dragging');
        if (pointerId !== null) {
          try {
            if (!btn.hasPointerCapture || btn.hasPointerCapture(pointerId)) {
              btn.releasePointerCapture(pointerId);
            }
          } catch { /* ignore */ }
        }
      };

      const onDragMove = (e) => {
        if (e.pointerId !== activePointerId) return;
        if (e.pointerType === 'mouse' && typeof e.buttons === 'number' && (e.buttons & 1) === 0) {
          onDragEnd(e);
          return;
        }
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        if (!dragging) {
          if (Math.hypot(dx, dy) < LAUNCHER_DRAG_THRESHOLD) return;
          dragging = true;
          state.launcherDragging = true;
          btn.setAttribute('data-dragging', '1');
          document.documentElement.setAttribute('data-agy-we-launcher-dragging', '1');
          try { btn.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        }
        e.preventDefault();
        lastPos = applyLauncherPosition(btn, startLeft + dx, startTop + dy);
      };

      const onDragEnd = (e) => {
        if (e.pointerId !== activePointerId) return;
        const wasDragging = dragging;
        const finalPos = lastPos;
        cleanupDrag();
        if (wasDragging) {
          suppressClickUntil = Date.now() + 250;
          if (finalPos && Number.isFinite(finalPos.x) && Number.isFinite(finalPos.y)) {
            state.settings.launcherX = finalPos.x;
            state.settings.launcherY = finalPos.y;
            writeCachedLauncherPosition(finalPos.x, finalPos.y);
            fetch(`${API_BASE}/settings`, {
              method: 'PUT',
              headers: authHeaders({ 'Content-Type': 'application/json' }),
              body: JSON.stringify({ launcherX: finalPos.x, launcherY: finalPos.y }),
            }).catch(() => {});
          }
        }
      };

      btn.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || activePointerId !== null) return;
        const rect = btn.getBoundingClientRect();
        const w = btn.offsetWidth || 36;
        const h = btn.offsetHeight || 36;
        activePointerId = e.pointerId;
        startX = e.clientX;
        startY = e.clientY;
        startLeft = rect.width > 0 ? rect.left + (rect.width - w) / 2 : rect.left;
        startTop = rect.height > 0 ? rect.top + (rect.height - h) / 2 : rect.top;
        dragging = false;
        lastPos = null;
        state.launcherDragCleanup = cleanupDrag;
        window.addEventListener('pointermove', onDragMove);
        window.addEventListener('pointerup', onDragEnd);
        window.addEventListener('pointercancel', onDragEnd);
        window.addEventListener('blur', cleanupDrag);
      });

      btn.addEventListener('lostpointercapture', (e) => {
        if (dragging && e.pointerId === activePointerId) {
          onDragEnd(e);
        }
      });

      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (Date.now() < suppressClickUntil) {
          suppressClickUntil = 0;
          e.preventDefault();
          return;
        }
        togglePanelDrawer();
      });

      document.body.appendChild(btn);
      if (Number.isFinite(state.settings.launcherX) && Number.isFinite(state.settings.launcherY)) {
        applyLauncherPosition(btn, state.settings.launcherX, state.settings.launcherY);
      } else {
        const cached = readCachedLauncherPosition();
        if (cached) applyLauncherPosition(btn, cached.x, cached.y);
      }
    }
    btn.hidden = state.settings.launcherHidden === true;
    return btn;
  }

  // ── Behind-UI Wallpaper Layer Mounting ─────────────────────────────────────
  function currentWallpaper() {
    const id = state.settings.id;
    if (!id) return null;
    return (state.inventory.wallpapers || []).find((w) => w.id === id) || null;
  }

  function fullUrl(relOrAbs) {
    if (!relOrAbs) return '';
    if (/^https?:\/\//i.test(relOrAbs)) return relOrAbs;
    return `${BASE_URL}${relOrAbs.startsWith('/') ? '' : '/'}${relOrAbs}`;
  }

  function clearMediaTimers() {
    clearTimeout(state.liveWatchTimer);
    state.liveWatchTimer = 0;
    clearTimeout(state.liveRevealTimer);
    state.liveRevealTimer = 0;
    clearInterval(state.slideTimer);
    state.slideTimer = 0;
    if (state.liveMsgHandler) {
      window.removeEventListener('message', state.liveMsgHandler);
      state.liveMsgHandler = null;
    }
    const layer = document.getElementById(LAYER_ID);
    if (layer) {
      for (const vid of layer.querySelectorAll('video')) {
        try { vid.pause(); vid.removeAttribute('src'); vid.load(); } catch { /* ignore */ }
      }
      for (const fr of layer.querySelectorAll('iframe')) {
        try { fr.src = 'about:blank'; } catch { /* ignore */ }
      }
    }
    state.liveFrame = null;
    state.liveBootTuning = null;
    state.lastLiveTuning = null;
    state.liveReady = false;
    state.lastPropsJson = '';
  }

  function propsTokenOf(wp) {
    if (!wp) return '';
    if (typeof wp.propsUrl === 'string' && wp.propsUrl) {
      const idx = wp.propsUrl.lastIndexOf('/');
      if (idx >= 0) {
        try { return decodeURIComponent(wp.propsUrl.slice(idx + 1)); } catch { return wp.propsUrl.slice(idx + 1); }
      }
    }
    return wp.sceneLiveSrc || '';
  }

  function syncLiveProps(force = false) {
    if (!state.liveFrame || !state.liveFrame.contentWindow) return;
    const wp = currentWallpaper();
    const tok = propsTokenOf(wp);
    if (!tok) return;
    const allProps = state.settings.userProps && typeof state.settings.userProps === 'object'
      ? state.settings.userProps
      : {};
    const props = allProps[tok] && typeof allProps[tok] === 'object' ? allProps[tok] : {};
    const serialized = JSON.stringify(props);
    if (!force && serialized === state.lastPropsJson) return;
    state.lastPropsJson = serialized;
    try {
      state.liveFrame.contentWindow.postMessage({ type: 'we-props', props }, BASE_ORIGIN);
    } catch { /* ignore */ }
  }

  function liveTuningOf(s) {
    const dpr = Number(s.sceneRenderDpr);
    return {
      fps: Number(s.sceneLiveFps) || 30,
      dpr: Number.isFinite(dpr) && dpr > 0 ? dpr : 0,
      fit: s.objectFit === 'fill' ? 'stretch' : (s.objectFit || 'cover'),
    };
  }

  function syncLiveSettings(forcePending = false) {
    const win = state.liveFrame && state.liveFrame.contentWindow;
    if (!win || !state.liveBootTuning || !state.lastLiveTuning) return;
    const target = liveTuningOf(state.settings);
    const baseline = forcePending ? state.liveBootTuning : state.lastLiveTuning;
    for (const [key, type] of [['fps', 'we-fps'], ['dpr', 'we-dpr'], ['fit', 'we-fit']]) {
      if (target[key] === baseline[key]) continue;
      try {
        win.postMessage({ type, [key]: target[key] }, BASE_ORIGIN);
        state.lastLiveTuning[key] = target[key];
      } catch { /* ignore; later load/ready sync can retry */ }
    }
  }

  function effectivePaused() {
    if (state.manualPause) return true;
    if (state.settings.pauseOnHidden && document.hidden) return true;
    if (state.settings.pauseOnBlur && state.windowBlurred) return true;
    return false;
  }

  function effectiveVolume() {
    if (!state.settings.videoAudioEnabled) return 0;
    return Math.max(0, Math.min(1, Number(state.settings.videoVolume) || 0));
  }

  function syncPlayback() {
    const paused = effectivePaused();
    const vol = effectiveVolume();
    const layer = document.getElementById(LAYER_ID);
    const video = layer && layer.querySelector('video');
    if (video) {
      video.muted = !state.settings.videoAudioEnabled;
      video.volume = vol;
      video.playbackRate = Math.max(0.5, Math.min(2, Number(state.settings.playbackRate) || 1));
      if (paused) video.pause();
      else video.play().catch(() => {});
    }
    if (state.liveFrame && state.liveFrame.contentWindow) {
      try {
        state.liveFrame.contentWindow.postMessage({
          type: 'we-occlusion',
          tier: paused ? 'pause' : 'run',
        }, BASE_ORIGIN);
        state.liveFrame.contentWindow.postMessage({
          type: 'we-volume',
          volume: vol,
        }, BASE_ORIGIN);
      } catch { /* ignore */ }
    }
  }

  function mountVideoLayer(layer, wp, mediaUrl) {
    const video = document.createElement('video');
    video.className = 'agy-we-media';
    video.src = mediaUrl;
    video.autoplay = !effectivePaused();
    video.loop = true;
    video.playsInline = true;
    video.muted = !state.settings.videoAudioEnabled;
    video.volume = effectiveVolume();
    video.playbackRate = Math.max(0.5, Math.min(2, Number(state.settings.playbackRate) || 1));
    if (wp.preview) video.poster = fullUrl(`${wp.preview}${wp.preview.includes('?') ? '&' : '?'}full=1`);
    layer.appendChild(video);
    if (!effectivePaused()) video.play().catch(() => {});
  }

  function mountImageLayer(layer, wp) {
    const img = document.createElement('img');
    img.className = 'agy-we-media';
    img.src = fullUrl(wp.media || wp.preview);
    img.alt = '';
    layer.appendChild(img);

    if (!wp.slidesUrl) return;
    apiJson(wp.slidesUrl.replace(/^\/wallpaper-engine/, '')).then((data) => {
      if (state.disposed || state.settings.id !== wp.id) return;
      const images = Array.isArray(data.images) ? data.images : [];
      if (images.length < 2) return;
      const a = document.createElement('img');
      const b = document.createElement('img');
      a.className = 'agy-we-media agy-we-slide';
      b.className = 'agy-we-media agy-we-slide';
      a.src = fullUrl(images[0].url);
      a.style.opacity = '1';
      b.style.opacity = '0';
      layer.innerHTML = '';
      layer.appendChild(a);
      layer.appendChild(b);
      let idx = 0;
      let showingA = true;
      const userSec = Number(state.settings.pictureSlideSeconds) || 0;
      const intervalMs = Math.max(3000, userSec > 0 ? userSec * 1000 : (wp.slideIntervalMs || 10000));
      state.slideTimer = setInterval(() => {
        if (effectivePaused()) return;
        idx = (idx + 1) % images.length;
        const nextEl = showingA ? b : a;
        const prevEl = showingA ? a : b;
        nextEl.src = fullUrl(images[idx].url);
        nextEl.onload = () => {
          nextEl.style.opacity = '1';
          prevEl.style.opacity = '0';
        };
        showingA = !showingA;
      }, intervalMs);
    }).catch(() => {});
  }

  function mountSceneOrWebLayer(layer, wp) {
    const poster = document.createElement('div');
    poster.className = 'agy-we-poster';
    if (wp.schemeColor) poster.style.backgroundColor = wp.schemeColor;
    const posterUrl = wp.frameUrl
      ? fullUrl(wp.frameUrl)
      : (wp.preview ? fullUrl(`${wp.preview}${wp.preview.includes('?') ? '&' : '?'}full=1`) : '');
    if (posterUrl) poster.style.backgroundImage = `url("${posterUrl}")`;
    layer.appendChild(poster);

    const canLive = Boolean(state.settings.sceneLive) && (
      (wp.type === 'scene' && wp.sceneLive && wp.sceneLiveSrc) ||
      (wp.type === 'web' && wp.webLive && wp.webLiveSrc)
    );
    if (!canLive) {
      if (wp.type === 'scene' && wp.sceneVideo) {
        mountVideoLayer(layer, wp, fullUrl(wp.sceneVideo));
      }
      return;
    }

    const mediaBase = wp.type === 'scene' && state.inventory.sceneMediaBase
      ? `${state.inventory.sceneMediaBase}/wallpaper-engine/scene-files`
      : `${API_BASE}/scene-files`;
    const bootTuning = liveTuningOf(state.settings);
    const params = new URLSearchParams();
    params.set('type', wp.type);
    params.set('src', wp.type === 'web' ? fullUrl(wp.webLiveSrc) : wp.sceneLiveSrc);
    params.set('mediaBase', mediaBase);
    params.set('fit', bootTuning.fit);
    if (state.settings.sceneAutoQuality === false) params.set('autoq', '0');
    params.set('sceneFps', String(bootTuning.fps));
    if (bootTuning.dpr > 0) params.set('renderDpr', String(bootTuning.dpr));
    params.set('muted', state.settings.videoAudioEnabled ? 'false' : 'true');
    params.set('volume', String(effectiveVolume()));
    if (state.inventory.weAssetsAvailable) params.set('localAssets', '1');

    const iframe = document.createElement('iframe');
    iframe.className = 'agy-we-media';
    iframe.style.opacity = '0';
    iframe.allow = 'autoplay';
    iframe.src = `${API_BASE}/scene-live/index.html?${params.toString()}`;
    state.liveBootTuning = { ...bootTuning };
    state.lastLiveTuning = { ...bootTuning };
    state.liveReady = false;
    layer.appendChild(iframe);
    state.liveFrame = iframe;

    let shown = false;
    const onSceneMsg = (ev) => {
      if (ev.source === iframe.contentWindow && ev.data && ev.data.type === 'we-scene-ready') {
        state.liveReady = true;
        reveal(true);
        syncPlayback();
        syncLiveProps(true);
      }
    };
    const reveal = (forcePending = false) => {
      if (state.liveFrame !== iframe) return;
      if (shown) {
        if (forcePending) syncLiveSettings(true);
        return;
      }
      shown = true;
      iframe.style.opacity = '';
      poster.classList.add('agy-we-faded');
      syncLiveSettings(forcePending);
      syncPlayback();
      syncLiveProps(true);
    };
    state.liveMsgHandler = onSceneMsg;
    window.addEventListener('message', onSceneMsg);
    iframe.addEventListener('load', () => {
      if (state.liveFrame !== iframe) return;
      syncLiveSettings(true);
      syncPlayback();
      syncLiveProps(true);
      state.liveRevealTimer = setTimeout(() => reveal(true), wp.type === 'web' ? 450 : 1200);
    }, { once: true });
    // Safety fallback reveal if iframe already loaded synchronously
    state.liveWatchTimer = setTimeout(() => reveal(true), 3500);
  }

  function renderBackdrop(force = false) {
    if (state.disposed) return;
    if (state.settings.hostOverlayEnabled === false) {
      clearMediaTimers();
      state.activeStageKey = '';
      applyEffects();
      return;
    }

    const wp = currentWallpaper();
    if (!wp) {
      clearMediaTimers();
      state.activeStageKey = '';
      removeBackdropNodes();
      applyEffects();
      return;
    }

    const nodes = ensureBackdropNodes();
    if (!nodes) return;
    applyEffects();

    const key = [
      wp.id,
      wp.type,
      state.settings.sceneLive ? '1' : '0',
      state.settings.sceneAutoQuality === false ? '0' : '1',
      state.settings.pictureSlideSeconds,
      wp.media || wp.sceneLiveSrc || wp.webLiveSrc || '',
    ].join('|');

    if (!force && state.activeStageKey === key) {
      syncLiveSettings();
      syncPlayback();
      syncLiveProps(false);
      return;
    }

    clearMediaTimers();
    state.activeStageKey = key;
    nodes.layer.innerHTML = '';

    if (wp.type === 'video' && wp.media) {
      mountVideoLayer(nodes.layer, wp, fullUrl(wp.media));
    } else if (wp.type === 'image') {
      mountImageLayer(nodes.layer, wp);
    } else if (wp.type === 'scene' || wp.type === 'web') {
      mountSceneOrWebLayer(nodes.layer, wp);
    } else if (wp.preview) {
      mountImageLayer(nodes.layer, wp);
    }
  }

  // ── Carousel Rotation ──────────────────────────────────────────────────────
  function syncRotationTimer() {
    clearInterval(state.rotationTimer);
    state.rotationTimer = 0;
    if (!state.settings.rotationEnabled || state.settings.hostOverlayEnabled === false) return;
    const list = state.inventory.wallpapers || [];
    if (list.length < 2) return;
    const sec = Math.max(15, Number(state.settings.rotationSeconds) || 300);
    state.rotationTimer = setInterval(() => {
      if (effectivePaused()) return;
      const curList = state.inventory.wallpapers || [];
      if (curList.length < 2) return;
      let nextWp;
      if (state.settings.rotationOrder === 'random') {
        const others = curList.filter((w) => w.id !== state.settings.id);
        nextWp = others[Math.floor(Math.random() * others.length)];
      } else {
        const idx = curList.findIndex((w) => w.id === state.settings.id);
        nextWp = curList[(idx + 1 + curList.length) % curList.length];
      }
      if (!nextWp) return;
      state.settings.id = nextWp.id;
      renderBackdrop();
      // Persist rotation pick back to shared backend
      apiJson('/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ id: nextWp.id, settingsVersion: 8 }),
      }).catch(() => {});
    }, sec * 1000);
  }

  // ── SSE Live Sync With Sidecar Panel & Wallpaper Engine Watcher ────────────
  function connectSse() {
    if (state.disposed) return;
    if (state.sse) {
      try { state.sse.close(); } catch { /* ignore */ }
      state.sse = null;
    }
    const sseUrl = TOKEN
      ? `${API_BASE}/events?client=host&token=${encodeURIComponent(TOKEN)}`
      : `${API_BASE}/events?client=host`;
    const es = new EventSource(sseUrl);
    state.sse = es;

    es.addEventListener('hello', (ev) => {
      try {
        const data = JSON.parse(ev.data || '{}');
        if (typeof data.paused === 'boolean' && state.manualPause !== data.paused) {
          state.manualPause = data.paused;
          syncPlayback();
        }
      } catch { /* ignore */ }
    });

    es.addEventListener('playback', (ev) => {
      try {
        const data = JSON.parse(ev.data || '{}');
        if (typeof data.paused === 'boolean') {
          state.manualPause = data.paused;
          syncPlayback();
        }
      } catch { /* ignore */ }
    });

    es.addEventListener('settings', (ev) => {
      try {
        const data = JSON.parse(ev.data || '{}');
        if (data && data.settings && typeof data.settings === 'object') {
          const prevId = state.settings.id;
          state.settings = { ...DEFAULTS, ...state.settings, ...data.settings };
          syncLauncherPositionFromSettings();
          // If the newly chosen id is not in cached inventory yet, refresh inventory first
          if (state.settings.id && state.settings.id !== prevId && !currentWallpaper()) {
            void refreshInventory().then(() => {
              renderBackdrop();
              syncRotationTimer();
            });
          } else {
            renderBackdrop();
            syncRotationTimer();
          }
        }
      } catch { /* ignore */ }
    });

    es.addEventListener('inventory', () => {
      void refreshInventory().then(() => renderBackdrop());
    });

    es.onerror = () => {
      try { es.close(); } catch { /* ignore */ }
      if (state.sse === es) state.sse = null;
      if (!state.disposed) {
        clearTimeout(state.sseReconnectTimer);
        state.sseReconnectTimer = setTimeout(connectSse, 3000);
      }
    };
  }

  async function refreshSettings() {
    try {
      const data = await apiJson('/settings');
      if (data && data.settings && typeof data.settings === 'object') {
        state.settings = { ...DEFAULTS, ...data.settings };
        syncLauncherPositionFromSettings();
      }
    } catch { /* keep defaults */ }
  }

  async function refreshInventory() {
    try {
      state.inventory = await apiJson('/inventory');
    } catch { /* ignore */ }
  }

  // ── Event Listeners (Visibility, Focus, Pointer Parallax, Hotkey) ──────────
  const onVisibility = () => {
    syncPlayback();
    if (!document.hidden && (state.dirtyFull || state.dirtySidebar || state.dirtyTopbar || state.dirtyDialogs || state.dirtyRoots.size)) {
      scheduleSurfaceScan('resume');
    }
  };
  const onBlur = () => {
    clearTimeout(state.blurCheckTimer);
    // Defer briefly so clicking an embedded Sidecar/drawer iframe (document.hasFocus() === true) doesn't pause playback
    state.blurCheckTimer = setTimeout(() => {
      state.blurCheckTimer = 0;
      state.windowBlurred = typeof document.hasFocus === 'function' ? !document.hasFocus() : true;
      syncPlayback();
    }, 50);
  };
  const onFocus = () => {
    clearTimeout(state.blurCheckTimer);
    state.blurCheckTimer = 0;
    state.windowBlurred = false;
    syncPlayback();
  };
  const onResize = () => {
    scheduleSurfaceScan();
    reclampLauncherOnResize();
  };
  const onPointerMove = (e) => {
    if (state.launcherDragging || effectivePaused() || !state.liveFrame || !state.liveFrame.contentWindow) return;
    const now = performance.now();
    if (now - state.lastPointerSentAt < 32) return;
    state.lastPointerSentAt = now;
    try {
      state.liveFrame.contentWindow.postMessage({
        type: 'we-pointer',
        x: e.clientX / Math.max(1, window.innerWidth),
        y: e.clientY / Math.max(1, window.innerHeight),
      }, BASE_ORIGIN);
    } catch { /* ignore */ }
  };
  const onKeyDown = (e) => {
    if (e.ctrlKey && e.shiftKey && e.altKey && (e.key === 'w' || e.key === 'W')) {
      state.manualPause = !state.manualPause;
      syncPlayback();
      fetch(`${API_BASE}/playback`, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ paused: state.manualPause }),
      }).catch(() => {});
    } else if (e.ctrlKey && e.shiftKey && e.altKey && (e.key === 'p' || e.key === 'P')) {
      e.preventDefault();
      togglePanelDrawer();
    } else if (e.key === 'Escape' && document.getElementById(DRAWER_ID)) {
      closePanelDrawer();
    }
  };

  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('blur', onBlur);
  window.addEventListener('focus', onFocus);
  window.addEventListener('resize', onResize, { passive: true });
  window.addEventListener('pointermove', onPointerMove, { passive: true });
  window.addEventListener('keydown', onKeyDown);

  const SURFACE_CONTAINER_SEL = 'pre, aside, nav, main, form, [role="dialog"], [role="menu"], [role="listbox"], [role="complementary"], [data-radix-popper-content-wrapper], [class*="sidebar" i], [class*="panel" i], [class*="card" i], [class*="bg-"]';
  const INLINE_STREAM_TAGS = new Set(['P', 'SPAN', 'LI', 'CODE', 'STRONG', 'EM', 'A', 'BR', 'SVG']);
  function relevantSurfaceNode(node) {
    if (!node || node.nodeType !== 1 || isProtectedNode(node)) return false;
    const tag = node.tagName.toUpperCase();
    if (!INLINE_STREAM_TAGS.has(tag)) return true;
    if (node.matches(SURFACE_CONTAINER_SEL)) return true;
    if (node.childElementCount === 0) return false;
    return Boolean(node.querySelector(SURFACE_CONTAINER_SEL));
  }
  function classifyMutationScope(target) {
    if (!target || typeof target.closest !== 'function') return 'full';
    if (target.closest('[role="dialog"], [data-ag-cs-settings-dlg="1"]')) return 'dialogs';
    if (target.closest('[data-testid="sidebar-split"] > div:first-child, [data-agy-we-surface="sidebar"]')) return 'sidebar';
    if (target.closest('[data-testid="titlebar"], [data-testid="conversation-header"], [data-agy-we-surface="topbar-clear"]')) return 'topbar';
    if (target.closest('[data-testid="conversation-view"], [data-testid="autoscroll-viewport"], #conv-messages')) return 'chat';
    return 'full';
  }
  state.observer = new MutationObserver((mutations) => {
    let scope = null;
    let scopeRoot = null;
    for (const m of mutations) {
      if (m.target && (isProtectedNode(m.target) || m.target.closest?.(PROTECTED_ANCESTOR_SEL))) continue;
      // Observe external inputs only, so our data marks never form a loop.
      const relevant = (m.type === 'attributes' && (m.attributeName !== 'style' || relevantSurfaceNode(m.target))) ||
        [...(m.addedNodes || []), ...(m.removedNodes || [])].some(relevantSurfaceNode);
      if (!relevant) continue;
      const hitScope = classifyMutationScope(m.target);
      if (hitScope === 'full') {
        scheduleSurfaceScan('full');
        return;
      }
      if (!scope) {
        scope = hitScope;
        scopeRoot = m.target;
      } else {
        scheduleSurfaceScan(hitScope, m.target);
      }
    }
    if (scope) scheduleSurfaceScan(scope, scopeRoot);
  });
  if (document.body) {
    state.observer.observe(document.body, {
      childList: true, subtree: true, attributes: true,
      attributeFilter: ['class', 'style', 'role', 'data-radix-popper-content-wrapper', 'data-testid', 'data-agy-we-preserve', 'data-ag-cs-settings-dlg', 'data-ag-cs-settings-nav'],
    });
  }

  state.themeObserver = new MutationObserver(() => {
    const nextDark = detectHostDarkTheme();
    if (nextDark !== state.lastThemeDark) applyEffects();
  });
  state.themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'data-theme', 'data-color-scheme', 'data-ag-cs-theme'],
  });

  function dispose() {
    state.disposed = true;
    state.launcherDragging = false;
    if (state.launcherDragCleanup) {
      try { state.launcherDragCleanup(); } catch { /* ignore */ }
      state.launcherDragCleanup = null;
    }
    clearMediaTimers();
    clearInterval(state.rotationTimer);
    clearTimeout(state.sseReconnectTimer);
    clearTimeout(state.blurCheckTimer);
    if (state.scanTimer) { clearTimeout(state.scanTimer); state.scanTimer = 0; }
    if (state.scanIdleId) {
      try { cancelIdleCallback(state.scanIdleId); } catch { /* ignore */ }
      state.scanIdleId = 0;
    }
    state.dirtyRoots.clear();
    if (state.sse) { try { state.sse.close(); } catch { /* ignore */ } }
    state.observer?.disconnect();
    state.themeObserver?.disconnect();
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('blur', onBlur);
    window.removeEventListener('focus', onFocus);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('keydown', onKeyDown);
    document.documentElement.removeAttribute('data-agy-we-wallpaper');
    document.documentElement.removeAttribute('data-agy-we-glass');
    document.documentElement.removeAttribute('data-agy-we-glass-blur');
    document.documentElement.removeAttribute('data-agy-we-settings-blur');
    document.documentElement.removeAttribute('data-agy-we-sidebar-glass');
    document.documentElement.removeAttribute('data-agy-we-text-color');
    document.documentElement.removeAttribute('data-agy-we-text-shadow');
    document.documentElement.removeAttribute('data-agy-we-theme');
    document.documentElement.removeAttribute('data-agy-we-launcher-dragging');
    clearSurfaceMarks();
    closePanelDrawer();
    document.getElementById(LAUNCHER_ID)?.remove();
    removeBackdropNodes();
    document.getElementById(STYLE_ID)?.remove();
  }

  window.__AGY_WE_OVERLAY__ = {
    version: '0.2.0',
    baseUrl: BASE_URL,
    togglePanel: togglePanelDrawer,
    refresh: () => Promise.all([refreshSettings(), refreshInventory()]).then(() => renderBackdrop(true)),
    dispose,
  };

  // Boot!
  ensureLauncher();
  void Promise.all([refreshSettings(), refreshInventory()]).then(() => {
    if (state.disposed) return;
    renderBackdrop(true);
    syncRotationTimer();
    connectSse();
  });
})();
