import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
const plain = v => JSON.parse(JSON.stringify(v));
class Element {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase(); this.children = []; this.style = { setProperty() {}, removeProperty() {} }; this.dataset = {}; this.attrs = {}; this.listeners = {}; this.className = ''; this.value = ''; this.writes = 0;
    this.classList = { contains: c => this.className.split(' ').includes(c), add: c => this.classList.toggle(c, true), remove: c => this.classList.toggle(c, false), toggle: (c, on) => { const set = new Set(this.className.split(' ').filter(Boolean)); if (on === undefined) on = !set.has(c); if (on) set.add(c); else set.delete(c); this.className = [...set].join(' '); } };
  }
  set innerHTML(v) { this.children = []; this.writes++; }
  get innerHTML() { return ''; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  removeAttribute(k) { delete this.attrs[k]; }
  getAttribute(k) { return this.attrs[k] ?? null; }
  addEventListener(k, f) { (this.listeners[k] ||= []).push(f); }
  removeEventListener() {}
  fire(k, event = {}) { for (const f of this.listeners[k] || []) f({ target: this, ...event }); }
  appendChild(child) { if (child.tagName === 'FRAGMENT') { this.children.push(...child.children); } else this.children.push(child); child.parentElement = this; return child; }
  querySelectorAll(sel) { const match = e => sel.startsWith('.') ? e.classList.contains(sel.slice(1)) : e.tagName === sel.toUpperCase(); return this.children.flatMap(e => [...(match(e) ? [e] : []), ...e.querySelectorAll(sel)]); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  getBoundingClientRect() { return { left: 10, top: 10, width: 36, height: 36 }; }
  remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(e => e !== this); }
}
function harness() {
  const elements = new Map(), messages = [], timers = new Map(); let timerId = 0;
  const document = { body: new Element('body'), documentElement: new Element('html'), hidden: false, hasFocus: () => true,
    addEventListener() {}, querySelectorAll: () => [], querySelector: () => null,
    getElementById: id => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); },
    createElement: tag => { const e = new Element(tag); if (tag === 'iframe') e.contentWindow = { postMessage: (data, origin) => messages.push({ data: plain(data), origin }) }; return e; },
    createDocumentFragment: () => new Element('fragment'),
  };
  const window = { location: { origin: 'http://127.0.0.1:3410', search: '' }, localStorage: { getItem: () => null }, innerWidth: 800, innerHeight: 600, listeners: {},
    addEventListener(k, f) { (this.listeners[k] ||= []).push(f); }, removeEventListener() {},
  };
  const context = vm.createContext({ window, document, URL, URLSearchParams, console, performance: { now: () => 100 },
    MutationObserver: class { observe() {} disconnect() {} }, getComputedStyle: () => ({ getPropertyValue: () => '' }),
    setTimeout: (fn, ms) => { timers.set(++timerId, { fn, ms }); return timerId; }, clearTimeout: id => timers.delete(id),
    setInterval: () => 0, clearInterval() {}, fetch: () => Promise.resolve({}),
  });
  return { window, document, elements, context, messages, timers };
}
function cssRuleBlock(css, selector) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const match of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (match[1].split(',').some(part => part.trim() === selector)) return match[2];
  }
  assert.fail(`Missing CSS rule for ${selector}`);
}
function cssDeclarations(block) {
  return Object.fromEntries(block.split(';').map(part => part.trim()).filter(Boolean)
    .map(part => { const colon = part.indexOf(':'); return [part.slice(0, colon).trim(), part.slice(colon + 1).trim()]; }));
}
test('Tab3 property edits, library selection, search debounce, and launcher controls preserve behavior', async () => {
  const h = harness(), writes = [];
  let source = fs.readFileSync(new URL('../sidecars/wallpaper/public/app.js', import.meta.url), 'utf8');
  source = source.replace(/syncColorSchemeFromHost\(\);\r?\nbindEvents\(\);/, 'window.test = { state, els, renderLibrary, renderPresets, renderStage, renderPauseButton, syncPanelGlassAppearance, syncControlsFromState, clampSettingsPatch, applyPropOverride, flushPendingSettings, bindEvents, isolate(fn) { syncControlsFromState = () => {}; syncRotationTimer = () => {}; apiJson = fn; } }; return;');
  vm.runInContext(source, h.context);
  const t = h.window.test; assert.ok(t); t.isolate((url, opts) => { writes.push({ url, ...opts }); return Promise.resolve({ ok: true }); });
  t.state.inventory.wallpapers = [{ id: 'a', title: 'Alpha', type: 'scene', preview: '/a.png' }, { id: 'b', title: 'Beta', type: 'image', preview: '/b.png', own: true }];
  t.state.settings.id = 'a'; t.renderLibrary();
  const a = t.els.libraryGrid.children[0], image = a.querySelector('img'), gridWrites = t.els.libraryGrid.writes;
  t.state.settings.id = 'b'; t.renderLibrary(); assert.equal(t.els.libraryGrid.children[0], a); assert.equal(a.querySelector('img'), image); assert.equal(t.els.libraryGrid.writes, gridWrites);
  assert.equal(a.classList.contains('active'), false); assert.equal(t.els.libraryGrid.children[1].classList.contains('active'), true);
  assert.equal(t.els.libraryGrid.children.length, 2);
  assert.equal(t.els.libraryGrid.querySelectorAll('.wp-card-favorite').length, 0);
  assert.equal(a.querySelector('button'), null);
  assert.equal(t.els.libraryGrid.children[1].querySelectorAll('button').length, 1);
  assert.ok(t.els.libraryGrid.children[1].querySelector('.wp-card-delete'));
  const beforeTypeWrites = t.els.libraryGrid.writes;
  t.state.inventory.wallpapers[0].type = 'video';
  t.renderLibrary();
  assert.equal(t.els.libraryGrid.writes, beforeTypeWrites + 1);
  const beforeColorWrites = t.els.libraryGrid.writes;
  t.state.inventory.wallpapers[0].schemeColor = '#123456';
  t.renderLibrary();
  assert.equal(t.els.libraryGrid.writes, beforeColorWrites + 1);
  assert.equal(Object.hasOwn(t.state.settings, 'favoriteIds'), false);
  assert.deepEqual(plain(t.clampSettingsPatch({ favoriteIds: ['legacy-scene'], launcherHidden: true })), { settingsVersion: 8, launcherHidden: true });
  t.state.presets = [{ id: 'default', name: 'Default', values: { launcherHidden: false, launcherX: null, launcherY: null } }, { id: 'custom', name: 'Custom', values: {} }];
  t.renderPresets();
  assert.deepEqual(t.els.presetChips.children.map(chip => chip.textContent), ['★ Default', 'Custom']);
  t.applyPropOverride('scene-token', 'speed', 4); t.applyPropOverride('scene-token', 'tint', '0 1 0');
  await t.flushPendingSettings(); assert.deepEqual(JSON.parse(writes.at(-1).body).userProps, { 'scene-token': { speed: 4, tint: '0 1 0' } });
  t.bindEvents();
  t.els.searchInput.value = 'Al'; t.els.searchInput.fire('input'); const first = t.state.searchTimer;
  t.els.searchInput.value = 'Beta'; t.els.searchInput.fire('input'); assert.equal(h.timers.has(first), false);
  assert.equal(h.timers.get(t.state.searchTimer).ms, 180); h.timers.get(t.state.searchTimer).fn();
  assert.equal(t.els.libraryGrid.children.length, 1); assert.equal(t.els.libraryGrid.children[0].dataset.id, 'b');
  h.document.getElementById('ctl-launcher-visible').checked = false; h.document.getElementById('ctl-launcher-visible').fire('change');
  h.document.getElementById('btn-reset-launcher').fire('click'); await t.flushPendingSettings();
  const patch = JSON.parse(writes.at(-1).body); assert.equal(patch.launcherHidden, true); assert.equal(patch.launcherX, null); assert.equal(patch.launcherY, null);
  const preserved = { launcherHidden: true, launcherX: 123, launcherY: 456 };
  Object.assign(t.state.settings, preserved);
  t.els.btnResetAppearance.fire('click');
  await t.flushPendingSettings();
  const resetPayload = JSON.parse(writes.at(-1).body);
  assert.equal(Object.hasOwn(resetPayload, 'favoriteIds'), false);
  for (const [key, value] of Object.entries(preserved)) {
    assert.deepEqual(resetPayload[key], value);
    assert.deepEqual(plain(t.state.settings[key]), value);
  }
});

test('hidden launcher CSS beats its visible state and leaves the keyboard shortcut available', () => {
  const css = fs.readFileSync(new URL('../host/liquid-glass.css', import.meta.url), 'utf8');
  assert.equal(cssDeclarations(cssRuleBlock(css, '#agy-we-launcher')).display, 'inline-flex');
  assert.equal(cssDeclarations(cssRuleBlock(css, '#agy-we-launcher[hidden]')).display, 'none !important');
  for (const selector of ['#agy-we-launcher:hover', '#agy-we-launcher[aria-expanded="true"]', '#agy-we-launcher:active', '#agy-we-launcher[data-dragging="1"]']) {
    assert.equal(cssDeclarations(cssRuleBlock(css, selector)).display, undefined);
  }
  const overlay = fs.readFileSync(new URL('../host/renderer-overlay.js', import.meta.url), 'utf8');
  assert.match(overlay, /else if \(e\.ctrlKey && e\.shiftKey && e\.altKey && \(e\.key === 'p' \|\| e\.key === 'P'\)\) \{[\s\S]*?togglePanelDrawer\(\);/);
});

test('wallpaper library omits favorites while keeping type and delete controls', () => {
  const css = fs.readFileSync(new URL('../sidecars/wallpaper/public/styles.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /wp-card-favorite/);
  const html = fs.readFileSync(new URL('../sidecars/wallpaper/public/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /data-filter.*favorites/);
  assert.equal(html.includes('★ 表示当前默认预设'), true);
  const badge = {
    ...cssDeclarations(cssRuleBlock(css, '.badge')),
    ...cssDeclarations(cssRuleBlock(css, '.badge-type')),
    ...cssDeclarations(cssRuleBlock(css, '.wp-card .badge-type')),
  };
  const remove = cssDeclarations(cssRuleBlock(css, '.wp-card-delete'));
  assert.equal(badge.top, '6px'); assert.equal(badge.left, '6px');
  assert.equal(remove.top, '6px'); assert.equal(remove.right, '6px');
  const px = value => Number.parseFloat(value) || 0;
  const verticalPadding = value => 2 * px(String(value || '0').trim().split(/\s+/)[0]);
  const controlHeight = style => px(style.fontSize) + verticalPadding(style.padding) + 2 * px(style.border) + 6;
  const topControlHeight = Math.max(controlHeight(badge), controlHeight(remove));
  assert.ok(topControlHeight <= 30);
});

test('light-wallpaper preset copy stays neutral and describes readability', () => {
  const html = fs.readFileSync(new URL('../sidecars/wallpaper/public/index.html', import.meta.url), 'utf8');
  assert.match(html, /仅适合亮白\/浅色壁纸：深墨文字，保持界面文字与图标清晰可读/);
  assert.equal(html.includes('白色光晕'), false);
});

test('host tuning and Tab3 userProps keep the same iframe and resend latest values on load and late ready', () => {
  const h = harness(), layer = new Element(); h.window.__AGY_WE_BOOTSTRAP__ = { baseUrl: 'http://127.0.0.1:3410', token: 'fixture' };
  let source = fs.readFileSync(new URL('../host/renderer-overlay.js', import.meta.url), 'utf8');
  source = source.replace('  // Boot!', '  window.test = { state, renderBackdrop, onPointerMove, onKeyDown, syncLauncherPositionFromSettings, reclampLauncherOnResize, setToggle(fn) { togglePanelDrawer = fn; }, isolate(layer) { applyEffects = () => {}; ensureBackdropNodes = () => ({ layer }); } }; return;\n  // Boot!');
  vm.runInContext(source, h.context); const t = h.window.test; t.isolate(layer);
  t.state.inventory.wallpapers = [{ id: 'a', type: 'scene', sceneLive: true, sceneLiveSrc: 'tok', propsUrl: '/props/tok' }];
  Object.assign(t.state.settings, { id: 'a', sceneAutoQuality: false, userProps: { tok: { speed: 2 } } });
  t.renderBackdrop(); const frame = t.state.liveFrame, src = frame.src; assert.equal(new URL(src).searchParams.get('autoq'), '0');
  assert.deepEqual(plain(t.state.liveBootTuning), { fps: 30, dpr: 0.75, fit: 'cover' });
  assert.deepEqual(plain(t.state.lastLiveTuning), plain(t.state.liveBootTuning));
  const count = layer.children.length, htmlWrites = layer.writes;
  Object.assign(t.state.settings, { sceneLiveFps: 60, sceneRenderDpr: 0, objectFit: 'fill', userProps: { tok: { speed: 8 } } });
  t.renderBackdrop(); assert.equal(t.state.liveFrame, frame); assert.equal(frame.src, src); assert.equal(layer.children.length, count); assert.equal(layer.writes, htmlWrites);
  for (const event of ['load', 'ready']) {
    h.messages.length = 0;
    if (event === 'load') frame.fire('load'); else for (const f of h.window.listeners.message) f({ source: frame.contentWindow, data: { type: 'we-scene-ready' } });
    assert.ok(h.messages.some(m => m.data.type === 'we-fps' && m.data.fps === 60));
    assert.ok(h.messages.some(m => m.data.type === 'we-dpr' && m.data.dpr === 0));
    assert.ok(h.messages.some(m => m.data.type === 'we-fit' && m.data.fit === 'stretch'));
    assert.ok(h.messages.some(m => m.data.type === 'we-props' && m.data.props.speed === 8));
    assert.ok(h.messages.every(m => m.origin === 'http://127.0.0.1:3410'));
  }
  h.messages.length = 0; for (const f of h.window.listeners.message) f({ source: {}, data: { type: 'we-scene-ready' } }); assert.equal(h.messages.length, 0);
  let toggles = 0, prevented = 0; t.setToggle(() => toggles++);
  Object.assign(t.state.settings, { launcherHidden: true, launcherX: 900, launcherY: 800 });
  t.syncLauncherPositionFromSettings(); const launcher = h.document.getElementById('agy-we-launcher'); assert.equal(launcher.hidden, true);
  assert.ok(Number.parseFloat(launcher.style.left) < h.window.innerWidth); assert.ok(Number.parseFloat(launcher.style.top) < h.window.innerHeight);
  t.onKeyDown({ ctrlKey: true, shiftKey: true, altKey: true, key: 'P', preventDefault: () => prevented++ }); assert.equal(toggles, 1); assert.equal(prevented, 1);
  t.onKeyDown({ ctrlKey: true, shiftKey: false, altKey: true, key: 'P' }); assert.equal(toggles, 1);
  h.window.innerWidth = 300; h.window.innerHeight = 200; t.reclampLauncherOnResize();
  assert.ok(Number.parseFloat(launcher.style.left) < 300); assert.ok(Number.parseFloat(launcher.style.top) < 200);
  Object.assign(t.state.settings, { launcherX: null, launcherY: null }); t.syncLauncherPositionFromSettings(); assert.equal(launcher.style.left, ''); assert.equal(launcher.style.top, '');
});

test('unrelated settings and launcher dragging do not resend live tuning or pointer messages', () => {
  const h = harness(), layer = new Element(); h.window.__AGY_WE_BOOTSTRAP__ = { baseUrl: 'http://127.0.0.1:3410', token: 'fixture' };
  let source = fs.readFileSync(new URL('../host/renderer-overlay.js', import.meta.url), 'utf8');
  source = source.replace('  // Boot!', '  window.test = { state, renderBackdrop, onPointerMove, isolate(layer) { applyEffects = () => {}; ensureBackdropNodes = () => ({ layer }); } }; return;\n  // Boot!');
  vm.runInContext(source, h.context); const t = h.window.test; t.isolate(layer);
  t.state.inventory.wallpapers = [{ id: 'a', type: 'scene', sceneLive: true, sceneLiveSrc: 'tok' }];
  t.state.settings.id = 'a'; t.renderBackdrop();
  const frame = t.state.liveFrame;
  const tuningMessages = () => h.messages.filter(m => ['we-fps', 'we-dpr', 'we-fit'].includes(m.data.type));
  frame.fire('load');
  for (const f of h.window.listeners.message) f({ source: frame.contentWindow, data: { type: 'we-scene-ready' } });
  assert.equal(t.state.liveReady, true);
  assert.equal(tuningMessages().length, 0);

  h.messages.length = 0;
  Object.assign(t.state.settings, { launcherX: 123, launcherY: 456 }); t.renderBackdrop();
  Object.assign(t.state.settings, { glassAlpha: 42, scrim: 0.55 }); t.renderBackdrop();
  assert.equal(tuningMessages().length, 0);
  t.state.launcherDragging = true;
  t.onPointerMove({ clientX: 100, clientY: 120 });
  assert.equal(h.messages.some(m => m.data.type === 'we-pointer'), false);
});

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeSolidPng(w, h, r, g, b, a = 255) {
  const chunk = (type, data) => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      const p = row + 1 + x * 4;
      const grad = (x + y) / (w + h);
      raw[p] = Math.round(Math.min(255, r * (0.65 + 0.55 * grad)));
      raw[p + 1] = Math.round(Math.min(255, g * (0.75 + 0.4 * (1 - grad))));
      raw[p + 2] = Math.round(Math.min(255, b * (0.85 + 0.3 * grad)));
      raw[p + 3] = a;
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function decodePngPixels(buf) {
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  let pos = 8, width = 0, height = 0, bitDepth = 0, colorType = 0;
  const idats = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
    const data = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === 'IDAT') idats.push(data);
    else if (type === 'IEND') break;
  }
  assert.equal(bitDepth, 8);
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idats));
  const out = Buffer.alloc(height * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[dstOff + x - bpp] : 0;
      const b = y > 0 ? out[dstOff - stride + x] : 0;
      const c = x >= bpp && y > 0 ? out[dstOff - stride + x - bpp] : 0;
      const v = raw[srcOff + x];
      out[dstOff + x] = (
        filter === 0 ? v :
          filter === 1 ? v + a :
            filter === 2 ? v + b :
              filter === 3 ? v + ((a + b) >> 1) :
                v + paeth(a, b, c)
      ) & 0xff;
    }
  }
  return { width, height, bpp, sample(x, y) {
    const i = y * stride + x * bpp;
    return { r: out[i], g: out[i + 1], b: out[i + 2] };
  } };
}

function findBrowserBin() {
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  return candidates.find(p => fs.existsSync(p)) || null;
}

test('spinning disc state machine and embedded panel glass toggle work in app.js', () => {
  const runCase = (search, topRef) => {
    const h = harness();
    h.window.location.search = search;
    h.window.self = h.window;
    h.window.top = topRef === 'self' ? h.window : {};
    const styleProps = new Map();
    h.document.documentElement.style = { setProperty: (k, v) => styleProps.set(k, v), getPropertyValue: k => styleProps.get(k) || '', removeProperty: k => styleProps.delete(k) };
    let source = fs.readFileSync(new URL('../sidecars/wallpaper/public/app.js', import.meta.url), 'utf8');
    source = source.replace(/syncColorSchemeFromHost\(\);\r?\nbindEvents\(\);/, 'window.test = { state, els, renderStage, renderPauseButton, syncPanelGlassAppearance, syncColorSchemeFromHost }; return;');
    vm.runInContext(source, h.context);
    return { h, t: h.window.test, styleProps };
  };

  // Standalone browser tab stays opaque
  const standalone = runCase('', 'self');
  standalone.t.syncColorSchemeFromHost();
  assert.equal(standalone.h.document.documentElement.getAttribute('data-panel-glass'), null);

  // Embedded drawer activates glass and sets tint
  const embedded = runCase('?embed=glass&theme=dark', 'parent');
  embedded.t.state.settings.glassTintDark = '#112233';
  embedded.t.syncColorSchemeFromHost();
  assert.equal(embedded.h.document.documentElement.getAttribute('data-color-scheme'), 'dark');
  assert.equal(embedded.h.document.documentElement.getAttribute('data-panel-glass'), 'on');
  assert.equal(embedded.styleProps.get('--we-glass-tint'), '#112233');

  // Loopback origin anchor rejects spoofed prefixes and accepts valid localhost port
  for (const f of embedded.h.window.listeners.message || []) {
    f({ data: { type: 'theme-change', payload: { panelGlass: false, tintDark: '#ff0000' } }, origin: 'http://localhost.evil.com' });
  }
  assert.equal(embedded.t.state.settings.glassTintDark, '#112233');
  assert.equal(embedded.h.document.documentElement.getAttribute('data-panel-glass'), 'on');
  for (const f of embedded.h.window.listeners.message || []) {
    f({ data: { type: 'theme-change', payload: { tintDark: '#223344' } }, origin: 'http://localhost:8080' });
  }
  assert.equal(embedded.t.state.settings.glassTintDark, '#223344');

  // Empty -> playing -> paused -> hidden disc states
  const { t } = embedded;
  t.state.inventory.wallpapers = [{ id: 'vid1', title: '世界很温柔 — 龙族', type: 'video', preview: '/cover.png', schemeColor: '#442211' }];
  t.state.settings.id = '';
  t.renderStage();
  assert.equal(t.els.stageDisc.classList.contains('is-playing'), false);
  assert.equal(t.els.stageDiscImg.classList.contains('hidden'), true);
  assert.equal(t.els.stageDiscEmpty.classList.contains('hidden'), false);
  assert.equal(t.els.stageSub.textContent, '未选择壁纸');

  t.state.settings.id = 'vid1';
  t.state.manualPaused = false;
  t.state.settings.hostOverlayEnabled = true;
  t.renderStage();
  assert.equal(t.els.stageDisc.classList.contains('is-playing'), true);
  assert.equal(t.els.stageDiscImg.classList.contains('hidden'), false);
  assert.equal(t.els.stageDiscImg.src, 'http://127.0.0.1:3410/cover.png');
  assert.equal(t.els.stageDiscEmpty.classList.contains('hidden'), true);
  assert.equal(t.els.stageSub.textContent, '视频 · 播放中');

  t.state.manualPaused = true;
  t.renderPauseButton();
  assert.equal(t.els.stageDisc.classList.contains('is-playing'), false);
  assert.equal(t.els.stageSub.textContent, '视频 · 已暂停');

  t.state.manualPaused = false;
  t.state.settings.hostOverlayEnabled = true;
  t.state.settings.pauseOnHidden = true;
  embedded.h.document.hidden = true;
  t.renderStage();
  assert.equal(t.els.stageDisc.classList.contains('is-playing'), false);
  assert.equal(t.els.stageSub.textContent, '视频 · 已暂停');
  embedded.h.document.hidden = false;

  // Sticky cover failure: after retry fails, re-rendering same coverSrc must keep placeholder visible
  t.els.stageDiscImg.onerror();
  assert.equal(t.els.stageDiscImg.dataset.retried, '1');
  t.els.stageDiscImg.onerror();
  assert.equal(t.els.stageDiscImg.dataset.failed, '1');
  assert.equal(t.els.stageDiscImg.classList.contains('hidden'), true);
  assert.equal(t.els.stageDiscEmpty.classList.contains('hidden'), false);
  t.renderStage();
  assert.equal(t.els.stageDiscImg.classList.contains('hidden'), true);
  assert.equal(t.els.stageDiscEmpty.classList.contains('hidden'), false);

  t.state.manualPaused = false;
  t.state.settings.hostOverlayEnabled = false;
  t.renderStage();
  assert.equal(t.els.stageDisc.classList.contains('is-playing'), false);
  assert.equal(t.els.stageSub.textContent, '视频 · 已隐藏');
  t.syncPanelGlassAppearance();
  assert.equal(embedded.h.document.documentElement.getAttribute('data-panel-glass'), null);
});

test('real Chrome verifies spinning disc geometry, frosted iframe glass, and background pixel bleed', async (t) => {
  const browser = findBrowserBin();
  if (!browser) return t.skip('Chrome/Edge not installed');

  const publicDir = path.resolve('sidecars/wallpaper/public');
  const hostCss = fs.readFileSync(path.resolve('host/liquid-glass.css'), 'utf8');
  const logoSvg = fs.readFileSync(path.resolve('assets/logo.svg'), 'utf8');
  const coverA = makeSolidPng(64, 64, 240, 120, 80);
  const coverB = makeSolidPng(64, 64, 60, 170, 245);
  const sampleWallpapers = [
    { id: 'w1', title: '世界很温柔 — 《龙族》上杉绘梨衣【4K60 帧修补版】', type: 'video', preview: '/cover-a.png', schemeColor: '#4c1d24' },
    { id: 'w2', title: '[Hololive] Ina', type: 'scene', preview: '/cover-b.png', schemeColor: '#1d4ed8' },
  ];

  const hostHtml = `<!doctype html>
<html lang="zh-CN" data-agy-we-wallpaper="on" data-agy-we-glass="on" data-agy-we-theme="dark">
<head>
<meta charset="utf-8" />
<style>${hostCss}</style>
<style>
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
  #split-bg {
    position: fixed; inset: 0; z-index: 0;
    background: linear-gradient(90deg, #ff3b1f 0 65%, #00d2ff 65% 100%);
  }
  #agy-we-drawer { right: 18px !important; top: 30px !important; bottom: 30px !important; }
</style>
</head>
<body>
  <div id="split-bg"></div>
  <section id="agy-we-drawer" data-agy-we-owned="1" data-agy-we-preserve="1">
    <div id="agy-we-drawer-head">
      <div id="agy-we-drawer-title"><img src="/logo.svg" alt="" /><span>壁纸引擎</span></div>
      <div id="agy-we-drawer-actions"><button type="button">↻</button><button type="button">✕</button></div>
    </div>
    <iframe id="agy-we-drawer-frame" src="/?token=test&embed=glass&theme=dark" allow="autoplay"></iframe>
  </section>
  <script id="metrics" type="application/json"></script>
  <script>
    const frame = document.getElementById('agy-we-drawer-frame');
    let attempts = 0;
    function collect() {
      attempts++;
      try {
        const doc = frame.contentDocument;
        const disc = doc && doc.getElementById('stage-disc');
        const img = doc && doc.getElementById('stage-disc-img');
        const sub = doc && doc.getElementById('stage-sub');
        const title = doc && doc.getElementById('stage-title');
        const prevBtn = doc && doc.getElementById('btn-prev');
        const linkCard = doc && doc.querySelector('.we-link-card');
        if (!disc || !img || !img.complete || img.naturalWidth === 0 || !linkCard) {
          if (attempts < 40) return setTimeout(collect, 100);
        }
        const drawer = document.getElementById('agy-we-drawer');
        const dRect = drawer.getBoundingClientRect();
        const dr = disc.getBoundingClientRect();
        const tr = title.getBoundingClientRect();
        const sr = sub.getBoundingClientRect();
        const pr = prevBtn.getBoundingClientRect();
        const csDrawer = getComputedStyle(drawer);
        const csFrame = getComputedStyle(frame);
        const csInnerHtml = doc.defaultView.getComputedStyle(doc.documentElement);
        const csInnerBody = doc.defaultView.getComputedStyle(doc.body);
        const csCard = doc.defaultView.getComputedStyle(linkCard);
        const csDisc = doc.defaultView.getComputedStyle(disc);
        document.getElementById('metrics').textContent = JSON.stringify({
          drawer: { x: dRect.left, y: dRect.top, w: dRect.width, h: dRect.height, backdropFilter: csDrawer.backdropFilter, bg: csDrawer.backgroundColor },
          frameBg: csFrame.backgroundColor,
          innerHtmlBg: csInnerHtml.backgroundColor,
          innerBodyBg: csInnerBody.backgroundColor,
          innerPanelGlass: doc.documentElement.getAttribute('data-panel-glass'),
          cardBg: csCard.backgroundColor,
          disc: { w: dr.width, h: dr.height, right: dr.right, borderRadius: csDisc.borderRadius, playing: disc.classList.contains('is-playing'), animName: csDisc.animationName, imgHidden: img.classList.contains('hidden'), imgNatW: img.naturalWidth, hasHole: Boolean(doc.querySelector('.stage-disc-hole')), coverW: doc.getElementById('stage-disc-cover').getBoundingClientRect().width },
          title: { left: tr.left, right: tr.right },
          sub: { text: sub.textContent, left: sr.left, right: sr.right },
          prevLeft: pr.left,
        });
      } catch (e) {
        document.getElementById('metrics').textContent = JSON.stringify({ error: String(e) });
      }
    }
    frame.addEventListener('load', () => setTimeout(collect, 650));
  </script>
</body>
</html>`;

  const preloadStub = `window.sidecar = { standalone: true, fetch: (u, o) => fetch(u, o), ui: { setTabTitle() {} } };`;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    if (p === '/host.html') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(hostHtml); return; }
    if (p === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(fs.readFileSync(path.join(publicDir, 'index.html'))); return; }
    if (p === '/styles.css') { res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' }); res.end(fs.readFileSync(path.join(publicDir, 'styles.css'))); return; }
    if (p === '/app.js') { res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' }); res.end(fs.readFileSync(path.join(publicDir, 'app.js'))); return; }
    if (p === '/preload.js') { res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' }); res.end(preloadStub); return; }
    if (p === '/logo.svg') { res.writeHead(200, { 'Content-Type': 'image/svg+xml' }); res.end(logoSvg); return; }
    if (p === '/cover-a.png') { res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(coverA); return; }
    if (p === '/cover-b.png') { res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(coverB); return; }
    if (p === '/wallpaper-engine/events') { res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }); res.write('event: hello\ndata: {"role":"panel","hostOverlayCount":1,"paused":false}\n\n'); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    if (p === '/wallpaper-engine/settings') res.end(JSON.stringify({ settings: { settingsVersion: 8, id: 'w1', hostOverlayEnabled: true, glassEnabled: true, glassBlur: 0, glassTintDark: '#0d1524', glassTintLight: '#ffffff', followWeMonitor: 'Monitor1' } }));
    else if (p === '/wallpaper-engine/health') res.end(JSON.stringify({ ok: true, hostOverlayConnected: true, hostOverlayCount: 1, runtime: 'antigravity-sidecar' }));
    else if (p === '/wallpaper-engine/inventory') res.end(JSON.stringify({ wallpapers: sampleWallpapers, total: 2, installDir: 'D:\\WE' }));
    else if (p === '/wallpaper-engine/presets') res.end(JSON.stringify({ presets: [{ id: 'default', name: '默认预设', values: {} }], defaultPresetId: 'default' }));
    else if (p === '/wallpaper-engine/we-active') res.end(JSON.stringify({ ok: true, monitors: [{ monitor: 'Monitor1', matched: true, title: '余霞成绮4K(有声)', wallpaperId: 'w1' }] }));
    else res.end('{}');
  });

  const runBrowser = (args) => new Promise((resolve, reject) => {
    execFile(browser, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 25000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`${err.message}\n${stderr || ''}`));
      resolve(stdout);
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-we-chrome-'));
  const shotPath = path.join(tmpDir, 'split.png');
  const port = server.address().port;
  const hostUrl = `http://127.0.0.1:${port}/host.html`;
  try {
    const dom = await runBrowser([
      '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
      `--user-data-dir=${path.join(tmpDir, 'prof1')}`,
      '--window-size=920,840', '--virtual-time-budget=2500', '--dump-dom', hostUrl,
    ]);
    const m = dom.match(/<script id="metrics" type="application\/json">([\s\S]*?)<\/script>/);
    assert.ok(m && m[1].trim(), 'missing metrics JSON from Chrome dump-dom');
    const metrics = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
    assert.equal(metrics.error, undefined, metrics.error);
    assert.equal(metrics.innerPanelGlass, 'on');
    assert.match(metrics.drawer.backdropFilter, /blur\(/);
    assert.equal(metrics.frameBg, 'rgba(0, 0, 0, 0)');
    assert.equal(metrics.innerHtmlBg, 'rgba(0, 0, 0, 0)');
    assert.equal(metrics.innerBodyBg, 'rgba(0, 0, 0, 0)');
    const cardAlphaMatch = metrics.cardBg.match(/\/\s*([\d.]+)\s*\)|rgba?\([^)]+?,\s*([\d.]+)\s*\)/);
    const cardAlpha = cardAlphaMatch ? Number(cardAlphaMatch[1] ?? cardAlphaMatch[2]) : 1;
    assert.ok(cardAlpha < 0.78, `expected translucent card alpha < 0.78, got ${metrics.cardBg}`);
    assert.ok(Math.abs(metrics.disc.w - metrics.disc.h) <= 1 && metrics.disc.w >= 38 && metrics.disc.w <= 44, JSON.stringify(metrics.disc));
    assert.equal(metrics.disc.hasHole, false);
    assert.ok(Math.abs(metrics.disc.w - metrics.disc.coverW) <= 4, JSON.stringify(metrics.disc));
    assert.equal(metrics.disc.playing, true);
    assert.equal(metrics.disc.imgHidden, false);
    assert.ok(metrics.disc.imgNatW > 0);
    assert.equal(metrics.sub.text, '视频 · 播放中');
    assert.ok(metrics.title.left >= metrics.disc.right + 4, 'title overlaps disc');
    assert.ok(metrics.title.right <= metrics.prevLeft - 2, 'title overlaps prev button');
    assert.ok(metrics.sub.right <= metrics.prevLeft - 2, 'subtitle overlaps prev button');

    await runBrowser([
      '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
      `--user-data-dir=${path.join(tmpDir, 'prof2')}`,
      '--window-size=920,840', '--virtual-time-budget=2500', `--screenshot=${shotPath}`, hostUrl,
    ]);
    const png = decodePngPixels(fs.readFileSync(shotPath));
    // Sample inside the open drawer's empty lower/tab area over left crimson (#ff3b1f) vs right cyan (#00d2ff)
    const splitX = Math.round(920 * 0.65);
    const drawerLeft = Math.round(metrics.drawer.x);
    const drawerRight = Math.round(metrics.drawer.x + metrics.drawer.w);
    const sampleY = Math.round(metrics.drawer.y + 620);
    const leftPx = png.sample(Math.min(splitX - 24, drawerLeft + 48), sampleY);
    const rightPx = png.sample(Math.max(splitX + 24, drawerRight - 48), sampleY);
    assert.ok(leftPx.r - leftPx.b > 18, `expected warm bleed on left of drawer, got ${JSON.stringify(leftPx)}`);
    assert.ok(rightPx.b - rightPx.r > 18, `expected cyan bleed on right of drawer, got ${JSON.stringify(rightPx)}`);
  } finally {
    server.closeAllConnections?.();
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
