/**
 * GET  /share   发链接的表单
 * POST /share   生成 token → 发邮件 → 跳到 /share-view?token=...
 *
 * 不设登录门槛，但表单过一道 Turnstile：脚本拿不到人机验证令牌，
 * 就没法批量生成链接刷爆 Resend 额度。
 */

import { sendMail, mailConfigured } from "./_lib/mail.js";
import { CHANNELS, createShare, saveMailResult, shareUrl, buildMail, isChannel } from "./_lib/share.js";
import { qrPng, toBase64 } from "./_lib/qr.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/;
const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/** 校验人机验证令牌。没配 secret 就放行，方便自部署先跑起来。 */
async function turnstileOk(env, request, token) {
  const secret = (env.TURNSTILE_SECRET || "").trim();
  if (!secret) return true;
  if (!token) return false;
  try {
    const resp = await fetch(SITEVERIFY, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        secret,
        response: token,
        remoteip: request.headers.get("CF-Connecting-IP") || undefined,
      }),
    });
    if (!resp.ok) {
      console.warn("[share] siteverify HTTP", resp.status);
      return false;
    }
    const d = await resp.json();
    if (!d.success) {
      console.warn("[share] Turnstile 未通过:", d["error-codes"] || []);
    }
    return !!d.success;
  } catch (err) {
    console.error("[share] siteverify 请求失败:", err);
    return false;
  }
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);

  const sent = url.searchParams.get("sent");
  return formPage({
    notice: sent === "1" ? "上一条已经发出去了。" : "",
    mailReady: mailConfigured(env),
    notify: env.NOTIFY_EMAIL || "",
    siteKey: (env.TURNSTILE_SITE_KEY || "").trim(),
  });
}

export async function onRequestPost(context) {
  const { request, env } = context;

  if (!env.DB) return formPage({ error: "D1 没有绑定，无法记录分享。" });

  const siteKey = (env.TURNSTILE_SITE_KEY || "").trim();

  let email = "";
  let label = "";
  let notify = "";
  let channel = "direct";
  let tsToken = "";
  try {
    const form = await request.formData();
    email = String(form.get("email") || "").trim().slice(0, 120);
    label = String(form.get("label") || "").trim().slice(0, 40);
    notify = String(form.get("notify") || "").trim().slice(0, 120);
    tsToken = String(form.get("cf-turnstile-response") || "");
    const ch = String(form.get("channel") || "direct");
    if (isChannel(ch)) channel = ch;
  } catch {
    return formPage({ error: "表单没读到，再试一次。", siteKey });
  }

  const keep = { email, label, channel, notify, siteKey };

  if (!(await turnstileOk(env, request, tsToken))) {
    return formPage({
      ...keep,
      error: "人机验证没通过，稍等一下重新验一次再提交。",
    });
  }

  if (!EMAIL_RE.test(email)) {
    return formPage({ error: "邮箱格式不对，检查一下。", ...keep });
  }
  if (notify && !EMAIL_RE.test(notify)) {
    return formPage({ error: "提醒邮箱格式不对，留空就不提醒。", ...keep });
  }

  let token;
  try {
    token = await createShare(env, { email, label, channel, notifyEmail: notify });
  } catch (err) {
    return formPage({ error: `创建失败：${err && err.message ? err.message : err}`, ...keep });
  }

  const origin = new URL(request.url).origin;
  const link = shareUrl(origin, token, channel);
  const mail = buildMail({ label, link, channel, token, origin });

  // 邮件正文用 /api/qr 的图片，附件再塞一张 PNG：图被邮箱客户端拦了也能另存
  let attachments = [];
  try {
    const png = await qrPng(link, { scale: 8, margin: 4 });
    attachments = [{ filename: "rickroll-qr.png", content: toBase64(png) }];
  } catch (e) {
    console.error("[share] 二维码生成失败:", e);
  }

  // 邮件是同步等的：需要把 Resend 的成败写回数据库，页面上才好显示
  const result = await sendMail(env, { to: email, ...mail, attachments });
  await saveMailResult(env, token, result);

  return redirect(`/share-view?token=${token}&new=1&mail=${result.ok ? 1 : 0}`);
}

function redirect(location) {
  return new Response(null, {
    status: 302,
    headers: { Location: location, "Cache-Control": "no-store" },
  });
}

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const CSS = `
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:#0b0f14;color:#e6edf3;
  font:14px/1.6 system-ui,-apple-system,"PingFang SC",sans-serif}
.wrap{max-width:460px;margin:0 auto;padding:56px 20px 64px}
.kicker{font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#6e7681;margin:0 0 8px}
h1{font-size:22px;margin:0 0 6px;font-weight:650}
.sub{color:#8b949e;font-size:13px;margin:0 0 26px;line-height:1.7}
form{background:#161b22;border:1px solid #30363d;border-radius:12px;padding:22px 20px}
label{display:block;font-size:12px;color:#8b949e;margin:16px 0 6px}
label:first-of-type{margin-top:0}
input,select{display:block;width:100%;padding:11px 13px;border-radius:8px;border:1px solid #30363d;
  background:#0d1117;color:#e6edf3;font-size:14px;font-family:inherit}
input:focus,select:focus{outline:none;border-color:#238636}
button{width:100%;margin-top:22px;padding:12px;border:0;border-radius:8px;background:#238636;
  color:#fff;font-size:14px;font-weight:600;cursor:pointer;font-family:inherit}
button:hover{background:#2ea043}
.err{color:#f85149;background:rgba(248,81,73,.08);border:1px solid rgba(248,81,73,.3);
  border-radius:8px;padding:10px 12px;font-size:13px;margin:0 0 16px}
.ok{color:#3fb950;background:rgba(35,134,54,.1);border:1px solid rgba(35,134,54,.3);
  border-radius:8px;padding:10px 12px;font-size:13px;margin:0 0 16px}
.warn{color:#d29922;background:rgba(210,153,34,.08);border:1px solid rgba(210,153,34,.3);
  border-radius:8px;padding:10px 12px;font-size:12px;line-height:1.6;margin:0 0 16px}
.hint{color:#6e7681;font-size:11px;line-height:1.6;margin:6px 0 0}
.foot{color:#6e7681;font-size:12px;margin-top:18px;line-height:1.7}
a{color:#58a6ff;text-decoration:none}
a:hover{text-decoration:underline}
code{background:#21262d;padding:1px 5px;border-radius:4px;font-size:12px}
`;

function formPage({ error, notice, email, label, channel, notify, mailReady, siteKey }) {
  const ch = isChannel(channel) ? channel : "direct";
  const opts = Object.entries(CHANNELS)
    .map(([k, v]) => `<option value="${k}"${k === ch ? " selected" : ""}>${v}</option>`)
    .join("");

  const body = `
  <p class="kicker">Rickroll 分享</p>
  <h1>发一条链接</h1>
  <p class="sub">填对方邮箱，生成一条专属链接并自动寄过去。每个 token 只对应一条链接，16 位十六进制。</p>
  ${notice ? `<p class="ok">${esc(notice)}</p>` : ""}
  ${error ? `<p class="err">${esc(error)}</p>` : ""}
  ${mailReady === false ? `<p class="warn">Resend 还没配置（<code>RESEND_API_KEY</code> / <code>MAIL_FROM</code>），现在创建只会生成链接，邮件发不出去。</p>` : ""}
  <form method="post" action="/share">
    <label for="email">收件邮箱</label>
    <input id="email" type="email" name="email" required maxlength="120"
           placeholder="name@example.com" value="${esc(email || "")}" autocomplete="off">
    <label for="label">称呼 / 备注（可选）</label>
    <input id="label" type="text" name="label" maxlength="40"
           placeholder="例如：老王" value="${esc(label || "")}">
    <label for="notify">打开提醒邮箱（可选）</label>
    <input id="notify" type="email" name="notify" maxlength="120"
           placeholder="有人点开链接时发到这里" value="${esc(notify || "")}">
    <p class="hint">留空就不提醒。同一 IP 10 分钟内只发一封，每条链接每天最多 30 封。</p>
    <label for="channel">来源渠道</label>
    <select id="channel" name="channel">${opts}</select>
    ${siteKey ? `<div class="cf-turnstile" data-sitekey="${esc(siteKey)}" data-theme="dark" data-language="zh-cn" data-size="flexible" style="margin:18px 0 2px"></div>` : ""}
    <button type="submit">生成并发送</button>
  </form>
  <p class="foot">创建后会跳到 <code>/share-view?token=…</code>，那里有二维码和打开记录。<a href="/view">回看板</a></p>`;

  return new Response(
    `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>发一条分享链接</title><style>${CSS}</style></head>
<body><div class="wrap">${body}</div>
${siteKey ? `<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
<script>
(function(){
  var f = document.querySelector("form");
  f.addEventListener("submit", function(e) {
    var t = this.querySelector('[name="cf-turnstile-response"]');
    if (!t || !t.value) { e.preventDefault(); alert("请先完成人机验证"); }
  });
})();
</script>` : ""}
</body></html>`,
    {
      status: error ? 400 : 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow",
        "Referrer-Policy": "no-referrer",
      },
    }
  );
}
