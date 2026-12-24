# 06 · 本地 API（HTTP）

> **2026-12-22 调整：原来的 MCP 方案改为「本地 HTTP API」。** 软件启动后在本机监听 `127.0.0.1:38470`，任何脚本（Python / PowerShell 7 / Node）都能直接调用它读写密码库。
> MCP 不再作为核心方案（以后真需要，可以基于这套 API 再包一层 MCP Server）。

## 1. 为什么是本地 API

- 用户的原始需求：把一大堆混乱的账号密码文本交给 Agent（WorkBuddy / Trae / DeepSeek 等），让 Agent **写脚本**去整理并写入密码管理器。
- **账号密码不经过 AI 的「嘴」**：AI 只负责写脚本，脚本在本地读文件 → 切分 → 调本地 API 写入。账号密码只在本地文件与本地 API 之间流动，避免 AI 转述出错。
- 脚本是**一次性**的、只为当前这份混乱文本写的，不需要通用性。
- 无鉴权、无加密：只监听 `127.0.0.1`，单机自用。

## 2. 服务信息

| 项 | 值 |
|---|---|
| 地址 | `http://127.0.0.1:38470`（端口被占用时自动顺延 38471…38479） |
| 实际端口 | 软件左下角「本地 API」卡片、`GET /api/status`、或数据目录 `audit/` 旁的说明 |
| 格式 | 请求与响应都是 JSON（UTF-8） |
| 响应包 | 成功：`{ "ok": true, "data": ... }`；失败：`{ "ok": false, "error": { "code": "...", "message": "..." } }` |
| 联动 | 任何写操作后，已打开的软件界面会自动刷新（主进程广播） |
| 审计 | 写操作记入 `%APPDATA%\SquirrelVault\audit\api.jsonl`（只记方法、路径、成功与否，不记密码） |

## 3. 接口列表

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/status` | 服务状态：`{ ok, name, version, vaultCount }` |
| GET | `/api/vaults` | 所有保险库 `VaultMeta[]` |
| POST | `/api/vaults` | 新建保险库 `{ name, color? }` |
| GET | `/api/vaults/:vid` | 保险库概览 `{ meta, categories, entryCount }` |
| PATCH | `/api/vaults/:vid` | 重命名 / 改颜色 `{ name?, color? }` |
| DELETE | `/api/vaults/:vid` | 删除保险库（连同数据目录） |
| GET | `/api/vaults/:vid/export` | 导出整库（分类 + 条目 + 版本链，明文 JSON） |
| GET | `/api/vaults/:vid/categories` | 分类列表 |
| POST | `/api/vaults/:vid/categories` | 新建分类 `{ name, sortOrder? }`（重名 409） |
| PATCH | `/api/vaults/:vid/categories/:cid` | 重命名 / 调整排序 `{ name?, sortOrder? }` |
| DELETE | `/api/vaults/:vid/categories/:cid` | 删除分类；分类下有条目时必须带 `{ moveEntriesTo }` 或 `{ withEntries: true }`，否则 409 |
| GET | `/api/vaults/:vid/entries?categoryId=&query=` | 条目列表（可按分类过滤、关键词搜索，按更新时间倒序） |
| GET | `/api/vaults/:vid/entries/:eid` | 单个条目（含密码明文） |
| POST | `/api/vaults/:vid/entries` | 新建条目 `{ categoryId, title, account?, password?, secondaryPassword?, url?, note? }`，生成 seq=1 版本节点 |
| PATCH | `/api/vaults/:vid/entries/:eid` | 修改条目（只传要改的字段），内容有变化就追加一个版本节点 |
| DELETE | `/api/vaults/:vid/entries/:eid` | 软删除（进回收站），版本链保留 |
| POST | `/api/vaults/:vid/entries/batch` | **批量写入** `{ items: EntryInput[], onDuplicate?: "skip"\|"overwrite"\|"create" }`，逐条返回 `created / updated / duplicate / failed` |
| GET | `/api/vaults/:vid/entries/:eid/versions` | 该条目的版本链（旧 → 新） |
| POST | `/api/vaults/:vid/entries/:eid/versions/:verId/restore` | 恢复到某个历史版本（追加一个 `rollback` 节点） |

### 条目字段（EntryInput）

| 字段 | 说明 |
|---|---|
| `categoryId` | 必填，所属分类 id |
| `title` | 必填，1–60 字 |
| `account` | 账号，可空 |
| `password` | 密码，可空 |
| `secondaryPassword` | 二级密码，可空（`""` 或 `null` 都当没有） |
| `url` | 官网，可空；不带协议时自动补 `https://` |
| `note` | 备注，可空 |

### 错误码

| code | HTTP | 含义 |
|---|---|---|
| `invalid_args` | 400 | 参数校验失败（如标题为空、URL 不合法） |
| `not_found` | 404 | 保险库 / 分类 / 条目 / 版本不存在 |
| `category_exists` | 409 | 分类重名（忽略大小写） |
| `category_not_empty` | 409 | 删除分类未指定条目去向 |

## 4. 调用示例

### Python 3（只用标准库）

```python
import json, urllib.request

BASE = "http://127.0.0.1:38470"
VAULT = "vault_xxx"   # GET /api/vaults 拿到的 id

def call(method, path, body=None):
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req) as r:
        return json.loads(r.read().decode("utf-8"))

# 1) 查已有分类，没有就建
cats = call("GET", f"/api/vaults/{VAULT}/categories")["data"]
cat = next((c for c in cats if c["name"] == "游戏账号"), None)
if not cat:
    cat = call("POST", f"/api/vaults/{VAULT}/categories", {"name": "游戏账号"})["data"]

# 2) 批量写入
items = [
    {"categoryId": cat["id"], "title": "Steam", "account": "player@example.com",
     "password": "Nima@2026!", "url": "store.steampowered.com", "note": "主账号"},
    {"categoryId": cat["id"], "title": "Epic Games", "account": "player@example.com",
     "password": "Epic#2025", "url": "store.epicgames.com"},
]
res = call("POST", f"/api/vaults/{VAULT}/entries/batch", {"items": items, "onDuplicate": "skip"})["data"]
for r in res:
    print(r["index"], r["status"], r.get("title"), r.get("error", ""))
```

### PowerShell 7

```powershell
$base  = "http://127.0.0.1:38470"
$vault = "vault_xxx"

# 新建分类
$cat = Invoke-RestMethod -Method Post -Uri "$base/api/vaults/$vault/categories" `
  -ContentType "application/json; charset=utf-8" `
  -Body (@{ name = "游戏账号" } | ConvertTo-Json)

# 批量写入
$body = @{
  onDuplicate = "skip"
  items = @(
    @{ categoryId = $cat.data.id; title = "Steam"; account = "player@example.com"; password = "Nima@2026!"; url = "store.steampowered.com" },
    @{ categoryId = $cat.data.id; title = "Epic Games"; account = "player@example.com"; password = "Epic#2025" }
  )
} | ConvertTo-Json -Depth 6

Invoke-RestMethod -Method Post -Uri "$base/api/vaults/$vault/entries/batch" `
  -ContentType "application/json; charset=utf-8" -Body $body
```

> 中文乱码提示：PowerShell 7 用 `-ContentType "application/json; charset=utf-8"` 并以 UTF-8 读文件（`Get-Content -Raw -Encoding utf8`）；Python 用 `ensure_ascii=False` + `encode("utf-8")`。

## 5. 典型工作流（Agent 写脚本入库）

1. 用户把混乱文本保存为本地文件（如 `D:\乱七八糟账号.txt`），只告诉 Agent 文件路径。
2. Agent 写一个一次性脚本（Python 或 PowerShell 7）：
   - 读文件 → 按自己的规则切分（每行 / 每段 / 正则）
   - `GET /api/vaults` 拿到保险库 id
   - 查分类、缺的用 `POST .../categories` 建
   - `POST .../entries/batch` 批量写入（重复的 `skip`）
   - 打印每条结果统计（成功 / 重复 / 失败）
3. 脚本在本地运行：账号密码只在本地文件和本地 API 之间流动，**AI 全程看不到明文**。
4. 软件界面实时刷新；每条写入自动进版本链；写操作记审计日志（不含密码）。

## 6. 示例脚本

仓库 `scripts/` 下有两份可直接改的模板（都支持用环境变量 `NIMA_API` / `NIMA_VAULT` / `NIMA_SOURCE` 覆盖配置）：

- `scripts/示例-批量导入.py`：Python 3，仅标准库
- `scripts/示例-批量导入.ps1`：PowerShell 7（UTF-8 BOM，Windows PowerShell 5.1 也能跑）

两份都把「切分函数」单独抽出来（`parse_source` / `Parse-Source`），Agent 只需针对当前这份混乱文本改切分规则，其余调用逻辑不用动。打印结果时只输出标题与状态，不打印密码明文。两者都已实测通过。

## 7. 验收标准

- [x] 软件启动后 `GET /api/status` 返回 ok，端口与界面显示一致。
- [x] Python / PowerShell 脚本能建分类、批量写入并拿到逐条结果。
- [x] 每次 `PATCH` 修改条目都会在版本链留下节点（`source: "api"`），恢复版本追加 `rollback` 节点。
- [x] 写入后已打开的软件界面自动刷新出新分类 / 新条目。
- [x] 删除分类未指定条目去向时返回 409 `category_not_empty`。
- [x] 审计日志有记录且不含密码明文。
