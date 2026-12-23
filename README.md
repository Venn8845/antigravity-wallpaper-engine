# Antigravity 壁纸引擎（全界面动态壁纸 + 液态玻璃 + Wallpaper Engine 联动）

面向 **Antigravity 2.0 桌面 App** 的壁纸引擎插件（**路线 B · Sidecar 控制面板 + 轻量宿主底层注入**）：

- **铺满整个 UI 背后的动态壁纸**：支持本机 Wallpaper Engine 的 **Scene（WebWallGL 实时渲染）**、**Web（WE API 严格沙箱）**、**Video（HTTP Range + 虚拟 faststart 秒播）**、**Picture 幻灯片** 以及本地上传的 `JPG / PNG / WebP / MP4`。
- **全界面 iOS 风格液态玻璃**：内置 WCAG ≥ 4.5:1 可读性护底（浅色 `0.45` / 深色 `0.59`），默认 `0px` 零模糊旁路降低 GPU 开销；配套**通透磨砂控制面板**、左上角 **40×40 满版旋转圆形封面**（暂停即停转）与可自由拖动悬浮按钮（支持隐藏，快捷键 `Ctrl+Shift+Alt+P` 唤出）。
- **Wallpaper Engine 深度联动**：自动识别 Steam / Wallpaper Engine 安装目录、工坊 `431960` 与官方素材 `assets/`，实时解析 WE 当前各显示器（`Monitor0` / `Monitor1`）壁纸，支持一键同步与自动跟随切换。
- **纯净 & 共存保证**：**无桌宠、无吉祥物**；使用完全独立的配对注入标记、`dist/agy-we-host.js` 与 `app.asar.agy-we.bak`，与 `antigravity-context-viewer` 100% 互不干扰。

---

## 快速开始

### 方式一：单文件图形安装器（推荐，零依赖）

前往 [GitHub Releases](https://github.com/Venn8845/antigravity-wallpaper-engine/releases) 下载 `Antigravity-Wallpaper-Engine-Installer-v0.2.0-win-x64.exe`（约 **0.91 MB**，内置生产载荷与预提取 `web-shim.js`，无需目标机预装 Node.js，自动复用系统 Node ≥22 或 Antigravity 内置 Node），双击即可使用：

- **立即安装**：自动部署插件到 `~/.gemini/config/plugins/antigravity-wallpaper-engine`、写入配置并无损注入 `app.asar`（自动留存 `app.asar.agy-we.bak` 独立备份，与 `antigravity-context-viewer` 共存；若 Antigravity 运行中会先弹窗经你确认后再关闭并可选自动重启）。
- **恢复并卸载**：精准移除 `app.asar` 注入并清理全局插件目录，保留 `antigravity-context-viewer` 与个人设置/壁纸数据。
- **打开目录**：快速打开用户配置与本地壁纸目录 `~/.antigravity-wallpaper-engine`。

### 方式二：从源码开发与重新构建安装器

前置要求：**Node.js >= 22.12.0**（Windows 10/11 自带 `.NET Framework 4.8` 编译环境，无需额外 SDK）。

```powershell
git clone https://github.com/Venn8845/antigravity-wallpaper-engine.git
cd antigravity-wallpaper-engine

# 安装依赖并热同步 Sidecar 控制面板（不改 app.asar）
npm ci --ignore-scripts
npm run install:plugin

# 重新构建单文件图形安装器 -> dist-release\Antigravity壁纸引擎安装器.exe
npm run build:installer

# 独立命令行运维与自动化测试
npm run host:status
npm start
npm test
```

---

## 配置、安全与维护说明

- **实时调参**：Scene 帧率、渲染倍率、适配方式与 Tab3 用户属性通过消息实时更新，保留当前渲染 `iframe`；选择壁纸只更新卡片选中状态，搜索输入约 180ms 防抖。设置诊断页可隐藏悬浮入口或重置位置，隐藏后仍可用 `Ctrl+Shift+Alt+P` 打开面板。
- **本地安全边界**：仅接受回环 Host；写接口与敏感读接口强制校验 `X-Sidecar-Token`；统一经真实路径 containment 检查并拒绝符号链接、Windows Junction 与 UNC 路径。
- **本地缩略图与精简配置**：图片和视频缩略图仅使用数据目录 `ffmpeg/ffmpeg.exe` 或 `PATH` 中已存在的本地 `ffmpeg`，插件不会联网下载；缺少时回退原图或占位卡。保留 `/video-preview`、Scene 内嵌媒体探测与虚拟 faststart。配置保持 `settingsVersion: 8`，首次精简写入前会将原始 `config.json` 备份为 `config.json.pre-slim.bak`（已有备份不覆盖，备份失败则中止写入）。
- **热同步与维护**：普通前端与服务端更新通过 `scripts/install.ps1` 热同步即可，无需重新修改 `app.asar`；只有首次注入或宿主升级覆盖后才需重新运行安装器/宿主管理命令。安装脚本仅对 `assets`、`engine`、`host`、`sidecars`、`skills` 五个明确子目录镜像并保留 `node_modules` / `runtime`，仅拷贝运行期所需的最小 `webwallgl` 子集并从源 `webwallgl.mjs` 预提取 `web-shim.js`。

---

## 致谢与开源许可

核心扫描、WebWallGL 适配与液态玻璃设计移植自开源项目 [dsh-wallpaper-engine](https://github.com/elysia395/dsh-wallpaper-engine)（v1.5.2，MIT License），渲染引擎依赖 [webwallgl](https://www.npmjs.com/package/webwallgl)（MIT License）。代码以 [MIT License](./LICENSE) 开源。
