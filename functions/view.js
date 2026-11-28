/**
 * GET  /view        看板（需要 view_auth Cookie）
 * GET  /view?p=2    日志分页
 * POST /view        校验 TOTP 6 位动态码，通过后签发 7 天 Cookie
 *
 * 只有一层验证：动态码。没有口令，也没有所谓的"第一步"。
 */

import { makePass } from "./_lib/pass.js";
import { verifyTotp } from "./_lib/totp.js";
import { recordHit, countRecentFails } from "./_lib/stats.js";
import { AUTH_COOKIE, authKey, isViewAuthed } from "./_lib/auth.js";

const C_AUTH = AUTH_COOKIE; // 动态码通过后签发，7 天

const AUTH_TTL = 7 * 86400;
const FAIL_WINDOW = 600; // 失败计数窗口：10 分钟
const FAIL_LIMIT = 8; // 同一 IP 在窗口内最多错 8 次
const FAIL_GLOBAL = 50; // 全局熔断：窗口内总失败超过这个数就直接锁登录

/** 看板登录失败的原因，写库用 key，展示用中文（bad_key / no_ticket 是旧版遗留） */
const VF_REASON = {
  bad_code: "动态码错误",
  locked: "错误过多被锁定",
  bad_key: "口令错误",
  no_ticket: "跳过口令直接提交",
};

function cookie(name, value, ttl) {
  return `${name}=${value}; Path=/; Max-Age=${ttl}; HttpOnly; Secure; SameSite=Lax`;
}

function redirect(location, cookies) {
  const h = new Headers({ Location: location, "Cache-Control": "no-store" });
  for (const c of cookies || []) if (c) h.append("Set-Cookie", c);
  return new Response(null, { status: 302, headers: h });
}

/** 只接受站内相对路径，挡掉 //evil.com 这类开放跳转 */
function safeNext(v) {
  const s = String(v || "").trim();
  if (!s.startsWith("/") || s.startsWith("//") || s.includes("\\")) return "";
  return s.slice(0, 200);
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const next = safeNext(url.searchParams.get("next"));
  if (await isViewAuthed(request, env)) {
    if (next) return redirect(next);
    return dashboard(env, url);
  }
  return loginTotpPage(false, 0, "", 200, next);
}

export async function onRequestPost(context) {
  const { request, env } = context;

  if (!env.SESSION_SECRET || !env.TOTP_SECRET) {
    return loginFrame(
      "配置缺失",
      `<h1>配置缺失</h1>
  <p class="sub">服务端缺少 SESSION_SECRET 或 TOTP_SECRET</p>`,
      500
    );
  }

  let code = "";
  let next = "";
  try {
    const form = await request.formData();
    code = String(form.get("code") || "").trim();
    next = safeNext(form.get("next"));
  } catch {
    code = "";
  }
  if (!/^\d{6}$/.test(code)) return loginTotpPage(false, 0, "", 200, next);

  // 两层限流：单 IP 8 次；全局 50 次（防止换代理绕过单 IP 限制）
  const fails = await countRecentFails(env, request, FAIL_WINDOW);
  const allFails = await countRecentFails(env, request, FAIL_WINDOW, { global: true });
  if (fails >= FAIL_LIMIT || allFails >= FAIL_GLOBAL) {
    return loginTotpPage(
      true,
      fails,
      `尝试次数过多，请 ${Math.ceil(FAIL_WINDOW / 60)} 分钟后再试`,
      429,
      next
    );
  }

  if (!(await verifyTotp(env.TOTP_SECRET, code))) {
    context.waitUntil(recordHit(env, request, "viewfail", "bad_code"));
    return loginTotpPage(true, fails + 1, "", 401, next);
  }

  context.waitUntil(recordHit(env, request, "login"));
  const pass = await makePass(authKey(env), AUTH_TTL);
  return redirect(next || "/view", [cookie(C_AUTH, pass, AUTH_TTL)]);
}

/* ---------------- 看板 ---------------- */

async function dashboard(env, url) {
  if (!env.DB) return page("数据未绑定", "<p>缺少 D1 绑定 <code>DB</code>。</p>");

  const now = Math.floor(Date.now() / 1000);
  const dayStart = Math.floor((now + 8 * 3600) / 86400) * 86400 - 8 * 3600;

  const db = env.DB;
  const PER = 50;

  // 访问统计只看 Rickroll 页面本身（打开页面 / 验证 / 播放 / 验证失败），
  // 看板自己的登录、登录失败和心跳一律不进日志，免得自己人刷自己。

  let total = 0;
  try {
    const c = await db
      .prepare(`SELECT COUNT(*) AS n FROM hits WHERE kind IN ('open','verify','play','fail')`)
      .first();
    total = (c && c.n) || 0;
  } catch {
    total = 0;
  }
  const pages = Math.max(1, Math.ceil(total / PER));
  let curPage = parseInt((url && url.searchParams.get("p")) || "1", 10);
  if (!Number.isFinite(curPage) || curPage < 1) curPage = 1;
  if (curPage > pages) curPage = pages;
  const offset = (curPage - 1) * PER;

  let ov, daily, countries, recent, vfReasons;
  try {
    const res = await db.batch([
      db.prepare(
        `SELECT
           (SELECT COUNT(*) FROM hits WHERE kind='play')                                  AS plays,
           (SELECT COUNT(DISTINCT COALESCE(NULLIF(vid,''), ip_hash)) FROM hits WHERE kind='play')                     AS uv,
           (SELECT COUNT(*) FROM hits WHERE kind='verify')                                AS verifies,
           (SELECT COUNT(DISTINCT COALESCE(NULLIF(vid,''), ip_hash)) FROM hits WHERE kind='verify')                   AS vuv,
           (SELECT COUNT(*) FROM hits WHERE kind='fail')                                    AS fails,
           (SELECT COUNT(DISTINCT COALESCE(NULLIF(vid,''), ip_hash)) FROM hits WHERE kind='fail')                     AS fuv,
           (SELECT COUNT(*) FROM hits WHERE kind='fail' AND ts >= ?1)                       AS fails_24h,
           (SELECT COUNT(*) FROM hits WHERE kind='fail' AND ts >= ?3)                       AS fails_today,
           (SELECT COUNT(*) FROM hits WHERE kind='viewfail')                                AS vfails,
           (SELECT COUNT(DISTINCT COALESCE(NULLIF(vid,''), ip_hash)) FROM hits WHERE kind='viewfail')                 AS vfuv,
           (SELECT COUNT(*) FROM hits WHERE kind='viewfail' AND ts >= ?1)                   AS vf_24h,
           (SELECT COUNT(*) FROM hits WHERE kind='viewfail' AND ts >= ?3)                   AS vf_today,
           (SELECT COUNT(*) FROM hits WHERE kind='play' AND ts >= ?1)                       AS plays_24h,
           (SELECT COUNT(DISTINCT COALESCE(NULLIF(vid,''), ip_hash)) FROM hits WHERE kind='play' AND ts >= ?1)        AS uv_24h,
           (SELECT COUNT(DISTINCT COALESCE(NULLIF(vid,''), ip_hash)) FROM hits WHERE kind='beat' AND ts >= ?4)        AS watching,
           (SELECT COUNT(*) FROM hits WHERE kind='open' AND ts >= ?1)                    AS opens_24h,
           (SELECT COUNT(*) FROM hits WHERE kind='play' AND ts >= ?2)                       AS plays_1h,
           (SELECT COUNT(*) FROM hits WHERE kind='play' AND ts >= ?3)                       AS plays_today,
           (SELECT COUNT(*) FROM hits WHERE kind='play' AND ts >= ?1 AND ts < ?2)           AS plays_other`
      ).bind(now - 86400, now - 3600, dayStart, now - 30),
      db.prepare(
        `SELECT date(ts,'unixepoch','+8 hours') AS d, COUNT(*) AS c, COUNT(DISTINCT COALESCE(NULLIF(vid,''), ip_hash)) AS u
           FROM hits WHERE kind='play' AND ts >= ?1
          GROUP BY d ORDER BY d ASC`
      ).bind(now - 14 * 86400),
      db.prepare(
        `SELECT COALESCE(NULLIF(country,''),'??') AS cc, COUNT(*) AS c, COUNT(DISTINCT COALESCE(NULLIF(vid,''), ip_hash)) AS u
           FROM hits WHERE kind='play'
          GROUP BY cc ORDER BY c DESC LIMIT 8`
      ),
      db.prepare(
        `SELECT ts, kind, country, city, prov, ua, ip, tz, reason, ver FROM hits
          WHERE kind IN ('open','verify','play','fail')
          ORDER BY ts DESC, id DESC LIMIT ?1 OFFSET ?2`
      ).bind(PER, offset),
      db.prepare(
        `SELECT reason, COUNT(*) AS c FROM hits WHERE kind='viewfail'
          GROUP BY reason ORDER BY c DESC LIMIT 4`
      ),
    ]);
    ov = res[0].results[0] || {};
    daily = res[1].results || [];
    countries = res[2].results || [];
    recent = res[3].results || [];
    vfReasons = res[4].results || [];
  } catch (err) {
    return page("查询失败", `<pre>${esc(String(err && err.message ? err.message : err))}</pre>`);
  }

  // 补齐最近 14 天（没有记录的日子显示 0）
  const byDay = new Map(daily.map((r) => [r.d, r]));
  const days = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date((now + 8 * 3600 - i * 86400) * 1000).toISOString().slice(0, 10);
    const r = byDay.get(d);
    days.push({ d, c: r ? r.c : 0, u: r ? r.u : 0 });
  }
  const maxC = Math.max(1, ...days.map((x) => x.c));

  const bars = days
    .map((x) => {
      const h = Math.round((x.c / maxC) * 100);
      return `<div class="col" title="${x.d}：${x.c} 次 / ${x.u} 人">
        <div class="num">${x.c || ""}</div>
        <div class="bar${x.c ? "" : " zero"}" style="height:${Math.max(x.c ? 4 : 2, h)}%"></div>
        <div class="lbl"><span class="md">${x.d.slice(5)}</span><span class="dd">${x.d.slice(8)}</span></div>
      </div>`;
    })
    .join("");

  const rows = recent.length
    ? recent
        .map(
          (r) => {
            const u = parseUA(r.ua);
            const isPlay = r.kind === "play";
            const isFail = r.kind === "fail";
            const isOpen = r.kind === "open";
            const dot = isPlay ? "play" : isFail ? "fail" : isOpen ? "open" : "v";
            const label = isPlay ? "播放" : isFail ? "验证失败"
              : isOpen ? "访问页面" : "通过验证";
            const why = isFail && r.reason
              ? `<span class="why">${esc(r.reason)}</span>`
              : "";
            const withSec = !!r.ver;
            const loc = r.tz ? fmtLocal(r.ts, r.tz, withSec) : "—";
            const locParts = loc.split(" ");
            const locDate = locParts.length > 1 ? locParts[0] : "";
            const locTime = locParts.length > 1 ? locParts[1] : loc;
            const region = place(r);
            const rowCls = isFail ? "row-fail" : "";
            return `<tr class="${rowCls}">
            <td class="c"><i class="d ${dot}" title="${label}"></i></td>
            <td class="mono local" title="${esc(r.tz || "该记录没有时区信息（统计功能上线前的旧记录）")}">${locDate ? `<span class="ld">${locDate}</span> ` : ""}<span class="lt">${locTime}</span></td>
            <td class="mono dim hide-sm">${fmtUtc(r.ts, withSec)}</td>
            <td class="mono ip" title="${esc(r.ip || "")}">${esc(shortIp(r.ip))}</td>
            <td class="dev">${esc(u.os)} · ${esc(u.br)}${why}<span class="region-m">${region}</span></td>
            <td class="region">${region}</td>
          </tr>`;
          }
        )
        .join("")
    : `<tr><td colspan="6" class="empty">还没有人上当</td></tr>`;

  const cRows = countries.length
    ? `<div class="cc-list">${countries
        .map(
          (c) => `<div class="cc"><b>${esc(c.cc)}</b><span>${c.c} 次 · ${c.u} 人</span></div>`
        )
        .join("")}</div>`
    : `<p class="empty">暂无</p>`;

  const body = `
  <div class="cards">
    <div class="card hi">
      <div class="k">被 Rickroll 的人</div>
      <div class="v">${ov.uv || 0}</div>
      <div class="s">按浏览器 cookie 去重，真正开始播放的</div>
    </div>
    <div class="card">
      <div class="k">播放次数</div>
      <div class="v">${ov.plays || 0}</div>
      <div class="s">近 1h ${ov.plays_1h || 0} · 今日 ${ov.plays_today || 0} · 近 24h ${ov.plays_24h || 0}</div>
    </div>
    <div class="card live">
      <div class="k">正在观看</div>
      <div class="v">${ov.watching || 0}</div>
      <div class="s">最近 30 秒有心跳的访客</div>
    </div>
    <div class="card">
      <div class="k">通过验证</div>
      <div class="v">${ov.verifies || 0}</div>
      <div class="s">独立 ${ov.vuv || 0} 人</div>
    </div>
    <div class="card bad">
      <div class="k">验证失败</div>
      <div class="v">${ov.fails || 0}</div>
      <div class="s">${failSub(ov)}</div>
    </div>
    <div class="card warn">
      <div class="k">看板登录失败</div>
      <div class="v">${ov.vfails || 0}</div>
      <div class="s">${vfSub(ov, vfReasons)}</div>
    </div>
  </div>

  <section>
    <h2>近 14 天</h2>
    <div class="chart">${bars}</div>
  </section>

  <section>
    <h2>访问日志<span class="lg"><i class="d open"></i>访问<i class="d play"></i>播放<i class="d v"></i>验证<i class="d fail"></i>验证失败</span></h2>
    ${pager(curPage, pages, total, "top")}
    <table>
      <thead><tr>
          <th class="c"></th><th class="local">当地</th><th class="hide-sm">UTC</th><th class="ip">出口 IP</th>
          <th>系统 · 浏览器</th><th class="region">国家 · 省份</th>
        </tr></thead>
      <tbody>${rows}</tbody>
    </table>
    ${pages > 1 ? pager(curPage, pages, total, "bottom") : ""}
  </section>

  <section>
    <h2>来源地区</h2>
    ${cRows}
  </section>

  <p class="foot">当地 = 访客所在时区 · UTC = 零时区 · <span id="upd">—</span> · 每分钟自动刷新 · <a href="/view">立即刷新</a> · <a href="/share">发一条分享</a></p>`;

  return page("Rickroll 战报", body, { refresh: true });
}

/* ---------------- 小工具 ---------------- */

/** 分页条：上一页 / 页码（带省略号） / 下一页，上下各渲染一次 */
function pager(cur, pages, total, pos) {
  const info = `<span class="info">共 ${total} 条 · 第 ${cur}/${pages} 页</span>`;
  if (pages <= 1) return `<div class="pager ${pos}">${info}</div>`;

  const btn = (n, txt) =>
    `<a class="pg${n === cur ? " on" : ""}" href="/view?p=${n}">${txt == null ? n : txt}</a>`;

  const out = [];
  out.push(cur > 1 ? btn(cur - 1, "‹") : `<span class="pg off">‹</span>`);

  const nums = new Set([1, pages, cur]);
  for (let d = 1; d <= 2; d++) {
    nums.add(cur - d);
    nums.add(cur + d);
  }
  if (cur <= 3) for (let n = 2; n <= 4; n++) nums.add(n);
  if (cur >= pages - 2) for (let n = pages - 3; n < pages; n++) nums.add(n);

  const list = [...nums].filter((n) => n >= 1 && n <= pages).sort((a, b) => a - b);
  let prev = 0;
  for (const n of list) {
    if (prev && n - prev > 1) out.push(`<span class="gap">…</span>`);
    out.push(btn(n));
    prev = n;
  }

  out.push(cur < pages ? btn(cur + 1, "›") : `<span class="pg off">›</span>`);
  return `<div class="pager ${pos}">${out.join("")}${info}</div>`;
}

/** 看板登录失败卡片副标题：今日 / 近 24h / 主要失败原因 */
function vfSub(ov, reasons) {
  const f = ov.vfails || 0;
  if (!f) return "还没有人试过";
  const top = (reasons || [])
    .slice(0, 2)
    .map((r) => `${VF_REASON[r.reason] || r.reason || "未知"} ${r.c}`)
    .join(" · ");
  return `今日 ${ov.vf_today || 0} · 近 24h ${ov.vf_24h || 0}${top ? " · " + top : ""}`;
}

/** 失败卡片副标题：近 24h 次数 + 失败率（失败 / 尝试） */
function failSub(ov) {
  const f = ov.fails || 0;
  const v = ov.verifies || 0;
  const total = f + v;
  const rate = total ? Math.round((f / total) * 100) : 0;
  const today = ov.fails_today || 0;
  if (!f) return "还没有人验证失败";
  return `今日 ${today} 次 · 近 24h ${ov.fails_24h || 0} 次 · 失败率 ${rate}%`;
}

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtTime(ts) {
  const d = new Date((ts + 8 * 3600) * 1000);
  return d.toISOString().slice(0, 16).replace("T", " ");
}

/** UTC+0，形如 11-21 01:56 */
function fmtUtc(ts, withSec) {
  const iso = new Date(ts * 1000).toISOString();
  return (withSec ? iso.slice(5, 19) : iso.slice(5, 16)).replace("T", " ");
}

/** 按访客所在时区换算，形如 11-21 09:56 */
function fmtLocal(ts, tz, withSec) {
  if (!tz) return "—";
  try {
    const opt = {
      timeZone: tz,
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    };
    if (withSec) opt.second = "2-digit";
    const parts = new Intl.DateTimeFormat("en-GB", opt).formatToParts(new Date(ts * 1000));
    const m = {};
    for (const x of parts) m[x.type] = x.value;
    return `${m.month}-${m.day} ${m.hour}:${m.minute}${withSec && m.second ? ":" + m.second : ""}`;
  } catch {
    return "—";
  }
}

function shortIp(ip) {
  if (!ip) return "—";
  // IPv6 太长，表格里只留前缀；完整地址在 title 里
  if (ip.includes(":")) return ip.length > 12 ? ip.slice(0, 11) + "…" : ip;
  return ip;
}

/** Cloudflare 的省级英文名 → 中文 */
const PROV_CN = {
  Anhui: "安徽", Beijing: "北京", Chongqing: "重庆", Fujian: "福建", Gansu: "甘肃",
  Guangdong: "广东", Guangxi: "广西", Guizhou: "贵州", Hainan: "海南", Hebei: "河北",
  Heilongjiang: "黑龙江", Henan: "河南", Hubei: "湖北", Hunan: "湖南",
  "Inner Mongolia": "内蒙古", Jiangsu: "江苏", Jiangxi: "江西", Jilin: "吉林",
  Liaoning: "辽宁", Ningxia: "宁夏", Qinghai: "青海", Shaanxi: "陕西", Shandong: "山东",
  Shanghai: "上海", Shanxi: "山西", Sichuan: "四川", Tianjin: "天津",
  Tibet: "西藏", Xizang: "西藏", Xinjiang: "新疆", Yunnan: "云南", Zhejiang: "浙江",
};

function provName(s) {
  if (!s) return "";
  return PROV_CN[s.trim()] || s.trim();
}

/** 表格里的「国家 · 省份」；港澳台按一个中国表述，不跟国家代码并列 */
function place(r) {
  const cc = (r.country || "").toUpperCase();
  if (cc === "HK") return "中国香港";
  if (cc === "MO") return "中国澳门";
  if (cc === "TW") return "中国台湾";
  const p = provName(r.prov || r.city || "");
  if (!cc) return p || "—";
  return p ? `${esc(cc)} · ${esc(p)}` : esc(cc);
}

function parseUA(ua) {
  const s = ua || "";
  let os = "其他";
  if (/iPhone|iPad|iPod/i.test(s)) os = "iOS";
  else if (/Android/i.test(s)) os = "Android";
  else if (/HarmonyOS|OpenHarmony/i.test(s)) os = "HarmonyOS";
  else if (/Windows NT/i.test(s)) os = "Windows";
  else if (/Macintosh|Mac OS X/i.test(s)) os = "macOS";
  else if (/CrOS/i.test(s)) os = "ChromeOS";
  else if (/Linux/i.test(s)) os = "Linux";

  let br = "其他";
  if (/MicroMessenger/i.test(s)) br = "微信";
  else if (/Edg\//i.test(s)) br = "Edge";
  else if (/OPR\/|Opera/i.test(s)) br = "Opera";
  else if (/Firefox\//i.test(s)) br = "Firefox";
  else if (/Chrome\//i.test(s)) br = "Chrome";
  else if (/Safari\//i.test(s)) br = "Safari";
  else if (/curl|python-|bot|spider|crawler/i.test(s)) br = "脚本";

  return { os, br };
}

function flag(cc) {
  if (!cc || cc.length !== 2) return "🌐";
  try {
    return String.fromCodePoint(...[...cc.toUpperCase()].map((c) => 127397 + c.charCodeAt(0)));
  } catch {
    return "🌐";
  }
}

const CSS = `
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:#0b0f14;color:#e6edf3;
  font:14px/1.6 system-ui,-apple-system,"PingFang SC",sans-serif}
.wrap{max-width:1080px;margin:0 auto;padding:32px 20px 64px}
h1{font-size:22px;margin:0 0 4px;font-weight:650}
.sub{color:#8b949e;font-size:13px;margin:0 0 28px}
h2{font-size:14px;color:#8b949e;font-weight:600;margin:0 0 14px;
  letter-spacing:.04em;text-transform:uppercase;
  display:flex;align-items:center;justify-content:space-between;gap:12px}
.cards{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:12px;margin-bottom:34px}
@media(max-width:1120px){.cards{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media(max-width:760px){.cards{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}}
@media(max-width:380px){.cards{grid-template-columns:1fr}}
.card{background:#161b22;border:1px solid #30363d;border-radius:10px;padding:18px 20px}
.card.hi{border-color:#238636;background:linear-gradient(180deg,rgba(35,134,54,.14),rgba(22,27,34,1))}
.card .k{color:#8b949e;font-size:12px;letter-spacing:.04em}
.card .v{font-size:34px;font-weight:700;line-height:1.25;font-variant-numeric:tabular-nums}
.card.hi .v{color:#3fb950}
.card .s{color:#6e7681;font-size:12px}
.card.bad .v{color:#f85149}
.card.warn .v{color:#d29922}
.d.fail{background:#f85149}
.d.vf{background:#d29922}
.why{display:block;color:#f85149;font-size:11px;margin-top:2px;word-break:normal;overflow-wrap:anywhere}
tr.row-fail td{background:rgba(248,81,73,.05)}
tr.row-vf td{background:rgba(210,153,34,.05)}
.why.warn{color:#d29922}
.d.vlogin{background:#58a6ff}
.d.open{background:#39c5cf}
.card.live{border-color:#1f6feb;background:linear-gradient(180deg,rgba(31,111,235,.10),rgba(22,27,34,1))}
.card.live .v{color:#58a6ff}
.pager{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:0 0 12px}
.pager.bottom{margin:16px 0 0}
.pager .pg{min-width:28px;height:28px;padding:0 9px;display:inline-flex;align-items:center;justify-content:center;
  border:1px solid #30363d;border-radius:6px;color:#8b949e;text-decoration:none;font-size:12px;
  font-variant-numeric:tabular-nums}
.pager .pg:hover{background:#21262d;border-color:#484f58;color:#e6edf3}
.pager .pg.on{background:#238636;border-color:#238636;color:#fff}
.pager .pg.off{opacity:.3}
.pager .gap{color:#484f58;font-size:12px;padding:0 2px}
.pager .info{color:#6e7681;font-size:12px;margin-left:auto}
.cc-list{display:grid;grid-template-columns:repeat(auto-fill,minmax(132px,1fr));gap:10px}
.cc{background:#0d1117;border:1px solid #21262d;border-radius:8px;padding:9px 12px;
  display:flex;align-items:baseline;justify-content:space-between;gap:8px}
.cc b{font-size:13px;font-weight:600;color:#e6edf3}
.cc span{font-size:12px;color:#6e7681;white-space:nowrap}
h2 .lg{font-weight:400;font-size:11px;color:#6e7681;letter-spacing:0;flex:none;white-space:nowrap}
h2 .lg .d{margin:0 3px 0 8px}
@media(max-width:760px){h2 .lg{display:none}}
section{background:#161b22;border:1px solid #30363d;border-radius:10px;padding:18px 20px;margin-bottom:18px;overflow-x:auto}
.chart{display:flex;align-items:flex-end;gap:6px;height:150px;padding-top:6px}
.col{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;height:100%}
.col .num{font-size:11px;color:#8b949e;margin-bottom:4px;font-variant-numeric:tabular-nums}
.col .bar{width:100%;background:#238636;border-radius:3px 3px 0 0;min-height:2px;transition:.2s}
.col .bar.zero{background:#21262d}
.col:hover .bar{background:#3fb950}
.col .lbl{font-size:10px;color:#6e7681;margin-top:6px;white-space:nowrap}
.col .lbl .dd{display:none}
table{width:100%;border-collapse:collapse;font-size:13px}
th{color:#8b949e;font-weight:500;text-align:left;padding:6px 8px;border-bottom:1px solid #30363d;font-size:12px}
td{padding:7px 8px;border-bottom:1px solid #21262d}
tr:last-child td{border-bottom:0}
.mono{font-variant-numeric:tabular-nums;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:#c9d1d9}
.tag{font-size:11px;padding:1px 7px;border-radius:99px}
.tag.play{background:rgba(35,134,54,.18);color:#3fb950}
.tag.v{background:rgba(110,118,129,.18);color:#8b949e}
.split{display:grid;grid-template-columns:280px minmax(0,1fr);gap:18px}
.empty{color:#6e7681;text-align:center;padding:22px}
.c{width:18px;padding-right:0}
.d{display:inline-block;width:6px;height:6px;border-radius:50%;vertical-align:middle}
.d.play{background:#3fb950}
.d.v{background:#484f58}
.dim{color:#6e7681}
td.mono{white-space:nowrap}
.dev{white-space:nowrap;font-size:12px}
.region{white-space:nowrap}
.ld{margin-right:2px}
.region-m{display:none}
.foot{color:#6e7681;font-size:12px;margin-top:8px}
a{color:#58a6ff;text-decoration:none}
a:hover{text-decoration:underline}
code{background:#21262d;padding:1px 5px;border-radius:4px;font-size:12px}
.login{max-width:340px;margin:14vh auto;background:#161b22;border:1px solid #30363d;
  border-radius:12px;padding:26px}
input[type=text],input[type=password]{display:block;width:100%;max-width:100%;padding:11px 13px;
  border-radius:8px;border:1px solid #30363d;background:#0d1117;color:#e6edf3;
  font-size:14px;font-family:inherit;margin:14px 0}
input[type=text]:focus,input[type=password]:focus{outline:none;border-color:#238636}
.otp{font-size:24px;letter-spacing:.28em;text-indent:.28em;text-align:center;
  font-variant-numeric:tabular-nums;padding:12px 8px;
  font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
button{width:100%;padding:11px;border:0;border-radius:8px;background:#238636;color:#fff;
  font-size:14px;font-weight:600;cursor:pointer;font-family:inherit}
button:hover{background:#2ea043}
.err{color:#f85149;font-size:13px;margin:0 0 6px}
@media(max-width:760px){
  .wrap{padding:20px 14px 48px}
  .split{grid-template-columns:1fr}
  section{padding:14px}
  .chart{height:110px;gap:3px}
  .col .lbl{font-size:9px}
  .col .lbl .md{display:none}
  .col .lbl .dd{display:inline}
  .hide-sm{display:none}
  .c{width:12px}
  td,th{white-space:nowrap}
  table{table-layout:fixed;width:100%}
  td,th{padding-left:6px;padding-right:6px}
  th.c,td.c{width:16px;padding:0}
  th.local,td.local{width:66px}
  th.ip,td.ip{width:106px;font-size:11px;padding-right:8px}
  .ld{display:block;font-size:9px;color:#6e7681;line-height:1.3}
  .lt{font-size:12px}
  td.dev{white-space:normal;font-size:11px;padding-left:4px}
  .region{display:none}
  .region-m{display:block;color:#6e7681;font-size:11px;margin-top:2px}
  .card .v{font-size:24px}
  .card .s{font-size:11px;line-height:1.4}
  .pager{gap:4px}
  .pager .pg{min-width:26px;height:26px;padding:0 7px;font-size:11px}
  .pager .info{width:100%;margin:2px 0 0;order:9}
  .cc-list{grid-template-columns:repeat(2,minmax(0,1fr))}
}
`;

/** 看板每分钟静默拉一次最新数据，只替换 .wrap 内容，不打断滚动 */
const AUTO_REFRESH = `
<script data-cfasync="false">
(function () {
  var wrap = document.querySelector(".wrap");
  var busy = false;

  function stamp() {
    var el = document.getElementById("upd");
    if (!el) return;
    var d = new Date();
    function p(n) { return (n < 10 ? "0" : "") + n; }
    el.textContent = "最后更新 " + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
  }

  function tick() {
    if (document.hidden || busy || !wrap) return;
    busy = true;
    fetch(location.pathname + location.search, { credentials: "same-origin", cache: "no-store" })
      .then(function (r) { return r.ok ? r.text() : null; })
      .then(function (html) {
        if (!html) return;
        var doc = new DOMParser().parseFromString(html, "text/html");
        var fresh = doc.querySelector(".wrap");
        // 会话过期时服务端会返回登录页，这时整页跳转让用户重新登录
        if (!fresh || !doc.querySelector(".cards")) { location.reload(); return; }
        wrap.innerHTML = fresh.innerHTML;
        stamp();
      })
      .catch(function () {})
      .then(function () { busy = false; });
  }

  stamp();
  setInterval(tick, 60000);
  document.addEventListener("visibilitychange", function () { if (!document.hidden) tick(); });
})();
</script>`;

function page(title, body, opts) {
  const auto = opts && opts.refresh ? AUTO_REFRESH : "";
  return new Response(
    `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${esc(title)}</title><style>${CSS}</style></head>
<body><div class="wrap">${body}</div>${auto}</body></html>`,
    {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow",
        "Referrer-Policy": "no-referrer",
      },
    }
  );
}

function loginFrame(title, inner, status, extraCookies) {
  const h = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow",
    "Referrer-Policy": "no-referrer",
  });
  for (const c of extraCookies || []) if (c) h.append("Set-Cookie", c);
  return new Response(
    `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${esc(title)}</title><style>${CSS}</style></head><body>
<div class="login">${inner}</div></body></html>`,
    { status: status || 200, headers: h }
  );
}


function loginTotpPage(failed, fails, msg, status, next) {
  const left = Math.max(0, FAIL_LIMIT - (fails || 0));
  const err = msg || (failed ? `验证码不对，10 分钟内还可尝试 ${left} 次` : "");
  return loginFrame(
    "动态口令",
    `<h1>Rickroll 战报</h1>
  <p class="sub">输入验证器 App 里的 6 位动态码</p>
  ${err ? `<p class="err">${esc(err)}</p>` : ""}
  <form method="post" action="/view">
    ${next ? `<input type="hidden" name="next" value="${esc(next)}">` : ""}
    <input class="otp" type="text" name="code" inputmode="numeric" autocomplete="one-time-code"
           maxlength="6" pattern="[0-9]{6}" placeholder="000000" autofocus>
    <button type="submit">进入</button>
  </form>`,
    status || (failed ? 401 : 200)
  );
}
