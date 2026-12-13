/**
 * mfrrca-api —— mfrrca.com 的邮件能力与下载校验（Cloudflare Workers）
 *
 * 端点
 *   GET  /health
 *   POST /v1/code            发送 6 位验证码（Resend）
 *   POST /v1/verify          校验验证码，换一张下载用的短期令牌
 *   GET  /v1/dl/:slug?token= 校验令牌后 302 到真实发布页（GitHub / Modrinth）
 *   POST /v1/notify          内部通知（需要 X-Notify-Token）
 *
 * 绑定
 *   KV   CODES
 *   secrets: RESEND_API_KEY / TOKEN_SECRET / NOTIFY_TOKEN
 *   vars:    FROM_EMAIL / FROM_NAME / ADMIN_EMAIL / ALLOWED_ORIGINS / CATALOG_URL
 */

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

/* ---------- 小工具 ---------- */

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64url(bytes) {
  let s = "";
  const a = new Uint8Array(bytes);
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unb64url(str) {
  const s = String(str).replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}

async function sha256Hex(msg) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(msg));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 定长比较，避免按字节提前返回 */
function same(a, b) {
  const x = String(a || "");
  const y = String(b || "");
  if (x.length !== y.length) return false;
  let r = 0;
  for (let i = 0; i < x.length; i++) r |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return r === 0;
}

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...JSON_HEADERS, ...extra },
  });
}

function bad(message, status = 400, code = "bad_request") {
  return json({ ok: false, code, message }, status);
}

function corsHeaders(env, request) {
  const origin = request.headers.get("Origin") || "";
  const allowed = String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const h = {
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type,x-notify-token",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
  if (origin && (allowed.includes(origin) || allowed.includes("*"))) {
    h["access-control-allow-origin"] = origin;
  }
  return h;
}

/* ---------- 邮箱与验证码 ---------- */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function normalizeEmail(v) {
  const e = String(v || "").trim().toLowerCase();
  if (!EMAIL_RE.test(e) || e.length > 254) return null;
  return e;
}

function randomCode() {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1000000;
  return String(n).padStart(6, "0");
}

async function codeKey(env, email, purpose) {
  return `code:${purpose}:${await sha256Hex(email.toLowerCase())}`;
}

async function sendMail(env, { to, subject, text, html, replyTo }) {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.RESEND_API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      from: `${env.FROM_NAME || "mfrrca"} <${env.FROM_EMAIL}>`,
      to: Array.isArray(to) ? to : [to],
      subject,
      text,
      html,
      ...(replyTo ? { reply_to: replyTo } : {}),
    }),
  });
  const body = await res.text();
  if (!res.ok) {
    console.error("resend failed", res.status, body.slice(0, 400));
    throw new Error("mail_provider_failed");
  }
  try {
    return JSON.parse(body).id;
  } catch {
    return null;
  }
}

function codeMail({ code, minutes, purpose }) {
  const label =
    purpose === "download" ? "下载校验" : purpose === "notify" ? "订阅确认" : "身份校验";
  const text =
    `你正在 mfrrca.com 进行${label}。\n\n验证码：${code}\n\n${minutes} 分钟内有效，只能使用一次。\n` +
    `如果不是你本人操作，忽略这封邮件即可。`;
  const html = `<div style="font:16px/1.75 system-ui,-apple-system,'Segoe UI','Microsoft YaHei',sans-serif;color:#16171a;max-width:520px">
  <p style="margin:0 0 18px;color:#7d7a72;font-size:12px;letter-spacing:.14em;text-transform:uppercase">mfrrca · ${label}</p>
  <p style="margin:0 0 14px">你正在 mfrrca.com 进行${label}，验证码：</p>
  <p style="margin:0 0 18px;font:600 30px/1.2 ui-monospace,Consolas,monospace;letter-spacing:.22em">${code}</p>
  <p style="margin:0 0 8px">${minutes} 分钟内有效，只能使用一次。</p>
  <p style="margin:0;color:#7d7a72;font-size:13px">如果不是你本人操作，忽略这封邮件即可。</p>
</div>`;
  return { subject: `mfrrca.com ${label}验证码：${code}`, text, html };
}

/* ---------- 令牌 ---------- */

async function signToken(env, payload) {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const sig = b64url(await hmac(env.TOKEN_SECRET, body));
  return `${body}.${sig}`;
}

async function readToken(env, token) {
  const [body, sig] = String(token || "").split(".");
  if (!body || !sig) return null;
  const expect = b64url(await hmac(env.TOKEN_SECRET, body));
  if (!same(sig, expect)) return null;
  let p;
  try {
    p = JSON.parse(dec.decode(unb64url(body)));
  } catch {
    return null;
  }
  if (!p || typeof p.exp !== "number" || p.exp < Math.floor(Date.now() / 1000)) return null;
  return p;
}

/* ---------- 目录（唯一的产物来源） ---------- */

let catalogCache = { at: 0, map: null };

async function catalog(env) {
  const now = Date.now();
  if (catalogCache.map && now - catalogCache.at < 5 * 60 * 1000) return catalogCache.map;
  const url = env.CATALOG_URL || "https://www.mfrrca.com/catalog.json";
  const res = await fetch(url, { cf: { cacheTtl: 300, cacheEverything: true } });
  if (!res.ok) throw new Error("catalog_unavailable");
  const data = await res.json();
  const map = new Map();
  for (const it of data.items || []) {
    // KV 自存的条目没有外部 url，也要进表。
    if (it && it.slug && (it.url || it.storage === "kv")) map.set(it.slug, it);
  }
  catalogCache = { at: now, map };
  return map;
}

/* ---------- 限流 ---------- */

async function bump(env, key, ttl) {
  const cur = Number((await env.CODES.get(key)) || 0) + 1;
  await env.CODES.put(key, String(cur), { expirationTtl: ttl });
  return cur;
}

async function allow(env, email, ip) {
  const eKey = `rl:send:${await sha256Hex(email)}`;
  const last = Number((await env.CODES.get(eKey)) || 0);
  const now = Math.floor(Date.now() / 1000);
  if (last && now - last < 60) return { ok: false, retry: 60 - (now - last), why: "cooldown" };

  const dayKey = `rl:day:${await sha256Hex(email)}`;
  const day = Number((await env.CODES.get(dayKey)) || 0);
  if (day >= 10) return { ok: false, retry: 3600, why: "email_daily" };

  const ipKey = `rl:ip:${await sha256Hex(ip || "unknown")}`;
  const ipCount = Number((await env.CODES.get(ipKey)) || 0);
  if (ipCount >= 20) return { ok: false, retry: 3600, why: "ip_hourly" };

  await env.CODES.put(eKey, String(now), { expirationTtl: 120 });
  await bump(env, dayKey, 86400);
  await bump(env, ipKey, 3600);
  return { ok: true };
}

/* ---------- 路由 ---------- */

async function handleCode(env, request) {
  const body = await request.json().catch(() => null);
  const email = normalizeEmail(body?.email);
  const purpose = String(body?.purpose || "download");
  if (!email) return bad("邮箱格式不对", 422, "invalid_email");
  if (!["download", "notify", "login"].includes(purpose)) return bad("purpose 不合法", 422);

  const ip =
    request.headers.get("CF-Connecting-IP") || request.headers.get("x-forwarded-for") || "";
  const gate = await allow(env, email, ip);
  if (!gate.ok) {
    return json(
      { ok: false, code: gate.why, message: "请求太频繁，稍后再试" },
      429,
      { "retry-after": String(gate.retry) }
    );
  }

  // 全局日额度：防止被别人拿去当垃圾邮件发射器，把 Resend 的 100 封/天烧光。
  // 超了就整站停发（不给对方继续试的机会），而不是让一个坏人把额度用尽。
  const day = new Date().toISOString().slice(0, 10);
  const budgetKey = `rl:budget:${day}`;
  const sentToday = Number((await env.CODES.get(budgetKey)) || 0);
  const cap = Number(env.DAILY_SEND_CAP || 80);
  if (sentToday >= cap) {
    console.warn("daily cap reached", day, sentToday);
    return json(
      { ok: false, code: "budget_exhausted", message: "今日发信额度已用完，请明天再试" },
      429
    );
  }

  const code = randomCode();
  const minutes = 10;
  const key = await codeKey(env, email, purpose);
  const hashed = b64url(await hmac(env.TOKEN_SECRET, `${email}:${purpose}:${code}`));
  await env.CODES.put(
    key,
    JSON.stringify({ h: hashed, tries: 0, exp: Date.now() + minutes * 60000 }),
    { expirationTtl: minutes * 60 + 60 }
  );

  const mail = codeMail({ code, minutes, purpose });
  await sendMail(env, { to: email, ...mail, replyTo: env.ADMIN_EMAIL });
  await bump(env, budgetKey, 172800);

  return json({ ok: true, minutes, message: "验证码已发出" }, 202);
}

async function handleVerify(env, request) {
  const body = await request.json().catch(() => null);
  const email = normalizeEmail(body?.email);
  const purpose = String(body?.purpose || "download");
  const code = String(body?.code || "").replace(/\D/g, "");
  if (!email) return bad("邮箱格式不对", 422, "invalid_email");
  if (code.length !== 6) return bad("验证码是 6 位数字", 422, "invalid_code");

  const key = await codeKey(env, email, purpose);
  const raw = await env.CODES.get(key);
  if (!raw) return bad("验证码已过期，请重新获取", 410, "code_expired");

  let rec;
  try {
    rec = JSON.parse(raw);
  } catch {
    return bad("验证码状态异常", 500, "state");
  }
  if (!rec || rec.exp < Date.now()) return bad("验证码已过期，请重新获取", 410, "code_expired");
  if (Number(rec.tries) >= 5) {
    await env.CODES.delete(key);
    return bad("尝试次数过多，请重新获取", 429, "too_many_tries");
  }

  const expect = b64url(await hmac(env.TOKEN_SECRET, `${email}:${purpose}:${code}`));
  if (!same(expect, rec.h)) {
    rec.tries = Number(rec.tries) + 1;
    await env.CODES.put(key, JSON.stringify(rec), {
      expirationTtl: Math.max(60, Math.floor((rec.exp - Date.now()) / 1000)),
    });
    return bad("验证码不对", 401, "code_mismatch");
  }

  await env.CODES.delete(key);
  const exp = Math.floor(Date.now() / 1000) + 30 * 60;
  const token = await signToken(env, {
    scope: purpose,
    exp,
    sub: await sha256Hex(email),
  });
  return json({ ok: true, token, exp, expiresIn: 1800 });
}

async function handleDownload(env, request, url) {
  const slug = decodeURIComponent(url.pathname.replace(/^\/v1\/dl\//, ""));
  const token = url.searchParams.get("token") || "";
  const payload = await readToken(env, token);
  if (!payload) return bad("令牌无效或已过期，请重新验证", 401, "token");
  if (payload.scope !== "download") return bad("令牌用途不对", 403, "scope");

  const map = await catalog(env);
  const item = map.get(slug);
  if (!item) return bad("没有这个文件", 404, "not_found");
  return serveItem(env, request, item, slug);
}

function guessType(filename) {
  const lower = String(filename).toLowerCase();
  if (lower.endsWith(".zip")) return "application/zip";
  if (lower.endsWith(".jar")) return "application/java-archive";
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return "application/gzip";
  if (lower.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

/** "151 MB" / "75 KB" → 字节数；解析不出来就当超大处理。 */
function parseSize(size) {
  const m = String(size || "").match(/([\d.]+)\s*(B|KB|MB|GB)/i);
  if (!m) return Infinity;
  const n = parseFloat(m[1]);
  const unit = m[2].toUpperCase();
  const mul = unit === "GB" ? 1024 ** 3 : unit === "MB" ? 1024 ** 2 : unit === "KB" ? 1024 : 1;
  return Math.round(n * mul);
}

/**
 * 没有 R2 时把下载接到我们的域名上：
 *   redirect —— 302 到 Release 资产，浏览器自己从 GitHub CDN 拉（不占 Worker 带宽）
 *   stream   —— Worker 代理一遍，地址栏始终是 dl.mfrrca.com（大文件不推荐）
 * auto 模式下按体积决定：小文件代理（保住自有域名和文件名），大文件 302（省带宽）。
 */
async function proxyRelease(request, item, filename) {
  const headers = new Headers();
  const range = request.headers.get("range");
  if (range) headers.set("range", range);

  const upstream = await fetch(item.url, {
    method: request.method === "HEAD" ? "HEAD" : "GET",
    headers,
    redirect: "follow",
  });

  const out = new Headers();
  for (const h of [
    "content-type",
    "content-length",
    "content-range",
    "accept-ranges",
    "etag",
    "last-modified",
  ]) {
    const v = upstream.headers.get(h);
    if (v) out.set(h, v);
  }
  out.set("content-disposition", `attachment; filename="${filename.replace(/["\\]/g, "")}"`);
  out.set("cache-control", "public, max-age=86400");
  out.set("x-mfrrca-source", "release-proxy");
  return new Response(request.method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    headers: out,
  });
}

/**
 * 自己存的大文件：catalog 里写 storage:"kv" + parts:n + partSizes:[...]，
 * 分片以 file:<slug>:<i> 存在 FILES 命名空间（单个 value ≤ 25MiB）。
 * 按需拼接 + 支持 Range：断点续传、多线程下载、暂停后继续都能用。
 */
async function serveKvFile(env, request, item, slug, filename) {
  if (!env.FILES) return bad("文件存储没有绑定", 500, "files_binding");

  const parts = Math.max(1, Number(item.parts || 1));
  const sizes = Array.isArray(item.partSizes) ? item.partSizes.map(Number) : [];
  const total =
    sizes.length === parts ? sizes.reduce((a, b) => a + b, 0) : Number(item.bytes || 0);

  const offsets = [];
  let acc = 0;
  for (let i = 0; i < parts; i++) {
    offsets.push(acc);
    acc += sizes[i] || 0;
  }

  const headers = {
    "content-type": guessType(filename),
    "content-disposition": `attachment; filename="${filename.replace(/["\\]/g, "")}"`,
    "cache-control": "public, max-age=86400",
    "accept-ranges": "bytes",
    "x-mfrrca-source": "kv-file",
    "x-content-type-options": "nosniff",
  };

  let start = 0;
  let end = Math.max(0, total - 1);
  let status = 200;

  const rangeHeader = request.headers.get("range");
  const m = rangeHeader ? /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim()) : null;
  if (m && total > 0) {
    const a = m[1];
    const b = m[2];
    if (a === "" && b !== "") {
      start = Math.max(0, total - Number(b));
      end = total - 1;
    } else {
      start = Number(a);
      end = b === "" ? total - 1 : Math.min(Number(b), total - 1);
    }
    if (start > end || start >= total) {
      return new Response(null, {
        status: 416,
        headers: { "content-range": `bytes */${total}`, "x-mfrrca-source": "kv-file" },
      });
    }
    status = 206;
    headers["content-range"] = `bytes ${start}-${end}/${total}`;
    headers["content-length"] = String(end - start + 1);
  } else if (total > 0) {
    headers["content-length"] = String(total);
  }

  if (request.method === "HEAD") return new Response(null, { status, headers });

  // 片内用流读取 + 跳过前缀来对齐偏移（KV 的 range.offset 在生产上会被忽略），
  // 每次只往客户端推 1MiB，内存和背压都稳。
  const CAP = 1 << 20;
  let partIndex = 0;
  let reader = null;
  let skipLeft = 0;
  let partRemain = 0;
  let served = 0;
  const want = end - start + 1;

  async function openPart(i) {
    const partStart = offsets[i];
    const partSize = sizes[i] || 0;
    const from = Math.max(start, partStart) - partStart;
    const lastByte = Math.min(end, partStart + partSize - 1) - partStart;
    const stream = await env.FILES.get(`file:${slug}:${i}`, "stream");
    if (!stream) throw new Error(`missing part ${i}`);
    reader = stream.getReader();
    skipLeft = from;
    partRemain = lastByte - from + 1;
  }

  const stream = new ReadableStream({
    async pull(controller) {
      try {
        for (;;) {
          if (served >= want) {
            controller.close();
            return;
          }
          if (!reader) {
            if (partIndex >= parts) {
              controller.close();
              return;
            }
            await openPart(partIndex);
            if (partRemain <= 0) {
              partIndex++;
              reader = null;
              continue;
            }
          }
          const { done, value } = await reader.read();
          if (done) {
            reader = null;
            partIndex++;
            continue;
          }
          let off = 0;
          let len = value.byteLength;
          if (skipLeft > 0) {
            const s = Math.min(skipLeft, len);
            skipLeft -= s;
            off += s;
            len -= s;
            if (len === 0) continue;
          }
          const take = Math.min(len, partRemain, want - served, CAP);
          if (take <= 0) continue;
          controller.enqueue(value.subarray(off, off + take));
          served += take;
          partRemain -= take;
          if (partRemain <= 0) {
            try {
              await reader.cancel();
            } catch {}
            reader = null;
            partIndex++;
          }
          return;
        }
      } catch (err) {
        console.warn("kv stream failed", String(err));
        controller.error(err);
      }
    },
  });

  return new Response(stream, { status, headers });
}

async function serveItem(env, request, item, slug) {
  const key = item.r2;
  const filename = item.file || `${slug}.bin`;

  // 境外访客直连 GitHub Release（Fastly 更快），境内继续走 Worker 代理。
  if (item.mirror) {
    const cc = (request.cf && request.cf.country) || "CN";
    if (cc !== "CN" && cc !== "HK" && cc !== "MO" && cc !== "TW") {
      return new Response(null, {
        status: 302,
        headers: { location: item.mirror, "cache-control": "no-store", "x-mfrrca-source": "release-mirror" },
      });
    }
  }

  if (item.storage === "kv") {
    return serveKvFile(env, request, item, slug, filename);
  }

  if (key && env.BUCKET) {
    const range = request.headers.get("range");
    const obj = await env.BUCKET.get(key, range ? { range: request.headers } : undefined);
    if (!obj) return bad("文件还在上传，稍后再试", 404, "object_missing");

    const headers = {
      "content-type": guessType(filename),
      "accept-ranges": "bytes",
      "cache-control": "public, max-age=31536000, immutable",
      "content-disposition": `attachment; filename="${filename.replace(/["\\]/g, "")}"`,
      "x-mfrrca-source": "r2",
      "x-content-type-options": "nosniff",
    };
    let status = 200;
    if (obj.range && range) {
      status = 206;
      headers["content-length"] = String(obj.range.length);
      headers["content-range"] =
        `bytes ${obj.range.offset}-${obj.range.offset + obj.range.length - 1}/${obj.size}`;
    } else {
      headers["content-length"] = String(obj.size);
    }
    return new Response(request.method === "HEAD" ? null : obj.body, { status, headers });
  }

  const mode = (env.DL_MODE || "auto").toLowerCase();
  const maxMb = Number(env.DL_STREAM_MAX_MB || 20);
  const bytes = parseSize(item.size);
  const streamIt =
    mode === "stream" || (mode === "auto" && bytes <= maxMb * 1024 * 1024);

  if (streamIt) {
    try {
      return await proxyRelease(request, item, filename);
    } catch (err) {
      console.warn("proxy failed, fallback to redirect", String(err));
    }
  }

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

/**
 * dl.mfrrca.com 上的公开下载口：/<slug> → R2 对象（或 302 回原地址）。
 * 站点的 RELAY_BASE 填成 https://dl.mfrrca.com 之后，页面上的按钮就走这里。
 */
async function handleDlHost(request, env, url) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return bad("只支持 GET", 405, "method");
  }
  const slug = decodeURIComponent(url.pathname.replace(/^\/+|\/+$/g, ""));
  if (!slug || slug.includes("/")) return bad("地址不对", 404, "not_found");

  const map = await catalog(env);
  const item = map.get(slug);
  if (!item) return bad("没有这个文件", 404, "not_found");

  if (request.method === "HEAD" && item.r2 && env.BUCKET) {
    const head = await env.BUCKET.head(item.r2);
    if (!head) return bad("文件还在上传，稍后再试", 404, "object_missing");
    const filename = item.file || `${slug}.bin`;
    return new Response(null, {
      headers: {
        "content-type": guessType(filename),
        "content-length": String(head.size),
        "accept-ranges": "bytes",
        "cache-control": "public, max-age=31536000, immutable",
        "content-disposition": `attachment; filename="${filename.replace(/["\\]/g, "")}"`,
        "x-mfrrca-source": "r2",
      },
    });
  }
  return serveItem(env, request, item, slug);
}

async function handleNotify(env, request) {
  const given = request.headers.get("x-notify-token") || "";
  if (!env.NOTIFY_TOKEN || !same(given, env.NOTIFY_TOKEN)) {
    return bad("未授权", 401, "unauthorized");
  }
  const body = await request.json().catch(() => null);
  const subject = String(body?.subject || "").slice(0, 180).trim();
  const text = String(body?.text || "").slice(0, 4000).trim();
  if (!subject || !text) return bad("subject 和 text 都要有", 422);

  const id = await sendMail(env, {
    to: env.ADMIN_EMAIL,
    subject: `[mfrrca] ${subject}`,
    text,
    html: `<div style="font:15px/1.7 system-ui,sans-serif;white-space:pre-wrap;color:#16171a">${text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")}</div>`,
    replyTo: env.ADMIN_EMAIL,
  });
  return json({ ok: true, id });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(env, request);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    try {
      // dl.mfrrca.com 走下载口，其余主机名走 API。
      if (url.hostname.startsWith("dl.")) {
        const dl = await handleDlHost(request, env, url);
        for (const [k, v] of Object.entries(cors)) dl.headers.set(k, v);
        return dl;
      }

      let res;
      if (url.pathname === "/health") {
        res = json({ ok: true, service: "mfrrca-api", ts: new Date().toISOString() });
      } else if (url.pathname === "/v1/code" && request.method === "POST") {
        res = await handleCode(env, request);
      } else if (url.pathname === "/v1/verify" && request.method === "POST") {
        res = await handleVerify(env, request);
      } else if (url.pathname.startsWith("/v1/dl/") && request.method === "GET") {
        res = await handleDownload(env, request, url);
      } else if (url.pathname === "/v1/notify" && request.method === "POST") {
        res = await handleNotify(env, request);
      } else {
        res = bad("没有这个端点", 404, "not_found");
      }
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
      return res;
    } catch (err) {
      console.error("unhandled", err?.stack || String(err));
      const res = bad("服务暂时不可用", 500, "internal");
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
      return res;
    }
  },
};
