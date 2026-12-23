/**
 * routes/presets.js — Visual appearance preset storage & CRUD routes.
 *
 * Routes:
 *   - GET    ${BASE}/presets        → list all presets + defaultPresetId (auto-seeds on first read)
 *   - POST   ${BASE}/presets        → create a new preset `{ name, values, setDefault? }`
 *   - PUT    ${BASE}/presets/<id>   → rename / overwrite values / set as default `{ name?, values?, setDefault? }`
 *   - DELETE ${BASE}/presets/<id>   → delete a preset (keeps at least 1 preset)
 *
 * Persisted atomically to `<glassPresetsDir>/presets.json`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { bodyReader, CONTROL_JSON_MAX_BYTES } from '../http-body.js';
import { sendJson } from '../json-response.js';

export const PRESET_VISUAL_KEYS = Object.freeze([
  'glassEnabled',
  'sidebarGlass',
  'glassBlur',
  'glassAlpha',
  'glassFidelity',
  'glassSheenStrength',
  'chatVeil',
  'border',
  'inlineCodeBgAlpha',
  'sidebarHighlightAlpha',
  'settingsWindowBlur',
  'glassTintLight',
  'glassTintDark',
  'textColorEnabled',
  'sidebarTextColor',
  'chatTextColor',
  'inlineCodeTextColor',
  'textShadow',
  'wallpaperBlur',
  'scrim',
  'wallpaperOpacity',
  'objectFit',
  'flip',
]);

// User's tuned appearance snapshot baked in as the factory default preset
export const DEFAULT_VISUAL_PRESET_VALUES = Object.freeze({
  glassEnabled: true,
  sidebarGlass: false,
  glassBlur: 0,
  glassAlpha: 25,
  glassFidelity: 0,
  glassSheenStrength: 15,
  chatVeil: 0,
  border: 0,
  inlineCodeBgAlpha: 20,
  sidebarHighlightAlpha: 15,
  settingsWindowBlur: 60,
  glassTintLight: '#ffffff',
  glassTintDark: '#0d1524',
  textColorEnabled: true,
  sidebarTextColor: '#e5e1e1',
  chatTextColor: '#ffffff',
  inlineCodeTextColor: '#14a4e1',
  textShadow: false,
  wallpaperBlur: 0,
  scrim: 0.3,
  wallpaperOpacity: 0,
  objectFit: 'cover',
  flip: false,
});

export const BUILTIN_PRESETS = Object.freeze([
  Object.freeze({
    id: 'default',
    name: '默认预设',
    builtin: true,
    values: DEFAULT_VISUAL_PRESET_VALUES,
  }),
  Object.freeze({
    id: 'frost',
    name: '冰晶通透',
    builtin: true,
    values: Object.freeze({
      ...DEFAULT_VISUAL_PRESET_VALUES,
      sidebarGlass: true,
      glassBlur: 18,
      glassAlpha: 28,
      glassFidelity: 100,
      glassSheenStrength: 100,
      border: 0.35,
      inlineCodeBgAlpha: 40,
      sidebarHighlightAlpha: 40,
      settingsWindowBlur: 24,
      textColorEnabled: false,
      scrim: 0.15,
    }),
  }),
  Object.freeze({
    id: 'midnight',
    name: '午夜深海',
    builtin: true,
    values: Object.freeze({
      ...DEFAULT_VISUAL_PRESET_VALUES,
      sidebarGlass: true,
      glassBlur: 24,
      glassAlpha: 42,
      glassFidelity: 100,
      glassSheenStrength: 85,
      chatVeil: 15,
      border: 0.45,
      inlineCodeBgAlpha: 45,
      sidebarHighlightAlpha: 45,
      settingsWindowBlur: 32,
      glassTintLight: '#eef2ff',
      glassTintDark: '#091124',
      textColorEnabled: true,
      sidebarTextColor: '#e0f2fe',
      chatTextColor: '#bae6fd',
      inlineCodeTextColor: '#67e8f9',
      textShadow: true,
      scrim: 0.25,
    }),
  }),
  Object.freeze({
    id: 'reading',
    name: '专注护眼',
    builtin: true,
    values: Object.freeze({
      ...DEFAULT_VISUAL_PRESET_VALUES,
      sidebarGlass: true,
      glassBlur: 22,
      glassAlpha: 55,
      glassFidelity: 100,
      glassSheenStrength: 45,
      chatVeil: 40,
      border: 0.25,
      inlineCodeBgAlpha: 50,
      sidebarHighlightAlpha: 50,
      settingsWindowBlur: 28,
      glassTintLight: '#f8fafc',
      glassTintDark: '#0f172a',
      textColorEnabled: true,
      sidebarTextColor: '#fffbeb',
      chatTextColor: '#fef3c7',
      inlineCodeTextColor: '#fbbf24',
      textShadow: true,
      scrim: 0.35,
    }),
  }),
]);

const PRESET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/i;
const MAX_PRESETS = 40;

function sanitizePresetName(raw) {
  const s = String(raw ?? '').replace(/[\x00-\x1f]/g, '').trim();
  if (!s) return '';
  return s.slice(0, 40);
}

function projectVisualValues(raw, sanitizeSettings, baseValues = DEFAULT_VISUAL_PRESET_VALUES) {
  const merged = { settingsVersion: 8, ...baseValues, ...(raw && typeof raw === 'object' ? raw : {}) };
  const clean = sanitizeSettings(merged);
  const out = {};
  for (const k of PRESET_VISUAL_KEYS) {
    out[k] = clean[k] !== undefined ? clean[k] : baseValues[k];
  }
  return out;
}

function makePresetId(existingIds) {
  for (let i = 0; i < 8; i++) {
    const id = `p-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
    if (!existingIds.has(id)) return id;
  }
  return `p-${crypto.randomBytes(6).toString('hex')}`;
}

export function registerPresetRoutes(webServer, c) {
  const {
    disposers,
    base: BASE,
    glassPresetsDir,
    sanitizeSettings,
    broadcastEvent,
    armBodyIdleTimeout,
    lingerClose,
  } = c;

  const storeFile = () => path.join(glassPresetsDir(), 'presets.json');

  const buildSeedStore = () => ({
    version: 1,
    defaultPresetId: 'default',
    presets: BUILTIN_PRESETS.map((p) => ({
      id: p.id,
      name: p.name,
      builtin: Boolean(p.builtin),
      values: projectVisualValues(p.values, sanitizeSettings),
      updatedAt: new Date().toISOString(),
    })),
  });

  const writeStore = (store) => {
    const dir = glassPresetsDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = storeFile();
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  };

  const readStore = () => {
    const file = storeFile();
    try {
      if (fs.existsSync(file)) {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (raw && Array.isArray(raw.presets) && raw.presets.length > 0) {
          const seen = new Set();
          const presets = [];
          for (const item of raw.presets) {
            if (!item || typeof item !== 'object') continue;
            const id = typeof item.id === 'string' && PRESET_ID_RE.test(item.id) ? item.id : '';
            const name = sanitizePresetName(item.name);
            if (!id || !name || seen.has(id)) continue;
            seen.add(id);
            presets.push({
              id,
              name,
              builtin: Boolean(item.builtin),
              values: projectVisualValues(item.values, sanitizeSettings),
              updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : new Date().toISOString(),
            });
          }
          if (presets.length > 0) {
            const defId = typeof raw.defaultPresetId === 'string' && seen.has(raw.defaultPresetId)
              ? raw.defaultPresetId
              : (seen.has('default') ? 'default' : presets[0].id);
            return { version: 1, defaultPresetId: defId, presets };
          }
        }
      }
    } catch { /* fall through to seed */ }
    const seed = buildSeedStore();
    try { writeStore(seed); } catch { /* best-effort seed write */ }
    return seed;
  };

  const readJsonBody = (req, res, onParsed) => {
    let settled = false;
    const fail = (code, payload) => {
      if (settled) return;
      settled = true;
      sendJson(res, code, payload);
      lingerClose(req, res);
    };
    armBodyIdleTimeout(req, () => fail(408, { ok: false, error: 'request timeout' }));
    const reader = bodyReader(req, {
      maxBytes: CONTROL_JSON_MAX_BYTES,
      shouldStop: () => settled,
      onOverflow: () => fail(413, { ok: false, error: 'payload too large' }),
    });
    req.on('data', reader.onData);
    req.on('end', () => {
      if (settled) return;
      settled = true;
      let parsed = {};
      try {
        const raw = reader.text();
        if (raw && raw.trim()) parsed = JSON.parse(raw);
      } catch {
        sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        sendJson(res, 400, { ok: false, error: 'JSON body must be an object' });
        return;
      }
      onParsed(parsed);
    });
    req.on('error', () => fail(400, { ok: false, error: 'request error' }));
  };

  const prefix = `${BASE}/presets`;
  disposers.push(webServer.register({
    kind: 'prefix',
    path: prefix,
    handler: (req, res) => {
      const method = (req.method || 'GET').toUpperCase();
      let pathname = prefix;
      try {
        pathname = new URL(req.url || '/', 'http://x').pathname;
      } catch { /* ignore */ }

      const tail = pathname.length > prefix.length
        ? pathname.slice(prefix.length).replace(/^\/+/, '')
        : '';

      if (!tail) {
        if (method === 'GET') {
          const store = readStore();
          sendJson(res, 200, { ok: true, defaultPresetId: store.defaultPresetId, presets: store.presets });
          return;
        }
        if (method === 'POST') {
          readJsonBody(req, res, (body) => {
            const store = readStore();
            if (store.presets.length >= MAX_PRESETS) {
              sendJson(res, 400, { ok: false, error: `最多保存 ${MAX_PRESETS} 个预设` });
              return;
            }
            const name = sanitizePresetName(body.name);
            if (!name) {
              sendJson(res, 400, { ok: false, error: '请输入预设名称' });
              return;
            }
            const existingIds = new Set(store.presets.map((p) => p.id));
            const id = makePresetId(existingIds);
            const preset = {
              id,
              name,
              builtin: false,
              values: projectVisualValues(body.values, sanitizeSettings),
              updatedAt: new Date().toISOString(),
            };
            store.presets.push(preset);
            if (body.setDefault === true) store.defaultPresetId = id;
            try {
              writeStore(store);
            } catch (err) {
              sendJson(res, 500, { ok: false, error: String(err && err.message ? err.message : err) });
              return;
            }
            const payload = { ok: true, preset, defaultPresetId: store.defaultPresetId, presets: store.presets };
            broadcastEvent?.('presets', { defaultPresetId: store.defaultPresetId, presets: store.presets });
            sendJson(res, 201, payload);
          });
          return;
        }
        sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
        return;
      }

      let id;
      try {
        id = decodeURIComponent(tail);
      } catch {
        sendJson(res, 400, { ok: false, error: 'invalid preset id' });
        return;
      }
      if (!PRESET_ID_RE.test(id)) {
        sendJson(res, 400, { ok: false, error: 'invalid preset id' });
        return;
      }

      if (method === 'PUT') {
        readJsonBody(req, res, (body) => {
          const store = readStore();
          const idx = store.presets.findIndex((p) => p.id === id);
          if (idx < 0) {
            sendJson(res, 404, { ok: false, error: '未找到指定预设' });
            return;
          }
          const cur = store.presets[idx];
          const nextName = body.name !== undefined ? sanitizePresetName(body.name) : cur.name;
          if (!nextName) {
            sendJson(res, 400, { ok: false, error: '预设名称不能为空' });
            return;
          }
          const nextValues = body.values !== undefined
            ? projectVisualValues(body.values, sanitizeSettings, cur.values)
            : cur.values;
          const updated = {
            ...cur,
            name: nextName,
            values: nextValues,
            updatedAt: new Date().toISOString(),
          };
          store.presets[idx] = updated;
          if (body.setDefault === true) store.defaultPresetId = id;
          try {
            writeStore(store);
          } catch (err) {
            sendJson(res, 500, { ok: false, error: String(err && err.message ? err.message : err) });
            return;
          }
          broadcastEvent?.('presets', { defaultPresetId: store.defaultPresetId, presets: store.presets });
          sendJson(res, 200, { ok: true, preset: updated, defaultPresetId: store.defaultPresetId, presets: store.presets });
        });
        return;
      }

      if (method === 'DELETE') {
        const store = readStore();
        const idx = store.presets.findIndex((p) => p.id === id);
        if (idx < 0) {
          sendJson(res, 404, { ok: false, error: '未找到指定预设' });
          return;
        }
        if (store.presets.length <= 1) {
          sendJson(res, 400, { ok: false, error: '至少保留 1 个预设' });
          return;
        }
        store.presets.splice(idx, 1);
        if (store.defaultPresetId === id) {
          const fallback = store.presets.find((p) => p.id === 'default') || store.presets[0];
          store.defaultPresetId = fallback.id;
        }
        try {
          writeStore(store);
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err && err.message ? err.message : err) });
          return;
        }
        broadcastEvent?.('presets', { defaultPresetId: store.defaultPresetId, presets: store.presets });
        sendJson(res, 200, { ok: true, deletedId: id, defaultPresetId: store.defaultPresetId, presets: store.presets });
        return;
      }

      sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
    },
  }));
}
