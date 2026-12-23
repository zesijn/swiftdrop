# SwiftDrop 闪传

像 LocalSend 一样快、极简、稳定，同时支持**跨公网（不限局域网）**的手机、电脑、Pad 端到端加密互传工具。

## 核心特性

- **LocalSend 级极简体验**：
  - **附近设备自动发现**：同局域网 / 同 Wi-Fi 设备打开页面即自动出现，无需输码、无需扫码，点一下头像立即加密互传。
  - **快速接收（Quick Save）**：支持一键开启免确认自动接收，也可随时关闭以在接收前手动确认。
  - **跨网个人设备圈**：免注册账号，扫码绑定一次后，手机/电脑/Pad 跨公网在线即自动浮现在首页。
  - **跨网临时速传**：6 位取件码 + 二维码 + 含 `#k=` 端到端密钥的一键直连链接，免登即传。
- **高速并发与高稳定性**：
  - **局域网直连优先 + 公网 P2P 打洞 + 加密中继兜底**：自动择优，保障 100% 连通。
  - **4 通道并发加速 + 流水线并行加密**：4 条 WebRTC DataChannel 并发分片（128KB 自适应分块 + 16MB 聚合背压管道），榨干局域网与公网带宽。
  - **断网自愈与断点续传**：连接抖动自动尝试 ICE Restart，失败时热切换至 E2EE 加密中继并从精确断点自动续传。
  - **GB 级大文件 & 文件夹**：发送端流式切片，接收端优先 File System Access API / OPFS 磁盘流式落盘，流式 SHA-256 校验。
- **零知识端到端加密（E2EE）**：
  - ECDH P-256 + HKDF-SHA256 + AES-256-GCM 双向独立密钥 + 4 位 Emoji/数字 SAS 校验码。

## 本地快速启动

```bash
pnpm install
pnpm dev
```

打开浏览器访问 `http://localhost:5173`（开两个标签页即可立即看到「附近设备自动发现」并体验一键直连）。

## 四端原生客户端（macOS / Windows / Android / iPhone）

项目已内置基于 **Tauri v2** 的四端统一原生工程 [apps/native](apps/native/src-tauri/tauri.conf.json)，直接复用 `@swiftdrop/core` 与 `apps/web`，并额外提供：
- **Rust 原生流式落盘**：接收文件与整个文件夹直接流式写入系统 `Downloads/SwiftDrop` 目录，无浏览器下载弹窗与内存限制，支持跨重启 `.part` 断点续传；
- **桌面端系统托盘常驻**（macOS / Windows）：菜单栏一键唤起、一键打开接收文件夹；
- **内置云端信令 + 可视化服务器切换**：开箱直连云端信令，也支持在右上角设置中随时切换自定义域名或局域网自建节点。

### 本地构建命令

```bash
# 1. macOS 原生应用（.app + .dmg）
pnpm build:macos

# 2. Windows 原生安装包（在 Windows 机器或 GitHub Actions 运行，产出 .exe / .msi）
pnpm build:windows

# 3. Android APK（需安装 JDK 17 + Android SDK/NDK，首次需执行 android:init）
pnpm --filter @swiftdrop/native run android:init
pnpm build:android

# 4. iPhone / iPad App（需在 macOS 安装完整版 Xcode，首次需执行 ios:init）
pnpm --filter @swiftdrop/native run ios:init
pnpm build:ios
```

### GitHub Actions 一键云端构建四端安装包

项目已配齐 [.github/workflows/release.yml](.github/workflows/release.yml)：将代码推送到 GitHub 后，在 Actions 页面点击 **Run workflow**（或推送 `v*` 标签），云端会自动并行编译并产出：
- `swiftdrop-macos-arm64` / `swiftdrop-macos-x64`（`.dmg`）
- `swiftdrop-windows-x64`（`.exe` / `.msi`）
- `swiftdrop-android-apk`（通用 `.apk`）
- `swiftdrop-ios`（iPhone / iPad 安装包）

## 一键部署到 Cloudflare Workers + Durable Objects（推荐 · 免费全球 HTTPS）

内置 [apps/cf-worker](apps/cf-worker/wrangler.jsonc)，单个 Worker 同时托管前端静态页面（Workers Static Assets）与可休眠 Durable Objects 信令/中继（SQLite-backed，支持 Cloudflare 免费套餐）：

```bash
# 1. 本地仿真运行（基于 workerd）
pnpm dev:cf

# 2. 首次登录 Cloudflare 账号（浏览器点一下确认）
pnpm --filter @swiftdrop/cf-worker exec wrangler login

# 3. 构建并一键部署到全球 HTTPS 域名
pnpm deploy:cf
```

可选：如需接入自建 TURN 或 Cloudflare Calls TURN，可通过 `npx wrangler secret put SWIFTDROP_ICE_SERVERS --name swiftdrop` 注入 ICE 服务器 JSON 配置。

## Docker 一键部署（VPS / 自托管）

```bash
docker compose up -d --build
```

服务默认监听 `8787` 端口（同时托管前端页面与 `/ws` 信令）。配合 Caddy / Nginx / Cloudflare Tunnel 挂载 HTTPS 后，即可在手机、iPad、电脑跨公网无缝使用；也可通过环境变量 `SWIFTDROP_ICE_SERVERS` 注入自建 Coturn 或 Cloudflare Calls TURN 服务。

## 构建与测试

```bash
pnpm build
pnpm typecheck
pnpm test
```
