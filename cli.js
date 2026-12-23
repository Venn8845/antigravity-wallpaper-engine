#!/usr/bin/env node
/**
 * cli.js — Antigravity Wallpaper Engine Route B Host Manager CLI.
 *
 * Commands:
 *   node cli.js status    [--asar <path>] [--json]
 *   node cli.js install   [--asar <path>] [--json]
 *   node cli.js uninstall [--asar <path>] [--json]
 *   node cli.js recover   [--asar <path>] [--json]
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  findDefaultAsarPath,
  getCanonicalDataDir,
  getDefaultPluginRoot,
  inspectAsarStatus,
  patchAsar,
  REPO_ROOT,
  unpatchAsar,
} from './host/asar-patcher.mjs';
import { createHostKernel } from './engine/kernel/host-kernel.js';
import { readWeActiveWallpapers } from './engine/we-active.js';

function parseArgs(argv) {
  const args = argv.slice(2);
  let cmd = 'status';
  let asarPath = '';
  let json = false;
  let skipHostConfig = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') {
      cmd = 'help';
    } else if (a === '--json') {
      json = true;
    } else if (a === '--skip-host-config') {
      skipHostConfig = true;
    } else if (a === '--asar' && args[i + 1]) {
      asarPath = args[++i];
    } else if (a.startsWith('--asar=')) {
      asarPath = a.slice('--asar='.length);
    } else if (!a.startsWith('-')) {
      cmd = a;
    }
  }
  return { cmd, asarPath, json, skipHostConfig };
}

async function collectFullStatus(asarPathArg) {
  const asarTarget = findDefaultAsarPath(asarPathArg);
  const asar = inspectAsarStatus(asarTarget);
  const dataDir = getCanonicalDataDir();
  const pluginRoot = getDefaultPluginRoot();
  const runtimeFile = path.join(dataDir, 'runtime.json');
  const hostConfigFile = path.join(dataDir, 'host-config.json');

  let runtime = null;
  try {
    if (fs.existsSync(runtimeFile)) {
      runtime = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
    }
  } catch { /* ignore */ }

  const kernel = createHostKernel();
  const installDir = await kernel.locateWallpaperEngineP().catch(() => null);
  const weActive = installDir ? readWeActiveWallpapers(installDir, [], 'Monitor0') : { ok: false, monitors: [] };

  return {
    asar,
    plugin: {
      sourceRoot: REPO_ROOT,
      pluginRoot,
      pluginInstalled: fs.existsSync(path.join(pluginRoot, 'plugin.json')),
      hostBridgeSynced: fs.existsSync(path.join(pluginRoot, 'host', 'renderer-overlay.js')),
      dataDir,
      hostConfigExists: fs.existsSync(hostConfigFile),
      sidecarRuntime: runtime,
    },
    wallpaperEngine: {
      installDir,
      monitors: weActive.monitors || [],
    },
  };
}

function printStatusHuman(report) {
  const { asar, plugin, wallpaperEngine } = report;
  console.log('=== Antigravity 壁纸引擎（Route B）状态诊断 ===');
  console.log(`app.asar 路径       : ${asar.asarPath || '未探测到'}`);
  console.log(`app.asar 存在       : ${asar.exists ? '是' : '否'}`);
  console.log(`主界面注入状态      : ${asar.weInstalled ? '已注入（全界面动态壁纸 + 液态玻璃就绪）' : '未注入'}`);
  console.log(`可用窗口锚点        : ${asar.anchorFound || '未检测到'}`);
  console.log(`Context Viewer 共存 : ${asar.contextViewerPresent ? '已检测到（独立标记，完全共存）' : '未安装'}`);
  console.log(`独立备份 (.agy-we)  : ${asar.backupExists ? asar.backupPath : '尚未创建（首次 install 时自动创建）'}`);
  console.log(`Sidecar 插件同步    : ${plugin.pluginInstalled && plugin.hostBridgeSynced ? '已同步' : '需运行 npm run install:plugin'}`);
  console.log(`共享数据目录        : ${plugin.dataDir}`);
  console.log(`Wallpaper Engine    : ${wallpaperEngine.installDir || '未自动探测到（可在面板手动指定）'}`);
  if (wallpaperEngine.monitors.length) {
    console.log(`WE 活动显示器       : ${wallpaperEngine.monitors.map((m) => `${m.monitor} (${m.folderKey || '?'})`).join(', ')}`);
  }
  if (asar.error) {
    console.log(`警告                : ${asar.error}`);
  }
}

async function main() {
  const { cmd, asarPath, json, skipHostConfig } = parseArgs(process.argv);

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log([
      'Antigravity 壁纸引擎宿主管理 CLI（Route B）',
      '',
      '用法:',
      '  node cli.js status    [--asar <path>] [--json]                      查看只读状态与共存检测',
      '  node cli.js install   [--asar <path>] [--skip-host-config] [--json] 向 app.asar 注入底层壁纸与全界面液态玻璃（请先完全退出 Antigravity）',
      '  node cli.js uninstall [--asar <path>] [--json]                      仅移除壁纸引擎注入（保留 antigravity-context-viewer）',
      '  node cli.js recover   [--asar <path>] [--skip-host-config] [--json] Antigravity 客户端更新后重新应用注入并刷新备份',
    ].join('\n'));
    return;
  }

  if (cmd === 'status') {
    const report = await collectFullStatus(asarPath);
    if (json) console.log(JSON.stringify(report, null, 2));
    else printStatusHuman(report);
    return;
  }

  if (cmd === 'install' || cmd === 'recover') {
    const res = patchAsar(findDefaultAsarPath(asarPath), {
      refreshBackup: cmd === 'recover',
      skipHostConfig,
    });
    if (json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`[OK] ${cmd === 'recover' ? '恢复并重新注入' : '注入'}成功！`);
      console.log(`  目标文件: ${res.statusAfter.asarPath}`);
      console.log(`  注入锚点: ${res.anchor}`);
      console.log(`  独立备份: ${res.statusAfter.backupPath}`);
      if (res.hostConfigFile) {
        console.log(`  配置文件: ${res.hostConfigFile}`);
      } else {
        console.log('  配置文件: （已跳过，保留既有 host-config.json）');
      }
      if (res.statusAfter.contextViewerPresent) {
        console.log('  共存校验: antigravity-context-viewer 保持完好');
      }
      console.log('现在可以重新启动 Antigravity 桌面端，打开侧边栏「壁纸引擎」即可体验全界面动态壁纸与液态玻璃。');
    }
    return;
  }

  if (cmd === 'uninstall') {
    const res = unpatchAsar(findDefaultAsarPath(asarPath));
    if (json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (!res.changed) {
      console.log('[INFO] app.asar 中未检测到壁纸引擎注入，无需卸载。');
    } else {
      console.log('[OK] 已精准移除壁纸引擎宿主注入！');
      console.log(`  目标文件: ${res.statusAfter.asarPath}`);
      if (res.statusAfter.contextViewerPresent) {
        console.log('  共存校验: antigravity-context-viewer 完整保留未受影响');
      }
    }
    return;
  }

  console.error(`未知命令：${cmd}（支持 status / install / uninstall / recover）`);
  process.exitCode = 1;
}

main().catch((err) => {
  const msg = err && err.message ? err.message : String(err);
  if (process.argv.includes('--json')) {
    console.error(JSON.stringify({ ok: false, code: err?.code || 'ERROR', error: msg }, null, 2));
  } else {
    console.error(`[ERROR] ${msg}`);
  }
  process.exitCode = 1;
});
