# 松鼠 — Electron 重构技术方案（定型）

> 状态：技术选型已定，4 个开放项待拍板；**2026-12-22 修订：去掉全部加密方案，改为明文 JSON，单机自用**
> 日期：2026-12-20（初版） · 2026-12-22（去加密修订）
> 版本号来源：npm registry `dist-tags.latest` 实测

## 1. 背景

- 现有桌面端：Tauri 2 + Rust + React 18 + TypeScript 5 + Vite 5（约 1520 行前端 + 1620 行 Rust），已发 v0.1.0。
- 迁移原因：Tauri 构建链依赖 Rust / MSVC 个人环境；Linux 各发行版 WebKitGTK 差异大，跨平台一致性不如 Electron。
- 迁移原则：
  - UI 风格**仿苹果（macOS 玻璃）**，参考 `原型/pc/` 两个页面原型（旧黑金风与主题方案已删）
  - **不再做加密**（2026-12-22 调整）：这是给极少数人、往往只给作者自己用的工具，主密码、Argon2id、恢复密钥这些复杂度对使用体验是负担。数据以**明文 JSON** 存在本机，打开即用，方便快速优先
  - 前端 React 代码思路可参考旧版 `App.tsx`，但接口层重写
  - Rust 后端不再迁移，按新模型用 Node/TS 重写主进程
  - Android 端（Kotlin + Compose 原生工程）独立推进

## 2. 技术栈定稿

| 层 | 选型 | 版本 | 说明 |
|---|---|---|---|
| 桌面壳 | Electron | **45.8.2** | Chromium 156 / Node 24；EOL 2027-04-27；8 周一个大版本 |
| 语言 | TypeScript | **7.1.2** | 原生编译器版本 |
| UI | React + react-dom | **19.3.1** | `@types/react` 19.3.4、`@types/react-dom` 19.3.0 |
| 构建 | Vite | **8.4.4** | |
| 构建 | electron-vite | **6.0.0** | 支持 Vite 6/7/8；要求 Node ^20.19 或 >=22.12 |
| 构建 | @vitejs/plugin-react | **6.3.1** | |
| 打包 | electron-builder | **26.18.0** | Windows：nsis + portable；mac：dmg/zip；Linux：AppImage/deb |
| 存储 | 明文 JSON 文件 | — | `vault.json` / `versions.json`，原子写 + 自动备份；**无加密、无数据库** |
| 本地 API | node:http（内置） | — | 127.0.0.1:38470 HTTP API，供 Python / PowerShell 7 脚本读写；不再用 MCP SDK |
| 校验 | zod | **4.6.7** | IPC 与本地 API 入参校验 |
| 状态 | zustand | **5.1.0** | 轻量，替代 Redux |
| 规范 | @biomejs/biome | **2.6.11** | lint + format，替代 ESLint + Prettier |
| 单测 | Vitest | **5.1.2** | vault / 版本链 / 导入导出 |
| E2E | Playwright | **1.66.1** | Electron 端到端 |
| 更新 | electron-updater | 6.8.11 | 可选，后期再接 |
| 日志 | electron-log | 5.4.4 | 可选 |
| 图标 | lucide-react | 1.94.0 | 可选 |
| 运行时 | Node 24 LTS | 本机 `D:\develop\NodeJS` 为 24.18.0 | 与 Electron 45 内置 Node 24 对齐 |
| 包管理 | pnpm | 本机 10.33.2（最新 12.30.1） | 沿用 pnpm |

## 3. 关键取舍（已定）

1. **TS 7 + Biome，不用 ESLint**
   `typescript-eslint@8.76.0` 的 peer 为 `typescript >=4.8.4 <6.1.0`，与 TS 7 不兼容。Biome 不依赖 TS 编译器 API。若坚持 ESLint 需退回 TS 6.x，不推荐。
2. **零原生模块**：`@node-rs/argon2` 已去掉，项目里**不需要任何需要编译的原生依赖**（安装即用，不用 electron-rebuild）。不引 `better-sqlite3`，数据用明文 JSON 单文件 + 原子写 + 自动备份。
3. **不引 Tailwind / 路由 / Redux**：用 `原型/pc/` 的 macOS 玻璃风格（CSS 变量 + 原生 CSS）；单窗口、无路由；zustand 够用。
4. **IPC 通道化**：preload 用 `contextBridge` 只暴露白名单方法，主进程 `ipcMain.handle` 一一对应，入参过 zod。

## 4. 目标架构

```
src/
├─ shared/types.ts       前后端共用类型（Vault / Category / Entry / EntryVersion / Settings / NimaApi）
├─ main/                 主进程（Node / TS）
│  ├─ index.ts           入口：初始化数据目录、启动本地 API、注册 IPC、创建窗口
│  ├─ window.ts          BrowserWindow（16:9 锁定、无边框、自算 16:9 最大化）
│  ├─ store.ts           明文 JSON 读写、原子写、自动备份（保留 20 份）、审计日志
│  ├─ service.ts         业务逻辑：保险库 / 分类 / 条目 / 版本链 / 批量写入 / 导出
│  ├─ api.ts             本地 HTTP API（127.0.0.1:38470，端口占用自动顺延）
│  └─ ipc.ts             ipcMain.handle / ipcMain.on 注册
├─ preload/
│  ├─ index.ts           contextBridge 暴露 window.nima.*
│  └─ index.d.ts
└─ renderer/             React 19 + TS（Vite）
   ├─ index.html
   └─ src/
      ├─ App.tsx         页面切换（保险库列表 / 保险库内页）、进入密码门禁、全局刷新
      ├─ pages/          VaultsPage.tsx（启动页 + 扫描抽屉）、VaultPage.tsx（三栏 + 详情 + 版本链）
      ├─ components/     Background（渐变 / 流光 / 星云 / 视频）、Modal、SettingsModal、WindowControls
      ├─ icons.tsx / utils.ts / styles.css
```

模块映射：旧版 `vault.rs + commands.rs` → `store.ts + service.ts + ipc.ts`；旧版 `mcp.rs` → **本地 HTTP API `api.ts`**（脚本调用，不再是 MCP）；`crypto.rs` 整块删除。

## 5. 运行安全与数据可靠性（简化版）

不做加密，但下面这些仍要写死：

- `contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`、`webSecurity: true`
- 严格 CSP；禁止 `will-navigate`，`setWindowOpenHandler` 一律拒绝；不加载远程内容
- `ipcMain.handle` 内校验 `event.senderFrame`；入参过 zod
- **数据明文存储**：`%APPDATA%\SquirrelVault\vault.json` 等文件直接是 JSON，任何人拿到文件就能看。这是明确的取舍（单机自用），不再提供主密码/恢复密钥/加密导出
- 数据可靠性靠：原子写（临时文件 + rename）、每次写入前自动备份（保留最近 20 份）、导入前校验 schema、损坏时可从 `backups/` 恢复
- 可选的「进入密码」只是界面上的简单门禁（明文比对），不加密数据、不防文件被拷走（见需求 02）
- 无边框窗口继续用自绘控制按钮（Electron `frame: false` + 自绘，Windows 风格右上角 — □ ×）

## 6. 待确认项

- [ ] TS 7.1.2 + Biome（推荐） vs TS 6.x + ESLint
- [ ] 数据目录继续用 `%APPDATA%\SquirrelVault`（建议保留），旧 v0.1.0 加密库**不迁移**（读不了，直接全新开始）
- [ ] pnpm 升 12、Node 升 24 LTS（本机默认 PATH 为 WorkBuddy 自带 22.23.4，`D:\develop\NodeJS` 为 24.18.0）
- [ ] 打包目标：Windows 优先（NSIS + portable）；mac / Linux 是否本地出包；mac 签名公证需 Apple 开发者账号

## 7. 已知技术点（实现时注意）

- **本地 API 而不是 MCP**（2026-12-22 调整）：软件启动后在本机监听 `127.0.0.1:38470`（占用时顺延），提供 REST 风格的 HTTP JSON API；Agent 写 Python / PowerShell 7 一次性脚本直接调用，账号密码不经过 AI 的对话。接口见 `需求文档/06-本地API.md`。
- **视频背景**：dev 下渲染进程是 http 页面不能直接读 `file://`，主进程注册自定义协议 `nima-video://`（`protocol.handle` + `net.fetch(pathToFileURL)`）把本地视频喂给 `<video>`。
- **无边框拖拽**：Electron 用 `-webkit-app-region: drag`，需在按钮区设 `no-drag`。
- **升级节奏**：Electron 45 维护到 2027-04-27，后续按 8 周节奏跟大版本。

## 8. 窗口规格：锁定 16:9（硬性要求）

登录页背景支持 16:9 循环视频；**窗口一旦不是 16:9，视频展示效果就会崩**。所以窗口比例必须锁死。

### 8.1 主进程

```ts
const win = new BrowserWindow({
  width: 1280, height: 720,          // 默认 16:9
  minWidth: 960, minHeight: 540,     // 最小 16:9
  frame: false,                      // 无边框，窗口按钮自绘（Windows 风格：— □ ×）
  fullscreenable: false,             // 禁止自由全屏（会破坏比例）
  maximizable: false,                // 不用系统最大化，改为自算 16:9 最大化
  backgroundColor: '#0a0d24',
});
win.setAspectRatio(16 / 9);          // 拖动缩放时保持比例（Windows 可用；extraSize 仅 macOS）
Menu.setApplicationMenu(null);       // 去掉菜单栏/F11 全屏入口
```

- **最大化 = 工作区内最大的 16:9 矩形**（居中）：用 `screen.getDisplayMatching(win.getBounds()).workArea` 算 `w = min(work.w, work.h * 16 / 9)`、`h = round(w * 9 / 16)`，`win.setBounds(...)`，再点一次还原。
- 注意：`setAspectRatio` **不约束代码里的 `setSize/setBounds`**，所以所有程序化改尺寸都要自己按 16:9 算。
- 注意：`will-resize`（macOS / Windows）只在用户手动拖边时触发，可作兜底校验；程序改尺寸不触发。
- Windows 贴靠（Win+方向键 / 拖到屏幕边缘）会绕过比例 → 由 8.2 渲染层兜底，不允许内容变形。

### 8.2 渲染层兜底（双保险）

- 根容器 `.stage` 固定 `aspect-ratio: 16 / 9`，宽 `min(100vw, 100vh * 16 / 9)`，在窗口里居中；窗口比例万一被破坏（贴靠、DPI 变化），多余区域显示深色留白（黑边），**内容区永远 16:9**。
- 登录页背景视频：`object-fit: cover`、`muted loop playsinline`，铺满 16:9 内容区；推荐素材 1920×1080 或 2560×1440，非 16:9 的视频自动裁切不变形。
- 截图/录屏/窗口阴影都不算进比例，只算内容区。

### 8.3 验收

- [ ] 拖动窗口任意边角缩放，宽高比始终 16:9（误差 ≤ 1px）。
- [ ] 点最大化 → 窗口变成屏幕工作区内最大的 16:9 居中矩形；再点还原。
- [ ] 无法通过任何快捷键进入非 16:9 的全屏。
- [ ] 人为用系统贴靠破坏比例时，内容区保持 16:9 居中，视频不拉伸、不变形。
