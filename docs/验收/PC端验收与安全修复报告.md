# 「松鼠密码」PC 端验收、安全漏洞挖掘与修复回归报告

> **测试性质声明（按 `independent-testing` skill 要求）**：本报告全部执行与修复均在同一编码会话内完成，属于**编码会话内自检（非完全独立第三方测试员验收）**。执行过程中严格遵循「先黑盒行为后白盒源码审查、失败证据保留不覆盖、修复后先复测原失败再跑全量回归、区分软件缺陷与测试夹具问题」的方法约束，但不能等同于独立测试团队出具的第三方独立报告。
>
> **交付摘要**
> - **被测仓库**：`D:\programdata\尼玛管理器开发空间\squirrel-pc`（分支 `main`）
> - **基线演进**：初测基线 `3f45d4b` → 合并另一 AI 手机端工作后的新基线 `31b387f`（完整哈希 `31b387fc79295937674687b13026b27912ce8630`）→ 本轮修复最终提交 **`d7b9e77`**（完整哈希 `d7b9e77e3f6c5f1e967fe00da35ccc560862c493`）
> - **提交状态**：**已本地 commit（26 个文件，+6019 / −665），未 push**（按纪律未经用户确认不擅自推送远程）。安卓仓 `squirrel-android` **零改动**。
> - **内嵌 AI 调试接口说明文档**：`D:\programdata\尼玛管理器开发空间\调试接口.md`（已同步更新，文中 PowerShell 示例已在真实普通启动的 Electron 进程上逐步实跑通过）。
> - **证据根目录**：`D:\programdata\尼玛管理器开发空间\squirrel-pc\docs\验收\evidence\`（共约 6.2 MB；初测结果、历次中间失败 `results.prev-*.json`、`FAIL-*.png` 与 RSS 抖动备份全部原样保留，未覆盖）。

---

## 1. 结论摘要

### 1.1 `quality_status` 与证据限定

- **PC 软件内功能、安全、内嵌 AI 调试接口工程维度的 `quality_status`：`PASS`（在已执行黑盒与静态扫描覆盖范围内通过）**
  - 最终提交 `d7b9e77` 对应的同一构建产物上，四套真实 Electron 黑盒回归串行执行 **35 / 35 PASS，退出码全 0，`pageErrors` 全空**：
    - 功能验收 `qa-postfix-func.mjs`：**11 / 11 PASS**（36.0 s）
    - 同步协议与 UI `qa-postfix-sync.mjs`：**5 / 5 PASS**（11.95 s）
    - 内嵌 AI 调试接口 `qa-postfix-agent.mjs`：**11 / 11 PASS**（26.19 s）
    - 安全回归 `qa-postfix-sec.mjs`：**8 / 8 PASS**（12.76 s）；且在最终修复后**额外连续单独跑过 5 轮安全套件，5 × 8 = 40 项全部 PASS、5 次退出码全 0**，未再出现偶发抖动。
  - 静态与类型门禁：`tsc --noEmit` **0 错误**（exit 0）、`vitest run` **45 / 45 PASS**（6 个测试文件，exit 0）、Electron 官方内置安全警告 **0 条**（初测为 1 条 CSP 警告，exit 0）。
  - 内嵌调试接口自验：用户提出的两类真实使用问题（① 点出弹窗不关导致后续操作不了；② API 连点没有缓冲狂闪、部分控件没加载完）均已修复，并分别有专项黑盒 `AG-06` 与 `AG-10` 验证通过。
- **限定说明（不让通过率掩盖边界）**：
  - 本机与**真实手机之间的 WiFi 局域网同步 / USB ADB 直连真机全链路复测**，在 PC 侧标记为 **`NOT_RUN`**。PC 侧已用「编译后的原生 fake `adb.exe` + 回环 mock 手机 TCP 服务」完成了协议级收发、配对码交换、双向同步动作与界面横条合并的真实 Electron 验证，并与安卓侧源码协议字段做了兼容性核对。用户已告知手机端由另一 AI 全部测完并修正，建议合并两端提交后做一次真机 WiFi + USB 冒烟联调。
  - 本报告**不对任何大模型的生成质量或 AI 效果做评测结论**（按 `test-reporting` 规则，AI 效果结论为 `UNKNOWN` / 不适用，详见 7.7 节字段表）。

### 1.2 核心指标一览

| 维度 | 初测（基线 `3f45d4b`） | 最终复测（提交 `d7b9e77` 同一构建） | 证据来源 |
| --- | --- | --- | --- |
| 功能黑盒（自建强断言套件） | 初测 `qa1` 9 项 FAIL、`qa2` 12 项 FAIL（含回收站、版本明文、30s 清剪贴板假提示、跨分类搜索等） | **11 / 11 PASS**，页面错误 0 | `evidence\postfix-functional\results.json` |
| 同步黑盒（协议 + UI） | `G-13` USB/WiFi 同机双卡 FAIL；`SEC-04` 未配对直接写库成功 | **5 / 5 PASS**（合并单横条、两按钮语义、源/目标库正确、未配对拦截） | `evidence\postfix-sync\results.json` |
| 内嵌 AI 接口 `/agent/*` | 初测仅 8 个无鉴权旧端点（含无鉴权 `/eval` 任意 JS） | **11 / 11 PASS**（含新增 `AG-04B` 防切明文泄密、`AG-10` 防狂闪） | `evidence\postfix-agent-bridge\results.json` |
| 安全黑盒 PoC | 12 项 PoC 中 11 项 `exploitWorked=true`（仅 `SEC-07` 渲染层 fetch 被挡未实锤） | **8 / 8 PASS**（攻击被拦与合法功能可用成对断言） | `evidence\postfix-security\results.json`（另连跑 5 轮全绿） |
| 单元测试 `vitest run` | 已有部分基础单测 | **45 / 45 PASS**（6 文件） | `evidence\static-scan-final\vitest.log` |
| 类型检查 `tsc --noEmit` | — | **0 错误**（exit 0） | `evidence\static-scan-final\tsc.log` |
| Electron 内置安全警告 | **1 条**（`Insecure Content-Security-Policy`） | **0 条** | `static-scan\electron-builtin-warnings-mainhook.json` → `static-scan-final\electron-builtin-warnings-mainhook.json` |
| OpenGrep（本地 Electron 规则集） | **4 条**（CORS `*`、`bypassCSP`、`net.fetch` 无白名单、`sandbox:false`） | **1 条**（仅剩 `net.fetch`，已加白名单与视频扩展名双重校验） | `static-scan\opengrep-local.json` → `static-scan-final\opengrep-local.json` |
| Electronegativity | **3 条**（1 无 CSP、1 缺权限请求拦截、1 openExternal） | **3 条，构成改善**：无 CSP 与缺权限拦截 2 项已消除；剩 1 条 LOW（`style-src 'unsafe-inline'`）与 2 条 TENTATIVE（均有 http(s) 白名单保护） | `static-scan\electronegativity.sarif` → `static-scan-final\electronegativity.csv` |
| `npm audit` | 生产 0；含 dev 共 **8**（7 中危 1 高危，均在 electron-builder/tar/semver/minimatch 构建链） | 生产 **0**；含 dev 仍 **8**（7 中危 1 高危，构建链版本未动，与初测完全一致） | `static-scan-final\npm-audit-prod.json`、`npm-audit-all.json` |

---

## 2. 范围和进展

### 2.1 已测范围（有真实执行证据）

1. **核心密码库功能与交互（`F-01` ~ `F-11`）**
   - 晨雾（`aurora`）默认底色与主题持久化、新建保险库、卡片显示「N 个密码项 · X 前更新」、删除确认写明条目数量（`F-01`）。
   - 分类创建、`.cat-edit` 键盘 Tab 可达、编辑弹窗内「上移/下移」真实改变并保存 `sortOrder`（`F-02`）。
   - 密码表单默认圆点掩码 + 眼睛显隐 + 20 位强密码生成器 + 复制按钮 + 30 秒自动清剪贴板（含外部修改剪贴板不误清）（`F-03`）。
   - 官网「复制」与「跳转」并存；裸域名自动补 `https://`；`javascript:` / `file:` 等非 http(s) 协议拦截且不调用 `shell.openExternal`（`F-04`）。
   - `Ctrl+K` 聚焦搜索框；输入关键词跨分类搜索并自动跳转分类；排序按钮真实切换排序而非只弹 toast（`F-05`）。
   - 历史版本预览弹层：密码默认掩码、显隐、复制按钮，中文改动字段标签（如「改动：官网、备注」）与改动行高亮（`F-06`）。
   - 回收站完整闭环：软删除进回收站且不计入有效条目 → 恢复原分类 → 再删走彻底删除二次确认 → 清空回收站二次确认（`F-07`）。
   - 多弹窗栈管理：`Esc` 只关最顶层、Tab 焦点陷阱不逃逸（`focusTrapEscapes: 0`）、背景 `focusin` 被拦截、设置弹窗进入密码默认掩码（`F-08`）。
   - 空态内联「新建分类 / 新建密码项」按钮可点、「更多」按钮打开分类切换且无占位 toast（`F-09`）。
   - 头像：内置软件 Logo 与自定义图片裁剪（`cropX/cropY/cropSize` 0~1 归一化参数范围校验）极限压缩为 ≤12KB JPEG（`F-10`）。
   - 进入密码门禁：设置项密码掩码、错误密码拒绝、正确密码放行、持久化保存；开机自启写注册表在测试夹具中被内存拦截不外溢（`F-11`）。
   - 另在初测与中间轮次验证通过并保留证据的既有项：分类重名 409 / 31 字拒绝 / 非空删除指定去向（409 或 UI 选择）、Batch 批量 skip/overwrite/部分失败隔离与审计日志 `audit/api.jsonl` 不含密码账号、写前备份保留 20 份、16:9 最大化稳定态与最小 960×540 无横向溢出、自定义窗口控制。
2. **同步协议与界面（`S-01` ~ `S-05`）**
   - 同一台手机同时被 USB 与 WiFi 发现时合并为一张 USB 横条，显示副标题「数据线直连 · WiFi 已合并」，不再双卡并列（`S-01`）。
   - PC 发起连接 → 配对码交换 → 点击 UI 按钮「从电脑同步到手机」（`send`）→ 对端 mock 手机收到正确源库包（`S-02`）。
   - 点击 UI 按钮「从手机同步到电脑」（`receive`）合并进所选本机目标库，不乱建新库、不清空原有密码；线上帧不携带 `undefined` 的 `vaultId` 键污染协议（`S-03`）。
   - 对端（手机）主动发起 `receive` 拉取时，PC 优先导出对方 `vaultId` 指定的源库而非盲目取最新库（`S-04`）。
   - 未配对会话通过 `action`/`vault` 帧拉库或写库一律被拒绝（反向 PC 作为 responder 同样拦截）（`S-05`）。
3. **内嵌 AI 调试接口（`AG-01` ~ `AG-10` + `AG-04B`）**
   - 默认关闭（不设 `SQUIRREL_DEBUG_API=1` 完全不挂载、不写发现文件）、token 三种传法与 Origin 403、发现文件权限与退出清理、`EADDRINUSE` 端口自动递增写真实端口、语义动作 CRUD 与 `state_version` 递增、眼睛切 `type=text` 后 state 不泄露密码、`own_surface` 截图 3 格式 × 4+ 返回形态与非旧帧、弹窗防卡死（`MODAL_BLOCKING` / `close_top_modal` / `close_all_modals`）、动作分级 `safe/normal/danger` 与 `dry_run`、审计脱敏、`wait` / `async task_id` / `cancel` / SSE 事件 / `record`+`replay` / 旧端点带 token 兼容 / 不抢窗口焦点、并发点击 ≥10ms 节流缓冲与 `fill_form` 字段间隔、`/tap` 弹窗遮挡保护。
4. **安全黑盒（`SEC-01`、`SEC-03`、`SEC-04-05`、`SEC-06`、`SEC-07`、`SEC-08-09`、`SEC-10`、`SEC-AVATAR-CSRF`）**
   - 本地 HTTP API 跨源/CSRF/DNS Rebinding 全拦截 + 本机无 Origin 脚本 200 正常读写 + >6MB 请求体干净返回 413 JSON。
   - 路径段 `%2F`、`%5C`、点段、双重编码穿越全部返回 400 `invalid_args`，不存在 vaultId 不产生孤儿目录或外部 `vault.json`。
   - 未配对 TCP 会话发 `vault`/`action` 帧收到结构化 `error` 并断开、库目录数量不变；协议洪泛精确在 32MiB 上限触发回发 `数据帧超出大小限制` 并断开，多轮不累积内存泄漏。
   - 同步合并时脏 URL（`javascript:`/`data:`）清洗为空字符串，对象类型 `title` 等脏字段跳过不落库，库内界面正常不白屏。
   - `nima-video://` 收紧：渲染页脚本 `fetch` 自定义协议被禁，非白名单或非视频扩展名路径返回 403，白名单内 mp4 正常返回 200。
   - IPC handler 校验 `event.senderFrame`（`data:` 来源页面调用被拒），`settings`/`category`/`color` 严格类型校验（数字进入密码、字符串 `sortOrder` 等被拒）。
   - 磁盘 `vault.json` 截断损坏：原坏字节隔离保留 + 自动从最近完好副本/备份恢复不丢密码 + 界面给出 `notice` 提示（热恢复与冷启动重启两条路径都验证）。
   - 头像相关接口 CSRF 链封堵：跨站删原图链、默认误写目标链拦截，本机正常内存裁剪压缩不受影响。
5. **内嵌接口文档示例真机进程实跑**
   - 不用测试夹具 mock，直接用 `Start-Process electron.exe`（带 `SQUIRREL_DEBUG_API=1` 与隔离 `--user-data-dir`）启动真实普通窗口，逐条执行 `调试接口.md` 2.8 节 PowerShell 示例：建库 → `open_vault` → 建分类 → `open_new_entry` → `fill_form` → `submit_form` → `create_entry` → `list_entries`（得到 2 条：`GitLab,GitHub`）→ `/agent/state`（弹窗数 0）→ `close_all_modals` + `/agent/wait`（`ok:true`）→ `screenshot?as=path`（47 KB JPEG 文件存在）→ `/state?token=`（`ok:true`）**全部通过**。临时数据目录随后已删除。

### 2.2 未测范围（显式标记 `NOT_RUN` / `UNKNOWN`）

| 项目 | 状态 | 原因与当前已做的替代验证 |
| --- | --- | --- |
| PC 与**真实手机**在当前 WiFi / 小米路由器环境下的无线发现与同步全链路 | **`NOT_RUN`** | 本轮测试红线禁止改真实网卡配置，且未用测试脚本向真机 TCP 端口发送数据。已做回环协议级验证（真实 `SyncService` + mock 手机 TCP 服务）和 `sync.ts` 与安卓协议字段兼容性阅读。 |
| PC 与**真实手机**的 USB 数据线同步真机复测（含真机 ADB 断开重连、手机端弹窗确认） | **`NOT_RUN`** | `adb forward` 隧道与设备发现已用编译的原生 fake `adb.exe` 夹具验证（`S-01` 同型号 USB+WiFi 合并为单横条通过），未对真机执行 `syncAction`。测试期间观察到用户真机（型号 `25060RK16C`）由正常 `pollUsbDevices` 自动建过只读/转发隧道，测试脚本从未连接或使用该转发端口传输测试数据。 |
| 头像裁剪 UI 的鼠标拖拽框选交互全流程 | **部分覆盖（`cropRect` 纯函数与 `process_avatar` 接口已测，拖拽手感 NOT_RUN）** | 单测覆盖 `cropRect` 边界换算（4 测），黑盒 `F-10` 验证 `process_avatar` 输出 ≤12KB JPEG 和参数拒绝，并通过接口设置 Logo 与自定义头像；未做人工鼠标拖拽主观手感评价。 |
| 视频背景在真实多种编码 mp4/webm 下的长时间播放流畅度与 GPU 占用 | **`NOT_RUN`（仅验证 `nima-video://` 权限/白名单与路径装载，见 `G-11`）** | 测试只验证了 `<video>` 的 `src` 正确指向 `nima-video://local/?path=...` 和自定义协议权限收紧，未跑长时播放压测。 |
| 打包成安装包（`electron-builder` NSIS/Squirrel 产物）后的安装/卸载/自启行为 | **`NOT_RUN`** | 本轮所有黑盒均针对 `electron .`（构建产物 `out/`）运行；未生成或安装发布安装包，避免改动系统安装状态与真实自启注册表。 |
| 调试接口 OCR 文字识别（`as=ocr`）与视觉模型自动描述（`as=describe`） | **不支持（已声明能力边界）** | 本机未内置 OCR/视觉模型，接口明确返回 `capability_not_supported` 并 `hint` 引导使用 `as=tree` 获取精确文字与控件树（`AG-05` 已断言返回该错误码），不伪造结果。 |

---

## 3. 关键风险和阻塞项

### 3.1 阻塞项

- **本验收范围内无未修复的 P0 / P1 功能或安全阻塞项。** 初测确认的 11 项已实锤安全漏洞（含 4 项严重/Critical）与主要功能缺陷全部修复并在真实 Electron 构建产物上黑盒复测通过。

### 3.2 关键风险与残余风险摘要（按优先级排序）

| 风险 | 级别 | 说明与依据 | 建议处置 |
| --- | --- | --- | --- |
| 真机双端同步在 WiFi（小米路由器 AP 隔离/组播 UDP 38471 广播可达性）或 USB ADB 下的最终一致性未在 PC 侧真机复跑 | **中（需合并后联调关闭）** | PC 侧回环协议测试全部通过，但局域网 UDP 广播是否被路由器隔离拦截、ADB 隧道与 WiFi 同设备归并键在真机异构 `model` 字符串下是否 100% 命中，只有真机能最终证明（`S-01` 用的是模拟 `model: Redmi_K50` 与 USB `deviceName: Redmi K50` 的归一化匹配）。 | 合并手机端改动后，在电脑端跑一次「WiFi 自动弹抽屉 + 两按钮双向各一次」和「插数据线单横条 + 双向各一次」冒烟。 |
| 跨端协议边界：安卓端收到 `action=receive` 时源库选择逻辑 | **低~中（建议核对，非 PC 侧阻塞）** | PC 端作为响应方已修成「优先导出 `msg.vaultId` 指定的源库」（`sync.ts` 第 762–764 行附近，`S-04` 验证）。安卓仓 `SyncManager.kt` 对应分支是否也优先使用消息里的 `vaultId` 而非默认最新库，未在安卓仓验证（本助手严格不改安卓仓）。 | 请负责手机端的 AI/开发者核对安卓 `SyncManager.kt` 处理对端 `receive` 时是否同样优先取 `msg.vaultId`。 |
| 本地数据明文 JSON 与本地 HTTP API 免 token（用户已拍板设计） | **既定设计边界（非缺陷，但需明确信任模型）** | 用户已明确拍板：本地明文 JSON 不加密、「进入密码」仅门禁不加密数据；本地 HTTP API（默认 `127.0.0.1:38470`）免 token 供本机脚本方便读写。当前防护依赖拒绝非空 `Origin` / `Sec-Fetch-Site: cross-site` / 非回环 `Host` 返回 403、不发 ACAO 头、6MB body 返回 413，能防住浏览器恶意网页和 DNS Rebinding（`SEC-01` 全过）。但**本机其他任意恶意 exe 脚本仍可不带 Origin 直接读写密码库**。 | 属于用户确认的取舍，不修；在用户使用说明中保持明示，避免误以为进入密码能防本机其他程序。 |
| 内嵌调试接口打包后默认关闭但代码 chunk 仍在产物中 | **低（纵深防御建议）** | 默认不设 `SQUIRREL_DEBUG_API=1` 完全不加载（`AG-01` 验证），加载后也强制 token + 回环 + Origin 校验（`AG-02` 验证），但发布安装包若原样打包 `out/`，磁盘上仍存有 `debug-bridge-*.js` chunk，技术上可被本机有写权限的人改包开启。 | 正式发布打包时如需物理剔除，可在打包脚本中用环境变量条件注入或 `electron-builder` `files` 排除该 chunk（默认关闭已满足当前安全验收要求）。 |
| 静态扫描残余：CSP `style-src 'unsafe-inline'`（LOW）、OpenGrep 1 条 `net.fetch`、dev 依赖 8 项漏洞 | **低（有缓解或不在运行链）** | 详见 7.5 节残余风险逐条分析。 | 非阻塞；升级 `electron-builder` 大版本时顺带消除 dev 依赖告警。 |

---

## 4. 缺陷概览与逐项报告

> 编号规则：以下「初测安全项」取自 `evidence\qa3-security-poc\results.json` 与 `followup-results.json`（基线 `3f45d4b`）；「初测功能项」取自 `qa1-crud-api`、`qa2-functional-gaps`、`qa2b-subchecks`；「本轮新发现项」是在合并新基线 `31b387f` 后、本轮修复与内嵌接口自验过程中**新实锤**的缺陷。环境统一为：Windows（MECHREVO）、Node `v24.18.0`（`D:\ADevStack\Node\node-24.18.0\node.exe`）、仓库自带 Electron（构建于 `electron-vite` v8.4.5 产物），每轮测试均用独立 `--user-data-dir` 隔离数据目录。

### 4.A 初测安全漏洞：「初测实锤 → 根因修复 → 黑盒复测通过」

#### S-01【严重 / Critical，P0】本地 HTTP API 允许任意网页跨源读取明文密码、CSRF 插入与篡改密码（初测 SEC-01 / SEC-01b）

- **问题摘要**：本地 HTTP 服务（`127.0.0.1:38470`）不校验 `Origin`、`Sec-Fetch-Site` 与 `Host`，且对任意源返回 `Access-Control-Allow-Origin: *` 与预检 204。
- **环境与前置条件**：PC 客户端运行中、本地 API 处于开启状态；攻击者只需让受害者用浏览器（实测默认参数 Microsoft Edge `159.0.4402.78`，无任何 `--disable-features`）打开一个恶意网页。
- **复现步骤**：
  1. 攻击网页向 `http://127.0.0.1:38470/api/vaults` 及导出接口发起跨源 `fetch`，读取响应。
  2. 用 `Content-Type: text/plain`（免 CORS 预检的「简单请求」）向 `/entries` 与 `/entries/batch` 发 POST 写入/覆盖密码。
  3. 发送伪造 `Host: evil-attacker.com` 与 `Origin: https://evil-attacker.com` 的请求检查响应头。
- **实际与预期**：
  - 初测实际：`exportStatus: 200` 且 `exportBodyHasSecret: true`（跨源读到密码成功）；`text/plain` POST 插入 `CSRF_PLANTED_PW` 落库成功（`status: 200`）；batch overwrite 把原密码篡改成 `CSRF_OVERWRITTEN_BANK_PASSWORD`（成功）；`Host=evil-attacker.com` 返回 `200`；`Origin=https://evil-attacker.com` 返回 `Access-Control-Allow-Origin: *`，`OPTIONS` 返回 `204`。
  - 预期：拒绝一切带跨站 `Origin` / `Sec-Fetch-Site: cross-site` 的请求与非回环 `Host`（返回 403），绝不返回 ACAO 头，大请求体超限返回 413 结构化 JSON；本机无 Origin 的脚本正常读写。
- **影响评估**：**频率** 100% 稳定复现（初测 `exploitWorked: true`）；**影响范围** 用户全部保险库明文密码的机密性、完整性与可用性可被任意网页远程破坏；**严重度** 严重 / Critical，优先级 P0。
- **根因与修复**：`src/main/api.ts` 原先未做来源过滤且设置了通配 CORS。修复：拒绝非空非本 API 来源的 `Origin`、拒绝 `Sec-Fetch-Site: cross-site`、严格校验 `Host` 仅允许回环（`localhost`/`127.0.0.1`），移除 `Access-Control-Allow-Origin: *`（不发 ACAO 头，让浏览器原生拦截跨源读取），请求体超过 6MB 干净返回 HTTP 413 JSON 不崩服务；同时保留「用户拍板的本地脚本免 token」便利（本机脚本无 Origin 正常 200）。
- **证据**：
  - 初测失败：`evidence\qa3-security-poc\results.json`（SEC-01、SEC-01b 条目）与 `followup-results.json`（`sec01EdgeDefaultArgs`：Edge 默认参数 `159.0.4402.78` 下 export 200、post 200 含秘密）。
  - 复测通过：`SEC-01` PASS，实测 `crossGet: 403`、`crossPost: 403`、`batchCsrf: 403`、`sfs: 403`、`badHost: 403`、`localGet: 200`、`localPost: 200`、`big413: 413`，浏览器页面 `fetch` 抛 `TypeError: Failed to fetch`（CORS 阻断）。
- **复现频率与待确认信息**：初测必现，修复后 5+1 轮复测均拦截。待确认信息：无。

---

#### S-02【严重 / Critical，P0】HTTP API `vaultId` 路径穿越与孤儿库目录写入（初测 SEC-03a / SEC-03b）

- **问题摘要**：HTTP API 对 URL 路径段先切分后解码/未严格限制字符集，且写入前不检查 `vaultId` 是否存在于 `vaults.json` 索引。
- **前置条件**：本地 API 运行中，无需同步、无需进入密码。
- **复现步骤**：
  1. 对不存在的 `vault_orphan_nonindex_82354` 调 `POST /api/vaults/:id/categories`。
  2. 对 `:id` 传 `..%5C..%5Chttp_escape_target`（反斜杠）或 `..%2F..%2Ffwd_slash_escape_dir`（正斜杠）或双重编码 `%252F`。
- **实际与预期**：
  - 初测实际：不存在库返回 `200` 并创建孤儿分类 `cat_cbf9dfb9-...`、磁盘写入 `vault.json` 但索引无此项（UI 不可见）；`..%5C..%5Chttp_escape_target` 返回 `200`，在 `userDataDir` **之外**写出了 `vault.json`（`targetOutsideUserData: true`，`containsInjectedCategory: true`）；`..%2F..%2Ffwd_slash_escape_dir` 同样在 userDataDir 外生成目录并写入 `vault.json`（`vaultJsonExists: true`）。
  - 预期：非法字符/分隔符/点段返回 400；不存在的 `vaultId` 拒绝写入且不产生孤儿目录。
- **影响评估**：**频率** 100%；**影响范围** 可在数据目录之外任意路径创建/污染目录与 JSON 文件，配合删除接口可扩大破坏面（见 S-03）；**严重度** 严重 / Critical，P0。
- **根因与修复**：在 `src/shared/validation.ts` 与 `src/main/store.ts`、`api.ts`、`service.ts` 对 `vaultId`/路径参数做白名单字符校验（拒绝 `%2F`/`%5C`/点段/双重编码解码后的分隔符），统一先严格校验再拼接路径并做 `path.resolve` 根目录包含校验；写库前必须通过 `getVaultMeta`/索引存在性检查，不存在则 404/400 拒绝。
- **证据**：
  - 初测失败：`qa3-security-poc\results.json`（SEC-03a、SEC-03b）与 `followup-results.json`（`fwdSlash.vaultJsonExists: true`）。
  - 复测通过：`SEC-03` PASS，`/api/vaults/..%2F..%2Fevil`、`%2E%2E%5C%2E%2E%5Cevil`、`..%2F..%2F..%5C..%5Csec03-outside-*`、双重编码 `..%252F..%252Fevil` 均返回 `400 invalid_args`，且外部目标目录未被创建。
- **复现频率与待确认信息**：初测必现，复测稳定拦截。待确认信息：无。

---

#### S-03【严重 / Critical，P0】未配对 TCP 连接绕过确认直接写入保险库、`../../` 污染索引并链式删除外部目录（初测 SEC-04）

- **问题摘要**：同步 TCP 服务（`0.0.0.0:38472`）在未完成配对确认（`phase = incoming`）时接收 `vault` / `action` 帧就导入数据，且不校验包内 `vault.id` 字符、状态未正确停留在确认态。
- **前置条件**：PC 同步服务监听 38472，PC 上出现配对确认提示（或甚至未点接受）。
- **复现步骤**：
  1. 未配对 TCP 客户端连上 38472，未完成配对确认就发送 `vault` 帧（包内 `id` 含 `../../` 路径）与 `action` 帧。
  2. 检查 `vaults.json` 索引是否出现污染 id。
  3. 随后通过本地 HTTP `DELETE` 删除该被污染的 id。
- **实际与预期**：
  - 初测实际：未点「接受配对」（`phase=incoming`）就直接变为 `done` 并返回 `ok=true`，把 `../../` 形式的 id 写进 `vaults.json`（`污染索引=true`）；接着 HTTP `DELETE` 该 id 返回 `200`，并把 `userDataDir` **之外的靶目录连同 canary 文件递归删除**（`目录已消失=true`）。
  - 预期：任何非 `paired`/已授权传输阶段的 `vault` 写入和 `action` 一律返回 `error` 帧并关闭连接；`vault.id` 严格校验格式；DELETE 删除前再次做索引与路径边界校验。
- **影响评估**：**频率** 100%；**影响范围** 局域网内任何能连到 38472 的设备（甚至无需用户点接受）即可远程植入数据、污染索引，并组合触发**用户目录外任意文件夹递归删除**——这是初测最高危攻击链；**严重度** 严重 / Critical，P0。
- **根因与修复**：`src/main/sync.ts` 在 `onSocketMessage` 对 `vault`、`action` 帧强制检查会话已进入配对授权的传输阶段（`paired` / 已确认会话），否则回 `{ type:'error', code:'invalid_session_state', message:'当前会话未处于已配对的同步传输阶段，拒绝接收保险库数据' }` 并断开；`merge.ts` / `store.ts` / `service.ts` 对包内 `vault.id` 与索引删除目标统一做严格 id 白名单和根目录包含校验。
- **证据**：
  - 初测失败：`evidence\qa3-security-poc\results.json` SEC-04 及截图 `evidence\screenshots\sec04-unpaired-import-while-pairing-prompt.jpg`（未接受配对却已导入成功）。
  - 复测通过：`SEC-04-05` 前半段 PASS（收到上述 `invalid_session_state` 错误帧、`unpairedSocketClosed: true`、`vaultDirCountUnchanged: true`、无路径穿越孤儿目录）；`S-05` 反向 responder 未配对拦截同样 PASS。
- **复现频率与待确认信息**：初测必现，复测稳定拦截。待确认信息：无。

---

#### S-04【高 / High，P0】同步 TCP 帧无大小上限与 O(n²) 拆包，可耗尽主进程内存/CPU（初测 SEC-05；本轮又挖出 `Buffer.concat` 分配放大根因）

- **问题摘要**：TCP 拆包原先在 `setEncoding('utf8')` 后对不断增长的字符串每收到一块就从 0 开始 `indexOf('\n')`，且末尾每次执行 `Buffer.byteLength` 全串扫描，没有单帧字节上限（HTTP 有 5MB，而 TCP 无上限）。
- **前置条件**：未配对状态直连 PC 38472 端口，不发 `hello` 也不发换行符，连续发送 `'A'` 填充字节。
- **复现步骤**：连接 `127.0.0.1:38472`，连续发送 32MB~48MB 不含 `\n` 的字节流，观察服务端是否断开与主进程 RSS。
- **实际与预期**：
  - 初测实际：发送 32MB 后服务端既不关闭也不报错（连接仍开 `true`），主进程 RSS 从 `142.0MB` 暴涨到 `322.8MB`（+180.8MB）；因每次 `indexOf` 从头扫描，字符串越长 CPU 扫描量呈 O(n²) 增长。
  - 预期：单帧超过 32MiB 立即返回明确错误并断开连接；拆包算法为 O(n) 时间与 O(n) 空间，不为攻击流量重复复制大内存。
- **影响评估**：**频率** 100%；**影响范围** 局域网内无需配对即可让 Electron 主进程内存膨胀甚至 OOM 崩溃（DoS）；**严重度** 高 / High（主进程崩溃导致应用不可用），P0。
- **根因与修复（含本轮两轮迭代实锤，全部如实记录）**：
  1. 改为原生 `Buffer` 处理，不在收到时 `setEncoding('utf8')`（避免不完整多字节 UTF-8 序列被错误解码），只在切出完整行后才 `toString('utf8')`（`0x0A` 不会出现在 UTF-8 多字节字符内部，字节级切分完全安全）。
  2. **第一版修复的教训（实测暴露，不隐瞒）**：起初在 `data` 里用 `sess.buffer = Buffer.concat([sess.buffer, chunk])` 拼接并检查上限。32MiB 字节截断本身有效（35MiB 精确断开），但 Node `data` 回调通常每次只收到约 64KB 分片——收满 32MB 要触发约 512 次 `Buffer.concat` 全量复制，累计临时分配高达 `512/2 × 32MB ≈ 8GB`！ArrayBuffer 外部内存依赖 GC 异步回收，洪泛速度下回收滞后，实测连跑 3 轮时 RSS 分别累计增长 **543MB（第 1 轮 +377MB、第 3 轮较第 1 轮再 +166MB）** 和 **871MB（+375MB / +496MB）**，导致 RSS 非泄漏断言连续失败（失败证据保留在 `evidence\postfix-security-fixture-history\results-backup-004022-concat-alloc-fail.json` 等文件中）。
  3. **最终修复（真 O(n) 零拷贝分段）**：改为 `lineParts: Buffer[]` + `lineBytes` 计数。新 `chunk` 到达时：先检查 `sess.lineBytes + chunk.length > 32 * 1024 * 1024`（入队/分配前拦截，超限立刻回发 `{type:'error', message:'数据帧超出大小限制'}` 并 `fail()` → `socket.destroy()`）；未超限则只在当前新 `chunk` 内部用 `indexOf(0x0a)` 扫换行，切出的段用 `chunk.subarray(...)` **零拷贝视图**放入 `lineParts`（每字节终身只扫一次、追加零复制）；只有**真正拼成一整行**时才对那一行的分段做一次 `Buffer.concat(parts, lineBytes)`，剩余尾巴保留 `subarray` 引用。
- **证据**：
  - 初测失败：`qa3-security-poc\results.json` SEC-05（RSS 142.0 → 322.8MB）。
  - 中间失败留痕：`evidence\postfix-security-fixture-history\` 内多份 `results-backup-*.json` 与 `results.prev-*.json`（包括客户端未等 `drain` 导致字节归因不准的夹具版本和 `Buffer.concat` 分配放大版本）。
  - 最终复测：`SEC-04-05` 连续 5 轮全 PASS + 全量回归 PASS；实测第 1/2/3 轮均在客户端发出 **35MiB** 时被服务端精确截断断开（收到超限错误帧或 `ECONNRESET`），`rssDeltaRound1Mb: 30`、`rssDeltaRound3VsRound1Mb: 33`（远低于 40MB 非累积阈值）。
- **复现频率与待确认信息**：初测必现；最终修复 5+1 轮稳定。待确认信息：无。

---

#### S-05【严重 / Critical（数据丢失），P0】`vault.json` 局部损坏后一次普通写入把空数据覆盖回磁盘，原有密码全丢（初测 SEC-10）

- **问题摘要**：加载库文件失败时静默回退为空对象，后续任何一次普通写入（如新建分类）会把这份空 fallback 连同覆盖写回磁盘，而 `backups/` 里明明有完好备份也不用于恢复。
- **前置条件**：某保险库已有 ≥5 个密码项（磁盘 `backups/` 存在 ≥1 份完好快照）。
- **复现步骤**：手动截断 `vault.json` 制造 JSON 语法损坏 → 调用一次普通 `POST .../categories`（HTTP 200）→ 读取磁盘 `vault.json` 的 `entries`。
- **实际与预期**：
  - 初测实际：截断后一次 `POST categories` 返回 200，原文件 6 个密码项全部被覆盖为 `entries: []`（`entries=0`）；同时初测 `P1-14` / `qa1` 也观察到单纯重启时 `autoRecovered: false`，只是把库变成 0 条可用项（`preservedNotOverwritten: true` 但用户实际看不到任何密码）。
  - 预期：检测到主文件解析失败时，绝不把空数据覆盖回主文件；先隔离原坏文件字节备查，自动从最近完好备份或快照副本恢复，恢复成功则保留全部密码，并在界面给出明确 `notice` 提示用户。
- **影响评估**：**频率** 100%；**影响范围** 掉电/磁盘异常导致半个 JSON 文件写坏后，用户一次常规操作就可能永久丢失全部密码——密码管理器最严重的事故类型；**严重度** 严重 / Critical，P0。
- **根因与修复**：`src/main/store.ts` 读写路径增加损坏检测与备份链恢复（隔离保存损坏原字节为独立备份文件，依次尝试最近的 `backups/vault-*.json` 等快照，找到可用副本后恢复主文件并记录 `notice`），只有解析与 schema 校验通过的内存状态才允许落盘写回，杜绝空 fallback 覆盖真实数据。
- **证据**：
  - 初测失败：`qa3-security-poc\results.json` SEC-10、`qa1-crud-api\results.json` P1-14 与截图 `evidence\screenshots\qa1-corrupt-recovery.jpg`（重启后库显示 0 条且无提示）。
  - 复测通过：`SEC-10` PASS（热恢复与冷启动重启恢复均通过，原有密码条目全部找回且原坏字节隔离保留，界面显示恢复 `notice`），截图 `evidence\screenshots\SEC10-cold-corruption-recovered.jpg`。
- **复现频率与待确认信息**：初测必现；复测两种路径均通过。待确认信息：无。

---

#### S-06【高 / High，P0】`data:` 来源页面可调用全部密码 IPC，且设置项可写入数字类型进入密码导致永久门禁锁死（初测 SEC-08、SEC-09）

- **问题摘要**：IPC handler 不校验 `event.senderFrame.url` 来源；`settings:save`、`category` 的 `sortOrder`、库 `color` 缺少运行时类型/值域校验。
- **前置条件**：攻击者诱导渲染进程创建或打开 `data:text/html,...` 来源页面（或通过其他注入点执行脚本）。
- **复现步骤**：
  1. 在 `data:text/html` 页面执行 `ipcRenderer.invoke('vaults:list')` 和 `settings:save({ entryPassword: 12345 })`。
  2. 调用 `PATCH` 传 `sortOrder: "not-a-number"`、库 `color` 传非字符串类型。
- **实际与预期**：
  - 初测实际：`data:` 页面调用 `vaults:list` 成功返回库列表；`entryPassword` 传数字 `12345` 被原样写入磁盘（前端门禁输入是字符串 `'12345'`，用 `===` 与数字 `12345` 比较永远不等 → **用户输入什么密码都进不去，门禁死锁**）；`sortOrder="not-a-number"` 返回 200 并落库（`sort(a,b => a.sortOrder - b.sortOrder)` 产生 `NaN` 破坏排序）。
  - 预期：所有 IPC handler 校验发送方 frame 是本应用自身渲染页面（拒绝 `data:`/`javascript:` 等非应用来源）；`entryPassword` 强制 string（或规范类型转换并拒绝非字符串输入）、`sortOrder` 强制有限数值、颜色/字段走 schema 校验。
- **影响评估**：**频率** 100%（`confirmed: true, exploitWorked: true`）；**影响范围** 渲染层一旦出现非可信内容即可直接调 IPC 读写密码库，或因脏配置永久锁死门禁/破坏排序；**严重度** 高 / High（SEC-09 为中 / Medium），P0（SEC-08）/ P2（SEC-09）。
- **根因与修复**：`src/main/ipc.ts` 统一加 `assertTrustedSender(event)` 校验 `senderFrame` 协议与来源白名单；`src/shared/validation.ts` 对 settings、进入密码（string，允许空串表示关闭）、分类（`sortOrder` 有限数、名称 1~30 字非纯空白）与库颜色做严格运行时校验并抛结构化 `AppError`。
- **证据**：
  - 初测失败：`qa3-security-poc\results.json` SEC-08、SEC-09（含原文字段值）。
  - 复测通过：`SEC-08-09` PASS（`data:` 页面 IPC 调用被拒绝；非字符串进入密码、字符串 `sortOrder` 与非法类型 color 均被拒绝且不落盘）。
- **复现频率与待确认信息**：初测必现，复测稳定拒绝。待确认信息：无。

---

#### S-07【高 / High，P1】同步包类型字段未清洗导致对象 `title` 落盘与持久化白屏（初测 SEC-06b）；脏 `javascript:` URL 落盘（初测 SEC-06a，诚实口径）

- **问题摘要**：同步 `merge` 直接合并未经 zod/schema 严格收敛的对象字段；`normalizeUrl` 在同步导入路径未强制执行。
- **前置条件**：与 PC 完成配对的对方（或被控手机）发来带恶意字段的导出包。
- **复现步骤**：
  1. `entry.title` 传对象 `{}` 后导入，点进该保险库查看页面根节点文本与控制台错误。
  2. `entry.url` 传 `javascript:window.__pwned_from_sync=1` 经正常配对导入，检查数据库中的值并点击「跳转/打开官网」。
- **实际与预期**：
  - 初测实际（`SEC-06b`）：导入返回 `ok=true` 接收对象 `title`，点进库后 `root` 文本长度=0（白屏/组件树卸载），报 `pageerror = e.title.slice is not a function`；刷新渲染进程重进仍 `rootTextLen=0`（脏数据持久破坏 UI）。
  - 初测实际（`SEC-06a`，**诚实区分边界**）：数据库 `entry.url` 原样存为 `javascript:window.__pwned_from_sync=1`（绕过 `service.normalizeUrl`）**属实锤落盘**；但点击打开时 `window.__pwned_from_sync` 仍为 `0`、`shell.openExternal` 调用次数为 `[]`——**渲染层 `setWindowOpenHandler` 协议白名单在最后一环拦住了执行，没有打通 XSS 代码执行**。
  - 预期：落库前清洗/拒绝非字符串字段与非法 URL 协议，不允许脏数据落盘，也不依赖最后一环兜底。
- **影响评估**：`SEC-06b` **频率** 100% 持久白屏（高 / High，P1），危害为持久化 DoS；`SEC-06a` 初测危害被 `setWindowOpenHandler` 限制（中危输入校验缺口，不夸大为已打通 XSS）。
- **根因与修复**：`src/main/merge.ts` 与 `src/shared/validation.ts` 对导入/同步的每个字段做运行时类型收敛（`title`/`account`/`password` 等非字符串不合法项跳过或规整），URL 统一走 `normalizeUrl`（裸域名补 `https://`，仅保留 `http:`/`https:`，`javascript:`、`data:` 等清洗为空字符串）。
- **证据**：
  - 初测失败：`qa3-security-poc\results.json` SEC-06b、SEC-06a，截图 `evidence\screenshots\sec06-react-crash-white-screen.jpg`（白屏实证）。
  - 复测通过：`SEC-06` PASS——恶意 `javascript:`/`data:` URL 落盘/入库时被清洗为空字符串，对象型 `title` 条目被跳过且库内正常渲染不白屏，原有正常库数据完整可用（见截图 `evidence\screenshots\SEC06-merge-sanitize-no-whitescreen.jpg`，详情页账号/密码掩码+复制、官网复制+跳转按钮、历史版本链均正常）。该测试截图同时验证了详情页字段复制按钮与「官网复制+跳转并存」UI。
- **复现频率与待确认信息**：初测必现，复测稳定清洗。待确认信息：无。

---

#### S-08【中危加固（初测未实锤偷文件成功）】自定义协议 `nima-video://` 权限过宽且主进程可抓取任意本地文件（初测 SEC-07）

- **问题摘要**：`nima-video` 原先以 `supportFetchAPI` / `bypassCSP` 等特权注册，且 handler 不校验路径白名单与扩展名。主进程内 `net.fetch(nima-video://...)` 可以读出任意本地文件内容。
- **前置条件**：能触发主进程请求或调用自定义协议的场景。
- **复现步骤**：构造 `nima-video://local/?path=<编码后的本地文本文件绝对路径>`，分别在主进程 `net.fetch` 和渲染进程 `fetch` 尝试读取测试哨兵文本。
- **实际与预期**：
  - 初测实际（**诚实口径，不夸大**）：**渲染进程**直接 `fetch` 读取私有哨兵文件 `confirmed=false`、`exploitWorked=false`（未偷到文件），读取系统 `win.ini` 也失败；`<video>` 标签加载自定义路径报 `errorCode: 4`。**但主进程 `net.fetch` 成功返回 `200` 且 `bodyStart` 精确包含哨兵内容**（`sec07VideoProtocol.mainFetch.hasCanary: true`，`mainFetchHasExactCanary: true`），说明协议 handler 本身无路径限制，一旦渲染层能找到发起主进程 fetch 的桥或存在特权绕过即可被利用。
  - 预期：`nima-video://` 仅授予 `stream` 权限（不开 `supportFetchAPI`、不开 `bypassCSP`）；handler 仅允许白名单内（用户通过文件选择器显式选择或设置持久化保存的背景视频）且扩展名为 `.mp4/.webm/.mov/.m4v` 的文件，其余一律 403。
- **影响评估**：**频率** 主进程直接 `net.fetch` 100% 可读出任意路径文件（初测 `status: 200`），渲染进程直接 fetch 被现有机制拦截；**影响范围** 本地任意文件读取的潜在跳板（未打通完整渲染→文件外泄链，按中危加固项定级）；**严重度** 中 / Medium（加固项），P1。
- **根因与修复**：`src/main/index.ts` 第 14–16 行 `registerSchemesAsPrivileged` 只保留 `{ stream: true }`；第 75–84 行 `protocol.handle` 增加 `allowedVideoPaths.has(videoKey(rawPath))` 与 `/\.(mp4|webm|mov|m4v)$/i` 扩展名校验（不满足返回 403，文件不存在返回 404），并加 `CSP`（`media-src` 允许 `nima-video:`、`connect-src 'self'` 禁掉页面任意连自定义协议）。
- **证据**：初测 `evidence\qa3-security-poc\followup-results.json` 的 `sec07VideoProtocol`；复测 `SEC-07` PASS（渲染页 `fetch` 被禁、非白名单与非视频扩展名 403、白名单内视频流正常）。
- **边界备注（已确认代码细节）**：`allowedVideoPaths` 通过 `video:pick` 文件选择器和已持久化的背景视频路径填充；若外部脚本绕过 UI 直接调 IPC `settings:save` 写入一个全新的 `videoPath`，该路径不会自动进入 `allowedVideoPaths` 白名单（结果是安全方向的失败——视频返回 403 无法播放，而不是越权读取），正常 UI 流程先走 `video:pick` 加白名单不受影响。

---

#### S-09【高 / High（安全 PoC 专项加固）】头像接口跨站链可删除原图或默认误写目标（本轮 `SEC-AVATAR-CSRF` 专项）

- **问题摘要**：配合本地 HTTP 接口与头像裁剪/替换流程，跨站请求若不被来源校验拦截，可能触发删除原始图片或按默认参数误写其他目标头像。
- **复现步骤**：构造带恶意 `Origin` 的头像相关 HTTP 请求（不带合法来源头）尝试触发裁剪替换/删除链；再用本机正常请求调用内存头像裁剪压缩接口验证正常功能未受影响。
- **实际与预期**：初测本地 API 跨站放行时该类请求同样处于放行状态（与 S-01 同源根因）；预期跨站请求 403 拒绝且不触碰任何磁盘图片，本机正常头像裁剪/极限压缩与内置 Logo 功能完整可用。
- **影响评估**：**频率** 与 S-01 相同必现；**影响范围** 用户自定义头像原图文件完整性与默认配置；**严重度** 高 / High（作为本地 API CSRF 面在头像资源链上的延伸），P1。
- **根因与修复**：本地 HTTP 层统一 `Origin`/`Host`/`Sec-Fetch-Site` 拒绝与路由参数严格校验；`src/main/avatar.ts` 保持「裁剪 → 极限压缩 → 仅使用压缩后 JPEG（≤12KB）替换、原图不残留覆盖副本」的逻辑，内置软件 Logo 作为可选默认头像。
- **证据**：复测 `SEC-AVATAR-CSRF` PASS（43~50ms）与 `F-10` PASS（366ms）。
- **待确认信息**：无。

### 4.B 初测功能 / 可用性缺陷与复测核销

初测 `qa1-crud-api`（P0 套件）、`qa2-functional-gaps`（G 套件）、`qa2b-subchecks` 与探索性测试共发现下列真实功能缺口。其中一部分由**另一 AI 在合并到 `31b387f` 前已修复**（本报告列「核销」，不冒领他人成果），其余由**本轮本助手修复并验证**。所有项最终均在同一构建 `d7b9e77` 对应产物上验证通过。

| 初测编号 | 缺陷标题与初测实际证据（实测原值） | 修复归属 | 最终验证用例与结果 |
| --- | --- | --- | --- |
| `P0-03` / `G`（密码表单明文） | 新建/编辑弹层密码框 `type="text"` 明文裸露，无显示/隐藏按钮（`qa1` P0-03 实测 `密码框 type=text,text`，按钮无 title；截图 `probe2b-entry-form.jpg` / `qa1-entry-edit-form.jpg`） | `31b387f` 已加密码框组件，本轮核验补齐细节 | `F-03` PASS：默认掩码、眼睛切换（label「显示密码」/「隐藏密码」）、20 位强密码生成器、复制按钮 |
| `P0-04b` / `G-01`（30 秒清剪贴板假提示） | `G-01` 干净 PoC 等 32 秒剪贴板仍为 `"REAL_SECRET_DoNotKeep_99"`，而 toast 写着「30 秒后自动清除（原型提示）」；`P0-04b` 等 62 秒仍为 `"Clipboard_Secret_42"` | 本轮完善（`src/main/clipboard.ts` 等） | `F-03` PASS：到期未改动剪贴板则清空、外部已改动则保留；详情与历史版本复制 toast 均为「30 秒后若未被其它内容覆盖会自动清除」 |
| `G-04` / `P0-07a`（回收站是占位 stub） | 删除确认承诺「会移入回收站，历史版本仍会保留」，磁盘 `deletedAt` 已写，但点回收站只弹 toast「回收站将在后续版本提供」（截图 `g04-trash-stub-evidence.jpg`），误删密码在 PC 永远无法找回 | 本轮实现完整回收站 UI + IPC | `F-07` PASS（6.4s）：软删除 → 恢复回原分类 → 再删彻底删除（`confirm-purge` 二次确认，写明历史版本一并清除）→ 清空回收站全链路。截图 `F07-trash-purge-confirm.jpg` |
| `G-03`（历史版本明文预览） | 版本预览弹层直接明文显示旧密码 `pass_v1`，显隐按钮=`false`，复制按钮=`false`（截图 `g03-version-preview-modal.jpg`） | 本轮实现预览显隐/复制/差异标签 | `F-06` PASS：`maskedV1: "••••••••"`、`shownV1: "ZebraPW"`、中文改动字段 `["url","note"]`（UI 显示「官网、备注」）与黄色改动行高亮。截图 `F06-version-preview-v2-changed-rows.jpg` |
| `G-06` / `P0-07b`（搜索与排序） | `Ctrl+K` 后 `activeElement` 是 `BODY`（未聚焦搜索框）；输入关键词只显示当前分类 1 条结果，不跨分类；「更多/排序」只弹 toast 不改顺序（截图 `g06-sort-button-toast-only.jpg`、`FAIL-P0-07b.png`）。注：契约 03 正文同时出现「跨分类」与占位文案「搜索此分类」表述冲突，按用户契约第 7 节跨分类搜索优先落地 | 本轮修复 | `F-05` PASS：`Ctrl+K` 聚焦搜索框，关键词跨分类命中并自动跳转到对应分类，排序按钮真实改变条目顺序。截图 `F05-search-sort-working.jpg` |
| `P0-07c` / `G-07`（快捷键与弹窗键盘可达） | `Ctrl+N` 不弹新建密码项弹窗；Esc 不关弹层/抽屉；Tab 焦点可逃逸到背景并叠弹窗（见本轮 N-01） | 本轮修复 | `F-08` PASS：`twoLayerEsc: [2,1,0]`（Esc 逐层关闭）、`focusTrapEscapes: 0`（Tab 不逃逸）、`bgFocusBlocked: true`、`detailClosedByEsc: true`；`Ctrl+N` 新建密码项在库内可用（无分类时给明确提示） |
| `G-08`（分类排序与键盘编辑） | `draggable=false`、右键无菜单、编辑分类弹层只有重命名/删除，无「上移/下移」；`.cat-edit` 为 `tabIndex=-1` 的 `<span>` 键盘 Tab 不可达 | 本轮修复 | `F-02` PASS：`.cat-edit` 键盘可聚焦（带 title/aria `编辑分类 <名称>`），`cat-move-up`/`cat-move-down` 真实交换 `sortOrder` 且不因每点一下就自动关弹窗 |
| `G-09`（空态无内联按钮） | 空态只有纯文字「点右上角 +」，内联按钮数=`0`（截图证据原话） | 本轮修复 | `F-09` PASS：空态内联按钮可点击触发对应弹窗；「更多」按钮打开分类切换菜单，无占位 toast |
| `G-02`（官网复制按钮缺失） | 详情页 `url.exists: false`（账号/密码/二级密码有复制按钮，唯独官网没有独立复制按钮） | 本轮补齐 | `F-04` 与 `SEC-06` PASS：官网行同时显示「复制」与蓝色「跳转」按钮（见 `SEC06-merge-sanitize-no-whitescreen.jpg` 官网行两个按钮），复制成功有 toast 与自动清除 |
| `P0-05`（URL 协议校验，通过项） | 初测该项本身 PASS：`javascript:` 与 `file:` 在表单层被拒，裸域名 `store.steam.com` 自动补 `https://` 并进入 `openExternal` | 保持并强化 IPC 白名单 | `F-04` PASS：跳转走 `openExternalSafe` 协议白名单；非 http(s) 返回 `{ok:false, message:'不允许打开非 http(s) 链接…'}` 且绝不调用 `shell.openExternal` |
| `P0-01a`（库卡副标题缺条目数） | 卡片只有「刚刚更新」，缺「N 个密码项 · 」前缀 | `31b387f` 已补，本轮核验 | `F-01` PASS：截图 `S01` 中卡片清晰显示 `1 个密码项 · 刚刚更新`；删除确认写明条目数（`F01-delete-vault-count-confirm.jpg`） |
| `P0-01b`（卡片删除 hover 不可点） | `button.v-op.danger` 在非 hover 时不可见导致常规定位器点击超时（需悬浮卡片才显示） | `31b387f` 已调整交互，本轮核验 | `F-01` PASS：删除按钮可触发并弹出带条目数量的确认框 |
| `G-13`（USB 与 WiFi 同机双卡） | 「手机 25060RK16C」同时出现 USB 卡（`usb_serial`）和 WiFi 卡（UUID）两张并列卡（截图 `g13-usb-wifi-duplicate-cards.jpg`） | 本轮合并逻辑修复 | `S-01` PASS：合并为单张 USB 横条并标注「数据线直连 · WiFi 已合并」（截图 `S01-usb-wifi-merged-single-bar.jpg`） |
| `G-12`（抽屉交互细节：边缘 peek / 手动收起） | 初测记录 `hover 展开=false, 离开后收起=true`（边缘 peek 期望不符）；另用户拍板：检测到附近设备**自动弹出抽屉**（可手动收起），不要求只靠边缘悬停展开 | 按用户最新拍板口径验收 | 抽屉在检测到设备后自动弹出（`S-01`/`S-02` 截图右侧抽屉自动展开），支持手动收起与帮助弹窗「?」（`probe2-help.jpg` 历史验证）；手动收起同批设备不重弹、心跳消失逻辑已在基线源码核对（真机广播心跳淘汰列入真机 `NOT_RUN` 补充项） |
| `G-14` / `G-14b`（窗口画幅） | `G-14` 本身 PASS：最大化稳定态比例 1.778125、最小 960×540 无横向溢出、1100×800 弹性铺满无重叠（截图 `g14-maximized-settled.jpg` 等）；`G-14b` 指出外部强设非 16:9 时 `.glass` 也是 1.375 而非 16:9 黑边舞台 | 设计边界说明（非阻塞） | 窗口尺寸弹性适配、文字清晰无重叠无溢出（`g14-*` 三张图）。不将其记为未修 bug，作为对外部窗口管理器强改尺寸时的设计取舍说明 |
| `G-10`（进入密码与锁死恢复） | 初测 `G-10` 核心链路 PASS，但发现 `pwSettingInputType: "text"`（设置进入密码框明文）与 `G-10` 备注无空闲自动锁定（契约标可选） | 本轮改密码掩码 | `F-11` PASS：进入密码输入框掩码、空值拦截、错误提示「进入密码错误」、正确进入并重启持久化；自启测试被夹具拦截，`registryTouched: false` |

---

### 4.C 本轮在合并新基线后新实锤并已修复的真实软件缺陷（区别于初测项）

#### N-01【高 / High，P1】多弹窗叠放时 `zIndex` 全算成 80、`data-modal-top` 全为 `'1'`，焦点栈错乱

- **环境与前置**：合并后基线 `31b387f`（对方新基线仍存在），打开一个弹窗（如设置弹窗）后再叠开另一个弹窗（如新建分类/库弹窗）。
- **复现步骤**：通过内部接口或键盘操作在第一个弹窗未关时打开第二个弹窗，读取所有 `.modal.show` 的 `data-modal-top` 和计算样式 `z-index`。
- **实际与预期**：修复前两个弹窗 `data-modal-top` 为 `['1', '1']`，`zIndex` 都等于 `80`——原因是 `Modal.tsx` 在渲染阶段用模块数组 `findIndex` 求位置，而数组在随后的 `useEffect` 里才更新，首次渲染 `findIndex` 返回 `-1`，再被 `Math.max(0, -1)` 夹成 `0`，导致每层都以为自己在栈底。预期：底层 `data-modal-top="0"`、顶层为 `"1"`，`zIndex` 随栈深度递增（底层 80、上一层 82），Esc 只关顶层。
- **影响范围与频率**：100% 复现多弹窗叠放场景；焦点陷阱、背景拦截与截图判断栈顶全部失真。严重度 高 / High，P1。
- **根因与修复**：`src/renderer/src/components/Modal.tsx` 引入模块级 `stackVersion` 计数与订阅者集合（`subscribeStack` / `getStackVersion`），组件用 `useSyncExternalStore` 订阅版本号，并在 `useLayoutEffect` 中维护 `modalStack` 入栈/出栈后触发版本递增，使每个弹窗组件在栈变化后重新渲染并拿到真实 `stackIndex`，样式 `zIndex: 80 + stackIndex * 2`。所有 Hooks 顺序合法（订阅声明在 layout effect 前），通过 `tsc`。
- **证据**：修复前实测 `data-modal-top = ["1","1"]`（对应历史截图 `probe2b-stacked-modals.jpg` 类叠窗场景及 `qa-postfix-func` 首轮 F-08 失败记录 `evidence\postfix-functional\results.prev-*.json`）；修复后 `F-08` PASS：两层时 `data-modal-top` 为 `['0','1']`、`twoLayerEsc: [2,1,0]`、Tab 焦点零逃逸。
- **待确认信息**：无。

---

#### N-02【高 / High（密码泄露风险，P0）】用户点「眼睛」切明文后，调试接口 `/agent/state` 会把密码明文暴露在 `tree` / `formFields` 中

- **环境与前置**：开启 `SQUIRREL_DEBUG_API=1` 启动，页面存在密码输入框（包裹在 `.pw-input-wrap` 内），用户点击眼睛按钮使 DOM `input.type` 从 `'password'` 变成 `'text'`。
- **复现步骤**：将密码框切为明文 `type="text"`（值如哨兵秘密字符串），请求 `GET /agent/state`（旧版无鉴权时连 token 都不用），检索返回 JSON 是否含该秘密值。
- **实际与预期**：原 `stateInPageScript` 仅用 `inp.type === 'password'` 判断是否脱敏——一旦眼睛切为 `type="text"`，`tree` 的 `text` 和 `formFields` 就会包含密码明文。预期：**只要这个输入框本质上是密码输入框（即使当前正处于显示状态），调试接口的 state 就绝不返回明文**，只报 `value_length` / `{ masked: true, length }`。
- **影响范围与频率**：开启调试接口期间用户一旦点眼睛看密码，同机任意带 token 的调试调用（或旧版未鉴权时的本机脚本）立刻读到明文密码；100% 复现。严重度 高 / High（若叠加旧版无 token 可升 Critical；本轮上线前已修，实际未流入用户正式使用），按 P0 安全口径处置。
- **根因与修复**：在页面侧脚本新增 `isPwInput(el)` 判定：`el.type === 'password' || !!el.closest('.pw-input-wrap') || 所属 label 文本含「密码」`。`tree`（`text` 置空、只留 `value_length`）、`formFields`（只返回 `{ masked: true, length }`）和 `set_text` 返回值统一使用 `isPwInput`。
- **证据**：专项用例 `AG-04B` PASS：实测 DOM 中密码框已被切为 `type='text'` 且 `value` 为秘密哨兵值时，`/agent/state` 完整 JSON 中不含该秘密字符串（截图与结果在 `evidence\postfix-agent-bridge\results.json`）。
- **待确认信息**：无。

---

#### N-03【中 / Medium，P1】`invokeAction` 漏写 `return result` 导致所有同步调用返回 `result: null`（假成功空数据）

- **环境与前置**：调用 `POST /agent/invoke`（`async` 未设为 true）执行任意有返回值的动作，如 `get_sync_state`、`list_vaults`、`click_control`。
- **实际与预期**：`invokeAction` 内部 `Promise.race([executeActionCore(...), timeoutPromise])` 算出了 `result` 并存进 `task.result = result`，但 `enqueue` 回调末尾**忘了 `return result`**，导致 HTTP 响应是 `ok: true` 而 `result` 恒为 `null`。预期同步调用原样返回动作结果。
- **影响范围与频率**：所有同步 `invoke` 调用 100% 返回 `null`（只有后台异步任务对象 `task.result` 里有值）。开发时另一个 AI 同步调 `get_sync_state` 会一直拿到 `null` 无法读取同步状态。严重度中 / Medium（严重影响调试接口可用性），P1。
- **根因与修复**：在 `src/main/debug-bridge.ts` `invokeAction` 的队列任务函数末尾（`if (!controller.signal.aborted ...)` 块后）补上 `return result`。
- **证据**：修复前黑盒中 `AG-04`、`AG-10` 及同步套件 `get_sync_state` 共 7 处因拿到 `null` 而失败（留存在 `evidence\postfix-agent-bridge\results.prev-*.json`）；补上后相关用例全部转 PASS。
- **待确认信息**：无。

---

#### N-04【中 / Medium，P1】参数类型校验把数组判成非 `array`，`batch` 报出自相矛盾错误「期望 array，收到 array」

- **环境与前置**：调用 `action: "batch"`，传 `params: { actions: [...] }`（合法数组）。
- **实际与预期**：`validateParams` 用 `typeof v !== p.type` 统一判断类型——JavaScript 数组的 `typeof` 是 `'object'`，不等于 `'array'`，因此所有 `batch` 请求 100% 报 `参数「actions」类型错误：期望 array，收到 array`。预期 `array` 用 `Array.isArray` 判断，`object` 排除数组，`number` 同时校验 `Number.isFinite`（拒 `NaN`/`Infinity`）。
- **影响范围与频率**：`batch` 动作完全无法调用（100%）。严重度中 / Medium，P1。
- **根因与修复**：`debug-bridge.ts` `validateParams` 按 `number`（含 `Number.isFinite`）、`array`（`Array.isArray`）、`object`（`typeof === 'object' && v !== null && !Array.isArray(v)`）分支校验。
- **证据**：`AG-06` 中包含 `batch` 调用断言，修复后 `AG-06` PASS（`results.prev-*.json` 保留了修复前的报错文本）。
- **待确认信息**：无。

---

#### N-05【高 / High，P1（回应用户实测投诉①）】API 点出弹窗后不关闭，后续操作被干扰甚至卡死；部分打开动作返回「假成功」

- **环境与前置**：通过 HTTP 调试接口连续执行 UI 操作。
- **复现步骤**：
  1. 用 `/click` 或 `/agent/invoke click_control` 打开一个弹窗（如设置弹窗或新建分类弹窗），不关它，接着点背景上的按钮或打开另一个弹窗。
  2. 在**还没有任何分类**的保险库里调用 `open_new_entry`，观察接口返回值。
  3. 在表单校验失败（必填项为空）时点提交，观察 `submit_form` 返回值。
  4. 当前停在某个保险库内部页面（不在首页），调用 `open_vault` 想切到另一个库、或调 `open_settings`（齿轮按钮只在首页有）。
- **实际与预期**：
  - 用户实测投诉现象属实：旧版 `/click`、`/tap`、`/act` 没有弹窗遮挡判断，可以把弹窗点出来却不关，或在弹窗背后乱点叠出多层弹窗（用户肉眼可见一堆弹窗开着后脚本继续乱点）。
  - 黑盒还发现三个同源假成功/卡死：① 空库点新建密码项页面只 toast「请先新建一个分类」，弹窗根本没开，接口却可能报成功；② `submit_form` 原逻辑是 `ok: closed || !toast`——**弹窗没关且没弹 toast 时也返回 `ok: true`**；③ `open_vault`、`open_trash`、`open_settings` 只认当前 DOM，人已经在别的库里或弹窗开着时直接找不到按钮失败。
  - 预期：有弹窗时禁止点穿背景；打开新弹窗前检查已有弹窗；弹窗没真开/表单没提交成功必须如实报错；跨页/跨库操作自动导航或支持 `force` 清理后强开。
- **影响范围与频率**：连续 API 驱动 UI 时高概率触发，后果是脚本陷入「点了没反应 / 越点弹窗越多」的死循环。严重度 高 / High，P1。
- **根因与修复**（全部在独立 `debug-bridge.ts` 中实现，不改业务页面逻辑）：
  - 页面侧统一弹窗守卫：有 `.modal.show` 存在时，背景控件点击/输入一律拒绝返回 `MODAL_BLOCKING`（附带当前弹窗标题列表）；旧 `/tap` 也检查命中点必须在顶层 `.sheet` 内，否则返回 `MODAL_BLOCKING`。
  - 提供 `close_top_modal`（一次关一层，优先点关闭按钮或派 Esc）、`close_all_modals`、`reset_ui`（关净弹窗 + 清空搜索框 + 收起详情）语义动作。
  - `ensureNoModalUnlessForce`：打开类动作默认遇到已开弹窗抛 `MODAL_ALREADY_OPEN`（提示先关或传 `force: true`）。
  - `requireModalOpened(what)`：执行打开动作后轮询确认弹窗真的打开（约 1.8s 超时），否则抛 `MODAL_NOT_OPENED`，错误消息自动附上页面当前 `toast`（例如「请先新建一个分类」）与下一步 hint。
  - `submit_form` 改为严格 `ok: closed`：只有弹窗关闭才算成功。
  - 跨页导航 `navigateToVaultInternal(vid, entryPassword, force)`：`open_vault` 支持 `vault_id` 或 `name`、`entry_password`（自动填「输入进入密码」门禁并点「进入」）与 `force: true`（先 `closeAllModalsInternal` 再执行）。若当前在别的库里，先点「锁定」回首页，再点对应 `.vault-card[data-vault-id=...]`；`open_trash`、`open_new_entry` 支持 `vault_id`、`entry_password`；`open_settings` 若不在首页先安全回首页再点 `button.gear[title="设置"]`。
- **证据**：`AG-06` PASS：`modalBlockingEnforced: true`、`noStackOnDupOpen: true`、`closeTopOneAtATime: true`、`finalModalCount: 0`（结束时弹窗完全清零）；`AG-09` 与全量回归结束时 `finalModalCount: 0`。同时黑盒 `AG-04` 用真实表单 `fill_form` + `submit_form` 完成 CRUD 全过。
- **待确认信息**：无。

---

#### N-06【高 / High，P1（回应用户实测投诉②）】API 连点没有 sleep 缓冲导致「狂闪」，旧端点绕过队列并发穿插点击、`fill_form` 字段互相覆盖

- **用户原话要求**：「你在用内部API直接对按键操作的时候，我发现了点问题，竟然没有sleep这种缓冲，不停地狂闪，那还得了！至少也得缓冲个10ms吧，要考虑到有些东西加载完，有些东西没加载完」。
- **根因排查（源码实证，非猜测）**：
  1. 旧版 `/click`、`/clickTestId` 直接执行 `runInPage(clickInPageScript(...))` 后**零 sleep 立刻返回**；`/tap` 在同一个微秒里连发 `mouseDown` 和 `mouseUp`，浏览器/界面事件容易漏或叠加。
  2. 更关键的是 `/click`、`/tap`、`/eval`、`/act` **都没有进入 `enqueue` 串行队列**——AI 若同时或快速连发 HTTP 请求，这些调用会直接并发穿插到 `/agent/invoke` 和 `batch` 中间同时点击，瞬间多个地方一起跳，看上去就是「狂闪」。
  3. 即使进了 `enqueue` 队列，旧 `enqueue` 也只是 Promise 首尾相接，**前一个 Promise resolve 到下一个开始之间间隔为 0ms**，不给 React 渲染和 CSS 弹窗滑入动画留时间——点在半路上的按钮或动画中的遮罩上。
  4. `fill_form` 原先 for 循环连续 `setNativeValue` 赋值多个字段、字段之间 0ms 等待，React 同一事件批次内多个受控组件 `setState` 可能用到旧闭包值互相覆盖。
- **修复方案**（集中在 `src/main/debug-bridge.ts`，开闭原则隔离）：
  - **所有入口进同一串行队列**：`/agent/invoke`（含 `batch`）、`/agent/record` 回放，以及旧端点 `/click`、`/clickTestId`、`/tap`、`/eval`、`/act` 全部走同一个 `enqueue`。
  - **节流层 `runWithPacing`**：硬编码底线 `MIN_ACTION_BUFFER_MS = 10`（毫秒）。内部计时器留出 2ms 精度余量，确保从外部观测相邻动作间隔真实 ≥10ms；**即使调用方恶意传 `settle_ms: 0` 和 `wait_ready: false` 也突破不了 10ms 硬底线**。
  - **UI 加载稳定等待（解决「有些加载完、有些没加载完」）**：UI 动作默认 `wait_ready: true`，点击前先执行页面侧 `waitUiReadyInPage`——等 `.loading-screen` 启动加载层消失，并对顶层 `.sheet` 的 `getBoundingClientRect()`（位置与宽高）和 `opacity` 连续采样，直到连续多次读数稳定才动手（不再点在滑入动画中途的弹窗上）。
  - **动作后稳定缓冲**：UI 动作完成后默认再等 `settle_ms`（默认 100ms，`SQUIRREL_DEBUG_UI_SETTLE_MS` 可设全局默认 10~5000ms），等 React 渲染落盘后再返回响应。非 UI 动作间隔由 `SQUIRREL_DEBUG_ACTION_GAP_MS` 控制（默认 25ms，最小 10ms）。
  - **`batch` 支持 `settle_ms` 与 `wait_ready`**：默认每个子动作后停 100ms（最小 10ms）并等界面就绪。
  - **`fill_form` 字段间隔 `field_interval_ms`**：默认 25ms、最小钳制 10ms（传 `1` 也会被抬到 10ms），每个字段赋值完等一段时间让 `onChange` 与渲染完成再填下一字段。
  - **`/tap` 按压间隔与遮挡保护**：`mouseDown` 后 `await sleep(15)` 再 `mouseUp`，并加 `.sheet` 内命中检查；不调用 `win.focus()` 抢用户焦点。
  - **自描述透明**：`/agent/manifest` 新增 `interaction_pacing` 字段，把节流参数、底线和弹窗处理规则公开给所有调用方，方便另一个 AI 知道有这层保护。
- **黑盒实测结果（`AG-10` PASS，3.94s）**：
  - Node 侧 `Promise.all` **故意同时并发 8 个** `invoke click_control`（且每个都传 `settle_ms: 0`、`wait_ready: false`），8 次 DOM `.cat` 点击全部发生，实测相邻点击间隔 `[154.7, 154.9, 154.6, 156.1, 155.6, 154.6, 155.7]` ms，最小间隔 `154.6ms`（远大于 10ms 底线，因为默认 stable 采样加上最小间隔共同保证了平滑节奏，绝不狂闪），8 次总耗时 `1238ms` 证明严格串行。
  - `fill_form` 传 `field_interval_ms: 1` 被强制抬到 `10ms`（返回 `fieldIntervalApplied: 10`），「标题」与「账号」实测值为 `{"title":"AG10标题不丢字","account":"ag10_user_keep"}` 精确无覆盖。
  - `/tap` 点弹窗背后的背景坐标返回 `MODAL_BLOCKING` 且弹窗仍然保持打开（`modals.count === 1`）；点 `.sheet` 内输入框坐标则正常点击成功。

---

#### N-07【中 / Medium，P1】调试接口密码/动作脱敏与跨进程隔离补强（同源安全补强汇总）

- **事实**：原 `debug-bridge.ts` 初版是 7 个左右免 token 的简单 GET/POST 端点，含 `/eval?js=...` 任意执行 JS 端点无鉴权。本轮将其整体升级并按 skill 加固：
  - 除 `/ping` 与 `/agent/manifest` 外**全部强制 token**（`Bearer` / `X-Debug-Token` / `?token=`），拒绝非本端口 `Origin`（HTTP 403 `FORBIDDEN_ORIGIN`），不发 CORS 允许头。
  - 动作参数进入任务列表 `/agent/tasks` 与审计 `/agent/audit` 前经 `redactParams` 脱敏（`password`、`entry_password`、`secondary_password`、`entryPassword`、token 等键的值替换为掩码摘要）。
  - 业务本地 HTTP API 的磁盘审计 `audit/api.jsonl` 只记方法/路径/成败，不含密码与账号。
  - 发现文件 `debug-bridge.json` 权限 `0o600`，正常退出只删除自己 `instance_id` 匹配的文件（避免双开实例 A 退出时误删实例 B 的发现文件导致另一个 AI 连错实例）。
- **证据**：`AG-02`、`AG-03`、`AG-08`、`AG-09` 全部 PASS。`AG-08` 实测：`memoryAuditRedacted: true`、`diskAuditClean: true`、`stateAndLogsClean: true`（内存审计、磁盘审计、state 与日志均无密码明文与 token）。

---

### 4.D 测试夹具问题与软件缺陷区分清单（避免把脚本自己的错报成软件 bug）

`independent-testing` 与 `ui-test-playwright` 要求诚实区分「夹具准备失败」与「产品缺陷」。本轮有数次黑盒失败根因出在测试脚本自身的假设错误，产品代码本身没有该缺陷，如实列出：

| 测试脚本遇到的问题 | 根因归属 | 处理方式与验证 |
| --- | --- | --- |
| 初测 P0-06、部分填表超时；首轮 `qa-postfix-func` 11 项全 FAIL 的记录（`postfix-functional-fixture-pass1`） | **夹具定位器/假设不匹配**：label 实际叫「保险库名称」（不是「库名称」）、设置开关是无文本的 `button.switch`（不是文字按钮）、preload 没有 `listCategories` 方法（要用 `getVault(vid).data.categories`） | 核对真实 DOM 与 preload API 后修夹具；修正后同一软件代码下 11/11 PASS。首轮夹具失败 13 个文件原样保留在 `postfix-functional-fixture-pass1\` |
| `openExternal` 非白名单测试报「未抛异常」 | **夹具断言假设错**：`openExternalSafe` 设计为返回 `Promise.resolve({ ok:false, message:'不允许打开非 http(s) 链接…' })` 而不是 reject | 改为断言「resolve `{ok:false}` 且 `shell.openExternal` 零调用」，软件行为本身正确 |
| 同步测试导入包全被报「导出包缺少版本链」 | **夹具构造错**：测试把 `versions` 写成了数组 `[]`，而协议 `validatePackage`（`sync.ts` 第 85 行）要求非数组对象字典 `{ [versionId]: EntryVersion }` | 夹具为测试条目补齐合法的 `Entry` 字段与 `versions` 对象字典后，导入与双向同步立即通过（`S-02`/`S-03`/`S-04` 全绿） |
| 对端手机主动 `receive` 时线上帧不含 `vaultId` 字段 | **对协议源码理解偏差**：`chooseAction('receive', vaultId)` 线上发 `{type:'action', action:'receive', vaultId: undefined}`，`JSON.stringify` 会丢弃 `undefined` 键，本地 `sess.vaultId` 记目标库——这是既定协议设计 | 测试按真实线上协议模拟（区分 PC 主动 receive 与对端主动 receive 的源/目标库语义），核对 `sync.ts` 第 757、762–764 行确认逻辑自洽，`S-03`/`S-04` 通过 |
| 早期 fake `adb.exe` 用「复制 node.exe + `NODE_OPTIONS=--require`」失效 | **夹具实现方式不可行**：Node 会把 `devices` 当脚本绝对路径解析，`a[0]==='devices'` 匹配不上；带 `-s serial` 时 `-s` 又被 Node 当非法命令行参数拒绝 | 改用 Windows 自带 .NET `csc.exe` 编译独立原生 `FakeAdb.exe` 放到隔离目录 `platform-tools/adb.exe`，用 `ANDROID_HOME`/`ANDROID_SDK_ROOT` 指向它，不碰真 adb 与 `D:\ADevStack` |
| `AG-09` 不抢焦点源码正则初跑误判 | **夹具正则误匹配注释**：正则扫源码文本时命中了注释里解释「不调用 `win.focus()`」的字样 | 测试先剥离源码注释再匹配代码调用，同时黑盒实测窗口焦点未被抢占（`noFocusSteal: true`） |
| 安全洪泛测试中 48MB 客户端 `sock.write` 全发完却显示未断开 | **测试客户端未遵循 TCP 背压**：客户端不检查 `write()` 返回的 `false`、不等 `drain`，把 48MB 全塞进本地 Node 用户态写队列，`sentBytes` 统计的是本地排队字节而非服务端实收字节，服务端发的断开/RST 被客户端未发完的大队列延迟感知 | 改为标准背压 `if (!sock.write(chunk)) await once(sock, 'drain')`（配合 `close/error` 事件），字节归因立刻准确，稳定测出服务端精确在 35MiB 断开 |
| `SEC-04-05` RSS 单点采样偶发报 +162MB/+345MB | **早期夹具度量不稳定**：洪泛后只 sleep 500ms 单点采 RSS，V8 外部 Buffer 内存回收时机与上一轮未发完的客户端缓冲导致单点读数噪声大 | 先保留各次历史 `results.json` 到 `postfix-security-fixture-history\`，改用「32MiB~38MiB 精确字节截断断言 + 连续 3 轮第 3 轮较第 1 轮 RSS 增量 <40MB」双指标；期间确实据此抓出了 `Buffer.concat` O(n²) 分配放大的**真实服务端缺陷**（见 S-04），改成零拷贝 `lineParts` 后 RSS 增量降到 +30/+33MB 并 5 连跑全稳 |

---

### 4.E 已核销误报与另一 AI 基线 `31b387f` 已修项说明

1. **确认为误报或不成立并已洗清的点**：
   - 历史版本回滚/新建节点链规则：`qa2b-subchecks` 实测 API 新建产生 `source: create/api` 节点、回滚追加 `rollback` 节点且恢复后账号与密码与 v1 一致（`afterRollbackPasswordMatchesV1: true`，链 `["create","api","api","rollback"]`），版本链核心算法无逻辑错误；初测 F 失败的主要是**预览 UI 明文无掩码/复制与备注定位器**而非链算法本身。
   - `setWindowOpenHandler` 对 `window.open` 的协议白名单末环拦截有效（`SEC-06a` 初测中 `pwned=0`、`openExternal=[]` 已证明），本轮进一步在数据落库前把脏 URL 洗成空字符串。
   - 16:9 窗口最大化稳定态与最小 960×540 布局：初测 `G-14` 本身 PASS（最大化稳定后比例 1.778125 无重叠，960×540 下 `docScrollW=960` 无横向滚动溢出；早期过渡帧拍到的空白为动画中帧，静止截图正常，截图 `g14-maximized-settled.jpg`）。
2. **另一 AI 合并到基线 `31b387f` 时已经修好、本轮只做回归确认的成果（如实归属）**：
   - 密码表单与详情默认掩码 + 眼睛显隐组件（`PasswordFormInput` 等）、20 位密码生成器；
   - 账号/密码/二级密码复制按钮与 toast、头像裁剪压缩与内置软件 Logo、晨雾 `aurora` 背景配色与主题切换（`flow`/`nebula`）；
   - 自动弹出附近设备抽屉与两个直观同步按钮「从电脑同步到手机」「从手机同步到电脑」的基础 UI、库卡「N 个密码项」副标题；
   - 基础版本链与 CRUD、Batch 批量接口（skip/overwrite/失败隔离）、`audit/api.jsonl` 审计日志、写前 20 份备份机制。
   - 这些项均在本轮最终全量黑盒（`F-01`~`F-11`、`S-01`~`S-02`）上**由本助手重新黑盒复跑通过**。

---

## 5. 发布建议

- **PC 本地软件包与内嵌调试接口本身：建议允许合并交付（`quality_status = PASS` 限已测范围）**。理由：
  - 初测 11 项已实锤安全利用（含跨站偷密码/改密码、未配对 TCP 远程写库并链式删除外部目录、路径穿越任意写、损坏覆盖丢全部密码等 P0 漏洞）**全部封堵并复测通过**；
  - 用户最关心的可用性功能（回收站真能找回密码、密码默认掩码+眼睛+一键复制、30 秒真清剪贴板、官网复制+跳转、跨分类搜索+Ctrl+K、历史版本掩码+差异高亮、头像裁剪压缩与 Logo、晨雾底色、自动抽屉与两同步按钮、不叠窗不乱弹）在真实 Electron 构建产物上全部黑盒通过；
  - 内嵌 AI 调试接口已完成 skill 升级、用户反馈的「弹窗不关卡死」和「连点狂闪」两项实测痛点修复，并附带 11 项专项自验全绿与一份经实跑验证的接口文档。
- **合入远程 / 对外发版前的两个前提建议（非代码阻塞，属流程完整性建议）**：
  1. 因手机端另一 AI 在其侧也做了大量测试与修正，合并双方提交后做一次**真机 WiFi + USB 各一轮的双向同步冒烟联调**（关闭 `NOT_RUN` 缺口）。通过前建议对外表述为「PC 本机功能与安全验收通过、协议级同步验证通过」，而不要提前宣称「真机 WiFi/USB 全场景零问题」。
  2. 本次修复已本地提交为 `d7b9e77`，**尚未 push**；如需推送远程仓库，请用户确认后再执行 `git push`。
- **发布包安全建议（可选加固）**：若正式对外发布安装包，建议打包流程物理剔除 `debug-bridge` chunk（默认关闭已有，剔除更彻底）；升级 `electron-builder` 依赖以清理 8 项 dev 构建链漏洞告警。

---

## 6. 下一步动作

| 优先级 | 事项 | 责任人 | 关闭条件 | 所需证据 |
| --- | --- | --- | --- | --- |
| P1 | 合并手机端最新提交后做**真机 WiFi** 联调冒烟：自动弹抽屉、两台设备 USB+WiFi 是否合并逻辑正确、点「从电脑同步到手机」「从手机同步到电脑」各 1 次并核对两边库内容 | `UNASSIGNED`（建议由用户协调两位 AI 或主控 AI） | 真机 WiFi 双向各成功一次，无重复卡片、无丢密码、无目标库错乱 | 两端真机画面截图 + 同步 `summary` 日志 |
| P1 | 插数据线做**真机 USB** 联调冒烟：连接与断开横条显示、ADB forward 隧道恢复、双向各同步 1 次 | `UNASSIGNED` | 横条显示「数据线直连 · WiFi 已合并」，双向同步完成且数据一致 | 两端真机截图 |
| P2 | 核对安卓仓 `SyncManager.kt` 收到对端 `action=receive`（带 `vaultId`）时是否优先导出该指定源库而非默认最新库（若已一致则直接关闭） | `UNASSIGNED`（手机端开发/AI） | 代码确认或真机指定非最新库拉取成功 | 对应源码行或真机测试结果 |
| P2 | 由用户决定是否 `git push` PC 仓 `main`（`d7b9e77`） | 用户（或用户授权后本助手执行） | 用户明确确认推送 | 远端 `main` commit 哈希 |
| P3 | 可选：发布打包时物理剔除 `debug-bridge` 懒加载 chunk，并规划 `electron-builder` 依赖升级消除 8 项 dev audit 告警 | `UNASSIGNED` | 发布包内无 `debug-bridge-*.js` 且 `npm audit --omit=dev` 保持 0 | `npm audit` 输出与打包 `files` 列表 |

---

## 7. 证据分层

### 7.1 已确认事实（输入与工具证据直接支持）

#### 7.1.1 版本、命令、退出码与构建产物哈希

- **Git 状态**：主仓 `main`，`baseGitHead = 31b387fc79295937674687b13026b27912ce8630`，最终提交 `finalCommit = d7b9e77e3f6c5f1e967fe00da35ccc560862c493`，`git status --short` 为空，验收期间使用的临时 worktree（原位于 `PC验收\worktrees\pc-qa`）确认干净后已通过 `git worktree remove` 移除。remote 为 `https://github.com/JinTongXue-git/squirrel-pc.git`（未 push）。
- **执行环境**：Windows MECHREVO（环境 `client:582478:4364386301404164`），PowerShell 7.6.4，Node `v24.18.0`（绝对路径 `D:\ADevStack\Node\node-24.18.0\node.exe`），每次运行均设置 `$env:QA_APP_DIR = 'D:\programdata\尼玛管理器开发空间\squirrel-pc'`。
- **最终回归命令（在同一 `out/` 产物上串行执行）**：

  ```powershell
  $env:Path = 'D:\ADevStack\Node\node-24.18.0;' + $env:Path
  $env:QA_APP_DIR = 'D:\programdata\尼玛管理器开发空间\squirrel-pc'
  # 构建（修改 src 后执行）：node node_modules\electron-vite\bin\electron-vite.js build   → exit 0
  # 类型与单测：node node_modules\typescript\bin\tsc --noEmit（exit 0）；node node_modules\vitest\vitest.mjs run（exit 0，45/45）
  # 四套黑盒（工作目录 squirrel-pc\docs\验收\scripts）：
  node qa-postfix-func.mjs    # exit 0，11/11，runId = postfix-functional-2026-12-25T16-42-05-901Z
  node qa-postfix-sync.mjs    # exit 0，5/5，  runId = postfix-sync-2026-12-25T16-42-41-989Z
  node qa-postfix-agent.mjs   # exit 0，11/11，runId = postfix-agent-bridge-2026-12-25T16-42-53-951Z
  node qa-postfix-sec.mjs     # exit 0，8/8，  runId = postfix-security-2026-12-25T16-43-20-147Z
  # 安全额外稳定性测试：连续单独运行 qa-postfix-sec.mjs 5 轮，SEC_RUN_1..5_EXIT 全为 0，每轮 SEC SUMMARY pass=8 fail=0
  # 官方 Electron 内置安全警告：node docs\验收\scripts\run-builtin-warns.mjs → exit 0，BUILTIN WARNS COUNT: 0
  ```

  （注：四套黑盒运行在 commit `d7b9e77` 前的同一源码工作树上执行，跑完后**未再改动任何 `src/` 代码**直接按 26 个显式路径 commit，因此 `out/` 构建产物与 commit `d7b9e77` 内容一一对应。）

- **最终构建产物 SHA-256（记录于 `evidence\final-regression\manifest.json`）**：

  | 产物相对路径 | 大小 | SHA-256（大写十六进制） |
  | --- | --- | --- |
  | `out\main\index.js` | 117.39 kB（构建日志） | `A7AB4C44D3172F8FA7AB21C9F2CCAE624700B08D7C2E278B9CC8E86C0EFAE49A` |
  | `out\main\chunks\debug-bridge-oqFGuJtU.js` | 137.19 kB | `58EE6BF21F1C8097954DEDE134E695450EE254522F739900D31106A6F3004D11` |
  | `out\preload\index.js` | 3.32 kB | `00CCB69AB2535170EA7F14CEEC93A078704CA2FE465054373D935B38E306E2FC` |
  | `out\renderer\index.html` | 0.71 kB | `1EAA11DCBAB52BAAF23BE72DCBF72BE3423FE4038F931836D8BC68C751E450AC` |
  | `out\renderer\assets\index-Dow2wiiw.js` | 729.41 kB | `C64B8AD3F2DC1404CBA8E87925103E682F62A6D8E6727E9406D85843AF1833D0` |

#### 7.1.2 安全红线与环境基线核对（`evidence\final-regression\redline-check.json`）

- **测试隔离与自启**：harness `launchApp` 对所有测试实例将窗口设为 `opacity = 0` 与 `setIgnoreMouseEvents`（不干扰用户屏幕，截图走 `own_surface` 合成器帧不受影响），并在主进程 mock 了 `app.setLoginItemSettings`/`getLoginItemSettings`（仅记录到内存数组 `globalThis.__qa.loginItemCalls`）以及 `dialog`、`shell.openExternal`——绝不写真实自启注册表、不弹系统对话框打断用户。`F-11` 验证自启开关逻辑触发时仅写内存 mock，`registryTouched: false`。
- **网卡未改**：测试前后 `Get-NetAdapter` 名称/状态/速率/MAC 与 `evidence\baseline\environment-before.json`（采集于 `2026-12-25 22:50:34`）`Compare-Object` **差异数为 0**（`adapterConfigUnchangedVsBaseline: true`），全程未执行任何改网卡 IP/开关网卡命令。
- **自启注册表未写**：`HKCU:\Software\Microsoft\Windows\CurrentVersion\Run` 中与 `squirrel`/`nima`/`vault`/本应用路径相关的项数量为 **0**（只有系统原有的 OneDrive、Notion、百度网盘等用户软件项）。
- **真实密码数据目录未碰**：`%APPDATA%\SquirrelVault` 不存在（从未在真实环境创建）；`%APPDATA%\NimaVault` 下所有 JSON 数据文件（`meta.json` `2026-12-16`、`settings.json` `2026-12-22`、`vault.json` `2026-12-16`、`vaults.json` `2026-12-24`）修改时间均早于本次测试开始时间，`nimaVaultJsonModifiedDuringQA: []`（空）。
- **运行时工具与系统配置未动**：`D:\ADevStack` 全程只读（只用其中 Node 绝对路径）；未改系统 `PATH`（只在单次 PowerShell 进程内前置 `$env:Path`）、未改 `.npmrc`（`npm audit` 用临时命令行参数 `--registry` 和指向 D 盘测试目录的 `npm_config_cache`）；未手动运行真 `adb` 命令（fake adb 通过独立临时 `ANDROID_HOME` 注入）；未改 `squirrel-android` 仓库任何文件。
- **残留进程与临时文件清理**：收尾时 `Get-CimInstance Win32_Process` 过滤 `--user-data-dir` 指向验收临时目录的测试进程数为 **0**；38470~38640 端口段无残留测试监听；验收临时目录下 64 个临时测试子项（含 fake-adb 编译目录与 npm-cache）已全部删除（剩余 0 项），验收证据已归档保留在 `docs\验收\evidence\`。

#### 7.1.3 静态扫描最终输出明细（`evidence\static-scan-final\`）

- `tsc.log`：空输出（0 错误），exit 0。`vitest.log`：6 个测试文件全过（`cropRect.test.ts` 4、`password.test.ts` 2、`avatar.test.ts` 4、`merge.test.ts` 7、`service.test.ts` 10、`hardening.test.ts` 18），45/45，exit 0。
- OpenGrep（`scan --config semgrep-electron-rules-v3.yml --json -o opengrep-local.json`，exit 0）仅 1 命中：
  - `electron-net-fetch-path-to-file-url`，`src\main\index.ts:85`：对应 `nima-video://` handler 里的 `net.fetch(pathToFileURL(abs).toString())`。上方第 80 行已有 `allowedVideoPaths.has(videoKey(rawPath))` 白名单 + 视频扩展名正则双重 403 拦截，属**已加白名单缓解的规则模式命中**（初测同规则报 4 条：CORS `*`、`bypassCSP`、`sandbox:false`、本项，其余 3 条均已消除）。
- Electronegativity（`node ...\electronegativity\dist\index.js -i <pc>\out -o electronegativity.csv`，exit 0）共 3 行：
  1. `CSP_GLOBAL_CHECK`（severity `LOW`，confidence `FIRM`）：`out\renderer\index.html` 的 CSP 为 `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' nima-video: blob:; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`。`script-src` 已无 `unsafe-eval`（因此 Electron 官方 CSP 警告从 1 降为 0），残留 LOW 是因为 React 组件大量内联 `style={{...}}` 需要 `style-src 'unsafe-inline'`。
  2. `OPEN_EXTERNAL_JS_CHECK`（severity `MEDIUM`，confidence `TENTATIVE`）：`out\main\index.js:2162` `await electron.shell.openExternal(u.toString())`——该行位于 `openExternalSafe` 内，执行前已强制 `u.protocol` 仅允许 `http:` / `https:`（`F-04` 验证非 http(s) 直接拒绝且不调用）。
  3. `OPEN_EXTERNAL_JS_CHECK`（severity `MEDIUM`，confidence `TENTATIVE`）：`out\renderer\assets\index-Dow2wiiw.js:12607` `window.nima.openExternal(rawUrl)`——渲染层调用的是 IPC 桥接方法，主进程入口同样汇入 `openExternalSafe` 白名单校验，并非裸调 `shell.openExternal`。
  - 初测 3 条中的 `CSP_GLOBAL_CHECK (No CSP)` 和 `PERMISSION_REQUEST_HANDLER_GLOBAL_CHECK` 已通过补充完整 CSP 和 `session.defaultSession.setPermissionRequestHandler(... callback(false))`、`setPermissionCheckHandler(() => false)`（默认全部拒绝摄像头/麦克风/通知等权限，`src\main\index.ts:72-73`）消除。Electronegativity 规则含义与评级参考官方仓库 Electronegativity（doyensec）。

#### 7.1.4 内嵌 AI 接口 skill 第 8 节验收清单逐条自查

依据用户 skill《应用内嵌AI接口》（`C:\Users\32092\.agents\skills\应用内嵌AI接口\SKILL.md`）第 8 节 6 条清单逐项核对：

| # | skill 验收条目 | 自查结论 | 证据与诚实边界说明 |
| --- | --- | --- | --- |
| 1 | 界面上每个按钮/菜单项都能在 manifest 找到对应动作（做不到的写明原因） | **基本满足（含已说明原因的补充机制）** | `/agent/manifest` 提供 **80+ 个语义动作**（覆盖库/分类/条目 CRUD、版本、回收站、设置、头像、剪贴板、同步全部动作、抽屉开关与帮助、搜索/排序/显隐/复制/跳转、窗口控制、导航与弹窗管理），并对**其余未单独定制语义 id 的界面按钮**提供通用 `click_control`（按文字 / `data-testid` / CSS 选择器点击真实 DOM 按钮）、`set_text`、`fill_form`、`press_button_in_modal`、`press_key`（快捷键）覆盖。做不到为每个细小微按钮（如某个一次性确认框里的第 3 个链接按钮）都定制独立动作 id 的原因是保持 manifest 精简语义化、避免动作表膨胀；这些按钮通过 `click_control` 直接触发真实按钮 `.click()` 回调，与人工点击完全同一条处理路径。数据 CRUD 类语义动作直接调用与 UI 共用的 `VaultService`/`SyncService`（单一事实来源，符合 skill §3.1）。 |
| 2 | 窗口被完全遮挡时截图正确；最小化/后台时能拿到或明确报错 | **满足（实测通过）** | `source: 'own_surface'` 使用 Electron 窗口自身渲染合成帧（`capturePage`），不抓屏幕像素，因此**被其他窗口盖住也能正确取图**（`AG-05` 截图返回 `source: "own_surface"`、`occluded` 元数据字段，遮挡下帧哈希与参照帧一致、非启动页旧帧——见 `evidence\screenshots\AG05-own-surface-modal-open-frame.png`）。窗口最小化时自动执行恢复取景并在结果中返回 `restored_from_minimized: true`（`AG-05` 实测 `minimizedAutoRestored: true`）；若拍到纯色空帧则返回 HTTP 503 `EMPTY_FRAME` 明确报错拒绝给空白图。 |
| 3 | screenshot 至少支持 png/jpeg/webp，且支持 binary/base64/path/url 四种返回 | **满足（超额通过）** | `format` 支持 `png` / `jpeg`（含 `jpg`）/ `webp`（`raw` 原始像素也支持），`as` 支持 `binary` / `base64` / `data_uri` / `path` / `url` 五种像素形态，另加 `raw` / `tree` / `diff` / `hash` / `palette` 结构化形态（`ocr`、`describe` 明确返回 `capability_not_supported`）。`AG-05` 实测矩阵：`png/binary: 187475B`、`jpeg/binary: 85515B`、`webp/binary: 41842B`，且三种格式各自的「其余 4 种 `as`」全部 OK（`matrixCount: 6` 全通过，`webp` 魔数 RIFF/WEBP 验证为真，非伪改扩展名）。响应头含 `X-Frame-Id`、`X-Width`、`X-Height`、`X-Dpi`、`X-Occluded`、`X-Mime`、`X-Sha256`、`X-State-Version`。 |
| 4 | 能查：当前页、弹窗、忙闲、错误、`state_version` | **满足** | `GET /agent/state` 返回当前页/视图标识与 `vault_id`、`modal` 与 `modals`（数量、标题、栈顶信息）、toast（最近错误/提示文案）、`busy` / 队列忙闲标识、`state_version`（单调递增，`AG-04` 断言 `state_version` 递增通过）及控件树 `tree` 与表单字段摘要 `formFields`（密码永不明文）。另有 `/agent/errors` 直接返回最近 50 条错误日志。 |
| 5 | token 鉴权、危险动作标记与确认、发布版关闭开关、审计日志齐全 | **满足（附 1 条打包建议）** | 鉴权：`AG-02` 验证除 `/ping` 和 `/agent/manifest` 外全部需 token（三种传法），Origin 非本端口一律 403；token 存于权限 `0o600` 的发现文件。动作分级：manifest 每个动作带 `level: safe/normal/danger` 与 `danger` 布尔字段，`AG-07` 验证 `danger` 无 `confirm:true` 返回 `DANGER_CONFIRM_REQUIRED` 不执行、`dry_run:true` 无副作用免确认。关闭开关：`SQUIRREL_DEBUG_API === '1'` 才动态 `import()`，默认关闭且懒加载独立 chunk（`AG-01` 验证默认不挂载、不写文件、不开端口；发布包磁盘 chunk 剔除建议见 3.2 节）。审计日志：`/agent/audit` 内存环形审计（脱敏参数摘要、耗时、结果）与业务本地 API 的磁盘 `audit/api.jsonl`（不含密码账号）在 `AG-08` 验证不含密码明文与 token。 |
| 6 | 不抢焦点、不依赖屏幕坐标、不绑定某种语言或框架 | **满足** | 全程源码与运行时未调用 `win.focus()` 抢焦点（`AG-09` 实测 `noFocusSteal: true`）。语义动作按 `action` id / 控件文字 / `data-testid` / label / CSS 选择器驱动，不靠屏幕绝对像素（仅保留旧兼容坐标端点 `/tap` 且加上 `.sheet` 遮挡保护与 15ms 按压，主协议 `/agent/*` 全部用语义 id 或选择器）。传输层为本机 HTTP + JSON + SSE 文本协议，任何语言（PowerShell、Python、Node 等）皆可调用，不绑定特定框架。 |

#### 7.1.5 关键证据文件索引（均已在磁盘上核实存在）

- 最终结果与回归清单：
  - `squirrel-pc\docs\验收\evidence\final-regression\manifest.json`（含最终 commit、四套脚本退出码、耗时、SHA-256）
  - `squirrel-pc\docs\验收\evidence\final-regression\qa-postfix-func.log`、`qa-postfix-sync.log`、`qa-postfix-agent.log`、`qa-postfix-sec.log`（完整控制台输出）
  - `squirrel-pc\docs\验收\evidence\final-regression\redline-check.json`（红线核对）
- 各套件结构化结果与历史留痕（自动保留的 `.prev-` 与 `FAIL-*.png` 为历次失败证据）：
  - 功能：`evidence\postfix-functional\results.json`、`summary.json`，首轮夹具失败 `evidence\postfix-functional-fixture-pass1\`
  - 同步：`evidence\postfix-sync\results.json`、`summary.json`
  - 内嵌接口：`evidence\postfix-agent-bridge\results.json`、`summary.json`
  - 安全：`evidence\postfix-security\results.json`、`summary.json` 与 `evidence\postfix-security-fixture-history\results-backup-*.json`
- 初测原始证据（未覆盖）：`evidence\qa1-crud-api\`、`qa2-functional-gaps\`、`qa2b-subchecks\`、`qa3-security-poc\`（含 `followup-results.json`）。
- 本轮新构建截图（位于 `evidence\screenshots\`，已逐张目视核验清晰无空帧）：
  - `S01-usb-wifi-merged-single-bar.jpg`：晨雾底色、库卡「1 个密码项 · 刚刚更新」、自动展开抽屉、USB+WiFi 合并单横条（「数据线直连 · WiFi 已合并」）
  - `S02-connected-two-sync-buttons.jpg`：已连接状态下「从电脑同步到手机」（主蓝按钮）与「从手机同步到电脑」两按钮 + 源库下拉 + 断开连接
  - `F06-version-preview-v2-changed-rows.jpg`：历史版本 #2 中文改动标签「改动：官网、备注」、密码默认圆点掩码 + 眼睛 + 复制、官网和备注黄色改动行高亮、底部 30 秒清剪贴板提示
  - `F07-trash-purge-confirm.jpg`：彻底删除二次确认「彻底删除后无法恢复，其所有历史版本也会一并清除」（非占位 toast）
  - `SEC06-merge-sanitize-no-whitescreen.jpg`：安全清洗后正常条目详情不白屏，官网行同时带「复制」「跳转」
  - `AG05-own-surface-modal-open-frame.png`：`own_surface` 应用自身帧（弹窗打开态完整渲染、非桌面合成截图）

### 7.2 推断（从事实推导但尚未在真机/外部独立环境验证）

- **推断 1（内存余量趋势）**：`lineParts` 零拷贝分段缓冲后，单连接洪泛驻留字节被硬限制在 ≤32MiB，理论上连续多轮洪泛的内存驻留只取决于 GC 回收节奏，不会随轮次线性累积。实测 3 轮 RSS 增量为 +30MB / +33MB 支持这一推断，但更长周期（如 100 轮洪泛压测）未跑，长期 GC 表现仍标为合理推断而非已证事实。
- **推断 2（真机设备归并）**：`S-01` 用模拟设备名验证 USB 与 WiFi 的同名/同型号归并能合并成单横条。推断真机「USB 上报的 `deviceName`/`model`」与「WiFi UDP 广播的 `model`」在安卓端命名一致（初测真机日志里 USB 与 WiFi 都显示 `手机 25060RK16C` / `25060RK16C`），故真机上大概率也能正常合并，但未在本轮真机测试确认。

### 7.3 缺失证据（及其对结论的影响）

- **真机 WiFi / USB 双端联调证据缺失**：导致真机局域网组播可达性、AP 隔离、ADB 断连重连后的同步结果不能由本报告直接背书（对应第 2.2 节 `NOT_RUN`）。本报告第 1 节已据此把整体结论限定在「PC 本机功能、安全与内嵌接口 + 协议级回环同步验证通过」。
- **安装包级行为证据缺失**：未运行 `electron-builder` 打安装包并安装测试，因此安装目录权限、卸载清理、安装后开机自启写入真实注册表的表现无执行证据（避免污染真实系统）。
- **AI 模型效果证据不适用/缺失**：本报告不含任何大模型输出质量评测，按 `test-reporting` 规则所有 AI 模型效果类结论保持 `UNKNOWN`（字段明细见 7.7）。

### 7.4 残余风险

1. 本地明文 JSON 存储与「进入密码只是门禁」属于用户明确拍板的方案：一旦拿到电脑本机磁盘读取权限或本机任意脚本执行权限即可读到库文件明文。这是已确认的产品设计取舍，但风险本身不因验收通过而消失。
2. 本地 HTTP API 免 token 依赖浏览器来源头防护：能挡住网页和 DNS Rebinding，但挡不住本机其他原生恶意程序（本机信任边界风险）。
3. CSP 中 `style-src 'unsafe-inline'`（LOW）：若未来某处出现 HTML 注入，内联样式属性不受 CSP 限制（但 `script-src 'self'` 与 `object-src 'none'`、`base-uri 'none'`、`frame-ancestors 'none'` 阻止脚本执行与注入脚本标签，XSS 主风险已被压制）。
4. 开发依赖构建链 8 项 npm 告警（7 moderate + 1 high，`tar`/`semver`/`minimatch`/`app-builder-lib`/`electron-builder` 等）：只在开发/打包阶段使用，生产依赖 `npm audit --omit=dev` 为 0，不影响最终用户运行时的密码库安全，但打包机若处理恶意压缩包仍存在构建链风险。
5. 调试接口 chunk 随产物存在：虽然默认不加载且需 token，但在本机攻击者已具备替换应用文件权限的极端场景下可被改包启用（见 3.2 节缓解建议）。

### 7.5 建议（与证据和风险一一对应）

- 将「真机 WiFi + USB 双向同步各一次」作为合并两端代码后的第一道门禁（对应 7.3 缺失证据），测试时用非重要测试库先行验证同步方向与目标库，再对真实库操作，规避首次联调方向选反的心理风险（软件已有配对码确认与恢复备份机制）。
- 正式打包发布时考虑物理剔除 `debug-bridge` chunk，并沿用「打包前 `tsc --noEmit` + `vitest run` + 四套黑盒」作为每次发版前的固定流水线门禁（脚本已随验收归档在 `squirrel-pc\docs\验收\scripts\`，幂等可重跑；运行前需在 `docs\验收\tools\` 内重新安装 `playwright-core` 依赖）。
- 安全扫描规则文件已随验收归档在 `squirrel-pc\docs\验收\tools\semgrep-electron-rules-v3.yml`；验收用的 OpenGrep/Electronegativity 大体积二进制与 `node_modules` 已在工作空间清理时删除，后续如需复扫请重新下载工具后运行 `opengrep.exe scan --config ... --json -o ... <src>`（注意必须带 `scan` 子命令、不支持 `--metrics=off` 连写形式时用 `--metrics off` 或省略）。

### 7.6 AI / Agent 评测元数据字段表（按 `test-reporting` skill 强制字段填写）

本次验证对象是**软件内嵌的「供 AI 调用的接口工程实现」与 PC 软件自身功能/安全**，**不是对大模型生成效果的评测**。为防止误读为模型基准测试，按规则逐项列明：

| 字段 | 值 | 说明 |
| --- | --- | --- |
| `model_provider` | `不适用（UNKNOWN 效果口径）` | 被测对象为 PC 客户端 HTTP 接口与 UI，非特定模型 API；本报告不对模型提供方效果下结论 |
| `model_version` | `UNKNOWN（未指定也不涉及模型评测）` | 按 skill 规则：缺可复核 `model_version` 时，AI 效果结论只能为 `UNKNOWN` |
| `prompt_or_agent_version` | 测试脚本位于 `squirrel-pc/docs/验收/scripts/qa-postfix-*.mjs`，对应 PC 被测代码 commit `d7b9e77e3f6c5f1e967fe00da35ccc560862c493` | Agent 为当前编码会话助手自检，非固定发布版 Agent 框架 |
| `eval_dataset_id` / `eval_dataset_version` | `qa-postfix-func`（11）/ `qa-postfix-sync`（5）/ `qa-postfix-agent-bridge`（11）/ `qa-postfix-security`（8），版本为对应 `runId` 所列脚本内容 | 固定规则测试用例集，非模型基准数据集 |
| `judge_type` / `judge_version` | `规则断言（非 LLM judge）`；Node 断言封装 `harness.mjs` `assert/assertEq`（CheckError）与 HTTP/DOM 精确比较 | 不用模型给模型打分，判定确定可复现 |
| `run_id` | `postfix-functional-2026-12-25T16-42-05-901Z`、`postfix-sync-2026-12-25T16-42-41-989Z`、`postfix-agent-bridge-2026-12-25T16-42-53-951Z`、`postfix-security-2026-12-25T16-43-20-147Z`（另有安全 5 连跑各轮独立 runId 记录于历史文件） | 与 `results.json` 和 `final-regression/manifest.json` 一一对应 |
| `sampling_parameters` | `不适用`（temperature/top_p/seed 均不适用） | 全部测试为确定性脚本断言，无采样随机性（测试数据随机后缀仅用于避免键名冲突） |
| `token_cost` | `UNKNOWN`（未统计会话 token 与费用） | 未采集会话级 token 计费数据，不编造 |
| `evaluator_identity` | 当前编码会话助手（自我验收，非独立第三方测试员） | 按 `independent-testing` 声明的非独立自检 |
| `execution_state` | `PASS`（限 PC 功能/安全/内嵌接口工程范围）；真机联调项 `NOT_RUN`；AI 模型效果结论 `UNKNOWN` | 缺证据或未执行项已显式标注，不用通过掩盖 |

---

## 附：主要修改文件清单（commit `d7b9e77`，共 26 个文件）

- 主进程安全与核心服务：
  - `src/main/api.ts`：HTTP Origin/Host/Sec-Fetch-Site 防护、去 CORS `*`、6MB→413、路径参数白名单与库存在性校验。
  - `src/main/store.ts`：库路径安全拼接、`vault.json` 损坏隔离与备份自动恢复、备份链。
  - `src/main/service.ts`：CRUD 字段 schema 校验、非空分类去向（`moveEntriesTo`/`withEntries`）、回收站软删/恢复/彻底删/清空接口、头像配置安全。
  - `src/main/merge.ts`：同步合并字段类型收敛与 `normalizeUrl` 清洗（拒绝非 http(s) 落库、跳过非法类型字段）。
  - `src/main/sync.ts`：未配对写入/拉取拦截、配对状态机与错误帧、`lineParts` 零拷贝 O(n) 拆包与 32MiB 帧上限前拦截、receive 源/目标库语义与协议兼容。
  - `src/main/avatar.ts`：裁剪坐标与比例校验、极限压缩 ≤12KB JPEG、内置 Logo 支持。
  - `src/main/clipboard.ts`（新增）：剪贴板写入与 30 秒自动清除（带「期间被外部修改则不清除」保护）。
  - `src/main/ipc.ts`、`src/main/index.ts`、`src/main/window.ts`、`src/preload/index.ts`：IPC `senderFrame` 来源校验与输入严格校验、进入密码 `string` 保护、`setLoginItemSettings` 解耦导出、`nima-video` 白名单与权限全拒、CSP、`window.open`/外部跳转 http(s) 白名单、调试接口条件懒加载挂载。
  - `src/main/errors.ts`（新增，重导出 `AppError`）与 `src/shared/errors.ts`（新增）：结构化错误码与 HTTP 状态映射。
  - `src/shared/validation.ts`（新增）、`src/shared/password.ts`（新增）与 `src/shared/types.ts`：共享参数校验、强密码生成器与类型定义。
- 内嵌 AI 调试接口：
  - `src/main/debug-bridge.ts`：独立内嵌接口模块（详见 2.6、4.C 各节及 `调试接口.md`）。
- 渲染层与配置：
  - `src/renderer/src/components/Modal.tsx`：多弹窗栈外部订阅与层级修复、Esc 逐层关闭、Tab 焦点陷阱与 `focusin` 防逃逸。
  - `src/renderer/src/pages/VaultPage.tsx`、`src/renderer/src/pages/VaultsPage.tsx`：跨分类搜索、Ctrl+K/Ctrl+N/Esc 快捷键、排序切换、回收站完整 UI、历史版本掩码/显隐/复制/中文改动标签/高亮、复制按钮、空态按钮、卡片数量副标题、USB+WiFi 单横条展示。
  - `src/renderer/src/components/SettingsModal.tsx`、`src/renderer/src/styles.css`：进入密码掩码输入、开关与晨雾配色/界面细节样式。
  - `src/renderer/index.html` 与 `electron.vite.config.ts`：生产严格 CSP（无 `unsafe-eval`）与 `devOnlyCspPlugin`（仅开发服务器放宽 dev 所需的脚本求值限制，正式构建保持严格 CSP，使 Electron 内置安全警告归零）。
- 新增单元测试：
  - `src/main/hardening.test.ts`（18 测）、`src/shared/password.test.ts`（2 测）及基线已有测试共同组成 45 测全绿的 `vitest` 套件。
