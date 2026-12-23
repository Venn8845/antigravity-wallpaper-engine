/**
 * we-active.js — Live Wallpaper Engine `config.json` active-wallpaper reader & watcher.
 *
 * Strictly READ-ONLY on Wallpaper Engine's own `config.json`: extracts each monitor's
 * currently selected wallpaper (`general.wallpaperconfig.selectedwallpapers.<MonitorN>.file`)
 * and matches it to our scanned inventory so Antigravity can sync or auto-follow WE.
 */
import { readFileSync, statSync, watch } from 'node:fs';
import { join } from 'node:path';

function normPath(p) {
  if (typeof p !== 'string' || !p) return '';
  return p
    .trim()
    .replace(/^\\\\\?\\/, '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function monitorRank(name) {
  const m = /^Monitor(\d+)$/i.exec(String(name || ''));
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}

/**
 * Extract raw `{ monitor, profile, file }` entries from parsed WE `config.json`.
 */
export function extractSelectedWallpapers(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return [];
  const entries = [];
  const seen = new Set();

  const collectMap = (profileName, map) => {
    if (!map || typeof map !== 'object' || Array.isArray(map)) return;
    for (const [monitor, rec] of Object.entries(map)) {
      if (!rec || typeof rec !== 'object') continue;
      const file = typeof rec.file === 'string' && rec.file.trim() ? rec.file.trim() : '';
      if (!file) continue;
      const key = `${monitor.toLowerCase()}\0${normPath(file)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({ monitor, profile: profileName, file });
    }
  };

  if (config.selectedwallpapers) collectMap('', config.selectedwallpapers);
  if (config.general?.wallpaperconfig?.selectedwallpapers) {
    collectMap('', config.general.wallpaperconfig.selectedwallpapers);
  }
  for (const [profileName, profile] of Object.entries(config)) {
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) continue;
    const sw = profile.general?.wallpaperconfig?.selectedwallpapers;
    if (sw) collectMap(profileName, sw);
  }

  entries.sort((a, b) => monitorRank(a.monitor) - monitorRank(b.monitor) || a.monitor.localeCompare(b.monitor));
  return entries;
}

/**
 * Match a WE `selectedwallpapers.<Monitor>.file` path to an inventory wallpaper entry.
 */
export function matchWallpaperByWeFile(weFile, wallpapers = []) {
  const norm = normPath(weFile);
  if (!norm || !Array.isArray(wallpapers) || !wallpapers.length) return null;

  const byId = new Map();
  for (const w of wallpapers) {
    if (w && w.id) byId.set(String(w.id).toLowerCase(), w);
  }

  // 1. Workshop appid or WE projects/<bucket>/<id>/... anchor match
  const wsMatch = /\/(?:431960|projects\/(?:defaultprojects|myprojects))\/([^/]+)(?:\/|$)/i.exec(norm);
  if (wsMatch) {
    const hit = byId.get(wsMatch[1].toLowerCase()) || byId.get(`up-dir-${wsMatch[1].toLowerCase()}`);
    if (hit) return hit;
  }

  // 2. Walk ancestor folders (handles nested subpaths like my_web/dist/index.html & up-dir-* imports)
  const parts = norm.split('/').filter(Boolean);
  for (let i = parts.length - 2; i >= 0; i--) {
    const seg = parts[i].toLowerCase();
    const hit = byId.get(seg) || byId.get(`up-dir-${seg}`);
    if (hit) return hit;
  }

  // 3. Direct leaf segment match (e.g. if file points directly to project dir)
  if (parts.length >= 1) {
    const leaf = parts[parts.length - 1].toLowerCase();
    const hit = byId.get(leaf) || byId.get(`up-dir-${leaf}`);
    if (hit) return hit;
  }

  return null;
}

const CONFIG_CACHE = new Map();

function readWeConfigCached(configPath) {
  let st;
  try { st = statSync(configPath); } catch { return null; }
  if (!st.isFile()) return null;
  const hit = CONFIG_CACHE.get(configPath);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.value;
  let value;
  try { value = JSON.parse(readFileSync(configPath, 'utf8')); } catch { return null; }
  CONFIG_CACHE.set(configPath, { mtimeMs: st.mtimeMs, size: st.size, value });
  return value;
}

function extractFolderKey(weFile) {
  const norm = normPath(weFile);
  if (!norm) return '';
  const wsMatch = /\/431960\/([^/]+)(?:\/|$)/i.exec(norm);
  if (wsMatch) return wsMatch[1];
  const parts = norm.split('/').filter(Boolean);
  if (parts.length >= 2) return parts[parts.length - 2];
  return parts[0] || '';
}

/**
 * Read active wallpapers from Wallpaper Engine's `config.json` and map to inventory entries.
 */
export function readWeActiveWallpapers(installDir, wallpapers = [], preferredMonitor = 'Monitor0') {
  if (!installDir) {
    return { ok: false, reason: 'no-install', installDir: null, configPath: null, monitors: [], active: null };
  }
  const configPath = join(installDir, 'config.json');
  const parsed = readWeConfigCached(configPath);
  if (!parsed) {
    return { ok: false, reason: 'no-config', installDir, configPath, monitors: [], active: null };
  }
  const rawList = extractSelectedWallpapers(parsed);
  const monitors = rawList.map((row) => {
    const matched = matchWallpaperByWeFile(row.file, wallpapers);
    return {
      monitor: row.monitor,
      profile: row.profile,
      file: row.file,
      rawPath: row.file,
      folderKey: extractFolderKey(row.file),
      matched: Boolean(matched),
      wallpaperId: matched ? matched.id : null,
      title: matched ? matched.title : null,
      type: matched ? matched.type : null,
    };
  });
  const want = String(preferredMonitor || 'Monitor0').toLowerCase();
  const active = monitors.find((m) => m.monitor.toLowerCase() === want && m.matched)
    || monitors.find((m) => m.matched)
    || monitors[0]
    || null;
  return { ok: true, installDir, configPath, monitors, active };
}

/**
 * Lightweight watcher for `<installDir>/config.json` changes (fs.watch + unref'd poll fallback).
 */
export function createWeActiveWatcher({ getInstallDir, onChange, intervalMs = 5000 } = {}) {
  let timer = null;
  let fsWatcher = null;
  let watchedDir = '';
  let debounceTimer = null;
  let lastStamp = null;
  let stopped = false;

  const ensureWatch = (installDir) => {
    if (stopped || !installDir || watchedDir === installDir) return;
    if (fsWatcher) {
      try { fsWatcher.close(); } catch { /* ignore */ }
      fsWatcher = null;
    }
    watchedDir = installDir;
    try {
      const w = watch(installDir, (_event, filename) => {
        if (stopped) return;
        if (filename && String(filename).toLowerCase() !== 'config.json') return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          void check();
        }, 300);
        debounceTimer.unref?.();
      });
      w.on('error', () => {
        try { w.close(); } catch { /* ignore */ }
        if (fsWatcher === w) {
          fsWatcher = null;
          watchedDir = '';
        }
      });
      w.unref?.();
      fsWatcher = w;
    } catch {
      watchedDir = '';
    }
  };

  const check = async () => {
    if (stopped) return;
    let installDir = null;
    try { installDir = await getInstallDir(); } catch { return; }
    if (!installDir) return;
    ensureWatch(installDir);
    const cfgPath = join(installDir, 'config.json');
    let stamp = null;
    try {
      const st = statSync(cfgPath);
      stamp = `${cfgPath}|${Math.round(st.mtimeMs)}|${st.size}`;
    } catch {
      return;
    }
    if (lastStamp === null) {
      lastStamp = stamp;
      return;
    }
    if (stamp !== lastStamp) {
      lastStamp = stamp;
      try { await onChange(installDir); } catch { /* ignore */ }
    }
  };

  const start = () => {
    if (stopped || timer) return;
    void check();
    timer = setInterval(() => { void check(); }, intervalMs);
    timer.unref?.();
  };

  const stop = () => {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (fsWatcher) {
      try { fsWatcher.close(); } catch { /* ignore */ }
      fsWatcher = null;
    }
    watchedDir = '';
  };

  return { start, stop, check };
}
