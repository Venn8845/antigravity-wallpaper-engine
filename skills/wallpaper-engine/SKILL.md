---
name: wallpaper-engine
description: 打开并管理 Antigravity 壁纸引擎 Sidecar 面板与主界面全屏动态壁纸 / 全界面液态玻璃（识别并联动本机 Wallpaper Engine 的 Scene/Web/Video/图片壁纸、一键同步或自动跟随 WE 当前显示器壁纸、调节液态玻璃与画面参数、检查或恢复 app.asar 宿主注入）。当用户要求打开壁纸引擎面板、切换或同步 Wallpaper Engine 壁纸、调整液态玻璃、检查宿主注入状态时使用此 Skill。
---

# Antigravity 壁纸引擎（全界面动态壁纸 + 液态玻璃 + WE 联动）

本插件由两部分组成：官方 **Sidecar 侧边栏控制面板**（无须重启、随时调节）与可选的 **Route B 主窗口底层注入**（将动态壁纸铺满整个 Antigravity UI 背后并启用全界面 iOS 风格液态玻璃；不含桌宠、不含吉祥物，且与 `antigravity-context-viewer` 完全共存）。

## 打开右侧栏面板

当用户希望打开壁纸引擎界面、浏览或切换壁纸、联动 Wallpaper Engine、上传本地图片/视频或调节液态玻璃参数时，直接给出右侧辅助栏一键入口胶囊：

[壁纸引擎](sidecar://antigravity-wallpaper-engine/wallpaper/)

## 核心能力

- **全界面底层动态壁纸 + 液态玻璃（Route B）**：将 Scene（WebWallGL）、Web（WE API 严格沙箱）、Video（HTTP Range + 虚拟 faststart）、Picture 幻灯片与本地上传素材铺满整个 Antigravity 主界面背后，并通过带 WCAG 可读性护底的液态玻璃样式覆盖侧边栏、对话区、输入栏与卡片浮层。
- **Wallpaper Engine 深度联动**：自动识别 Steam / Wallpaper Engine 安装目录、工坊 `431960` 与官方素材 `assets/`，支持读取 WE 当前各显示器（`Monitor0` / `Monitor1`）正在使用的壁纸，在面板一键同步或开启「自动跟随 WE 切换」。
- **纯净边界**：不包含桌宠与吉祥物功能。

## 宿主注入管理命令（在插件仓库执行）

- `npm run host:status`：只读检查 `app.asar` 注入状态、锚点与 `antigravity-context-viewer` 共存状态。
- `npm run host:install`：向 `app.asar` 注入底层壁纸与液态玻璃桥接（**执行前需完全退出 Antigravity 桌面端，包括右下角托盘**）。
- `npm run host:uninstall`：仅精准移除壁纸引擎的独立注入块与模块，完整保留 `antigravity-context-viewer`。
- `npm run host:recover`：Antigravity 客户端官方升级覆盖 `app.asar` 后一键重新注入并刷新独立备份。

## v0.2 设置与维护

Scene 帧率、渲染倍率、适配方式与 Tab3 用户属性通过消息实时更新，保留当前渲染 iframe；选择壁纸只更新卡片选中状态，搜索输入约 180ms 防抖。设置诊断页可隐藏悬浮入口或重置位置，隐藏后仍可用 Ctrl+Shift+Alt+P 打开面板。

图片和视频缩略图仅使用数据目录 ffmpeg/ffmpeg.exe 或 PATH 中已存在的本地 ffmpeg，插件不会联网下载 ffmpeg；缺少时回退原图或占位卡。保留 /video-preview、Scene 内嵌媒体探测与虚拟 faststart；已移除 /scene-frame、/transcoded、/transcode-progress、/media-info 和自定义截图存储。

配置保持 settingsVersion: 8，仅持久化当前有效设置与每张壁纸的 userProps。首次写入裁剪历史无效键前，将原始 config.json 备份为 config.json.pre-slim.bak；已有备份不覆盖，备份失败则停止写入，不删除历史用户目录与素材。

普通前端与服务端更新通过 scripts/install.ps1 热同步即可，不重新修改 app.asar；只有首次注入或宿主升级恢复时才使用相应宿主管理流程。安装脚本只对 assets、engine、host、sidecars、skills 五个明确子目录镜像，保留 node_modules/runtime；网络依赖兜底使用锁文件精确版本、TLS 1.2 与归档摘要校验。
