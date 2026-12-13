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

## R2 下载（把大文件从 GitHub 搬到 Cloudflare R2）

核心思路：**桶私有 + Worker 流式输出**，出口流量不花钱，大文件不再吃 GitHub 的 LFS 带宽。
站点侧只动两个开关：`config.py` 的 `R2_KEYS` 和 `RELAY_BASE`。

### 1. 建桶

Dashboard → R2 → Create bucket，名字 `mfrrca-dl`，Location 选 Automatic。

### 2. 传对象

```powershell
npx wrangler login
npx wrangler r2 object put "mfrrca-dl/releases/stellex/1.0.5/stellex-loader-1.0.0-server.zip" `
  --file "C:\path\stellex-loader-1.0.0-server.zip" `
  --content-type application/zip `
  --content-disposition 'attachment; filename="stellex-loader-1.0.0-server.zip"'
```

- 文件不大（<300MB）也可以直接在 Dashboard 里拖进桶。
- 批量/大文件建议用 `rclone`（S3 兼容，选 provider Cloudflare，endpoint 用 `<accountid>.r2.cloudflarestorage.com`），支持断点续传。
- **桶保持私有**，不要开 Public access —— 对外只暴露 `dl.mfrrca.com`。

### 3. 绑 Worker

`wrangler.toml` 里把这三行取消注释：

```toml
[[r2_buckets]]
binding = "BUCKET"
bucket_name = "mfrrca-dl"
```

再把 routes 换成两个域名（同一个 Worker 按主机名分流）：

```toml
routes = [
  { pattern = "api.mfrrca.com", custom_domain = true },
  { pattern = "dl.mfrrca.com",  custom_domain = true },
]
```

然后：

```powershell
npx wrangler deploy
```

### 4. 登记到 catalog

`config.py`：

```python
R2_KEYS = {
    "stellex-server": "releases/stellex/1.0.5/stellex-loader-1.0.0-server.zip",
}
```

```powershell
python build.py     # catalog.json 里这条会多出 "r2": "releases/..."
python deploy.py    # 推送站点
```

Worker 读到 `r2` 字段就从桶里流出去；没登记的文件继续 302 回 GitHub，行为不变。

### 5. 切换流量

`config.py` 里把 `RELAY_BASE = "https://dl.mfrrca.com"` 打开，重新 build + deploy，
页面上的下载按钮就全部走 Worker。想灰度就先只改一个文件的链接试。

### 6. 验证

```powershell
curl -I https://dl.mfrrca.com/stellex-server
# 期望：200、content-length 正确、accept-ranges: bytes、content-disposition: attachment

curl -r 0-1023 -o NUL -w "%{http_code} %{size_download}\n" https://dl.mfrrca.com/stellex-server
# 期望：206 1024（断点续传可用）
```

### 7. 收尾

把 GitHub 仓库里那个 151MB 的 LFS 文件删掉（`git lfs rm` + 清历史，或另开仓库只放源码），
Pages 只留站点。之后 LFS 的 1GB/月带宽再也不是瓶颈。

### 额度

| 项 | 免费额度 |
|---|---|
| 存储 | 10 GB |
| 出口流量（R2 → 用户） | **免费** |
| Class A（写/列） | 100 万次/月 |
| Class B（读） | 1000 万次/月 |

超出按 $0.015/GB/月 计。151MB 的包放 60 多个才占满 10GB。

## 域名路由 Release（不用 R2、不用信用卡）

只想让下载走 `dl.mfrrca.com`、背后仍从 GitHub Release 出货，用这条路：

```
dl.mfrrca.com/<slug>  →  Worker  →  GitHub Release 资产
                                    ├─ 小文件（≤20MB）：Worker 代理，地址栏不变
                                    └─ 大文件：302，浏览器直连 GitHub CDN
```

两种模式的实际差别：

| | 302（默认给大文件） | 代理（默认给小文件） |
|---|---|---|
| 地址栏 | 跳到 `github.com/...` | 一直是 `dl.mfrrca.com` |
| 带宽 | 走 GitHub，不经过 Worker | 经过 Worker（免费计划不限流量，但多一跳） |
| 文件名 | GitHub 资产名 | 我们的 `content-disposition` |
| 断点续传 | GitHub 支持 | GitHub 支持，Worker 透传 `Range` |

### 五分钟版（dashboard，不用装任何东西）

1. Workers & Pages → Create → Worker，把 `dl-only.js` 整个粘进编辑器，Deploy。
2. 这个 Worker → Settings → Variables：`DL_STREAM_MAX_MB = 20`、`CATALOG_URL = https://www.mfrrca.com/catalog.json`。
3. Triggers → Custom Domains → Add → `dl.mfrrca.com`（自动建 DNS，橙云开）。
4. 站点 `config.py`：`RELAY_BASE = "https://dl.mfrrca.com"` → `python build.py && python deploy.py`。

### 命令行版（修好 npm 之后）

```powershell
# wrangler.toml 里取消注释 routes，只留 dl.mfrrca.com 那一条
npx wrangler deploy
```

### 验证

```powershell
curl -I https://dl.mfrrca.com/stellex-stellex-loader-installer
# 小文件：200 + content-disposition + x-mfrrca-source: release-proxy

curl -I https://dl.mfrrca.com/stellex-stellex-loader-1-0-0-server
# 大文件：302 + location: https://github.com/... + x-mfrrca-source: release-redirect

curl -r 0-1023 -o NUL -w "%{http_code} %{size_download}\n" https://dl.mfrrca.com/stellex-stellex-loader-installer
# 206 1024 → Range 透传正常
```

### 不想要代理、全部 302

`DL_MODE = "redirect"`。这样 Worker 只回一行 302，几乎零成本，但地址栏会显示 github.com。
