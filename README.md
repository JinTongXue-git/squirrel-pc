# 松鼠 · PC 端（squirrel-pc）

> **松鼠** —— 单机自用、打开即用的本地密码管理器。取意松鼠囤粮护粮：把密码当粮食存起来，随取随用。
>
> 本仓库是「松鼠」的 **Windows 电脑端**（Electron + TypeScript + React）。数据以本机明文 JSON 保存，不加密、不上云。

## 另一个仓库（安卓端在这里）

「松鼠」拆成**两个独立项目、两个独立仓库**维护：

| 项目 | GitHub 仓库 | 技术栈 | 定位 |
|---|---|---|---|
| **电脑端（本仓库）** | <https://github.com/JinTongXue-git/squirrel-pc> | Electron + TypeScript + React | 完整功能：多保险库、分类/条目、版本链、本地 API |
| **手机端（安卓）** | <https://github.com/JinTongXue-git/squirrel-android> | Kotlin + Jetpack Compose | 精简：增删改查、自动/手动/下拉刷新、附近设备同步 |

两个仓库**互相知晓、互相配合**：手机端通过局域网 / USB 与电脑端连接同步（见 `docs/需求文档/05-局域网发现与同步.md`），数据格式（`docs/需求文档/01-数据模型.md`）两端一致。安卓仓库的 README 里也同样挂回了本仓库地址。

## 它有什么

- **多个保险库**：启动页左侧保险库列表，增删改查都在这里；右边缘「扫描附近设备」抽屉默认收起，鼠标靠近右边缘探出标签，点击展开。
- **分类 + 密码项**：分类完全自定义（增删改排序、回收站）；条目含 标题 / 账号 / 密码 / 官网 / 二级密码（可选）/ 备注。
- **版本链**：每次修改追加版本节点（双向链表），可回看旧密码、可恢复到任意历史版本（追加 `rollback` 节点）。
- **本地 HTTP API**（替代早期 MCP 设想）：软件启动后在本机监听 `127.0.0.1:38470`，供 **Python / PowerShell 7** 脚本直接读写。
  - 场景：把混乱的账号密码文本交给 Agent（WorkBuddy / Trae / DeepSeek 等），**Agent 只写一次性脚本**，脚本在本地读文件、切分、调 API 写入 —— **密码不经过 AI 的嘴**。
  - 详见 `docs/需求文档/06-本地API.md`；可直接改的导入模板在 `scripts/`（Python 与 PowerShell 7 各一份）。
- **不加密**：数据明文 JSON 存在 `%APPDATA%\SquirrelVault\`（默认；若从改名前旧版本升级、旧目录 `NimaVault` 存在且新目录不存在，会沿用旧目录）。这是明确的取舍：方便比安全模型重要，软件只给极少数人自用。

## 运行与打包（PC 端）

```bash
npm install
npm run dev          # 开发模式（electron-vite 热更新）
npm run build        # 构建到 out/
npm start            # 用构建产物启动（electron .）
npm test             # vitest 单元测试
npm run typecheck    # tsc 类型检查
npm run dist         # 打包到 release/：松鼠-安装版-*.exe（NSIS）+ 松鼠-绿色版-*.exe
```

测试或便携隔离数据目录：启动时加 `--user-data-dir=<目录>`。

## 目录结构

```
squirrel-pc/
├─ src/
│  ├─ main/           主进程：本地 HTTP API(api.ts)、数据层(store.ts)、业务与版本链(service.ts)、IPC、窗口
│  ├─ preload/        contextBridge 暴露 window.nima
│  ├─ renderer/       React 19 界面（启动页 VaultsPage / 管理页 VaultPage / 设置 / 背景系统）
│  └─ shared/         共享类型（types.ts）
├─ scripts/           本地 API 调用示例（Python / PowerShell 7 一次性导入模板）
├─ docs/              技术方案、开发约定、环境清单、需求文档 00~08
├─ 原型/pc/           PC 端页面原型（纯 HTML，双击即开）
│  ├─ 01-unlock.html  启动页：多保险库列表 + 右侧扫描抽屉
│  └─ 02-vault.html   管理页：分类 / 条目 / 详情 / 历史版本
├─ package.json / electron.vite.config.ts / tsconfig.json
└─ README.md
```

## 技术栈

| 层 | 选型 | 版本 |
|---|---|---|
| 桌面壳 | Electron | 45.8.2 |
| 语言 | TypeScript | 7.1.2 |
| UI | React + react-dom | 19.3.1 |
| 构建 | electron-vite + Vite + @vitejs/plugin-react | 6 / 8 / 6 |
| 打包 | electron-builder（NSIS + portable） | 26 |
| 存储 | 明文 JSON（原子写 + 自动备份保留 20 份） | — |
| 本地 API | node:http（内置） | — |
| 校验 / 测试 | zod / vitest | 4 / 5 |

## 当前进度（2026-12-24）

- [x] PC 端功能完整实现并打包（安装版 + 绿色版），类型检查、单元测试、API 端到端与 GUI 测试均通过
- [x] 本地 HTTP API 与 Python / PowerShell 示例脚本（已实测写入）
- [x] 安卓端页面原型定稿（原型在安卓仓库，手机端文档本仓库亦有存档 `docs/需求文档/04`）
- [ ] 局域网 / USB 同步（PC 侧发现、配对码握手、传输协议，与安卓仓库共同联调）
- [ ] 应用图标与代码签名

## 历史说明

本项目原名「尼玛管理器」（Nima Vault），2026-12-24 更名为「松鼠」。更早的 Tauri + Rust 版本（含加密）已废弃，不属本仓库。旧的整体仓库 `nima-vault` 已停用，本仓库与安卓仓库取代它。
