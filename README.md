# rickroll-turnstile-hls

一个「先过人机验证、才能看整蛊视频」的 Cloudflare Pages 应用，附带访问统计看板、分享追踪和邮件提醒。

视频不落地、不直链：整片被切成 5 秒一段的 HLS 分片，每个分片请求都要校验签名 Cookie，所以既抓不到完整文件，也没法把链接转给朋友直接播。

> 线上实例：<https://verify.lizhuoxuan.com>

## 工作流程

```
访问 /
   │
   ├─ Turnstile 人机验证 ──失败──→ 记录 fail，停在原页
   │        │通过
   │        ▼
   │   POST /api/getmp4  （服务端 siteverify 复核）
   │        │
   │        ├─ 下发 mp4_pass Cookie（220 秒，HMAC 签名）
   │        └─ 下发 rid Cookie（1 年，用于统计去重）
   │        ▼
   │   自动全屏 + 起播
   │        │
   │        ├─ GET /media/index.m3u8    ← 中间件验签
   │        └─ GET /media/seg000.ts...  ← 每一片都验签
   │        │
   │        └─ 播放中每 10 秒 POST /api/hit?k=beat
   │
   └─ 通行证将过期 → POST /api/renew 静默续期
```

## 功能

### 播放与拦截

- **Turnstile 前置验证**，通过后由服务端二次校验 token，客户端无法伪造
- **HLS 按需加载**：43 个 5 秒分片，`maxBufferLength: 12`，播一段才取下一段
- **双引擎**：Chrome / Edge / Firefox / Android 走本地托管的 hls.js，Safari / iOS 走原生 HLS
- **自动全屏**：必须绑在用户手势内同步调用 `requestFullscreen()`，iOS 上另走 `webkitEnterFullscreen`
- **按键拦截**：`navigator.keyboard.lock()` 锁 ESC / F11，加 keydown 捕获阶段 `preventDefault`，再用 `fullscreenchange` 兜底抢回全屏
- **紧急出口**：5 秒内连按 5 次 ESC 释放拦截，否则真的退不出去
- **滑动续期**：通行证 220 秒，快到期时静默换新，长视频不会中途断

### 防盗链

- `/media/` 下每个请求都过中间件验 HMAC，清单和分片一视同仁
- 5 条历史路径（`/rickroll.mp4`、`/rickroll.bin` 等）硬返 404 + `no-store`，堵 Pages 历史部署的 asset 回落
- `Content-Security-Policy: frame-ancestors` 限定嵌入白名单，`/view` 同样不能被外部站点套走

### 统计看板 `/view`

- **TOTP 登录**：纯动态码，无口令入口。单 IP 8 次 / 10 分钟，全局 50 次 / 10 分钟，超限 429
- **六张卡片**：被整蛊的人数（Cookie 去重）、播放次数、正在观看、通过验证、验证失败、看板登录失败
- **访问日志**：50 条一页、上下双分页，逐行显示时间（UTC + 访客本地）、IP、国家·省份、系统、浏览器、来源
- **每分钟静默刷新**：只替换内容区，不打断滚动；后台标签页跳过
- **只统计视频页**，看板自己的登录与失败不进日志

### 分享与追踪 `/share`

- 填收件邮箱 + 称呼 + 来源渠道 → 生成 16 位十六进制 token → Resend 发信
- 邮件正文含二维码，另附 PNG 附件（邮箱客户端默认拦外链图，附件是备援）
- 二维码由 Worker 自己生成 PNG（`/api/qr`），不经过任何第三方服务
- `/share-view?token=…` 是落地页：打开按钮、二维码、可复制地址；登录态下额外显示打开次数、独立 IP、来源分布、最近明细
- **打开提醒**：有人点开就发信到提醒邮箱，带时间、IP、地区、设备
  - 同 token 同 IP 10 分钟一封，每条链接每天上限 30 封
  - 发信跑在 `waitUntil`，Resend 挂了也不拖慢访客

分享访问写独立的 `share_visits` 表，不污染视频统计。

## 路由

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` | 播放页（Turnstile + 播放器） |
| POST | `/api/getmp4` | 校验 Turnstile，下发通行证与 `rid` |
| POST | `/api/renew` | 通行证滑动续期 |
| POST | `/api/hit` | 埋点：`open` / `verify` / `play` / `fail` / `beat` |
| GET | `/api/qr` | 分享链接二维码 PNG（仅接受 16 位 hex token） |
| GET / POST | `/view` | 看板（未登录显示 TOTP 页，POST 校验 6 位码） |
| GET / POST | `/share` | 创建分享（需先过 `/view` 登录） |
| GET | `/share-view` | 分享落地页 |

## 部署

需要 Node 18+、Cloudflare 账号，以及一个托管在 Cloudflare 的域名。

```bash
git clone https://github.com/lizhuoxuan159/rickroll-turnstile-hls.git
cd rickroll-turnstile-hls
npm install -g wrangler
wrangler login
```

**1. 建 D1 数据库**

```bash
wrangler d1 create rickroll-stats
```

把输出的 `database_id` 填进 `wrangler.toml`，然后建表：

```bash
wrangler d1 execute rickroll-stats --remote --file schema.sql
```

**2. 准备视频分片**

```bash
# 把视频放成 assets/rickroll.mp4
./scripts/build-hls.sh
```

脚本用 `ffmpeg -c copy` 无损转封装，不重新编码。`public/media/` 不进版本库，每次部署前要自己生成。

**3. 配密钥**

```bash
cp .dev.vars.example .dev.vars   # 本地开发用
```

线上在 **Pages → Settings → Variables and Secrets** 里作为 Secret 添加：

| 名称 | 说明 |
|---|---|
| `SIGNING_KEY` | 通行证签名密钥，`openssl rand -hex 32` |
| `SESSION_SECRET` | 看板会话密钥，`openssl rand -hex 32` |
| `TOTP_SECRET` | 看板动态码密钥，Base32 |
| `TURNSTILE_SECRET` | Turnstile 后台的 Secret Key |
| `RESEND_API_KEY` | Resend 的 `re_xxxxxxxx`（不发邮件可以不配） |

还要改三处硬编码成自己站点的东西：

- `public/index.html` 里的 Turnstile **site key**
- `functions/_middleware.js` 的 `FRAME_ANCESTORS`（CSP 嵌入白名单）
- `public/_headers` 里的 `frame-ancestors` 域名

另外 `functions/_lib/pass.js` 里定义了通行证 Cookie 名与媒体路径前缀（`/media/`），
换成别的目录时中间件和构建脚本要一起改。

**4. 部署**

```bash
wrangler pages deploy public --project-name 你的项目名 --branch main
```

**环境变量只对新部署生效**。后台改完变量必须重新部署一次，否则线上跑的还是旧构建。

**5. 生成 TOTP 二维码**

```bash
python3 -c "import base64,os;print(base64.b32encode(os.urandom(20)).decode())"
```

把得到的 Base32 串填进 `TOTP_SECRET`，otpauth 链接：

```
otpauth://totp/Rickroll:view?secret=<你的SECRET>&issuer=Rickroll&algorithm=SHA1&digits=6&period=30
```

## 数据表

三张表，都在 `rickroll-stats` 这个 D1 库里。

| 表 | 用途 |
|---|---|
| `hits` | 视频页事件：`open` / `verify` / `play` / `fail` / `beat` / `login` / `viewfail` |
| `shares` | 分享记录：token、收件邮箱、提醒邮箱、渠道、投递状态 |
| `share_visits` | 分享打开明细：时间、IP、地区、UA、来源、是否已提醒 |

统计去重口径是 **1 年期的 `rid` Cookie**，不是 IP —— 同一个人换网络仍算一个。

## 已知限制

- **iframe 里拦不住 ESC**：全屏下的 ESC 是浏览器层行为，页面脚本拿不到。用 iframe 嵌入时只有 F11 那层有效。
- **移动网络 GeoIP 不准**：部分运营商 IPv6 出口会把整个省漂到别的城市，所以只显示到省份，且仍可能出错。
- **`*.pages.dev` 直链没锁**：走自定义域名才有完整的中间件与头部行为，`pages.dev` 子域仍然可达。
- **`beat` 会持续累积**：心跳每 10 秒一行，量大时建议加定时任务清理 30 天前的数据。

## License

MIT，见 [LICENSE](LICENSE)。

视频内容不在授权范围内，仓库里也不包含任何视频文件。
