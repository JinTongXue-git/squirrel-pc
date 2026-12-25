# PC 端验收清单、风险矩阵与探索 Charter

> **归档说明**：本文件为 2026-12-25 的 PC 端验收过程留档。文中提到的临时目录 `PC验收/` 已随工作空间清理移除，验收证据与脚本已归档到本目录下的 `evidence/` 与 `scripts/`；验收结论与最终复测数据以同目录的《PC端验收与安全修复报告.md》为准。

## 0. 运行身份与边界（先于任何测试结论）

- 被测软件：`squirrel-pc`（Electron 45.8.2 + React 19.3.1 + TS 7.1.2 + Vite 8.4.4）。
- 基线提交：`3f45d4b`（tree `HEAD^{tree}`，见 `evidence/baseline/environment-before.json`）。
- 基线工作区额外存在未被源码引用的未跟踪项：`src/renderer/src/builtinLogos.ts`、`resources/icon*.png`（22:30 生成，经检索未被任何 tracked 源码 import）。按「不碰他人未提交产物」原则原样保留、不纳入提交。
- **并发隔离（22:52 实测）**：22:51–22:52 另一 AI 正在主工作区 `squirrel-pc` 实时修改 `api.ts / merge.ts / service.ts / types.ts` 并新增 `avatar.ts`、`builtinLogosMeta.ts` 等头像功能文件。为保护双方未提交工作，本验收全部改用独立 git worktree（`PC验收/worktrees/pc-qa`，已清理；分支 `qa/pc-hardening`，基线 `3f45d4b`），独立 `out/` 构建；黑盒 Phase 1 不设置 `SQUIRREL_DEBUG_API`，纯用 Playwright 自带调试通道驱动，不占 38474。完成后通过 Git 分支合入，不覆盖主工作区未提交改动。
- Biome 说明：仓库未配置 `biome.json`，`biome check`（含 format）默认 tab/分号规则会产生大量与现有 2 空格无分号风格不符的格式噪音（55 errors），因此只把 `biome lint`（逻辑/安全/a11y 规则）作为有效信号记录（干净基线 18 errors / 20 warnings，见 `evidence/logs/wt-baseline-BIOME-LINT.log`）。
- 运行时：Node `D:\ADevStack\Node\node-24.18.0\node.exe`（v24.18.0），Python `D:\ADevStack\Python\py313\python.exe`；不修改系统 PATH、不装 C 盘、不动网卡设置。
- 运行方式声明：本轮在编码会话内执行，按 `independent-testing` 规则属于**非独立自检（non-independent self-check）**，不宣称独立第三方测试。
  - Phase 1（黑盒）：**不修改任何业务源码**，先对基线构建产物执行真实 Playwright 鼠标/键盘验收，记录原始缺陷证据；基线业务源码 SHA-256 已固化在 `evidence/baseline/baseline-static-results.json`。
  - Phase 2（白盒）：黑盒发现登记后才做源码级安全扫描与代码审计，并对候选漏洞做可执行 PoC 实测。
  - Phase 3（修复与复测）：只修确认的问题、补回归测试；先复测原失败项，再跑关联回归和完整 signoff；原失败证据永不删除。
- **明确不做（非目标与禁区）**：
  - 不改 `squirrel-android` 仓库、不执行任何 `adb` 命令、不碰 `38473`（已确认是另一个 AI 的 `adb.exe` forward）。
  - 不读、不写、不删用户真实密码目录（`%APPDATA%\SquirrelVault`、`%APPDATA%\NimaVault`），测试只用验收临时目录 `ud-*` 隔离目录，并核对真实目录前后未变。
  - 不连接真实手机（无论它通过 USB 还是 WiFi 出现在「附近设备」里）。同步/异常网络测试一律使用发往 `127.0.0.1` 的本机 UDP 单播模拟设备 + 本机回环 TCP 模拟对端（不向局域网广播假设备）。
  - 不修改网卡 IP/启用禁用状态；测试前后快照网卡配置并比对。

## 1. 来源与优先级（independent-testing Source-of-Truth Hierarchy）

1. 用户当前明确指令（最新）：只调试/验收 PC；配色改「晨雾」低饱和不抢字；附近设备检测到自动弹抽屉且可手动开关；连接后两个直观方向按钮（从电脑同步到手机 / 从手机同步到电脑）且任意一方可点；软件内嵌 AI 控制接口（按「应用内嵌AI接口」Skill）；代码层扫漏洞、不只做 happy-path。
2. 已拍板产品决策（`docs/需求文档/00`、`06`、`08`、`技术方案`）：
   - 明文 JSON 存储、无加密、无开机主密码（进入密码只是本地界面门禁，默认关）。
   - 本地 HTTP API 免 token、绑 `127.0.0.1`、写操作直接生效；靠版本链/备份/审计兜底（**所以「免 token」「明文存储」本身不报缺陷**；但跨站网页/非本机访问越权写读属于越界漏洞）。
3. 验收标准与契约：`01-数据模型`、`02-启动页与进入`、`03-PC 界面与交互`、`05-局域网同步`、`06-本地 API`、`07-版本链`、`技术方案` 第 5/8 节。
4. 文档冲突与已作废旧规则：
   - 旧文档 02「抽屉默认只手动展开」、00「右侧标签点击才展开」与用户后来「检测到设备自动弹出，也可手动点」冲突 → 以用户最新自动弹出规则为准，手动收起后不应反复弹同一批设备。
   - 旧文档「蓝紫粉高饱和渐变」与用户后来「晨雾配色、不抢字」冲突 → 以晨雾配色为准。
   - 文档 03 写 macOS 玻璃风，保留其「结构与交互」验收，不拿旧壁纸色否定晨雾配色。
5. 外部参考方法：OpenAI `playwright-interactive`（QA inventory、真实输入、功能/视觉分离、in-transition、最小窗口、Electron native-window）、`ui-test-playwright`（role/name 稳定定位、retrying assertion、fixtures 隔离、失败 trace/截图/日志与非 0 退出码）、`functional-testing`、`boundary-value-testing`、`accessibility-testing` prompt、`security-testing`（DESIGNED/EXECUTED/CONFIRMED/NOT_RUN 区分、正常/越权成对验证）、`exploratory-testing-workflow`、`independent-testing`、`bug-reporting`、`test-reporting`、`test-execution-evidence-collection`，以及 Electron 官方 Security Checklist。

## 2. 用户可见声明（User-visible Claims）与 QA Inventory

凡出现在「用户要求、已实现可见行为、最终回复打算宣称的结论」中的项，至少映射一条功能检查和一条对应状态下的视觉/结构检查。

### P0 — 数据、版本链与资金安全级行为
| 编号 | 检查点（来源） | 关键场景与边界 | 期望可观察结果 | 功能/视觉证据 |
|---|---|---|---|---|
| P0-01 | 多保险库 CRUD 与隔离（01/02/03） | 空态→建库（名称 0/1/20/21 字、纯空白、重名提醒、特殊 emoji/Unicode/RTL/引号 `<script>`）→重命名/换色→删除（二次确认写明条目数） | 落盘 `vaults.json` 与目录一致；删除确认含真实条目数；无未确认删除；`<script>` 等按纯文本渲染不执行 | UI 点击+键盘断言、文件核对、截图 |
| P0-02 | 分类 CRUD 与删除去向（01/03） | 名称 0/1/30/31 字、纯空格、大小写重名（`Work`/`work`）；删除有条目分类不选去向；选「移到其他分类」与「连同条目进回收站」；上移/下移排序持久化 | 1–30 字去空格、忽略大小写唯一；非空分类未选去向拒绝；条目去向与选择一致，绝不静默丢数据；排序重启后保留 | UI + API 对照、截图 |
| P0-03 | 密码项 CRUD 与字段校验（01/03） | 标题 0/1/60/61 字、纯空格；二级密码 `""` vs 有值；密码允许空；url 空、无协议 `store.steam.com`、已有 `http://`、非法 `javascript:...`/`file:///...`/纯非法字符；备注含换行/长文本/`<img onerror>` | 标题 1–60；url 非空只接受 http/https 并自动补 `https://`；二级密码无值时详情不显示该行；内容以文本显示不执行 HTML/脚本 | 表单输入、DOM 文本/脚本执行探针、截图 |
| P0-04 | 密码显示/隐藏与复制清剪贴板（03 §4/§8） | 密码、二级密码默认圆点；点显示/再点隐藏；点复制后剪贴板内容正确；30 秒清剪贴板仅在「未被用户改动」时清空（对照组：复制后用户又复制别的内容，30 秒到不应清掉新内容） | 默认隐藏；复制 toast 提示「30 秒后自动清除」；未改动则 30 秒清空、被外部改动则保留新内容 | 读 `navigator.clipboard`/主进程 clipboard、计时断言、截图 |
| P0-05 | 官网「打开」与协议安全（03 §4、Electron #15） | 打开正常 `https://`、`http://`；尝试 `javascript:`、`file://`、`ms-msdt:`、自定义危险 scheme、前导空白/控制字符混淆 | 只有合法 http/https 交给系统浏览器（测试中会截获 `shell.openExternal` 参数，不真开浏览器）；危险协议不调用 openExternal、不执行脚本 | 主进程 openExternal 调用记录断言 |
| P0-06 | 版本链完整性、不改写、回滚（07） | 新建 seq=1(create)；编辑不变字段不产生新节点；改 5 次得 6 节点且 prevId/nextId 闭环、head 的 nextId=null；取消编辑不产节点；查看历史不修改数据；恢复旧版本追加 rollback 新节点；彻底删除后链清除；回收站软删除保留链 | 与 07 §3/§8 完全一致；快照包含全部 6 字段；时间线旧→新、最右当前高亮、变更字段高亮 | UI + 文件 `versions.json` 链遍历断言、截图 |
| P0-07 | 回收站与搜索（03 §3/§7） | 软删除条目→不计入分类数→恢复回原分类；原分类已删时恢复行为（不得丢条目或孤儿化）；彻底删除/清空回收站二次确认；全局搜索 `Ctrl+K`（标题/账号/官网，跨分类，中英文大小写、特殊正则符）点击直达详情；搜索无结果空态 | 计数与列表一致；恢复后不丢；回收站清空只清软删项；`Ctrl+K` 聚焦搜索、结果可点击跳转对应分类+详情 | 键盘真实按键+点击、DOM/文件断言、截图 |

### P1 — 启动门禁、设置、背景、窗口与快捷键
| 编号 | 检查点（来源） | 关键场景 | 期望可观察结果 | 证据 |
|---|---|---|---|---|
| P1-01 | 首次启动与空态（02 §1） | 全新隔离目录首次启动 | 无需设主密码直接到启动页；空态文案+新建入口；默认尺寸 1280×720、位置在工作区内 | 截图 + `getBounds()`/视口边界检查 |
| P1-02 | 进入密码与锁定（00/02 §3） | 设置开启进入密码→锁屏/锁定→点卡片输错密码、空密码、正确密码；未开启时直接进；关闭开关后不再拦截 | 错密码不进入且有提示、对密码进入；「锁定」回启动页；密码不落明文到界面 DOM 文本 | 真实键盘输入、截图 |
| P1-03 | 空闲自动锁定（02 §3、08 #13） | 开启并设最短分钟，制造键盘/鼠标活动与不活动；锁定后按返回/刷新是否绕过 | 到空闲阈值回启动页；活动重置计时；不破坏当前正在编辑弹层的数据（按契约记录实际行为） | 状态断言、日志 |
| P1-04 | 设置：背景切换与本地视频（02/08 #14） | 默认晨雾/渐变、流光(flow)、星云(nebula)、本地视频（选存在/不存在/非视频文件/中文与空格路径）；切换后刷新/重启持久化 | 画布/视频正确渲染不拉伸，配色不压字；视频路径失效有兜底不白屏；`nima-video` 只服务允许的媒体路径（安全项见 S-02） | 各模式截图、持久化核对 |
| P1-05 | 设置：开机自启（02/08 #13） | 开关切换→查主进程 `app.getLoginItemSettings()` 与持久化；隔离测试不得把用户真实系统开机自启永久改掉（测完恢复） | 设置项与持久化一致、实际行为符合 Electron API | 主进程读取结果 |
| P1-06 | 抽屉与「扫描附近设备」（02 + 最新自动弹出） | 无设备默认收起只露标签；鼠标靠近右边缘 26px peek、移开 0.26s 缩回；点击展开/收起；`Esc` 收起；模拟 `127.0.0.1` UDP 设备出现自动弹出，手动收起后同一设备不反复弹；新设备出现/手动「扫描附近设备」再开；`?` 帮助弹层；设备 10s 心跳超时消失；USB/WiFi 双通道同 deviceId 去重优先 USB；不显示本机 | 各状态 class/可见性/截图一致；文案与行为一致；不连真实设备 | 定时截图（含 transition 中帧）+ DOM 断言 |
| P1-07 | 连接后两个同步按钮与配对 UI（最新+05） | 假设备发起连接→配对码 6 位且两端一致→拒绝/接受/30s 超时→connected 只显示两个直观按钮+断开（不受 initiator/responder 角色限制）→任一方点按钮；结果弹层统计与「完成/关闭」；抽屉过程中截图与 `/state` 一致（复核上一轮 caseA_2/caseA_3 画面与状态不同步现象） | 配对码一致；按钮文案/动作方向正确；画面与状态在稳定后一致、切换中无卡死旧画面；结果数字准确 | 双实例/模拟对端 + 连拍截图断言 |
| P1-08 | 键盘快捷键、Esc、焦点与表单可用性（03 §8、无障碍 prompt） | `Ctrl+K` 搜索、`Ctrl+N` 新建密码项、`Esc` 逐层关闭弹层/详情/抽屉、Tab/Shift+Tab 焦点顺序与焦点可见环、Enter 提交表单；弹层打开时点遮罩行为一致；打开弹层时背后按钮不应误触；输入框鼠标点击必聚焦（对应手机端教训，PC 同样验证） | 快捷键在正确上下文生效且不与输入文本冲突（输入框里按 Ctrl+N/K 或 Esc 行为合理）；Tab 能到达全部关键按钮、弹层内焦点不逃到背景（焦点陷阱或合理顺序）；图标按钮有可访问名称（aria-label/title） | `page.keyboard` 真实按键、activeElement 记录、截图 |
| P1-09 | 16:9 窗口硬约束与窗口控制（03 §8.5、技术方案 §8） | 初始 `getBounds`（含 outer vs content 尺寸）；最大化/还原；最小化/恢复；双击顶栏；程序 `setSize`/`setBounds` 破坏比例时 `.stage` 是否 16:9 居中留黑边；屏幕工作区含任务栏；`fullscreenable=false`（`F11`/`Alt+Enter` 不应非 16:9 全屏） | 初始/最大化/还原比例符合契约（区分含边框 outerBounds 与内容区 contentBounds 的口径并写明）；`.stage` 始终 16:9；右上角只有 — □ × | 主进程 bounds 测量 + 截图 + 控件检查 |

### P1 — 本地 HTTP API（127.0.0.1:38470 起自动顺延）与数据可靠性
| 编号 | 检查点（来源） | 场景 | 期望结果 | 证据 |
|---|---|---|---|---|
| P1-10 | API 全路由与错误码（06） | status/vaults/categories/entries/batch/versions/restore/export 全走一遍；路径不存在 404 `not_found`；参数错 400 `invalid_args`；分类重名 409 `category_exists`；分类非空未给去向 409 `category_not_empty`；响应统一 `{ok,data}` / `{ok:false,error:{code,message}}` | 与 06 表格逐项一致；UI 在 API 写入后自动刷新（监听 `nima:changed`） | HTTP 原始响应记录 + UI 刷新断言 |
| P1-11 | Batch 语义与原子性（06） | `onDuplicate` = skip / overwrite / create；同一批里部分条目合法部分非法（空标题、坏 URL、不存在 categoryId、重复 index）；空 `items`、非数组、超大 `items`；重复请求幂等/重复写入行为 | 逐条 `created/updated/duplicate/failed` 且 `index` 正确；非法项不产生脏条目/孤儿版本节点；语义与文档一致（文档未定义整批回滚则按逐条语义核对） | HTTP + 落盘核对 |
| P1-12 | 审计日志不含密码（06 §2/§7） | 通过 UI、API、batch、restore 写入独特哨兵密码 `SENTINEL_DO_NOT_LOG_123` | `audit/api.jsonl` 存在且含方法/路径/成败，全文不含哨兵密码、不含账号/标题敏感内容（按契约「只记方法/路径/成败」） | 读审计文件正则断言 |
| P1-13 | 原子写、备份保留 20 份与损坏恢复（01/07） | 连续写 25 次；模拟写入中断（tmp 残留文件）后启动；把 `vault.json` 截断为半个 JSON 后启动/读取 | 每次写前旧文件进 `backups/` 且只保留最近 20 份；tmp 残留不被当成正式库；主文件损坏时有备份恢复或明确报错不静默清空覆盖（防二次毁灭） | 文件系统核对、故障注入后启动 |

### P2 — 数据边界、性能与探索性测试（Charter）
| 编号 | 探索主题 / Charter | 具体试探手法（30–90 秒以上自由探索 + 定向脚本） | 要抓的失效模式 |
|---|---|---|---|
| EXP-01 | 时间戳与合并方向 | 修改本地系统时钟不现实（不改系统时间！）→ 通过 API/同步包构造 `updatedAt` 未来值（如 `9999999999999`）、相等时间戳、`0`、负值；`deletedAt` 晚于/早于对方 `updatedAt`；同 `seq` 不同版本内容 | 未来时间条目永远压过新编辑；`updatedAt` 相等时合并丢更新；删除与编辑冲突复活或误删；版本链 prev/next 断链成环 |
| EXP-02 | 重复、并发与状态迁移 | 双击「保存/新建/删除/连接/接受」；connected 时双方同时点两个按钮；连接中点锁定/关抽屉/返回；传输中杀 socket / 断开 / 点取消；结果弹层未关就再发起连接 | 重复提交生成重复库/重复版本；状态机卡死 `connecting`/`syncing` 永超时不到；断开后对方仍显示已连接；未授权状态直接触发 `syncAction` |
| EXP-03 | 跨库方向性与「选中的库」一致性 | A 机有库 [库1(最近更新), 库2(旧), 库3] 并在界面下拉/单选选中「库2」；B 机也有多库；分别点「从电脑同步到手机」「从手机同步到电脑」 | 多库时 `receive` 拉的是对方「最近更新」库而非对方界面选中的库，导致串库（上一轮遗留怀疑点，必须实测验证！） |
| EXP-04 | 注入式/畸形网络输入 | 向本机 `127.0.0.1:38471` 发非 JSON、超大 UDP 包、缺字段/错误类型/`__proto__`/超长 name/port 负数或 65536；向同步 TCP 端口发半包、坏帧头/长度前缀、未配对直接发数据帧、伪造 accept/action、超大 JSON 流 | 未捕获异常使主进程崩溃或 sync 服务死掉；无界 buffer 拼接导致内存暴涨；未过 pair/accept 门禁就读写密码；原型污染 |
| EXP-05 | 文件与路径边界 | 库名/分类/标题含 `../`、`CON`、`NUL`、尾随点/空格、极长路径（280 字）、emoji 代理对、`\r\n` 日志注入；本地视频路径含 `..`、符号链接、网络 UNC 路径（只记录 `shell`/URL 行为，不实际连接外网 SMB） | 目录穿越、Windows 保留名写文件失败导致崩溃、日志换行伪造审计记录、路径未清洗 |

## 3. 安全威胁模型与测试矩阵（security-testing）

| 编号 | 资产 → 威胁 → 攻击者 | 验证步骤（正常 vs 越权成对验证） | 预期控制 | 状态分级口径 |
|---|---|---|---|---|
| S-01 | 密码库（读取/篡改/删除） ← 本机浏览器里任意恶意网页（跨站请求/DNS rebinding/CORS） | 检查 38470 响应 `Access-Control-Allow-Origin`、`Origin`/`Host` 校验、简单请求（`text/plain`、`application/x-www-form-urlencoded` 表单）与 JSON 请求；模拟 `Origin: https://evil.example`、`Host: evil.example`（rebinding） | 拒绝非本机来源 Origin/非 127.0.0.1 Host，或阻止跨站读响应且阻止 CSRF 写入；越权后核对数据未被读/改/删 | DESIGNED→EXECUTED→CONFIRMED/REJECTED |
| S-02 | 本地任意文件 + 渲染进程代码执行 ← `nima-video://` 自定义协议 | 在渲染进程尝试用 `nima-video://...?path=` 加载任意非视频文件（如 `package.json`、`vault.json`、本地 `.js`、目录、`../`）；验证 `bypassCSP: true` 是否让 `<script src>` 或 `fetch` 读到内容；UNC 路径是否触发网络请求 | 只应服务设置中已选背景视频白名单（或至少限定视频扩展名与受限目录）、去 `bypassCSP`、禁 UNC/目录、加路径校验；非授权路径返回 403/404 且不泄露内容 | CONFIRMED 需实际拿到字节/状态码证据 |
| S-03 | 渲染进程 → 主进程权限 ← XSS 或受污染同步/导入数据 | 源码审查所有 `ipcMain.handle` 是否校验 `event.sender`/`senderFrame`（URL 必须为自身页面）、zod 校验是否覆盖所有参数与嵌套数组；检查 `dangerouslySetInnerHTML`、URL 属性 `href`、React 渲染同步来的字符串；CSP meta 是否存在且 `script-src 'self'`；`sandbox` 是否 true（技术方案 §5 要求 true） | Electron 20 条清单：sandbox=true、contextIsolation=true、nodeIntegration=false、严格 CSP、permission handler 默认拒绝、限制 will-navigate/will-redirect/setWindowOpenHandler、IPC sender 校验 | 静态候选 + 运行时 PoC（如注入尝试、模拟 sender 校验函数单测） |
| S-04 | 明文密码 ← 局域网其他设备 / 同机进程 | 抓/查 TCP 同步握手：是否能不弹接受直接发 `action`/`pull` 拉库；pairCode 是否 6 位可爆破、有无次数限制与 30s 超时；连接期间第三方连接是否拒绝并提示忙；响应/日志是否泄露 | 05 §3：用户主动点击+对方手动接受后才允许传库；一对一；30s 超时；广播不含库数据 | 用本机 mock TCP 客户端实测未授权帧与第三方并发连接 |
| S-05 | 可用性/内存 ← 本机 HTTP / TCP 无界输入 | 向本地 API 发无 `Content-Length` chunked 超大 body、慢速分块、非 JSON Content-Type、深层嵌套 JSON、重复并发请求；对 sync TCP 发超大长度声明/慢滴数据 | body/帧大小上限、超时销毁 socket、超限返回 413/结构化错误且不 OOM、不崩主进程 | 控制上限不预设未知阈值，先测超大样本（如 20MB）是否接受/拒绝并观察 RSS |
| S-06 | 本机持久化与隐私 ← 其他本机用户/进程 | 检查数据目录/文件 ACL 是否继承用户 profile（`%APPDATA%` 默认仅本人+SYSTEM+Administrators）；测试 `--user-data-dir` 指定共享目录行为；检查备份/审计/临时文件残留、剪贴板清理 | 默认路径 ACL 不授予 `Everyone`/`Users` 写入读取；`--user-data-dir` 为测试显式隔离，正常不改 ACL | 只读 ACL 检查（不改 ACL） |
| S-07 | 依赖供应链与 Electron 配置 ← 已知 CVE / 危险配置 | `npm audit --omit=dev` 与全量 `npm audit --json`（依赖仅 `zod` 运行时 + dev 工具链）；跑 Electronegativity（编译后 JS + index.html，标注其已归档并人工复核误报）+ OpenGrep 自定义 Electron/JS 规则 + Electron 官方 20 条逐项核对 | 生产运行时依赖 0 已知漏洞；dev 漏洞按是否触达打包产物区分；逐项核对 20 条并给 PASS/FAIL/NA+证据 | 退出码+报告文件+SHA256 |

## 4. 内嵌 AI 调试接口验收清单（对照用户 Skill「应用内嵌AI接口」第 8 节）

当前基线 `src/main/debug-bridge.ts` 差距（代码已读）：
- 仅固定 `127.0.0.1:38474`、无 token、无 discovery file；若另一实例或他方占用端口直接失败。
- 无 `manifest` / 语义动作 id / 参数 schema / `dry_run` / 危险等级与确认。
- `/click?text=` 靠文字模糊匹配且 `.find()` 可能点到不可见/错误按钮；按钮回调与 API 逻辑存在漂移风险（尤其 `/act` 直接调 `sync` 方法而不是点界面同一处理器）。
- `state_version`、模态/忙闲/最近错误/控件树 bbox/disabled 不全。
- 截图只支持 PNG binary；无 `jpeg`/`webp`、无 `base64`/`path`/`url`、无 `max_width`/region、`wait_stable`、最小化/遮挡处理与元数据。
- 无 `wait` / `events` / 审计日志。

升级后验收断言（只动 `debug-bridge.ts` 等测试隔离模块，保持 `index.ts` 单点挂载，符合开闭原则）：
- 默认关闭（仅 `SQUIRREL_DEBUG_API=1` 或设置开启），正式打包可通过 electron-builder files 排除/默认关闭；只绑 `127.0.0.1`。
- token 鉴权（Header `Authorization: Bearer` 或 `X-Agent-Token`，query token 仅限临时图片 URL 访问；manifest/ping 按 skill 约定处理），token 与端口写入隔离 userData 下权限受限的 discovery JSON（含 `pid`、`instanceId` 防连错进程）。
- 支持 `GET /agent/manifest`、`POST /agent/invoke`（含 `dry_run`、参数校验、结构化错误 `{code,message,hint}`、`state_version`、超时）、`GET /agent/state`（含 page/modal/busy/lastError/stateVersion/tree 控件 id/role/text/bbox/disabled）、`GET /agent/screenshot`（`source=own_surface` 用 `webContents.capturePage`；格式 png/jpeg/webp；`as` 支持 binary/base64/data_uri/path/url/tree/hash；限宽/region；最小化或不可见时明确报错或自动恢复后拍，绝不返回全黑/空白冒充正常）、`POST /agent/wait`（条件等待 stateVersion/text/idle/stable/timeout）、`GET /agent/events`（长轮询或 SSE）与审计日志。
- 动作与按钮同源：语义动作分两类——① 界面命令：通过稳定控件 id（为关键控件补充 `data-agent-id` 或在 debug-bridge 注入属性映射，不复制业务函数）在渲染进程定位同一个 DOM 按钮并触发与真实用户一致的 click/input 事件；② 已有主进程业务方法仅用于已有明确业务层接口（如 `sync`）且按钮也走同一方法时，注明映射并在 manifest 标清。manifest 覆盖界面所有按钮/菜单/弹层动作，做不到的写明原因。
- 旧接口 `/ping /state /screenshot /click /tap /act` 保留兼容（同样要求 token，除 ping/manifest），不破坏现有脚本（可通过 discovery 文件自动带 token）。

## 5. 停止条件

- 任何测试发现会触碰用户真实数据目录或真实手机的风险 → 立即停止该用例并记录环境隔离缺陷。
- 主进程崩溃/卡死导致后续依赖用例无法运行 → 保存主进程 stderr/console/trace/截图/最后状态后重启隔离实例继续非依赖用例，报告中标记依赖链影响。
- 发现高危安全漏洞 → 只在本地隔离实例做最小证明（证明控制失效+副作用可观测即停，不做持久化后门类动作），随后修复并复测。
