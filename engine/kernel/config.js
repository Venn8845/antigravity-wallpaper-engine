/** Shared configuration writes: serialized, atomic, and backed up before legacy settings are clipped. */
import { dirname, join } from 'node:path';
import { constants, closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { open as openP, rename as renameP, unlink as unlinkP } from 'node:fs/promises';
import { KINDS, sanitizeFromSchema } from '../settings-schema.js';
import { configPath as dataDirConfigPath, pluginDataDir as dataDirPluginDataDir } from './data-dir.js';

const asAccessor = (v, fallback) => typeof v === 'function' ? v : v === undefined ? fallback : () => v;
const isObject = v => Boolean(v && typeof v === 'object' && !Array.isArray(v));
export function createConfigKit(deps = {}) {
  const configPath = asAccessor(deps.configPath, dataDirConfigPath);
  const pluginDataDir = asAccessor(deps.pluginDataDir, dataDirPluginDataDir);
  let atomicTmpSeq = 0;
  let configWriteQueue = Promise.resolve();
  function readConfig() {
    try { const cfg = JSON.parse(readFileSync(configPath(), 'utf8')); return isObject(cfg) ? cfg : {}; }
    catch { return {}; }
  }
  function atomicTmpPath(filePath) {
    return filePath + '.tmp' + process.pid + String(++atomicTmpSeq).padStart(6, '0');
  }
  function atomicWriteFileSync(filePath, data) {
    const tmp = atomicTmpPath(filePath);
    try {
      const fd = openSync(tmp, 'wx');
      try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(tmp, filePath);
    } finally { try { unlinkSync(tmp); } catch (err) { if (err.code !== 'ENOENT') throw err; } }
  }
  async function atomicWriteFileP(filePath, data) {
    const tmp = atomicTmpPath(filePath);
    try {
      const fd = await openP(tmp, 'wx');
      try { await fd.writeFile(data); await fd.sync(); } finally { await fd.close(); }
      await renameP(tmp, filePath);
    } finally { try { await unlinkP(tmp); } catch (err) { if (err.code !== 'ENOENT') throw err; } }
  }
  function backupBeforeSlimming() {
    const file = configPath();
    if (!existsSync(file)) return;
    let old;
    try { old = JSON.parse(readFileSync(file, 'utf8')); } catch { old = null; }
    const settings = old?.settings;
    const needsBackup = !isObject(old) || Object.hasOwn(old, 'fontSetId')
      || (settings !== undefined && (!isObject(settings) || Object.keys(settings).some(key => !Object.hasOwn(KINDS, key))));
    if (!needsBackup) return;
    const backup = file + '.pre-slim.bak';
    if (existsSync(backup)) {
      if (!statSync(backup).isFile()) throw new Error('config backup is not a regular file');
      return;
    }
    try { copyFileSync(file, backup, constants.COPYFILE_EXCL); }
    catch (err) {
      if (err.code !== 'EEXIST' || !statSync(backup).isFile()) throw err;
    }
  }
  function writeConfig(cfg) {
    if (!isObject(cfg)) throw new TypeError('config must be an object');
    const next = { ...cfg };
    delete next.fontSetId;
    if (Object.hasOwn(next, 'settings')) {
      if (!isObject(next.settings)) throw new TypeError('settings must be an object');
      next.settings = sanitizeFromSchema(next.settings, 'host');
    }
    const data = JSON.stringify(next);
    mkdirSync(dirname(configPath()), { recursive: true });
    backupBeforeSlimming();
    atomicWriteFileSync(configPath(), data);
    return next;
  }
  function enqueueConfigWrite(fn) {
    const pending = configWriteQueue.then(fn, fn);
    configWriteQueue = pending.then(() => {}, () => {});
    return pending;
  }
  function readSettings() { const value = readConfig().settings; return isObject(value) ? value : null; }
  function writeSettings(settings) {
    return enqueueConfigWrite(() => {
      if (!isObject(settings)) throw new TypeError('settings must be an object');
      return writeConfig({ ...readConfig(), settings }).settings;
    });
  }
  function mergeSettings(patch) {
    return enqueueConfigWrite(() => {
      if (!isObject(patch)) throw new TypeError('settings patch must be an object');
      const cfg = readConfig();
      const base = sanitizeFromSchema(isObject(cfg.settings) ? cfg.settings : {}, 'host');
      return writeConfig({ ...cfg, settings: { ...base, ...patch } }).settings;
    });
  }
  function glassPresetsDir() { return join(pluginDataDir(), 'glass-presets'); }
  return { readConfig, atomicWriteFileSync, atomicTmpPath, atomicWriteFileP, writeConfig,
    enqueueConfigWrite, readSettings, writeSettings, mergeSettings, glassPresetsDir };
}
