/**
 * 通行证 Cookie 的签发 / 校验（HMAC-SHA256，Web Crypto）
 * 格式：<exp>.<sig>，exp 为秒级时间戳
 */

const enc = new TextEncoder();
export const COOKIE_NAME = "mp4_pass";

/** 受保护的媒体目录前缀（HLS 清单 + 全部 ts 分片都在这个前缀下） */
export const MEDIA_PREFIX = "/media/";
/** 播放清单路径，getmp4 会把它返回给前端 */
export const PLAYLIST_PATH = "/media/index.m3u8";

function b64url(buf) {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}

export async function makePass(secret, ttlSec = 220) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  return `${exp}.${await hmac(secret, String(exp))}`;
}

export async function checkPass(secret, value) {
  if (!value || typeof value !== "string") return false;
  const idx = value.indexOf(".");
  if (idx <= 0) return false;
  const exp = value.slice(0, idx);
  const sig = value.slice(idx + 1);
  if (!/^\d+$/.test(exp)) return false;
  if (Number(exp) < Math.floor(Date.now() / 1000)) return false;
  const expected = await hmac(secret, exp);
  if (expected.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

export function readCookie(request, name) {
  const raw = request.headers.get("Cookie") || "";
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}
