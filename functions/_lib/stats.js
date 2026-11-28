/**
 * 播放统计的写入。
 * ver=1 表示新格式记录（时间精确到秒、带省份/访客 ID）；老记录为 0，看板按分钟显示。
 * vid 是访客匿名 ID（first-party cookie，365 天），用于跨 IP 去重：
 *   手机换基站 / 换 Wi-Fi 时 IP 会变，但 cookie 不变，同一个人不会被算成两个。
 *   老记录没有 vid，统计时回退到 ip_hash。
 * ip 存原始出口地址（看板要展示）；ip_hash 保留作为去重回退与 /view 限流用。
 * prov 存 Cloudflare 判定的省级行政区（如 Henan），城市字段对移动网络漂移太厉害，改按省份展示。
 * tz 存 Cloudflare 判定的访客时区（如 Asia/Shanghai），用于把时间换算成当地时间。
 * reason 只对 kind='fail' 有意义，记录人机验证失败的具体原因。
 */

import { readCookie } from "./pass.js";

export const VID_COOKIE = "rid";
export const VID_TTL = 365 * 86400;
const VID_RE = /^[a-f0-9]{32}$/;

/** 生成 16 字节随机 ID，32 位十六进制 */
export function newVid() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** 从请求里取合法的访客 ID，没有或格式不对返回空串 */
export function readVid(request) {
  const v = readCookie(request, VID_COOKIE) || "";
  return VID_RE.test(v) ? v : "";
}

export async function hashIp(ip, salt) {
  const data = new TextEncoder().encode(`${ip}|${salt}`);
  const buf = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(buf).slice(0, 12)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function recordHit(env, request, kind, reason = "", vidArg = "") {
  if (!env.DB) return;
  try {
    const ip = request.headers.get("CF-Connecting-IP") || "";
    const ipHash = await hashIp(ip, env.SIGNING_KEY || "salt");
    const cf = request.cf || {};
    const ua = (request.headers.get("User-Agent") || "").slice(0, 300);
    const ref = (request.headers.get("Referer") || "").slice(0, 200);
    const tz = (cf.timezone || "").slice(0, 50);
    // 本次响应里刚下发的 vid 还没进浏览器，所以允许调用方显式传入
    const vid = VID_RE.test(vidArg) ? vidArg : readVid(request);

    await env.DB.prepare(
      `INSERT INTO hits (ts, kind, ip_hash, ip, country, city, prov, ua, ref, tz, reason, vid, ver)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 1)`
    )
      .bind(
        Math.floor(Date.now() / 1000),
        kind,
        ipHash,
        ip.slice(0, 60),
        cf.country || "",
        cf.city || "",
        (cf.region || "").slice(0, 60),
        ua,
        ref,
        tz,
        String(reason || "").slice(0, 120),
        vid
      )
      .run();
  } catch (err) {
    // 统计失败绝不能影响播放
    console.error("[stats] 写入失败:", err);
  }
}

/**
 * 统计某个 IP 在最近 windowSec 秒内的看板登录失败次数。
 * 用于 6 位动态码的防爆破限流：查不到或出错时返回 0，宁可放过也不误锁。
 */
export async function countRecentFails(env, request, windowSec, opts = {}) {
  if (!env.DB) return 0;
  try {
    const since = Math.floor(Date.now() / 1000) - windowSec;

    // 全局口径：不看 IP，用来做熔断（防代理池换 IP 绕过单 IP 限流）
    if (opts.global) {
      const row = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM hits WHERE kind='viewfail' AND ts>=?1`
      )
        .bind(since)
        .first();
      return (row && row.n) || 0;
    }

    const ip = request.headers.get("CF-Connecting-IP") || "";
    const ipHash = await hashIp(ip, env.SIGNING_KEY || "salt");
    const row = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM hits
        WHERE kind='viewfail' AND ip_hash=?1 AND ts>=?2`
    )
      .bind(ipHash, since)
      .first();
    return (row && row.n) || 0;
  } catch (err) {
    console.error("[stats] 失败计数查询出错:", err);
    return 0;
  }
}
