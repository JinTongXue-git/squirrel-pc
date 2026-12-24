# -*- coding: utf-8 -*-
"""
松鼠 · 本地 API 批量导入示例（Python 3，仅标准库）

用途：
    把一份混乱的账号密码文本，切分后通过本地 HTTP API 写入密码管理器。
    Agent（WorkBuddy / Trae / DeepSeek 等）只需要根据这份实际文本改「切分函数」，
    密码全程只在本地文件与本地 API 之间流动，不经过 AI 转述。

用法：
    1. 打开「松鼠」，确认左下角「本地 API」显示运行中（默认 127.0.0.1:38470）。
    2. 修改下面的 BASE（若端口顺延）、VAULT（保险库名）、SOURCE（混乱文本路径）。
    3. 按实际文本格式改 parse_source() 函数，返回 [{category, title, account, password, url, note}]。
    4. 本地运行：python 示例-批量导入.py

注意：这是「一次性脚本」，专为当前这份文本写，用完即可删。
"""
import json
import os
import sys
import urllib.error
import urllib.request

# 也支持用环境变量覆盖：NIMA_API / NIMA_VAULT / NIMA_SOURCE
BASE = os.environ.get("NIMA_API", "http://127.0.0.1:38470")   # 端口顺延的话改这里，或看软件左下角
VAULT = os.environ.get("NIMA_VAULT", "个人主力")               # 目标保险库名，不存在会自动新建
SOURCE = os.environ.get("NIMA_SOURCE", r"D:\乱七八糟账号.txt")  # 你的混乱文本路径（本地读取）


def call(method, path, body=None):
    """调用本地 API，返回 data 部分；失败直接抛异常。"""
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    req = urllib.request.Request(
        BASE + path,
        data=data,
        method=method,
        headers={"Content-Type": "application/json; charset=utf-8"},
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            result = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        result = json.loads(e.read().decode("utf-8"))
    if not result.get("ok"):
        raise RuntimeError(f"{method} {path} 失败：{result.get('error')}")
    return result.get("data")


def parse_source(text):
    """
    按你的实际文本格式切分。下面只是示例：每行用空白/竖线分成 标题 账号 密码。

    更常见的混乱格式（比如一整段没有排版），可以交给 Agent 写正则或分段规则，
    只要最终返回同样结构的列表即可。
    """
    items = []
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        parts = [p for p in line.replace("｜", "|").split("|") if p.strip()]
        if len(parts) < 3:
            continue
        items.append({
            "category": "导入",
            "title": parts[0].strip(),
            "account": parts[1].strip(),
            "password": parts[2].strip(),
            "url": parts[3].strip() if len(parts) > 3 else "",
            "note": "",
        })
    return items


def ensure_vault(name):
    vaults = call("GET", "/api/vaults")
    for v in vaults:
        if v["name"] == name:
            return v["id"]
    return call("POST", "/api/vaults", {"name": name})["id"]


def ensure_category(vault_id, name):
    cats = call("GET", f"/api/vaults/{vault_id}/categories")
    for c in cats:
        if c["name"] == name:
            return c["id"]
    return call("POST", f"/api/vaults/{vault_id}/categories", {"name": name})["id"]


def main():
    if not os.path.exists(SOURCE):
        print(f"找不到文本文件：{SOURCE}", file=sys.stderr)
        sys.exit(1)

    with open(SOURCE, "r", encoding="utf-8") as f:
        items = parse_source(f.read())
    print(f"切分得到 {len(items)} 条")

    vault_id = ensure_vault(VAULT)
    cat_cache = {}
    payload = []
    for it in items:
        cat = it.get("category") or "导入"
        if cat not in cat_cache:
            cat_cache[cat] = ensure_category(vault_id, cat)
        payload.append({
            "categoryId": cat_cache[cat],
            "title": it["title"],
            "account": it.get("account", ""),
            "password": it.get("password", ""),
            "secondaryPassword": it.get("secondaryPassword"),
            "url": it.get("url", ""),
            "note": it.get("note", ""),
        })

    # 批量写入，重复的跳过（可改 overwrite）
    res = call("POST", f"/api/vaults/{vault_id}/entries/batch",
               {"items": payload, "onDuplicate": "skip"})
    counts = {}
    for r in res:
        counts[r["status"]] = counts.get(r["status"], 0) + 1
    print("写入结果：", counts)
    # 只打印失败原因，不打印密码明文
    for r in res:
        if r["status"] == "failed":
            print(f"  第 {r['index']} 条「{r.get('title')}」失败：{r.get('error')}")


if __name__ == "__main__":
    main()
