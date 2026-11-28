/**
 * /share 的业务层：一条 token 对应一个分享链接。
 * token 是 8 字节随机数的十六进制表示（16 位），足够抗枚举；
 * 链接形如 /share-view?token=xxxxxxxxxxxxxxxx&s=wechat，s 即来源渠道。
 */

import { hashIp } from "./stats.js";
import { sendMail, mailConfigured } from "./mail.js";

/** 渠道 key → 展示名，同时也是链接里 s 参数的白名单 */
export const CHANNELS = {
  direct: "直接转发",
  wechat: "微信",
  qq: "QQ",
  group: "群聊",
  mail: "邮件",
  other: "其他",
};

export function channelName(k) {
  return CHANNELS[k] || "直接转发";
}

export function isChannel(k) {
  return Object.prototype.hasOwnProperty.call(CHANNELS, k);
}

/** 16 位十六进制 */
export function newToken() {
  const b = crypto.getRandomValues(new Uint8Array(8));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export function shareUrl(origin, token, channel) {
  const s = isChannel(channel) ? channel : "direct";
  return `${origin}/share-view?token=${token}&s=${s}`;
}

/** 写一行分享记录，返回 token；极小概率撞 token 时重试 */
export async function createShare(env, { email, label, channel, notifyEmail }) {
  const now = Math.floor(Date.now() / 1000);
  for (let i = 0; i < 4; i++) {
    const token = newToken();
    try {
      await env.DB.prepare(
        `INSERT INTO shares (token, email, label, channel, created_ts, notify_email, ver)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1)`
      )
        .bind(token, email, label, channel, now, notifyEmail || "")
        .run();
      return token;
    } catch (err) {
      if (!/UNIQUE/i.test(String(err))) throw err;
    }
  }
  throw new Error("token 生成失败，请重试");
}

export async function saveMailResult(env, token, { ok, id, err }) {
  try {
    await env.DB.prepare(
      `UPDATE shares SET sent_ts=?1, mail_id=?2, mail_ok=?3, mail_err=?4 WHERE token=?5`
    )
      .bind(Math.floor(Date.now() / 1000), (id || "").slice(0, 80), ok ? 1 : 0, (err || "").slice(0, 300), token)
      .run();
  } catch (e) {
    console.error("[share] 邮件状态写入失败:", e);
  }
}

export async function getShare(env, token) {
  if (!env.DB || !/^[a-f0-9]{16}$/.test(token || "")) return null;
  try {
    return await env.DB.prepare(
      `SELECT token, email, label, channel, created_ts, sent_ts, mail_ok, mail_err, notify_email
         FROM shares WHERE token=?1`
    )
      .bind(token)
      .first();
  } catch (err) {
    console.error("[share] 读取失败:", err);
    return null;
  }
}

/** 记录一次打开；src 优先取链接参数，其次取 referer 域名。返回这次访问的明细，供提醒邮件使用 */
export async function recordVisit(env, request, token, src) {
  if (!env.DB) return null;
  try {
    const ip = request.headers.get("CF-Connecting-IP") || "";
    const ipHash = await hashIp(ip, env.SIGNING_KEY || "salt");
    const cf = request.cf || {};
    const ua = (request.headers.get("User-Agent") || "").slice(0, 300);
    const ref = (request.headers.get("Referer") || "").slice(0, 200);
    const ts = Math.floor(Date.now() / 1000);
    let from = /^[a-z0-9_-]{1,20}$/.test(src || "") ? src : "";
    if (!from && ref) {
      try {
        from = new URL(ref).hostname.slice(0, 60);
      } catch {
        from = "";
      }
    }

    const res = await env.DB.prepare(
      `INSERT INTO share_visits (token, ts, ip_hash, ip, country, prov, city, ua, ref, src, ver)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 1)`
    )
      .bind(token, ts, ipHash, ip.slice(0, 60), cf.country || "", (cf.region || "").slice(0, 60), cf.city || "", ua, ref, from)
      .run();

    return {
      id: (res && res.meta && res.meta.last_row_id) || 0,
      ts,
      ip,
      ipHash,
      country: cf.country || "",
      prov: (cf.region || "").slice(0, 60),
      city: cf.city || "",
      ua,
      ref,
      src: from,
      tz: (cf.timezone || "").slice(0, 50),
    };
  } catch (err) {
    console.error("[share] 访问记录写入失败:", err);
    return null;
  }
}

/* ---------------- 打开提醒 ---------------- */

const NOTIFY_WINDOW = 600; // 同一 token + 同一 IP，10 分钟内只提醒一次
const NOTIFY_DAILY = 30; // 同一 token 每天最多 30 封，防脚本刷屏

/**
 * 有人打开分享时给站长发提醒。跑到 waitUntil 里，失败不影响页面。
 * 收件人：shares.notify_email，没有就回退 env.NOTIFY_EMAIL。
 */
export async function notifyNewVisit(env, share, visit, origin) {
  const to = String(share.notify_email || env.NOTIFY_EMAIL || "").trim();
  if (!to || !env.DB || !mailConfigured(env) || !visit) return { ok: false, skipped: true };

  try {
    const dup = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM share_visits
        WHERE token=?1 AND ip_hash=?2 AND notified=1 AND ts>=?3`
    )
      .bind(share.token, visit.ipHash, visit.ts - NOTIFY_WINDOW)
      .first();
    if (dup && dup.n > 0) return { ok: false, skipped: true };

    const dayStart = Math.floor((visit.ts + 8 * 3600) / 86400) * 86400 - 8 * 3600;
    const today = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM share_visits WHERE token=?1 AND notified=1 AND ts>=?2`
    )
      .bind(share.token, dayStart)
      .first();
    if (today && today.n >= NOTIFY_DAILY) return { ok: false, skipped: true };

    const mail = buildVisitMail({ share, visit, origin });
    const result = await sendMail(env, { to, ...mail });

    if (result.ok && visit.id) {
      await env.DB.prepare(`UPDATE share_visits SET notified=1 WHERE id=?1`).bind(visit.id).run();
    }
    return result;
  } catch (err) {
    console.error("[share] 打开提醒失败:", err);
    return { ok: false, err: String(err) };
  }
}

/** 某个 token 的打开情况：总次数、独立访客、最近一次、来源分布、最近明细 */
export async function getStats(env, token) {
  const empty = { opens: 0, uniq: 0, last: 0, srcs: [], recent: [] };
  if (!env.DB) return empty;
  try {
    const [sum, srcs, recent] = await env.DB.batch([
      env.DB.prepare(
        `SELECT COUNT(*) AS opens,
                COUNT(DISTINCT COALESCE(NULLIF(ip_hash,''), id)) AS uniq,
                MAX(ts) AS last
           FROM share_visits WHERE token=?1`
      ).bind(token),
      env.DB.prepare(
        `SELECT COALESCE(NULLIF(src,''),'unknown') AS s, COUNT(*) AS c
           FROM share_visits WHERE token=?1 GROUP BY s ORDER BY c DESC LIMIT 6`
      ).bind(token),
      env.DB.prepare(
        `SELECT ts, ip, prov, country, ua, src FROM share_visits
          WHERE token=?1 ORDER BY ts DESC LIMIT 8`
      ).bind(token),
    ]);
    const row = (sum.results && sum.results[0]) || {};
    return {
      opens: row.opens || 0,
      uniq: row.uniq || 0,
      last: row.last || 0,
      srcs: srcs.results || [],
      recent: recent.results || [],
    };
  } catch (err) {
    console.error("[share] 统计查询失败:", err);
    return empty;
  }
}

/* ---------------- 邮件模板 ---------------- */

export function buildMail({ label, link, channel, token, origin }) {
  const who = label ? `给「${escHtml(label)}」` : "给你";
  const subject = `有人${who}发了一条 Rickroll`;
  const ch = channelName(channel);

  const base = origin || (link ? new URL(link).origin : "");
  const qrUrl = token ? `${base}/api/qr?token=${token}&s=${encodeURIComponent(channel || "direct")}` : "";

  const html = `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f4f5f7">
<div style="max-width:520px;margin:0 auto;padding:36px 22px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif;color:#1f2328">
  <div style="background:#ffffff;border:1px solid #e3e6ea;border-radius:14px;padding:30px 26px">
    <p style="margin:0 0 10px;font-size:12px;letter-spacing:.08em;color:#8b949e;text-transform:uppercase">Rickroll 分享</p>
    <h1 style="margin:0 0 14px;font-size:22px;line-height:1.35;font-weight:650">有人${who}发了一条链接</h1>
    <p style="margin:0 0 22px;font-size:14px;line-height:1.7;color:#57606a">
      点开就是你的了。链接只对应这一份分享，来源记为「${ch}」。
    </p>
    <a href="${link}" style="display:block;text-align:center;background:#238636;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:13px 18px;border-radius:9px">打开链接</a>
    ${
      qrUrl
        ? `<div style="margin:26px 0 0;text-align:center">
      <img src="${qrUrl}" width="196" height="196" alt="分享二维码" style="display:block;margin:0 auto;border:1px solid #e3e6ea;border-radius:10px;background:#ffffff;padding:8px">
      <p style="margin:10px 0 0;font-size:12px;color:#8b949e">手机扫码也能打开</p>
    </div>`
        : ""
    }
    <p style="margin:22px 0 0;font-size:12px;line-height:1.7;color:#8b949e;word-break:break-all">
      按钮点不开就复制这个地址：<br><a href="${link}" style="color:#0969da;text-decoration:none">${link}</a>
    </p>
  </div>
  <p style="margin:16px 2px 0;font-size:11px;line-height:1.7;color:#a0a8b0">
    这条邮件由 verify.lizhuoxuan.com 的分享功能自动发送，收到说明有人在那边填了你的邮箱。
  </p>
</div></body></html>`;

  const text = `有人${who}发了一条链接，来源：${ch}\n\n${link}\n`;

  return { subject, html, text };
}

/* ---------------- 打开提醒邮件 ---------------- */

const PROV_CN = {
  Anhui: "安徽", Beijing: "北京", Chongqing: "重庆", Fujian: "福建", Gansu: "甘肃",
  Guangdong: "广东", Guangxi: "广西", Guizhou: "贵州", Hainan: "海南", Hebei: "河北",
  Heilongjiang: "黑龙江", Henan: "河南", Hubei: "湖北", Hunan: "湖南",
  "Inner Mongolia": "内蒙古", Jiangsu: "江苏", Jiangxi: "江西", Jilin: "吉林",
  Liaoning: "辽宁", Ningxia: "宁夏", Qinghai: "青海", Shaanxi: "陕西", Shandong: "山东",
  Shanghai: "上海", Shanxi: "山西", Sichuan: "四川", Tianjin: "天津",
  Tibet: "西藏", Xizang: "西藏", Xinjiang: "新疆", Yunnan: "云南", Zhejiang: "浙江",
};

function regionText(visit) {
  const cc = (visit.country || "").toUpperCase();
  if (cc === "HK") return "中国香港";
  if (cc === "MO") return "中国澳门";
  if (cc === "TW") return "中国台湾";
  const p = PROV_CN[(visit.prov || "").trim()] || (visit.prov || "").trim() || visit.city || "";
  if (!cc) return p || "未知地区";
  return p ? `${cc} · ${p}` : cc;
}

function deviceText(ua) {
  const s = ua || "";
  let os = "其他";
  if (/iPhone|iPad|iPod/i.test(s)) os = "iOS";
  else if (/Android/i.test(s)) os = "Android";
  else if (/Windows NT/i.test(s)) os = "Windows";
  else if (/Macintosh|Mac OS X/i.test(s)) os = "macOS";
  else if (/Linux/i.test(s)) os = "Linux";

  let br = "其他";
  if (/MicroMessenger/i.test(s)) br = "微信";
  else if (/Edg\//i.test(s)) br = "Edge";
  else if (/OPR\/|Opera/i.test(s)) br = "Opera";
  else if (/Firefox\//i.test(s)) br = "Firefox";
  else if (/Chrome\//i.test(s)) br = "Chrome";
  else if (/Safari\//i.test(s)) br = "Safari";
  else if (/curl|python-|bot|spider|crawler/i.test(s)) br = "脚本";

  return `${os} · ${br}`;
}

function escHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function bjTime(ts) {
  return new Date((ts + 8 * 3600) * 1000).toISOString().slice(0, 19).replace("T", " ");
}

function utcTime(ts) {
  return new Date(ts * 1000).toISOString().slice(0, 19).replace("T", " ");
}

function tzTime(ts, tz) {
  if (!tz || tz === "Asia/Shanghai") return "";
  try {
    const s = new Intl.DateTimeFormat("zh-CN", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).format(new Date(ts * 1000));
    return s.replace(/\//g, "-");
  } catch {
    return "";
  }
}

export function buildVisitMail({ share, visit, origin }) {
  const label = share.label ? `「${escHtml(share.label)}」` : "";
  const subject = `有人打开了你的分享${share.label ? "：" + share.label : ""}`;
  const region = regionText(visit);
  const device = deviceText(visit.ua);
  const channel = CHANNELS[visit.src] || visit.src || "直接访问";
  const link = shareUrl(origin, share.token, share.channel || "direct");

  const local = tzTime(visit.ts, visit.tz);
  const timeCell = `${bjTime(visit.ts)} <span style="color:#8b949e">（北京时间）</span>
    <br><span style="color:#8b949e;font-size:12px">${utcTime(visit.ts)} UTC</span>
    ${local ? `<br><span style="color:#8b949e;font-size:12px">${escHtml(local)}（访客当地时间）</span>` : ""}`;

  const row = (k, v) =>
    `<tr><td style="padding:9px 0;border-bottom:1px solid #eef1f4;color:#8b949e;font-size:13px;width:74px;vertical-align:top">${k}</td>` +
    `<td style="padding:9px 0;border-bottom:1px solid #eef1f4;font-size:13px;color:#1f2328;word-break:break-all">${v}</td></tr>`;

  const html = `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f4f5f7">
<div style="max-width:520px;margin:0 auto;padding:36px 22px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif;color:#1f2328">
  <div style="background:#ffffff;border:1px solid #e3e6ea;border-radius:14px;padding:28px 26px">
    <p style="margin:0 0 10px;font-size:12px;letter-spacing:.08em;color:#8b949e;text-transform:uppercase">打开提醒</p>
    <h1 style="margin:0 0 6px;font-size:21px;line-height:1.35;font-weight:650">有人打开了你的分享${label}</h1>
    <p style="margin:0 0 20px;font-size:13px;line-height:1.7;color:#57606a">来源渠道：${escHtml(channel)}</p>
    <table style="width:100%;border-collapse:collapse">
      ${row("时间", timeCell)}
      ${row("IP", `<span style="font-family:ui-monospace,Menlo,monospace">${escHtml(visit.ip || "—")}</span>`)}
      ${row("地区", escHtml(region))}
      ${row("设备", escHtml(device))}
      ${row("来源", escHtml(channel))}
    </table>
    <a href="${link}" style="display:block;text-align:center;background:#238636;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:12px 16px;border-radius:9px;margin-top:22px">查看这条分享</a>
  </div>
  <p style="margin:16px 2px 0;font-size:11px;line-height:1.7;color:#a0a8b0">
    同一 IP 10 分钟内只提醒一次，每条链接每天最多 30 封。
  </p>
</div></body></html>`;

  const text = `有人打开了你的分享${share.label ? "：" + share.label : ""}
时间：${bjTime(visit.ts)}（北京时间）/ ${utcTime(visit.ts)} UTC
IP：${visit.ip || "—"}
地区：${region}
设备：${device}
来源：${channel}
${link}`;

  return { subject, html, text };
}
