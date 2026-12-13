/**
 * 极简下载 Worker：dl.mfrrca.com/<slug> → GitHub Release 资产。
 *
 * 只做一件事，不依赖 KV、不需要任何 secret：
 *   - 小文件（≤ DL_STREAM_MAX_MB）由 Worker 代理，地址栏始终是 dl.mfrrca.com，文件名也对；
 *   - 大文件 302 到 Release 资产，浏览器直接从 GitHub CDN 拉，不占 Worker 带宽。
 *
 * 用法（dashboard 五分钟版）：
 *   1. Workers & Pages → Create → Worker，把这段整个粘进去，Deploy；
 *   2. 该 Worker → Settings → Variables and Secrets，加
 *        DL_STREAM_MAX_MB = 20
 *        CATALOG_URL = https://www.mfrrca.com/catalog.json
 *   3. Triggers → Custom Domains → Add → dl.mfrrca.com；
 *   4. 站点 config.py 里 RELAY_BASE = "https://dl.mfrrca.com"，重新 build + deploy。
 */

let cache = { at: 0, items: new Map() };

async function catalog(env) {
  const url = env.CATALOG_URL || "https://www.mfrrca.com/catalog.json";
  if (cache.items.size && Date.now() - cache.at < 60_000) return cache.items;
  const res = await fetch(url, { cf: { cacheTtl: 60, cacheEverything: true } });
  if (!res.ok) throw new Error(`catalog ${res.status}`);
  const data = await res.json();
  const items = new Map();
  for (const it of data.items || []) {
    if (it && it.slug) items.set(it.slug, it);
  }
  cache = { at: Date.now(), items };
  return items;
}

function bytes(size) {
  const m = String(size || "").match(/([\d.]+)\s*(B|KB|MB|GB)/i);
  if (!m) return Infinity;
  const mul = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 }[m[2].toUpperCase()];
  return Math.round(parseFloat(m[1]) * mul);
}

function type(name) {
  const n = name.toLowerCase();
  if (n.endsWith(".zip")) return "application/zip";
  if (n.endsWith(".jar")) return "application/java-archive";
  return "application/octet-stream";
}

function text(msg, status, extra = {}) {
  return new Response(msg, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...extra },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method !== "GET" && request.method !== "HEAD") return text("只支持 GET", 405);

    const slug = decodeURIComponent(url.pathname.replace(/^\/+|\/+$/g, ""));
    if (!slug || slug.includes("/")) return text("没有这个文件", 404);

    const items = await catalog(env);
    const item = items.get(slug);
    if (!item) return text("没有这个文件", 404);

    const filename = item.file || `${slug}.bin`;
    const disposition = `attachment; filename="${filename.replace(/["\\]/g, "")}"`;

    const maxMb = Number(env.DL_STREAM_MAX_MB || 20);
    if (bytes(item.size) > maxMb * 1024 * 1024) {
      return new Response(null, {
        status: 302,
        headers: {
          location: item.url,
          "cache-control": "no-store",
          "x-mfrrca-file": filename,
          "x-mfrrca-source": "release-redirect",
        },
      });
    }

    const headers = new Headers();
    const range = request.headers.get("range");
    if (range) headers.set("range", range);
    const up = await fetch(item.url, {
      method: request.method === "HEAD" ? "HEAD" : "GET",
      headers,
      redirect: "follow",
    });

    const out = new Headers();
    for (const h of ["content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
      const v = up.headers.get(h);
      if (v) out.set(h, v);
    }
    out.set("content-type", type(filename));
    out.set("content-disposition", disposition);
    out.set("cache-control", "public, max-age=86400");
    out.set("x-mfrrca-source", "release-proxy");

    return new Response(request.method === "HEAD" ? null : up.body, {
      status: up.status,
      headers: out,
    });
  },
};
