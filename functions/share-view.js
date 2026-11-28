/**
 * GET /share-view?token=xxxxxxxxxxxxxxxx&s=wechat
 *
 * 一条 token 一个页面：给收件人看的落地页，带二维码和「打开」按钮。
 * 登录状态（view_auth）下额外显示这条分享的打开记录。
 * 创建完成的那次跳转带 new=1，那一次不计入打开次数。
 */

import { isViewAuthed } from "./_lib/auth.js";
import { CHANNELS, getShare, getStats, notifyNewVisit, recordVisit, shareUrl } from "./_lib/share.js";

const TOKEN_RE = /^[a-f0-9]{16}$/;

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const token = String(url.searchParams.get("token") || "").toLowerCase().trim();
  const isNew = url.searchParams.get("new") === "1";

  if (!TOKEN_RE.test(token)) return notFound("链接不完整", "token 应该是 16 位十六进制字符串。");

  const share = await getShare(env, token);
  if (!share) return notFound("链接不存在", "这个 token 没有对应的分享，可能被删了或者抄错了。");

  // 只有真正的页面导航才计数；创建者自己的那次预览（new=1）不算
  const accept = request.headers.get("Accept") || "";
  if (!isNew && accept.includes("text/html")) {
    context.waitUntil(
      recordVisit(env, request, token, url.searchParams.get("s") || "").then((visit) => {
        if (visit) return notifyNewVisit(env, share, visit, url.origin);
      })
    );
  }

  const authed = await isViewAuthed(request, env);
  const stats = authed ? await getStats(env, token) : null;
  const origin = url.origin;
  const channel = share.channel || "direct";
  const link = shareUrl(origin, token, channel);

  return viewPage({ share, link, authed, stats, isNew, mailOk: url.searchParams.get("mail") === "1" });
}

/* ---------------- 渲染 ---------------- */

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmt(ts) {
  if (!ts) return "—";
  const d = new Date((ts + 8 * 3600) * 1000);
  return d.toISOString().slice(5, 16).replace("T", " ");
}

const CSS = `
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:#0b0f14;color:#e6edf3;
  font:14px/1.6 system-ui,-apple-system,"PingFang SC",sans-serif}
.wrap{max-width:520px;margin:0 auto;padding:52px 20px 72px}
.kicker{font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#6e7681;margin:0 0 10px}
h1{font-size:23px;margin:0 0 8px;font-weight:650;line-height:1.4}
.sub{color:#8b949e;font-size:13px;margin:0 0 26px;line-height:1.7}
.card{background:#161b22;border:1px solid #30363d;border-radius:14px;padding:24px 22px;margin-bottom:16px}
.btn{display:block;text-align:center;background:#238636;color:#fff;text-decoration:none;
  font-weight:600;font-size:15px;padding:13px 18px;border-radius:9px}
.btn:hover{background:#2ea043}
.btn.ghost{background:transparent;border:1px solid #30363d;color:#c9d1d9;font-size:13px;
  font-weight:500;padding:10px 14px;margin-top:10px}
.btn.ghost:hover{background:#21262d}
.qr{background:#fff;border-radius:10px;padding:12px;width:188px;margin:22px auto 0}
.qr svg{display:block;width:100%;height:auto}
.qr .ph{color:#57606a;font-size:12px;text-align:center;padding:56px 0}
.tip{color:#6e7681;font-size:12px;text-align:center;margin:10px 0 0}
.linkbox{background:#0d1117;border:1px solid #21262d;border-radius:8px;padding:10px 12px;
  font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;color:#8b949e;
  word-break:break-all;line-height:1.6}
.ok{color:#3fb950;background:rgba(35,134,54,.1);border:1px solid rgba(35,134,54,.3);
  border-radius:8px;padding:10px 12px;font-size:12px;margin:0 0 16px;line-height:1.6}
.warn{color:#d29922;background:rgba(210,153,34,.08);border:1px solid rgba(210,153,34,.3);
  border-radius:8px;padding:10px 12px;font-size:12px;margin:0 0 16px;line-height:1.6}
h2{font-size:12px;color:#8b949e;font-weight:600;margin:0 0 14px;letter-spacing:.06em;text-transform:uppercase}
.kv{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:18px}
.kv div{background:#0d1117;border:1px solid #21262d;border-radius:8px;padding:10px 12px}
.kv b{display:block;font-size:20px;font-weight:700;font-variant-numeric:tabular-nums}
.kv span{font-size:11px;color:#6e7681}
table{width:100%;border-collapse:collapse;font-size:12px}
th{color:#6e7681;font-weight:500;text-align:left;padding:6px 6px;border-bottom:1px solid #21262d}
td{padding:7px 6px;border-bottom:1px solid #21262d;color:#c9d1d9}
tr:last-child td{border-bottom:0}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-variant-numeric:tabular-nums}
.dim{color:#6e7681}
.foot{color:#6e7681;font-size:11px;margin-top:20px;line-height:1.8;text-align:center}
a{color:#58a6ff;text-decoration:none}
a:hover{text-decoration:underline}
code{background:#21262d;padding:1px 5px;border-radius:4px;font-size:11px}
.err-wrap{max-width:420px;margin:18vh auto;text-align:center;padding:0 20px}
.err-wrap h1{font-size:20px}
`;

function viewPage({ share, link, authed, stats, isNew, mailOk }) {
  const label = share.label || "";
  const title = label ? `给 ${label} 的一条链接` : "一条神秘链接";
  const created = fmt(share.created_ts);

  let status = "";
  if (isNew && authed) {
    status = mailOk
      ? `<p class="ok">已发送到 <b>${esc(share.email)}</b>，对方点邮件里的按钮就能打开。</p>`
      : `<p class="warn">邮件没发出去${share.mail_err ? "：" + esc(share.mail_err) : ""}。链接已经生成，直接复制下面的地址发给对方。</p>`;
  }

  const statsBlock = authed && stats
    ? `<div class="card">
    <h2>打开记录</h2>
    <div class="kv">
      <div><b>${stats.opens}</b><span>打开次数</span></div>
      <div><b>${stats.uniq}</b><span>独立 IP</span></div>
      <div><b>${stats.last ? fmt(stats.last) : "—"}</b><span>最近一次</span></div>
    </div>
    ${
      stats.srcs.length
        ? `<table><thead><tr><th>来源</th><th>次数</th></tr></thead><tbody>${stats.srcs
            .map((r) => `<tr><td>${esc(CHANNELS[r.s] || r.s || "未知")}</td><td class="mono">${r.c}</td></tr>`)
            .join("")}</tbody></table>`
        : `<p class="dim" style="font-size:12px;margin:0">还没有人打开</p>`
    }
    ${
      stats.recent.length
        ? `<table style="margin-top:14px"><thead><tr><th>时间</th><th>IP</th><th>地区</th></tr></thead><tbody>${stats.recent
            .map(
              (r) =>
                `<tr><td class="mono">${fmt(r.ts)}</td><td class="mono dim">${esc(shortIp(r.ip))}</td><td class="dim">${esc(place(r))}</td></tr>`
            )
            .join("")}</tbody></table>`
        : ""
    }
    <p class="tip" style="text-align:left;margin-top:14px">邮件：${share.mail_ok ? "已投递" : "未投递"} · 收件人 ${esc(share.email)} · 创建于 ${created}</p>
  </div>`
    : "";

  const body = `
  <p class="kicker">Rickroll 分享 · ${esc(CHANNELS[share.channel] || "直接转发")}</p>
  <h1>${esc(title)}</h1>
  <p class="sub">点开就知道是什么了。链接只对应这一份分享，转发出去也算这一条。</p>
  ${status}
  <div class="card">
    <a class="btn" href="/?s=${esc(share.token)}">打开链接</a>
    <div class="qr" id="qr" data-url="${esc(link)}"><div class="ph">正在生成二维码…</div></div>
    <p class="tip">手机扫码直接打开</p>
  </div>
  <div class="card">
    <h2>链接地址</h2>
    <div class="linkbox" id="link">${esc(link)}</div>
    <a class="btn ghost" href="#" id="copy">复制链接</a>
  </div>
  ${statsBlock}
  <p class="foot">token <code>${esc(share.token)}</code> · 一条 token 只对应一条链接<br>本站仅用于统计，不会向第三方泄露这个地址</p>`;

  return new Response(pageHtml(title, body, QR_SCRIPT), {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
      "Referrer-Policy": "no-referrer",
    },
  });
}

function pageHtml(title, body, script) {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${esc(title)}</title><style>${CSS}</style></head>
<body><div class="wrap">${body}</div>${script || ""}</body></html>`;
}

function notFound(title, desc) {
  return new Response(
    pageHtml(
      title,
      `<div class="err-wrap">
        <p class="kicker">Rickroll 分享</p>
        <h1>${esc(title)}</h1>
        <p class="sub" style="margin-bottom:0">${esc(desc)}</p>
      </div>`,
      ""
    ),
    {
      status: 404,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow",
      },
    }
  );
}

function shortIp(ip) {
  if (!ip) return "—";
  if (ip.includes(":")) return ip.length > 12 ? ip.slice(0, 11) + "…" : ip;
  return ip;
}

const PROV_CN = {
  Anhui: "安徽", Beijing: "北京", Chongqing: "重庆", Fujian: "福建", Gansu: "甘肃",
  Guangdong: "广东", Guangxi: "广西", Guizhou: "贵州", Hainan: "海南", Hebei: "河北",
  Heilongjiang: "黑龙江", Henan: "河南", Hubei: "湖北", Hunan: "湖南",
  "Inner Mongolia": "内蒙古", Jiangsu: "江苏", Jiangxi: "江西", Jilin: "吉林",
  Liaoning: "辽宁", Ningxia: "宁夏", Qinghai: "青海", Shaanxi: "陕西", Shandong: "山东",
  Shanghai: "上海", Shanxi: "山西", Sichuan: "四川", Tianjin: "天津",
  Tibet: "西藏", Xizang: "西藏", Xinjiang: "新疆", Yunnan: "云南", Zhejiang: "浙江",
};

function place(r) {
  const cc = (r.country || "").toUpperCase();
  if (cc === "HK") return "中国香港";
  if (cc === "MO") return "中国澳门";
  if (cc === "TW") return "中国台湾";
  const p = PROV_CN[(r.prov || "").trim()] || (r.prov || "").trim();
  if (!cc) return p || "—";
  return p ? `${cc} · ${p}` : cc;
}

const QR_SCRIPT = `
<script src="/vendor/qrcode.min.js" data-cfasync="false"></script>
<script data-cfasync="false">
(function () {
  var box = document.getElementById("qr");
  if (!box) return;
  var text = box.getAttribute("data-url") || location.href;
  try {
    var qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    box.innerHTML = qr.createSvgTag({ cellSize: 6, margin: 0, scalable: true });
    var svg = box.querySelector("svg");
    if (svg) { svg.removeAttribute("width"); svg.removeAttribute("height"); }
  } catch (e) {
    box.innerHTML = '<div class="ph">二维码生成失败，请复制链接</div>';
  }

  var copy = document.getElementById("copy");
  if (copy) {
    copy.addEventListener("click", function (ev) {
      ev.preventDefault();
      var url = (document.getElementById("link") || {}).textContent || location.href;
      var done = function () { copy.textContent = "已复制"; setTimeout(function () { copy.textContent = "复制链接"; }, 1600); };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(done, function () {});
      } else {
        var ta = document.createElement("textarea");
        ta.value = url; document.body.appendChild(ta); ta.select();
        try { document.execCommand("copy"); done(); } catch (e) {}
        document.body.removeChild(ta);
      }
    });
  }
})();
</script>`;
