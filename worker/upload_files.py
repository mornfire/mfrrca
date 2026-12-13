# -*- coding: utf-8 -*-
"""把本地 jar 切成 ≤24MiB 的分片，传进 Cloudflare KV（FILES 命名空间）。

用法：
    python upload_files.py ymondf-ymondf-0-4-1 C:\\path\\ymondf-0.4.1.jar
    python upload_files.py gmld-gmld-1-0-0   C:\\path\\gmld-1.0.0.jar

传完打印一份 JSON（parts / partSizes / bytes / sha256），直接贴进 catalog。
"""
import hashlib
import json
import sys
import time
import urllib.parse
import urllib.request

ACCOUNT = "b2935ffd288684aaad259c0e4b4488ef"
NAMESPACE = "22ac669dcea9489da28038aafd260841"  # FILES
TOKEN_PATH = r"C:\Users\Wei\.cf_token_mfrrca"
CHUNK = 24 * 1024 * 1024  # KV 单个 value 上限 25MiB，留一点余量


def token():
    with open(TOKEN_PATH, "r", encoding="ascii") as f:
        return f.read().strip()


def put(key, blob):
    url = (
        "https://api.cloudflare.com/client/v4/accounts/%s/storage/kv/namespaces/%s/values/%s"
        % (ACCOUNT, NAMESPACE, urllib.parse.quote(key, safe=""))
    )
    req = urllib.request.Request(
        url,
        data=blob,
        method="PUT",
        headers={
            "Authorization": "Bearer " + token(),
            "Content-Type": "application/octet-stream",
        },
    )
    for attempt in range(1, 4):
        try:
            with urllib.request.urlopen(req, timeout=900) as r:
                body = json.loads(r.read().decode("utf-8"))
            if not body.get("success"):
                raise RuntimeError("API 失败: %s" % body.get("errors"))
            return True
        except Exception as exc:  # noqa: BLE001
            if attempt == 3:
                raise
            print("   重试 %d（%s）" % (attempt, exc))
            time.sleep(3)


def main():
    slug, path = sys.argv[1], sys.argv[2]
    data = open(path, "rb").read()
    total = len(data)
    parts = (total + CHUNK - 1) // CHUNK
    print("文件 %s  %d 字节  → %d 片" % (path, total, parts))

    sizes = []
    for i in range(parts):
        blob = data[i * CHUNK : (i + 1) * CHUNK]
        sizes.append(len(blob))
        key = "file:%s:%d" % (slug, i)
        put(key, blob)
        print("  片 %d/%d  %d 字节  已写入 %s" % (i + 1, parts, len(blob), key))

    meta = {
        "slug": slug,
        "parts": parts,
        "partSizes": sizes,
        "bytes": total,
        "sha256": hashlib.sha256(data).hexdigest(),
    }
    print(json.dumps(meta, ensure_ascii=False))


if __name__ == "__main__":
    main()
