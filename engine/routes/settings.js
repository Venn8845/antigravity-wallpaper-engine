/** Sanitized settings routes. Only explicit patch keys are merged by the shared write queue. */
import { bodyReader } from '../http-body.js';
// JSON 应答的**唯一实现**（状态码 + 两个头 + end）—— 见 lib/json-response.js。
import { sendJson } from '../json-response.js';
// 命名空间注册表：**单一真源**，与客户端半边（`src/settings/persistence.js` 的差分发送）共用同一张表。
import { SETTINGS_NAMESPACES, SETTINGS_NAMESPACE_NAMES } from '../settings-schema.js';

const SETTINGS_MAX_BYTES = 64 * 1024;

export const DEPS = ['disposers', 'base', 'mediaOriginApi', 'readSettings', 'sanitizeSettings', 'mergeSettings', 'armBodyIdleTimeout', 'lingerClose'];

export function registerSettingsRoutes(webServer, c) {
  const {
    disposers, base: BASE, mediaOriginApi,
    readSettings, sanitizeSettings, mergeSettings,
    armBodyIdleTimeout, lingerClose,
  } = c;

  const SETTINGS_PATH = `${BASE}/settings`;
  const NS_PREFIX = `${BASE}/settings/`;
  const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

  // 落盘一律走 `mergeSettings`（`lib/kernel/config.js`）：读-改-写整条在 config 写队列内，
  // 并发写不会互相丢更新（P1-S1 关掉的那个窗口）。签名与错误传播同整段写一致。

  const nsView = (settings, ns) => {
    const out = {};
    if (!settings || typeof settings !== 'object') return out;
    for (const key of SETTINGS_NAMESPACES[ns]) if (hasOwn(settings, key)) out[key] = settings[key];
    return out;
  };

  const readSettingsBody = (req, res, json, done) => {
    let tooLarge = false;
    // 中途放弃（超限 / 超时）走**同一处**断开收口：应答先写，再排空、等应答刷完才断。
    const fail = (code, payload) => {
      if (tooLarge) return;
      tooLarge = true;
      json(code, payload);
      lingerClose(req, res);
    };
    // 60s 无数据即超时（见 armBodyIdleTimeout）。
    armBodyIdleTimeout(req, () => fail(408, { error: 'request timeout' }));
    // 字节计上限 + 收完一次性解码 —— 唯一实现见 `lib/http-body.js`。
    // `fail()` 自己会置 `tooLarge`（见它的定义），`end` 那条早退因此保持不变。
    const reader = bodyReader(req, {
      maxBytes: SETTINGS_MAX_BYTES,
      onOverflow: () => fail(413, { error: 'settings payload too large' }),
    });
    req.on('data', reader.onData);
    req.on('end', () => {
      if (tooLarge) return;
      let parsed;
      try { parsed = JSON.parse(reader.text() || '{}'); } catch {
        json(400, { error: 'invalid JSON body' }); return;
      }
      const sanitized = sanitizeSettings(parsed);
      if (!sanitized) {
        json(400, { error: 'settings must be a JSON object' }); return;
      }
      done(parsed, sanitized);
    });
    req.on('error', () => { if (!tooLarge) json(400, { error: 'request error' }); });
  };

  // 7. Plugin settings (port-independent persistence replacing localStorage).
  //    GET returns the persisted settings (null when never saved); PUT stores
  //    a sanitized copy in ~/.dsh-wallpaper-engine/config.json. This is what
  //    keeps every setting across DSH Desktop restarts with a new random
  //    --port 0 loopback port, and across browsers/devices on the same host.
  //    一条 prefix 注册同时服务裸路径（兼容整段入口）与子路径（组件路径）——
  //    匹配语义与理由见文件头（尾斜杠注册是错的；逐 ns 各一条 exact 会越过族触发线）。
  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${BASE}/settings`,
    handler: (req, res) => {
      const method = (req.method || 'GET').toUpperCase();
      // 薄别名：保留调用点写法，实现收敛到 lib/json-response.js（默认带 no-store）。
      const json = (code, payload) => sendJson(res, code, payload);
      // 段名一律从 pathname 取（不吃查询串，也不吃尾斜杠）；段名全是 ASCII，不做解码 ——
      // 编码过的段名匹配不上就落进 404，这正是我们要的（不猜、不纠错）。
      const pathname = new URL(req.url || '/', 'http://x').pathname;
      const isComponent = pathname !== SETTINGS_PATH;
      const ns = isComponent ? pathname.slice(NS_PREFIX.length).replace(/\/+$/, '') : '';
      const knownNs = isComponent && SETTINGS_NAMESPACE_NAMES.includes(ns);

      if (method === 'GET') {
        if (isComponent) {
          // `meta` 与任何未知 ns 都走这条（组件簇由 `SETTINGS_NAMESPACE_NAMES` 给出）。
          if (!knownNs) { json(404, { ok: false, error: 'unknown settings namespace' }); return; }
          const stored = readSettings();
          json(200, { ok: true, ns, settings: stored ? nsView(stored, ns) : null });
          return;
        }

        // 启用）。挂在 settings 响应上，客户端 loadPersisted 时一次取回。
        // adapter: 本页面跑在哪种宿主形态里（观测值 fence/detected + 手选后的生效值），
        // 客户端据此挂 body[data-we-adapter]、门控外壳材质与失焦暂停。见 3c-0。
        mediaOriginApi.observeAdapter(req);
        // 回**规范化后的宿主快照**而不是磁盘原文（理由见文件头最后一条不变量）：
                const stored = readSettings();
        json(200, {
          settings: stored ? sanitizeSettings(stored) : null,
          adapter: mediaOriginApi.adapterState(),
        });
        return;
      }
      if (method !== 'PUT') {
        res.statusCode = 405; res.end('method not allowed'); return;
      }

      // ── 组件写路径：`PUT /settings/<ns>` ────────────────────────────────
      if (isComponent) {
        // ⚠️ 顺序是**先收体、后判 ns**（见文件头"收体优先于路由判定"）：超限 / 超时的体必须先被
        //    排空再拒绝，否则带着未读入站数据断开会被对端判成 RST。正常大小的未知 ns 体读完后
        //    回 JSON 404，且**一字不写**。
        readSettingsBody(req, res, json, (parsed, current) => {
          if (!knownNs) { json(404, { ok: false, error: 'unknown settings namespace' }); return; }
          // 本簇的键才算 patch；段外键（含未知键）忽略并回报键名。键集走 `parsed`、**取值走 `current`**
          // （`parsed` 只用来判"这次提了哪些键"，原始值不落盘；`current` = 盖了当前版本号的消毒结果，
                    const nsKeys = SETTINGS_NAMESPACES[ns];
          const patch = {};
          // 只认 body 里**出现过**的本簇键：取值走 `current`（消毒后的刻度 / 白名单值），
          // 但键集走 `parsed` —— `current` 是**完整快照**（缺键已补默认值），直接拿它当 patch
          // 会把本簇没提到的键一起按默认值写回去（等于"整簇替换"，段外键会连坐被改）。
          for (const key of Object.keys(parsed)) {
            if (!nsKeys.includes(key) || !hasOwn(current, key)) continue;
            patch[key] = current[key];
          }
          const ignored = Object.keys(parsed).filter((key) => !nsKeys.includes(key));
          if (!Object.keys(patch).length) {
            // 一个本簇键都没提到 ⇒ **一字不写**（段外键不得引起任何写入，连规范化重写都不发生）。
            const stored = readSettings();
            json(200, { ok: true, ns, settings: stored ? nsView(stored, ns) : null, ignored });
            return;
          }
          // 写已串行化（`mergeSettings` 把读-改-写整条放进写队列），等写盘完成再应答，
          // 保持原有「响应即已持久化」的语义。
          mergeSettings(patch).then(
            (next) => json(200, { ok: true, ns, settings: nsView(next, ns), ignored }),
            (err) => json(500, { error: String(err && err.message ? err.message : err) }),
          );
        });
        return;
      }

      // ── 兼容整段入口：`PUT /settings` ───────────────────────────────────
      readSettingsBody(req, res, json, (parsed, source) => {
        const stored = readSettings();
        // **按键合并**（P1-S1 的核心语义变更）：只保留 body 里**出现**过的键 ——
        // `sanitizeSettings` 会给缺键补默认值，整段交给写路径就等于退回「整段替换」。
        const patch = {};
        for (const key of Object.keys(source)) {
          if (hasOwn(parsed, key)) patch[key] = source[key];
        }
        if (!Object.keys(patch).length) {
          // body 里一个合法键都没有（含 `PUT {}`）⇒ 一字不写。旧语义会在这里把整段重置成默认值。
          json(200, { ok: true, settings: stored }); return;
        }
        mergeSettings(patch).then(
          (next) => json(200, { ok: true, settings: next }),
          (err) => json(500, { error: String(err && err.message ? err.message : err) }),
        );
      });
    },
  }));
}
