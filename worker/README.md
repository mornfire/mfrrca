# mfrrca-api

mfrrca.com 的邮件能力：**验证码 · 下载校验 · 内部通知**。跑在 Cloudflare Workers 上，发信走 Resend，DNS 与站点共用同一个 Cloudflare 账号。

## 端点

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 存活检查 |
| POST | `/v1/code` | `{email, purpose?}` → 发 6 位验证码（10 分钟、可用 1 次、5 次输错即作废） |
| POST | `/v1/verify` | `{email, code, purpose?}` → `{token, exp}`，令牌 30 分钟 |
| GET | `/v1/dl/:slug?token=` | 令牌有效则 302 到真实发布地址（GitHub Release / Modrinth 页面） |
| POST | `/v1/notify` | 内部通知，需请求头 `X-Notify-Token` |

`purpose` currently：`download`（默认）、`notify`、`login`。令牌里带 `scope`，`download` 的令牌不能拿去别的用途。

产物列表不写死在代码里：运行时读 `https://mfrrca.com/catalog.json`（站点构建时一起发布），所以**加了新文件不需要改 Worker**。

## 部署

```bash
cd office/mfrrca-api
npm install                      # 只装 wrangler
npx wrangler login               # 浏览器里点一下授权（与 mfrrca.com 同一个账号）
npx wrangler kv namespace create CODES
#   把输出的 id 填进 wrangler.toml 的 [[kv_namespaces]]
npx wrangler secret put RESEND_API_KEY    # re_xxx
npx wrangler secret put TOKEN_SECRET      # 随便 32+ 位随机串，签字用
npx wrangler secret put NOTIFY_TOKEN      # 通知端点用，自己定
npx wrangler deploy
```

上线后把 `wrangler.toml` 里 `routes` 那段取消注释再 `deploy` 一次，Worker 就挂到 `api.mfrrca.com`（Cloudflare 会自动加 DNS 记录并签发证书）。

### 密钥从哪来

- `RESEND_API_KEY`：Resend → API Keys。当前 key 所属账号里 `mfrrca.com` 已是 **verified**，`no-reply@mfrrca.com` 可以直接发。
- `TOKEN_SECRET`：`openssl rand -hex 32` 之类，**只放 Worker secret，不进仓库**。换掉它会让所有已发出的令牌立即失效。
- `NOTIFY_TOKEN`：你自己定，调用方放在 `X-Notify-Token` 头里。

## 本地联调

```bash
npx wrangler dev        # 起在 127.0.0.1:8787
# 另开一个终端
python -m http.server 18080 --directory .
# 浏览器打开 http://127.0.0.1:18080/debug.html
```

`debug.html` 只是个手点页面（发码 → 校验 → 换下载地址），不参与站点构建，也不会上线到 mfrrca.com。

## 前端怎么接

```js
// 1) 发码
await fetch("https://api.mfrrca.com/v1/code", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email, purpose: "download" }),
});

// 2) 校验拿令牌
const { token } = await (await fetch("https://api.mfrrca.com/v1/verify", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email, code, purpose: "download" }),
})).json();

// 3) 带着令牌去下载（浏览器会直接跳到 GitHub / Modrinth）
location.href = `https://api.mfrrca.com/v1/dl/${slug}?token=${encodeURIComponent(token)}`;
```

站点现在是「点了就下」；要不要把按钮换成上面这套流程，是产品决定，代码这边只提供能力。

## 限额与成本

- Workers 免费版：**每天 10 万次请求**，KV 免费额度 10 万读/1000 写每天 —— 这个体量用不到付费。
- Resend 免费版：**每天 100 封 / 每月 3000 封**。验证码邮件一封信，够一个个人站用。
- 超过之后 Workers Paid 是 $5/月，Resend 是 $20/月（5 万封）。

## 安全说明

- 验证码与限流状态都存在 KV，键是 `sha256(email)`，**不存明文邮箱**。
- 验证码 10 分钟过期、只能用一次、错 5 次作废；同一邮箱 60 秒冷却、每天 10 封上限；同一 IP 每小时 20 次。
- KV 最终一致：极端并发下限流可能少拦一两次，属于可接受误差；要严格限流得换 Durable Objects。
- 没有加人机验证。如果以后被刷，下一步是 Cloudflare Turnstile（就在同一个面板里开）。
- 当前没有邮箱退订列表（`notify` 用途真要上线前需要补一个）。

## 许可

MIT。
