import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { parseUserPropDefs, entryDirPrefix } from './we-props.js';

function cookTemplateLiteral(raw) {
  const simple = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };
  return raw.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|\r\n|[\s\S])/g, (_, e) => {
    if (e[0] === 'u' && e.length > 1) return String.fromCodePoint(parseInt(e[1] === '{' ? e.slice(2, -1) : e.slice(1), 16));
    if (e[0] === 'x' && e.length === 3) return String.fromCharCode(parseInt(e.slice(1), 16));
    if (e === '\n' || e === '\r\n' || e === '\r') return '';
    return e in simple ? simple[e] : e;
  });
}

export function extractWebShim(bundle) {
  const m = /const shimSource = \x60((?:\\[\s\S]|[^\x60\\])*)\x60;/.exec(bundle);
  return m && !/(^|[^\\])\$\{/.test(m[1]) ? cookTemplateLiteral(m[1]) : '';
}

export function createShimSeedKit(deps) {
  // ⚠️ `WEBWALLGL_PKG_DIR` 是 **webwallgl 包目录**（shim 正文的取源），与 `WEBWALLGL_DIR`
  // （随包内建页面目录）不是同一个 —— 前者缺失时 readWebShim 降级为空串（注入整条跳过）。
  const { webwallglPkgDir, readSettings } = deps;

  let webShimCache;

  function readWebShim() {
    // 缓存过**非空**结果才终局；空串要能被后续请求重试（依赖可能刚装上）。
    if (webShimCache !== undefined && webShimCache !== '') return webShimCache;
    try {
      const dir = typeof webwallglPkgDir === 'function' ? webwallglPkgDir() : webwallglPkgDir;
      if (!dir) {
        webShimCache = '';
        return webShimCache;
      }
      // Prefer pre-extracted web-shim.js (~10 KB) to avoid sync-reading 1.4 MB webwallgl.mjs at runtime.
      let shim = '';
      try { shim = readFileSync(join(dir, 'web-shim.js'), 'utf8'); } catch { shim = ''; }
      if (!shim) {
        shim = extractWebShim(readFileSync(join(dir, 'webwallgl.mjs'), 'utf8'));
      }
      webShimCache = shim;
    } catch {
      webShimCache = '';
    }
    return webShimCache;
  }

  function userPropsFor(token) {
    try {
      const all = readSettings()?.userProps;
      const v = all && typeof all === 'object' ? all[String(token)] : null;
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch {
      return {};
    }
  }

  function buildSeedScript(entryAbs, token) {
    try {
      const pj = JSON.parse(readFileSync(join(dirname(entryAbs), 'project.json'), 'utf8'));
      // 默认值 + 用户覆盖值（面板里改过的属性要随文档到达，否则壁纸会先用默认值
      // 画一帧再被纠正 —— 属性驱动的壁纸会出现可见跳变）。file 类值按入口所在
      // 目录补前缀（网页壁纸相对入口 URL 解析，与上游 effectiveProps 同语义）。
      const overrides = userPropsFor(token);
      const defs = parseUserPropDefs(pj, overrides, {
        filePrefix: entryDirPrefix(String((pj && pj.file) || '')),
      });
      const wire = {};
      for (const d of defs) {
        if (d.value === null) continue;
        wire[d.name] = { value: d.value };
      }
      if (!Object.keys(wire).length) return '';
      return `window.__weSeedProps(${JSON.stringify(wire)});`;
    } catch {
      return '';
    }
  }

  return {
    webShimCache,
    readWebShim,
    userPropsFor,
    buildSeedScript,
  };
}
