# 松鼠 · PC 端（squirrel-pc）

> **松鼠** —— 单机自用、打开即用的本地密码管理器。取意松鼠囤粮护粮：把密码当粮食存起来，随取随用。
>
> 本仓库是「松鼠」的 **Windows 电脑端**（Electron 45 + TypeScript + React 19）。数据以本机明文 JSON 保存，不加密、不上云；支持多保险库、分类/条目 CRUD、版本链、回收站、本地 HTTP API、头像裁剪/Logo、局域网与 USB 同步，以及仅开发时启用的内嵌 AI 调试接口。

## 另一个仓库（安卓端）

「松鼠」拆成**两个独立项目、两个独立仓库**维护，数据模型与同步协议两端一致：

| 项目 | GitHub 仓库 | 技术栈 | 定位 |
|---|---|---|---|
| **电脑端（本仓库）** | <https://github.com/JinTongXue-git/squirrel-pc> | Electron + TypeScript + React | 完整功能：多保险库、分类/条目、版本链、回收站、本地 API、同步、内嵌调试接口 |
| **手机端（安卓）** | <https://github.com/JinTongXue-git/squirrel-android> | Kotlin + Jetpack Compose | 多保险库、分类/条目、字段复制/跳转、头像、局域网/USB 同步 |

两个仓库互相配合：手机端与电脑端通过同一 WiFi 或 USB 数据线连接同步（见 [`docs/需求文档/05-局域网发现与同步.md`](docs/需求文档/05-局域网发现与同步.md)），数据格式（[`docs/需求文档/01-数据模型.md`](docs/需求文档/01-数据模型.md)）两端一致。

## 功能

- **多个保险库**：启动页（首页）左侧保险库列表，支持新建 / 重命名 / 删除；卡片显示「N 个密码项 · X 前更新」，删除确认写明会删掉多少条。
- **分类 + 密码项**：
  - 分类完全自定义，支持新增、编辑、删除（非空分类删除时选择迁移目标分类，不误删条目）、上移/下移排序，键盘可聚焦操作。
  - 密码项字段：标题 / 账号 / 密码 / 官网 / 二级密码（可选）/ 备注；新建、编辑、删除。
- **字段操作**：
  - 密码、二级密码默认圆点掩码，带「眼睛」显隐、20 位强密码生成器与一键复制；表单、详情、历史版本预览一致。
  - 详情页每个字段都有复制按钮；官网同时提供「复制」与「跳转」（仅允许 http/https，自动补全 `https://`，非 http(s) 拦截，不调用系统外壳打开）。
  - 剪贴板写入后 30 秒自动清除（仅当剪贴板仍是刚才复制的内容时才清除，不误伤用户中途复制的新内容）。
- **版本链**：每次有效修改追加一个版本节点（双向链表 `prevId/nextId`），历史版本预览显示中文改动字段（如「官网、备注」）与改动行高亮，可恢复到任意历史版本（追加 `rollback` 节点）；无改动保存不产节点。
- **回收站**：删除条目进入回收站（软删除 `deletedAt`），支持恢复回原分类、彻底删除（二次确认，历史版本一并清除）、清空回收站（二次确认）。
- **搜索与快捷键**：`Ctrl+K` 聚焦搜索框；有关键词时跨分类搜索（匹配标题/账号/官网），无关键词时显示当前分类条目；支持按标题/更新时间切换排序；`Ctrl+N` 新建、`Esc` 逐层关闭弹层/详情/抽屉。
- **主题与背景**：默认浅色「晨雾」低饱和玻璃配色（不抢文字），另有 `flow`、`nebula` 与本地视频背景（`video`，自定义协议 `nima-video://` 带白名单与扩展名限制）；启动时自动弹出附近设备抽屉，也可手动收起/展开，右边缘 26px 悬停探出。
- **头像**：每个保险库/条目支持内置 Logo（含软件自身松鼠 Logo）或自定义上传，上传走「裁剪 → 极限压缩（≤12KB JPEG）→ 仅保留压缩版」流程。
- **设置**：进入密码门禁（可选，只做本地界面门禁，不加密数据）、开机自启开关（`app.setLoginItemSettings`）、背景切换与持久化。
- **本地 HTTP API**：启动后监听 `127.0.0.1:38470`，供 Python / PowerShell 7 脚本读写（保险库/分类/条目 CRUD、批量导入、导出、历史版本、审计与备份）。仅接受回环本机请求，拒绝跨站 `Origin` / `Sec-Fetch-Site: cross-site` / 非回环 `Host`，请求体超 6MB 返回 413；本机脚本无需 token。示例见 `scripts/`，接口文档见 [`docs/需求文档/06-本地API.md`](docs/需求文档/06-本地API.md)。
- **局域网 / USB 同步**：
  - WiFi UDP 广播发现（端口 `38471`，每 2 秒广播，10 秒无心跳移除）；TCP 传输（端口 `38472`，换行分隔 JSON），6 位配对码确认（30 秒超时，拒绝/忙时拒绝），单帧上限 32MiB，未配对会话拒绝写入/拉取。
  - 同一台手机同时通过 USB 与 WiFi 被发现时合并为一张 USB 横条（标注「数据线直连 · WiFi 已合并」）；USB 走 `adb forward`（或 USB 网络共享）。
  - 连接后提供两个直观按钮：「从电脑同步到手机」（`send`）与「从手机同步到电脑」（`receive`），任意一方均可发起；合并按 id / 名称 + `updatedAt` 合并，旧值保留为历史节点，软删除 `deletedAt` 参与比较。
- **内嵌 AI 调试接口**（独立模块、默认关闭、开闭原则隔离）：`src/main/debug-bridge.ts` 仅在 `SQUIRREL_DEBUG_API=1` 时懒加载，监听 `127.0.0.1:38474`，带 token/Origin 防护、语义动作清单、`own_surface` 截图、SSE/异步任务/录制回放、审计脱敏、弹窗守卫与 ≥10ms 节流缓冲（防狂闪、防叠弹窗卡死）。完整协议见 [`docs/调试接口.md`](docs/调试接口.md)。
- **数据安全**：
  - 工具隔离：`nima-video://` 仅保留 `stream` 权限 + 白名单/扩展名校验；`window.open` / 外部跳转 http(s) 白名单；IPC 校验 `event.senderFrame` 与严格参数校验；渲染 CSP 无 `unsafe-eval`；默认拒绝权限请求。
  - 明文 JSON 原子写 + 自动备份保留 20 份；主文件截断/损坏时隔离坏文件并从备份自动恢复（不静默用空数据覆盖），界面给出提示。
  - 本地业务 API 审计日志 `audit/api.jsonl` 不记录密码、账号明文。

## 运行与打包

需要 **Node 24**（与 Electron 45 内置 Node 对齐）。在 `squirrel-pc` 目录执行：

```bash
npm install                                  # 如遇镜像卡住：加 --registry=https://registry.npmjs.org/
npm run dev          # 开发模式（electron-vite 热更新）
npm run build        # 构建到 out/
npm start            # 用构建产物启动（electron .）
npm run typecheck    # tsc 类型检查
npm test             # vitest 单元测试（45 项）
npm run dist         # 打包到 release/：松鼠-安装版-*.exe（NSIS）+ 松鼠-绿色版-*.exe
```

- 测试或便携隔离数据目录：启动时加 `--user-data-dir=<目录>`；不指定时默认 `%APPDATA%\SquirrelVault`（若改名前旧目录 `%APPDATA%\NimaVault` 存在且新目录不存在则沿用旧目录）。
- 若宿主环境把 `ELECTRON_RUN_AS_NODE` 设为 `1`，启动 Electron 前先删除该环境变量（否则不会以 GUI 方式启动）。
- 打包输出目录 `release/` 与构建目录 `out/` 已在 `.gitignore` 中忽略，不随仓库提交；需要安装包/绿色版时本地执行 `npm run dist` 重新生成。
- 环境与踩坑细节见 [`docs/本机环境清单.md`](docs/本机环境清单.md)。

## 目录结构

```
squirrel-pc/
├─ src/
│  ├─ main/            主进程：index.ts(入口/协议/CSP/权限)、api.ts(本地 HTTP API)、service.ts(业务与版本链/回收站)、
│  │                   store.ts(JSON 存储/备份/损坏恢复)、merge.ts(同步合并)、sync.ts(UDP/TCP 发现与同步)、
│  │                   avatar.ts(裁剪压缩/Logo)、clipboard.ts(30秒剪贴板)、ipc.ts、window.ts、debug-bridge.ts(调试接口)
│  ├─ preload/         contextBridge 暴露 window.nima
│  ├─ renderer/        React 19 界面（VaultsPage 首页 / VaultPage 库内页 / SettingsModal / Modal / Avatar / Background）
│  └─ shared/          跨进程共享类型与校验（types.ts、validation.ts、password.ts、errors.ts、cropRect.ts）
├─ scripts/            本地 API 批量导入示例（Python / PowerShell 7 各一份）
├─ docs/
│  ├─ 需求文档/         00 总览、01 数据模型、02 解锁与启动、03 PC 界面与交互、04 手机端界面、
│  │                   05 局域网/USB 同步、06 本地 API、07 版本链、08 待定问题
│  ├─ 验收/             PC 端验收与安全修复报告、验收清单与探索 Charter、黑盒回归脚本、证据、扫描规则
│  ├─ 调试接口.md       电脑端内嵌 AI 调试接口协议、弹窗纪律、≥10ms 节流与 PowerShell 示例
│  ├─ 开发约定.md       命名/风格/原型约定
│  ├─ 技术方案-Electron重构.md
│  └─ 本机环境清单.md   构建环境、版本与踩坑记录
├─ 原型/pc/             PC 端页面原型（01-unlock.html、02-vault.html，浏览器双击可看）
├─ resources/           应用图标
├─ out/                 构建产物（gitignore）；release/ 为打包产物（gitignore）
├─ package.json / electron.vite.config.ts / tsconfig.json
└─ README.md
```

## 测试与验收

- **单元测试**：`npm test` → `vitest run`，6 个测试文件共 45 项（`service` 10、`merge` 7、`hardening` 18、`avatar` 4、`cropRect` 4、`password` 2），全部通过。
- **静态检查**：`npm run typecheck` 0 错误；Electron 官方内置安全警告 0 条；OpenGrep 1 条已缓解提示；ElectronNegativity 3 条低风险/已白名单提示；`npm audit --omit=dev` 生产依赖 0 漏洞。
- **黑盒回归**：真实 Electron 产物上四套黑盒脚本串行 **35/35 PASS**（功能 11、同步 5、内嵌 AI 接口 11、安全 8），且安全套件额外连跑 5 轮全过。
- **详细报告**：见 [`docs/验收/PC端验收与安全修复报告.md`](docs/验收/PC端验收与安全修复报告.md)（含初测漏洞 PoC、修复、复测证据、未测范围与残余风险）。
- **重跑回归**：脚本与说明见 [`docs/调试接口.md`](docs/调试接口.md) 第九节与 [`docs/验收/`](docs/验收/)（需先安装 PC 依赖，并在 `docs/验收/tools` 内执行 `npm install` 恢复 `playwright-core`）。

## 当前进度（2026-12-26）

- [x] 多保险库、分类/条目、版本链、回收站、搜索排序、快捷键盘、密码掩码/眼睛/生成器/复制、30 秒清剪贴板、官网复制+跳转
- [x] 晨雾浅色玻璃配色（aurora）与 `flow`/`nebula`/视频背景；附近设备自动弹抽屉、手动收起、边缘 peek
- [x] 头像内置 Logo + 自定义裁剪极限压缩（≤12KB JPEG）；进入密码门禁；开机自启开关
- [x] 本地 HTTP API（127.0.0.1:38470）与 Python / PowerShell 7 示例；20 份自动备份、损坏自动恢复、审计日志
- [x] WiFi 局域网发现 + USB 数据线（adb forward / USB 网络共享）+ 6 位配对码 + 双向同步（协议级回环测试与 fake adb 验证通过）
- [x] 安全加固与黑盒验收：跨站 CSRF/CORS、路径穿越、未配对写入、帧洪泛、脏字段清洗、自定义协议白名单、IPC 校验、弹窗栈与同步拆包修复
- [x] 内嵌 AI 调试接口（默认关闭、token、动作清单、截图、节流 ≥10ms 与弹窗守卫、自验 11/11 通过）
- [x] 应用图标已配置到打包配置（`resources/icon.png`）
- [ ] 与真实手机（非回环）做一次合并后的 WiFi / USB 真机双向冒烟联调
- [ ] 代码签名（当前为未签名开发构建）

## 历史说明

本项目原名「尼玛管理器」（Nima Vault），2026-12-24 更名为「松鼠」。更早的 Tauri + Rust 版本（含加密）已废弃，不属本仓库。旧的整体仓库 `nima-vault` 已停用，本仓库与安卓仓库取代它。开发者与自动化助手的完整验收、漏洞修复记录归档在 `docs/验收/`。