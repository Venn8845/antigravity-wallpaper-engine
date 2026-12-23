/**
 * host/asar-patcher.mjs — Pure-Node, Coexistent Antigravity `app.asar` Patcher (Route B).
 *
 * Design guarantees:
 *   1. 100% pure Node.js (zero external ASAR binaries or npm deps).
 *   2. Surgical in-place ASAR repacking: copies untouched packed entries verbatim and
 *      preserves every `unpacked: true`, `link`, `executable`, and `integrity` attribute
 *      without touching `app.asar.unpacked`.
 *   3. 100% coexistence with `antigravity-context-viewer`:
 *      - Uses completely independent paired markers in `dist/utils.js`.
 *      - Uses independent module `dist/agy-we-host.js` and backup `app.asar.agy-we.bak`.
 *      - Never modifies or deletes third-party markers or files on install, upgrade, or uninstall.
 *   4. Never kills Antigravity processes; returns a clear actionable error if `app.asar` is locked.
 *   5. Always syntax-checks generated JS with `node:vm` before replacing `app.asar`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');
export const DEFAULT_HOST_BRIDGE_PATH = path.join(__dirname, 'agy-we-host.cjs');

export const WE_START_MARKER = '// --- Antigravity Wallpaper Engine Injection Start ---';
export const WE_END_MARKER = '// --- Antigravity Wallpaper Engine Injection End ---';
export const UTILS_ENTRY_REL = 'dist/utils.js';
export const HOST_ENTRY_REL = 'dist/agy-we-host.js';
export const BACKUP_SUFFIX = '.agy-we.bak';

const CONTEXT_VIEWER_MARKER = 'Antigravity Context Meter';
const BLOCK_SIZE = 4 * 1024 * 1024;

export function getCanonicalDataDir() {
  const envDir = process.env.AGY_WE_DATA_DIR || process.env.DSH_WE_DATA_DIR;
  return envDir && envDir.trim()
    ? path.resolve(envDir.trim())
    : path.join(os.homedir(), '.antigravity-wallpaper-engine');
}

export function getDefaultPluginRoot() {
  return path.join(os.homedir(), '.gemini', 'config', 'plugins', 'antigravity-wallpaper-engine');
}

export function writeHostConfig({
  pluginRoot = getDefaultPluginRoot(),
  sourceRoot = REPO_ROOT,
  nodePath = process.execPath,
  dataDir = getCanonicalDataDir(),
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const target = path.join(dataDir, 'host-config.json');
  const tmp = `${target}.${process.pid}.tmp`;
  const payload = {
    pluginRoot: path.resolve(pluginRoot),
    sourceRoot: path.resolve(sourceRoot),
    nodePath: String(nodePath || process.execPath),
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, target);
  return { file: target, config: payload };
}

export function findDefaultAsarPath(customPath = '') {
  return withNoAsar(() => {
    const candidates = [];
    if (customPath && String(customPath).trim()) {
      candidates.push(String(customPath).trim());
    }
    if (process.env.AGY_WE_ASAR_PATH && process.env.AGY_WE_ASAR_PATH.trim()) {
      candidates.push(process.env.AGY_WE_ASAR_PATH.trim());
    }
    const home = os.homedir();
    if (process.platform === 'win32') {
      const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
      const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
      candidates.push(
        path.join(localAppData, 'Programs', 'antigravity', 'resources', 'app.asar'),
        path.join(localAppData, 'Programs', 'Antigravity', 'resources', 'app.asar'),
        path.join(programFiles, 'Antigravity', 'resources', 'app.asar'),
      );
    } else if (process.platform === 'darwin') {
      candidates.push(
        '/Applications/Antigravity.app/Contents/Resources/app.asar',
        path.join(home, 'Applications', 'Antigravity.app', 'Contents', 'Resources', 'app.asar'),
      );
    } else {
      candidates.push(
        '/opt/Antigravity/resources/app.asar',
        '/usr/share/antigravity/resources/app.asar',
        path.join(home, '.local', 'share', 'antigravity', 'resources', 'app.asar'),
      );
    }

    for (const raw of candidates) {
      const resolved = normalizeAsarTarget(raw);
      if (resolved && fs.existsSync(resolved)) return resolved;
    }
    return candidates.length ? normalizeAsarTarget(candidates[0]) : null;
  });
}

function normalizeAsarTarget(input) {
  if (!input) return null;
  const resolved = path.resolve(String(input).trim());
  if (resolved.toLowerCase().endsWith('.asar')) return resolved;
  const inResources = path.join(resolved, 'resources', 'app.asar');
  if (fs.existsSync(inResources)) return inResources;
  const direct = path.join(resolved, 'app.asar');
  if (fs.existsSync(direct)) return direct;
  return resolved;
}

// ── Pure-Node ASAR Reader & Surgical Repacker ────────────────────────────────

export function readAsarHeader(asarPath) {
  const fd = fs.openSync(asarPath, 'r');
  try {
    const pre = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, pre, 0, 16, 0);
    if (bytesRead < 16) throw new Error(`Invalid ASAR file (too small): ${asarPath}`);
    const pickle1Size = pre.readUInt32LE(0);
    const headerSize = pre.readUInt32LE(4);
    const jsonSize = pre.readUInt32LE(12);
    if (pickle1Size !== 4 || jsonSize === 0 || 8 + headerSize < 16 + jsonSize) {
      throw new Error(`Corrupt ASAR header in ${asarPath}`);
    }
    const jsonBuf = Buffer.alloc(jsonSize);
    const jsonRead = fs.readSync(fd, jsonBuf, 0, jsonSize, 16);
    if (jsonRead !== jsonSize) {
      throw new Error(`Truncated ASAR header JSON in ${asarPath}`);
    }
    const header = JSON.parse(jsonBuf.toString('utf8'));
    return { header, baseOffset: 8 + headerSize };
  } finally {
    fs.closeSync(fd);
  }
}

export function getAsarNode(header, relPath) {
  const parts = String(relPath).replace(/^[\\/]+/, '').split(/[\\/]+/).filter(Boolean);
  let cur = header;
  for (const part of parts) {
    if (!cur || !cur.files || !Object.prototype.hasOwnProperty.call(cur.files, part)) {
      return null;
    }
    cur = cur.files[part];
  }
  return cur;
}

export function readAsarFile(asarPath, relPath) {
  const { header, baseOffset } = readAsarHeader(asarPath);
  const node = getAsarNode(header, relPath);
  if (!node || node.files) {
    throw new Error(`File not found in ASAR: ${relPath}`);
  }
  if (node.unpacked) {
    const unpackedFile = path.join(`${asarPath}.unpacked`, relPath);
    return fs.readFileSync(unpackedFile);
  }
  const size = Number(node.size) || 0;
  const offset = Number(node.offset) || 0;
  const buf = Buffer.alloc(size);
  if (size > 0) {
    const fd = fs.openSync(asarPath, 'r');
    try {
      let total = 0;
      while (total < size) {
        const n = fs.readSync(fd, buf, total, size - total, baseOffset + offset + total);
        if (n <= 0) throw new Error(`Unexpected EOF reading ${relPath} from ASAR`);
        total += n;
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  return buf;
}

export function computeAsarIntegrity(buf) {
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  const blocks = [];
  for (let i = 0; i < buf.length; i += BLOCK_SIZE) {
    blocks.push(crypto.createHash('sha256').update(buf.subarray(i, i + BLOCK_SIZE)).digest('hex'));
  }
  if (!blocks.length) {
    blocks.push(crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex'));
  }
  return { algorithm: 'SHA256', hash, blockSize: BLOCK_SIZE, blocks };
}

function normalizeRelPosix(relPath) {
  return String(relPath).replace(/^[\\/]+/, '').replace(/\\/g, '/');
}

function setNodeInTree(root, relPosix, node) {
  const parts = relPosix.split('/').filter(Boolean);
  let cur = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (!cur.files) cur.files = {};
    if (!cur.files[part] || !cur.files[part].files) {
      cur.files[part] = { files: {} };
    }
    cur = cur.files[part];
  }
  if (!cur.files) cur.files = {};
  cur.files[parts[parts.length - 1]] = node;
}

function deleteNodeInTree(root, relPosix) {
  const parts = relPosix.split('/').filter(Boolean);
  let cur = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (!cur || !cur.files || !Object.prototype.hasOwnProperty.call(cur.files, part)) return;
    cur = cur.files[part];
  }
  if (cur && cur.files) {
    delete cur.files[parts[parts.length - 1]];
  }
}

function copyRangeBetweenFds(srcFd, srcPos, dstFd, size, copyBuf) {
  let remaining = size;
  let readPos = srcPos;
  while (remaining > 0) {
    const chunkLen = Math.min(remaining, copyBuf.length);
    const bytesRead = fs.readSync(srcFd, copyBuf, 0, chunkLen, readPos);
    if (bytesRead <= 0) throw new Error('Unexpected EOF while copying ASAR payload');
    let written = 0;
    while (written < bytesRead) {
      written += fs.writeSync(dstFd, copyBuf, written, bytesRead - written);
    }
    readPos += bytesRead;
    remaining -= bytesRead;
  }
}

/**
 * Surgically repacks an existing ASAR archive into `destAsarPath`, applying only
 * the given `replacements` (Map<relPosix, Buffer>) and `removals` (Set<relPosix>).
 * All untouched packed files, unpacked entries, symlinks, executable flags, and
 * integrity hashes are preserved verbatim.
 */
export function repackAsarSurgical(sourceAsarPath, destAsarPath, {
  replacements = new Map(),
  removals = new Set(),
} = {}) {
  const { header: srcHeader, baseOffset: srcBaseOffset } = readAsarHeader(sourceAsarPath);
  const normReplacements = new Map();
  for (const [k, v] of replacements.entries()) {
    normReplacements.set(normalizeRelPosix(k), Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8'));
  }
  const normRemovals = new Set([...removals].map(normalizeRelPosix));

  const nextHeader = JSON.parse(JSON.stringify(srcHeader));
  for (const rel of normRemovals) {
    if (!normReplacements.has(rel)) deleteNodeInTree(nextHeader, rel);
  }
  for (const [rel, buf] of normReplacements.entries()) {
    const existing = getAsarNode(nextHeader, rel);
    const meta = {
      size: buf.length,
      offset: '0',
      integrity: computeAsarIntegrity(buf),
    };
    if (existing && existing.executable) meta.executable = true;
    setNodeInTree(nextHeader, rel, meta);
  }

  let nextOffset = 0;
  const writePlan = []; // { kind: 'buf', buf } | { kind: 'copy', srcPos, size }

  function walk(node, prefix) {
    if (!node || !node.files) return;
    for (const name of Object.keys(node.files)) {
      const child = node.files[name];
      const rel = prefix ? `${prefix}/${name}` : name;
      if (child.files) {
        walk(child, rel);
        continue;
      }
      if (child.unpacked || child.link !== undefined) {
        // Unpacked files & symlinks carry no archive payload; preserve metadata untouched
        continue;
      }
      if (normReplacements.has(rel)) {
        const buf = normReplacements.get(rel);
        child.size = buf.length;
        child.offset = String(nextOffset);
        child.integrity = computeAsarIntegrity(buf);
        writePlan.push({ kind: 'buf', buf });
        nextOffset += buf.length;
      } else {
        const origNode = getAsarNode(srcHeader, rel);
        if (!origNode) throw new Error(`Missing source node during repack: ${rel}`);
        const size = Number(origNode.size) || 0;
        const origOffset = Number(origNode.offset) || 0;
        child.offset = String(nextOffset);
        if (size > 0) {
          writePlan.push({ kind: 'copy', srcPos: srcBaseOffset + origOffset, size });
          nextOffset += size;
        }
      }
    }
  }
  walk(nextHeader, '');

  const jsonBuf = Buffer.from(JSON.stringify(nextHeader), 'utf8');
  const jsonSize = jsonBuf.length;
  const padding = (4 - (jsonSize % 4)) % 4;
  const alignedSize = jsonSize + padding;
  const headerBuf = Buffer.alloc(16 + alignedSize);
  headerBuf.writeUInt32LE(4, 0);
  headerBuf.writeUInt32LE(8 + alignedSize, 4);
  headerBuf.writeUInt32LE(4 + alignedSize, 8);
  headerBuf.writeUInt32LE(jsonSize, 12);
  jsonBuf.copy(headerBuf, 16);

  const srcFd = fs.openSync(sourceAsarPath, 'r');
  const dstFd = fs.openSync(destAsarPath, 'w');
  const copyBuf = Buffer.allocUnsafe(BLOCK_SIZE);
  try {
    let written = 0;
    while (written < headerBuf.length) {
      written += fs.writeSync(dstFd, headerBuf, written, headerBuf.length - written);
    }
    for (const item of writePlan) {
      if (item.kind === 'buf') {
        let w = 0;
        while (w < item.buf.length) {
          w += fs.writeSync(dstFd, item.buf, w, item.buf.length - w);
        }
      } else {
        copyRangeBetweenFds(srcFd, item.srcPos, dstFd, item.size, copyBuf);
      }
    }
  } finally {
    fs.closeSync(dstFd);
    fs.closeSync(srcFd);
  }
}

/**
 * Helper for tests: build a brand-new ASAR archive from an in-memory map of files.
 * Entries can be `{ content: Buffer|string, unpacked?: boolean, executable?: boolean }`.
 */
export function buildSyntheticAsar(destAsarPath, entriesMap) {
  const root = { files: {} };
  const chunks = [];
  let offset = 0;
  const unpackedRoot = `${destAsarPath}.unpacked`;

  for (const [rawRel, spec] of Object.entries(entriesMap)) {
    const rel = normalizeRelPosix(rawRel);
    const isObj = spec && typeof spec === 'object' && !Buffer.isBuffer(spec);
    const rawContent = isObj ? spec.content : spec;
    const buf = Buffer.isBuffer(rawContent) ? rawContent : Buffer.from(String(rawContent || ''), 'utf8');
    const integrity = computeAsarIntegrity(buf);
    if (isObj && spec.unpacked) {
      const target = path.join(unpackedRoot, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, buf);
      setNodeInTree(root, rel, {
        size: buf.length,
        unpacked: true,
        ...(spec.executable ? { executable: true } : {}),
        integrity,
      });
    } else {
      setNodeInTree(root, rel, {
        size: buf.length,
        offset: String(offset),
        ...(isObj && spec.executable ? { executable: true } : {}),
        integrity,
      });
      chunks.push(buf);
      offset += buf.length;
    }
  }

  const jsonBuf = Buffer.from(JSON.stringify(root), 'utf8');
  const jsonSize = jsonBuf.length;
  const padding = (4 - (jsonSize % 4)) % 4;
  const alignedSize = jsonSize + padding;
  const headerBuf = Buffer.alloc(16 + alignedSize);
  headerBuf.writeUInt32LE(4, 0);
  headerBuf.writeUInt32LE(8 + alignedSize, 4);
  headerBuf.writeUInt32LE(4 + alignedSize, 8);
  headerBuf.writeUInt32LE(jsonSize, 12);
  jsonBuf.copy(headerBuf, 16);

  fs.mkdirSync(path.dirname(destAsarPath), { recursive: true });
  const fd = fs.openSync(destAsarPath, 'w');
  try {
    fs.writeSync(fd, headerBuf);
    for (const chunk of chunks) fs.writeSync(fd, chunk);
  } finally {
    fs.closeSync(fd);
  }
}

// ── Surgical Paired-Marker Code Patching for `dist/utils.js` ─────────────────

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const WE_BLOCK_RE = new RegExp(
  `[ \\t]*${escapeRegExp(WE_START_MARKER)}[\\s\\S]*?${escapeRegExp(WE_END_MARKER)}\\r?\\n?`,
  'g',
);

export function stripWeMarkers(source) {
  return String(source || '').replace(WE_BLOCK_RE, '');
}

const ANCHOR_PATTERNS = [
  {
    name: 'loadHubWindowUrl',
    re: /^([ \t]*)(void\s+loadHubWindowUrl\s*\(\s*win\b[^\r\n]*)/m,
  },
  {
    name: 'win.loadURL',
    re: /^([ \t]*)((?:void|await)\s+win\.loadURL\s*\([^\r\n]*)/m,
  },
];

function findAnchorMatch(source) {
  // Prefer anchoring inside createWindow when present
  const createWinIdx = source.search(/(?:async\s+)?function\s+createWindow\s*\(/);
  const searchSlice = createWinIdx >= 0 ? source.slice(createWinIdx) : source;
  const baseIndex = createWinIdx >= 0 ? createWinIdx : 0;

  for (const pat of ANCHOR_PATTERNS) {
    const m = pat.re.exec(searchSlice);
    if (m) {
      return {
        name: pat.name,
        index: baseIndex + m.index,
        indent: m[1] || '    ',
        line: m[0],
      };
    }
  }
  return null;
}

export function injectWeIntoUtils(source) {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const cleaned = stripWeMarkers(source);
  const anchor = findAnchorMatch(cleaned);
  if (!anchor) {
    throw new Error('未在 dist/utils.js 中找到窗口加载锚点（loadHubWindowUrl / win.loadURL），已中止注入以避免损坏宿主');
  }
  const block = [
    WE_START_MARKER,
    `${anchor.indent}try { require("./agy-we-host").installWallpaperEngine(win); } catch {}`,
    WE_END_MARKER,
  ].join(eol) + eol;

  const next = cleaned.slice(0, anchor.index) + block + cleaned.slice(anchor.index);
  assertValidJs(next, UTILS_ENTRY_REL);
  return { code: next, anchor: anchor.name };
}

export function removeWeFromUtils(source) {
  const hadMarkers = source.includes(WE_START_MARKER) || source.includes(WE_END_MARKER);
  const cleaned = stripWeMarkers(source);
  assertValidJs(cleaned, UTILS_ENTRY_REL);
  return { code: cleaned, changed: hadMarkers && cleaned !== source };
}

function assertValidJs(code, filename) {
  try {
    // Wrap as CommonJS module function body so top-level return/require syntax matches Electron CJS
    new vm.Script(`(function(exports, require, module, __filename, __dirname) {\n${code}\n});`, { filename });
  } catch (err) {
    throw new Error(`语法校验失败（${filename}）：${err.message}`);
  }
}

// ── High-Level Inspect / Install / Uninstall / Recover API ───────────────────
function withNoAsar(fn) {
  const prev = process.noAsar;
  process.noAsar = true;
  try {
    return fn();
  } finally {
    process.noAsar = prev;
  }
}

export function inspectAsarStatus(asarPath = findDefaultAsarPath()) {
  return withNoAsar(() => {
    const resolved = asarPath ? path.resolve(asarPath) : null;
    const backupPath = resolved ? `${resolved}${BACKUP_SUFFIX}` : null;
    if (!resolved || !fs.existsSync(resolved)) {
      return {
        exists: false,
        asarPath: resolved,
        backupPath,
        backupExists: false,
        weInstalled: false,
        weHostModulePresent: false,
        weMarkersPresent: false,
        contextViewerPresent: false,
        anchorFound: null,
        error: resolved ? `未找到 app.asar：${resolved}` : '未探测到 Antigravity app.asar 路径',
      };
    }
    try {
      const { header } = readAsarHeader(resolved);
      const utilsNode = getAsarNode(header, UTILS_ENTRY_REL);
      const hostNode = getAsarNode(header, HOST_ENTRY_REL);
      const utilsSrc = utilsNode ? readAsarFile(resolved, UTILS_ENTRY_REL).toString('utf8') : '';
      const weMarkersPresent = utilsSrc.includes(WE_START_MARKER) && utilsSrc.includes(WE_END_MARKER);
      const weHostModulePresent = Boolean(hostNode && !hostNode.files);
      const contextViewerPresent = utilsSrc.includes(CONTEXT_VIEWER_MARKER) || Boolean(getAsarNode(header, 'dist/meter-main.js'));
      const anchor = utilsSrc ? findAnchorMatch(stripWeMarkers(utilsSrc)) : null;

      return {
        exists: true,
        asarPath: resolved,
        backupPath,
        backupExists: Boolean(backupPath && fs.existsSync(backupPath)),
        weInstalled: weMarkersPresent && weHostModulePresent,
        weHostModulePresent,
        weMarkersPresent,
        contextViewerPresent,
        anchorFound: anchor ? anchor.name : null,
        error: null,
      };
    } catch (err) {
      return {
        exists: true,
        asarPath: resolved,
        backupPath,
        backupExists: Boolean(backupPath && fs.existsSync(backupPath)),
        weInstalled: false,
        weHostModulePresent: false,
        weMarkersPresent: false,
        contextViewerPresent: false,
        anchorFound: null,
        error: String(err && err.message ? err.message : err),
      };
    }
  });
}

function replaceAsarSafely(tmpPath, targetPath) {
  try {
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    if (err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES')) {
      const lockedErr = new Error(
        `app.asar 当前正被 Antigravity 进程占用（${err.code}）。请先完全退出 Antigravity（包括右下角系统托盘图标），然后再重新执行本命令。`,
      );
      lockedErr.code = 'ASAR_LOCKED';
      throw lockedErr;
    }
    throw err;
  }
}

export function patchAsar(asarPath = findDefaultAsarPath(), options = {}) {
  return withNoAsar(() => patchAsarInner(asarPath, options));
}

function patchAsarInner(asarPath, options) {
  const {
    hostBridgePath = DEFAULT_HOST_BRIDGE_PATH,
    pluginRoot = getDefaultPluginRoot(),
    sourceRoot = REPO_ROOT,
    nodePath = process.execPath,
    refreshBackup = false,
    skipHostConfig = false,
  } = options;

  const statusBefore = inspectAsarStatus(asarPath);
  if (!statusBefore.exists) {
    throw new Error(statusBefore.error || '未找到 app.asar');
  }
  if (statusBefore.error) {
    throw new Error(`无法读取 app.asar：${statusBefore.error}`);
  }

  const hostBridgeCode = fs.readFileSync(hostBridgePath, 'utf8');
  assertValidJs(hostBridgeCode, HOST_ENTRY_REL);

  const utilsSrc = readAsarFile(statusBefore.asarPath, UTILS_ENTRY_REL).toString('utf8');
  const { code: patchedUtils, anchor } = injectWeIntoUtils(utilsSrc);

  const tmpAsar = `${statusBefore.asarPath}.agy-we.${process.pid}.tmp`;
  const replacements = new Map([
    [UTILS_ENTRY_REL, Buffer.from(patchedUtils, 'utf8')],
    [HOST_ENTRY_REL, Buffer.from(hostBridgeCode, 'utf8')],
  ]);

  try {
    repackAsarSurgical(statusBefore.asarPath, tmpAsar, { replacements });

    // Post-repack read-back verification before touching real app.asar
    const verifyStatus = inspectAsarStatus(tmpAsar);
    if (!verifyStatus.weInstalled) {
      throw new Error('回读校验失败：重打包后的 ASAR 缺少壁纸引擎注入标记或桥接模块');
    }
    if (statusBefore.contextViewerPresent && !verifyStatus.contextViewerPresent) {
      throw new Error('共存校验失败：重打包后的 ASAR 意外丢失了 antigravity-context-viewer 标记');
    }
    assertValidJs(readAsarFile(tmpAsar, UTILS_ENTRY_REL).toString('utf8'), UTILS_ENTRY_REL);
    assertValidJs(readAsarFile(tmpAsar, HOST_ENTRY_REL).toString('utf8'), HOST_ENTRY_REL);

    // Create independent backup (`app.asar.agy-we.bak`) before first patch or on clean recover
    const backupPath = statusBefore.backupPath;
    if (!fs.existsSync(backupPath) || (refreshBackup && !statusBefore.weInstalled)) {
      fs.copyFileSync(statusBefore.asarPath, backupPath);
    }

    replaceAsarSafely(tmpAsar, statusBefore.asarPath);
  } catch (err) {
    try { if (fs.existsSync(tmpAsar)) fs.unlinkSync(tmpAsar); } catch { /* ignore */ }
    throw err;
  }

  let hostConfigFile = null;
  if (!skipHostConfig) {
    const written = writeHostConfig({ pluginRoot, sourceRoot, nodePath });
    hostConfigFile = written.file;
  }

  const statusAfter = inspectAsarStatus(statusBefore.asarPath);
  return {
    ok: true,
    action: refreshBackup ? 'recover' : 'install',
    anchor,
    hostConfigFile,
    statusBefore,
    statusAfter,
  };
}

export function unpatchAsar(asarPath = findDefaultAsarPath()) {
  return withNoAsar(() => unpatchAsarInner(asarPath));
}

function unpatchAsarInner(asarPath) {
  const statusBefore = inspectAsarStatus(asarPath);
  if (!statusBefore.exists) {
    throw new Error(statusBefore.error || '未找到 app.asar');
  }
  if (statusBefore.error) {
    throw new Error(`无法读取 app.asar：${statusBefore.error}`);
  }
  if (!statusBefore.weMarkersPresent && !statusBefore.weHostModulePresent) {
    return {
      ok: true,
      action: 'uninstall',
      changed: false,
      statusBefore,
      statusAfter: statusBefore,
    };
  }

  const utilsSrc = readAsarFile(statusBefore.asarPath, UTILS_ENTRY_REL).toString('utf8');
  const { code: cleanedUtils } = removeWeFromUtils(utilsSrc);
  const tmpAsar = `${statusBefore.asarPath}.agy-we.${process.pid}.tmp`;

  try {
    repackAsarSurgical(statusBefore.asarPath, tmpAsar, {
      replacements: new Map([[UTILS_ENTRY_REL, Buffer.from(cleanedUtils, 'utf8')]]),
      removals: new Set([HOST_ENTRY_REL]),
    });

    const verifyStatus = inspectAsarStatus(tmpAsar);
    if (verifyStatus.weMarkersPresent || verifyStatus.weHostModulePresent) {
      throw new Error('回读校验失败：重打包后的 ASAR 仍残留壁纸引擎注入内容');
    }
    if (statusBefore.contextViewerPresent && !verifyStatus.contextViewerPresent) {
      throw new Error('共存校验失败：卸载壁纸引擎时意外影响了 antigravity-context-viewer');
    }
    assertValidJs(readAsarFile(tmpAsar, UTILS_ENTRY_REL).toString('utf8'), UTILS_ENTRY_REL);

    replaceAsarSafely(tmpAsar, statusBefore.asarPath);
  } catch (err) {
    try { if (fs.existsSync(tmpAsar)) fs.unlinkSync(tmpAsar); } catch { /* ignore */ }
    throw err;
  }

  const statusAfter = inspectAsarStatus(statusBefore.asarPath);
  return {
    ok: true,
    action: 'uninstall',
    changed: true,
    statusBefore,
    statusAfter,
  };
}
