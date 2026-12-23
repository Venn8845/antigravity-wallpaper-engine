import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  DEFAULTS, KINDS, SETTINGS_NAMESPACES, PRESET_EXCLUDED_KEYS, PROFILE_PRESET_KEYS, RESET_TABS_EXCLUDED,
  sanitizeFromSchema, settingsNamespaceOf,
} from '../engine/settings-schema.js';
import { createConfigKit } from '../engine/kernel/config.js';
import { createShimSeedKit } from '../engine/shim-seed.js';

const plain = v => JSON.parse(JSON.stringify(v));

test('legacy favorites are discarded while launcher visibility and reset remain supported', async () => {
  for (const schema of [DEFAULTS, KINDS]) assert.equal(Object.hasOwn(schema, 'favoriteIds'), false);
  assert.equal(Object.values(SETTINGS_NAMESPACES).flat().includes('favoriteIds'), false);
  assert.equal(settingsNamespaceOf('favoriteIds'), '');
  for (const keys of [PRESET_EXCLUDED_KEYS, PROFILE_PRESET_KEYS, RESET_TABS_EXCLUDED]) {
    assert.equal(keys.includes('favoriteIds'), false);
  }
  assert.equal(PRESET_EXCLUDED_KEYS.includes('parallaxPluginDepths'), false);
  const expected = sanitizeFromSchema({ launcherHidden: true });
  for (const favoriteIds of [['scene:1'], Array(501).fill('scene:1'), {}, null, 'scene:1', true]) {
    assert.deepEqual(sanitizeFromSchema({ favoriteIds, launcherHidden: true }), expected);
  }
  assert.equal(sanitizeFromSchema({ launcherHidden: 'true' }).launcherHidden, false);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wave1-settings-'));
  try {
    const kit = createConfigKit({ configPath: path.join(dir, 'config.json'), pluginDataDir: dir });
    await kit.mergeSettings({ favoriteIds: ['scene:1', 'web:2'], launcherHidden: true, launcherX: 12, launcherY: 34 });
    assert.equal(Object.hasOwn(kit.readSettings(), 'favoriteIds'), false);
    assert.equal(kit.readSettings().launcherHidden, true);
    await kit.mergeSettings({ launcherX: null, launcherY: null });
    assert.equal(kit.readSettings().launcherX, null);
    assert.equal(kit.readSettings().launcherY, null);
    assert.equal(kit.readSettings().launcherHidden, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('overlay deletes bootstrap (including nonconfigurable fallback) and posts both frame types to precise base origin', () => {
  for (const configurable of [true, false]) {
    const messages = [], listeners = new Map();
    const window = {
      addEventListener: (k, f) => listeners.set(k, f), removeEventListener() {},
      localStorage: { getItem: () => null },
    };
    Object.defineProperty(window, '__AGY_WE_BOOTSTRAP__', {
      value: { baseUrl: 'http://127.0.0.1:3210/nested/', token: 'test' }, writable: true, configurable,
    });
    const context = vm.createContext({
      window, document: { body: null, documentElement: {}, hasFocus: () => true, addEventListener() {}, getElementById: () => null },
      MutationObserver: class { observe() {} }, URL, URLSearchParams,
    });
    let source = fs.readFileSync(new URL('../host/renderer-overlay.js', import.meta.url), 'utf8');
    source = source.replace('  // Boot!', '  window.test = { state, syncLiveSettings, syncLiveProps, syncDrawerTheme }; return;\n  // Boot!');
    vm.runInContext(source, context);
    assert.equal(window.__AGY_WE_BOOTSTRAP__, undefined);
    if (configurable) assert.equal(Object.hasOwn(window, '__AGY_WE_BOOTSTRAP__'), false);
    const t = window.test;
    const contentWindow = { postMessage: (data, origin) => messages.push({ data: plain(data), origin }) };
    t.state.liveFrame = { contentWindow }; t.state.drawerFrame = { contentWindow };
    t.state.inventory.wallpapers = [{ id: 's', sceneLiveSrc: 'tok' }];
    Object.assign(t.state.settings, { id: 's', sceneLiveFps: 60, sceneRenderDpr: 0, objectFit: 'fill', userProps: { tok: { speed: 9 } } });
    t.state.liveBootTuning = { fps: 30, dpr: 0.75, fit: 'cover' };
    t.state.lastLiveTuning = { ...t.state.liveBootTuning };
    t.syncLiveSettings(); t.syncLiveProps(true); t.syncDrawerTheme(true);
    assert.deepEqual(messages.slice(0, 4).map(m => m.data), [
      { type: 'we-fps', fps: 60 }, { type: 'we-dpr', dpr: 0 }, { type: 'we-fit', fit: 'stretch' }, { type: 'we-props', props: { speed: 9 } },
    ]);
    assert.equal(messages[4].data.type, 'theme-change');
    assert.ok(messages.every(m => m.origin === 'http://127.0.0.1:3210'));
  }
});

test('renderer honors parent-only tuning and pending userProps without reloading scene', async () => {
  const listeners = new Map(), calls = []; let resolveLoad;
  const parent = { postMessage: (...args) => calls.push(['ready', ...args]) };
  const inst = {
    on() {}, load: () => { calls.push(['load']); return new Promise(r => { resolveLoad = r; }); },
    setFps: v => calls.push(['fps', v]), setRenderDpr: v => calls.push(['dpr', v]),
    setFit: v => calls.push(['fit', v]), setVolume() {}, getProperties: () => ({ speed: 2 }),
    setProperties: v => calls.push(['props', plain(v)]),
  };
  const window = { parent, addEventListener: (k, f) => listeners.set(k, f) };
  const context = vm.createContext({
    window, WebWallGL: { createScene: () => inst, httpSource: url => ({ url }) },
    document: { getElementById: () => ({ querySelectorAll: () => [], style: {} }), addEventListener() {} },
    MutationObserver: class { observe() {} }, URL, URLSearchParams,
    location: { href: 'http://127.0.0.1:3210/scene-live/', search: '?type=scene&src=token&mediaBase=http://127.0.0.1:3210/files&fit=contain&sceneFps=48&renderDpr=0.625', origin: 'http://127.0.0.1:3210' },
    setTimeout: () => 1, clearTimeout() {},
  });
  vm.runInContext(fs.readFileSync(new URL('../engine/webwallgl/renderer.js', import.meta.url), 'utf8'), context);
  const send = (data, source = parent) => listeners.get('message')({ data, source });
  for (const type of ['we-fps', 'we-dpr', 'we-fit', 'we-props']) send({ type, fps: 15, dpr: 1, fit: 'contain', props: { speed: 7 } }, {});
  assert.equal(calls.length, 1);
  for (let i = 0; i < 2; i++) {
    send({ type: 'we-fps', fps: 48 }); send({ type: 'we-dpr', dpr: 0.625 }); send({ type: 'we-fit', fit: 'contain' });
  }
  assert.equal(calls.some(c => ['fps', 'dpr', 'fit'].includes(c[0])), false);
  for (let i = 0; i < 2; i++) {
    send({ type: 'we-fps', fps: 24 }); send({ type: 'we-dpr', dpr: 0 }); send({ type: 'we-fit', fit: 'cover' });
  }
  send({ type: 'we-props', props: { speed: 7 } });
  assert.equal(calls.some(c => c[0] === 'props'), false);
  resolveLoad(); await new Promise(r => setImmediate(r));
  assert.ok(calls.some(c => c[0] === 'props' && c[1].speed === 7));
  send({ type: 'we-fps', fps: NaN }); send({ type: 'we-dpr', dpr: -1 }); send({ type: 'we-fit', fit: 'url(evil)' });
  assert.deepEqual(calls.filter(c => c[0] === 'fps'), [['fps', 24], ['fps', 60]]);
  assert.deepEqual(calls.filter(c => c[0] === 'dpr'), [['dpr', 0]]);
  assert.deepEqual(calls.filter(c => c[0] === 'fit'), [['fit', 'cover']]);
  window.__wp.setFit('contain'); send({ type: 'we-fit', fit: 'contain' });
  window.__wp.setSceneFps(33); send({ type: 'we-fps', fps: 33 });
  window.__wp.setRenderDpr(0.5); send({ type: 'we-dpr', dpr: 0.5 });
  window.__wp.setWallpaper({ type: 'scene', src: 'token', fit: 'stretch', sceneFps: 18, renderDpr: 0.25 });
  send({ type: 'we-fit', fit: 'stretch' }); send({ type: 'we-fps', fps: 18 }); send({ type: 'we-dpr', dpr: 0.25 });
  assert.deepEqual(calls.filter(c => c[0] === 'fit'), [['fit', 'cover'], ['fit', 'contain'], ['fit', 'stretch']]);
  assert.deepEqual(calls.filter(c => c[0] === 'fps'), [['fps', 24], ['fps', 60], ['fps', 33], ['fps', 18]]);
  assert.deepEqual(calls.filter(c => c[0] === 'dpr'), [['dpr', 0], ['dpr', 0.5], ['dpr', 0.25]]);
  assert.equal(calls.filter(c => c[0] === 'load').length, 2);
  assert.equal(calls.filter(c => c[0] === 'ready').length, 1);
});

test('classification reads precede mutations and inline streaming skips scans while containers and removals trigger', () => {
  const log = [], observers = [];
  const node = (tag, protectedNode = false) => ({
    nodeType: 1, tagName: tag, id: '', className: '', attrs: new Map(), children: [], parentElement: null,
    getAttribute(k) { log.push('R'); return this.attrs.get(k) ?? null; },
    hasAttribute(k) { log.push('R'); return this.attrs.has(k); },
    setAttribute(k, v) { log.push('W'); this.attrs.set(k, v); },
    removeAttribute(k) { log.push('W'); this.attrs.delete(k); },
    closest() { log.push('R'); return protectedNode ? this : null; },
    querySelector() { log.push('R'); return null; }, querySelectorAll() { log.push('R'); return []; },
    matches(sel) { log.push('R'); return tag === 'PRE' && sel.startsWith('pre,'); },
    getBoundingClientRect() { log.push('R'); return { left: 100, top: 100, width: 240, height: 100, bottom: 200 }; },
  });
  const pre = node('PRE'), protectedPre = node('PRE', true), html = node('HTML'), body = node('BODY');
  html.attrs.set('data-agy-we-glass', 'on');
  const window = { innerWidth: 1000, innerHeight: 800, __AGY_WE_BOOTSTRAP__: { baseUrl: 'http://127.0.0.1:3210' }, addEventListener() {} };
  let pendingTimer = null, pendingIdle = null;
  const context = vm.createContext({ window, URL,
    document: { body, documentElement: html, hasFocus: () => true, addEventListener() {}, querySelectorAll(sel) { log.push('R'); return sel.startsWith('aside, nav') ? [pre, protectedPre] : []; } },
    MutationObserver: class { constructor(fn) { this.fn = fn; observers.push(this); } observe(_, options) { this.options = options; } },
    getComputedStyle: () => { log.push('R'); return { backgroundColor: 'rgb(30,30,30)' }; },
    setTimeout: (fn) => { pendingTimer = fn; return 1; },
    requestIdleCallback: (fn) => { pendingIdle = fn; return 1; },
    cancelIdleCallback: () => { pendingIdle = null; },
  });
  let source = fs.readFileSync(new URL('../host/renderer-overlay.js', import.meta.url), 'utf8');
  source = source.replace('  // Boot!', '  window.test = { state, scanAndClassifySurfaces, relevantSurfaceNode }; return;\n  // Boot!');
  vm.runInContext(source, context);
  const t = window.test;
  log.length = 0; t.scanAndClassifySurfaces();
  assert.ok(log.includes('W'));
  assert.ok(log.slice(log.indexOf('W')).every(x => x === 'W'));
  assert.equal(pre.attrs.get('data-agy-we-surface'), 'surface');
  assert.equal(protectedPre.attrs.has('data-agy-we-surface'), false);
  const span = node('SPAN'), div = node('DIV');
  assert.equal(t.relevantSurfaceNode(span), false);
  assert.equal(t.relevantSurfaceNode({ nodeType: 3 }), false);
  span.querySelector = () => pre;
  assert.equal(t.relevantSurfaceNode(span), true);
  span.querySelector = () => null;
  assert.equal(observers[0].options.attributeFilter.includes('data-agy-we-surface'), false);
  observers[0].fn([{ target: body, addedNodes: [span], removedNodes: [] }]);
  assert.equal(t.state.scanTimer, 0);
  observers[0].fn([{ target: body, addedNodes: [], removedNodes: [div] }]);
  assert.equal(t.state.scanTimer, 1);
  t.state.scanTimer = 0;
  observers[0].fn([{ type: 'attributes', attributeName: 'style', target: span }]);
  assert.equal(t.state.scanTimer, 0);
  observers[0].fn([{ type: 'attributes', attributeName: 'role', target: div }]);
  assert.equal(t.state.scanTimer, 1);
  // Leaf inline node with childElementCount === 0 skips querySelector completely
  let qsCalls = 0;
  const leafSpan = node('SPAN'); leafSpan.childElementCount = 0; leafSpan.querySelector = () => { qsCalls += 1; return pre; };
  assert.equal(t.relevantSurfaceNode(leafSpan), false);
  assert.equal(qsCalls, 0);
  // Hidden document defers scans until visible
  t.state.scanTimer = 0;
  context.document.hidden = true;
  observers[0].fn([{ type: 'attributes', attributeName: 'role', target: div }]);
  assert.equal(t.state.scanTimer, 0);
  assert.equal(t.state.dirtyFull, true);
  // requestIdleCallback re-checks document.hidden before running a queued scan
  context.document.hidden = false;
  t.state.scanTimer = 0; t.state.scanIdleId = 0; t.state.dirtyFull = false;
  pendingTimer = null; pendingIdle = null;
  observers[0].fn([{ type: 'attributes', attributeName: 'role', target: div }]);
  assert.equal(t.state.dirtyFull, true);
  assert.equal(typeof pendingTimer, 'function');
  pendingTimer();
  assert.equal(typeof pendingIdle, 'function');
  context.document.hidden = true;
  pendingIdle();
  assert.equal(t.state.dirtyFull, true);
  assert.equal(t.state.scanIdleId, 0);
  // Disconnected dirtyRoots fall back to full scan instead of becoming a no-op
  context.document.hidden = false;
  t.state.dirtyFull = false; t.state.dirtySidebar = false; t.state.dirtyTopbar = false; t.state.dirtyDialogs = false;
  pre.attrs.delete('data-agy-we-surface');
  t.state.dirtyRoots.clear();
  t.state.dirtyRoots.add({ isConnected: false });
  t.scanAndClassifySurfaces();
  assert.equal(pre.attrs.get('data-agy-we-surface'), 'surface');
});

test('shim-seed prefers pre-extracted web-shim.js and falls back to webwallgl.mjs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wave1-shim-'));
  try {
    fs.writeFileSync(path.join(dir, 'webwallgl.mjs'), 'const shimSource = `window.__fromMjs = true;`;', 'utf8');
    const fallbackKit = createShimSeedKit({ webwallglPkgDir: () => dir, readSettings: () => ({}) });
    assert.equal(fallbackKit.readWebShim(), 'window.__fromMjs = true;');
    fs.writeFileSync(path.join(dir, 'web-shim.js'), 'window.__fromPreExtracted = true;', 'utf8');
    const preKit = createShimSeedKit({ webwallglPkgDir: () => dir, readSettings: () => ({}) });
    assert.equal(preKit.readWebShim(), 'window.__fromPreExtracted = true;');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
