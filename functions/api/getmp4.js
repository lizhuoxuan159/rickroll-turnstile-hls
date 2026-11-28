/**
 * POST /api/getmp4
 * 校验 Turnstile token，通过后下发 3 分 40 秒（220s）有效的签名 Cookie，
 * 前端随后用 hls.js / 原生 HLS 播放 /media/index.m3u8。
 *
 * 视频已切成约 5 秒一段的 HLS 分片（/media/segNNN.ts），
 * 播放器播当前段时会自动预取下一段，首屏只需下载约 600KB 即可开播。
 */

import { COOKIE_NAME, PLAYLIST_PATH, makePass } from "../_lib/pass.js";
import { recordHit, newVid, readVid, VID_COOKIE, VID_TTL } from "../_lib/stats.js";

const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
// 片长实测 212.3s（3:32），通行证比片长多 8 秒，保证播到结尾不会被 403 掐断
const TTL = 220;

export async function onRequestPost(context) {
  const { request, env } = context;

  // 1. 解析请求体
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "请求格式无效，必须为 JSON" }, 400);
  }

  const token = body?.turnstileToken;
  if (!token || typeof token !== "string") {
    // 正常页面流程不会缺 token，记一笔便于发现脚本探测
    context.waitUntil(recordHit(env, request, "fail", "no_token"));
    return json({ error: "缺少 Turnstile 验证令牌" }, 400);
  }

  // 2. 密钥检查
  const secret = env.TURNSTILE_SECRET;
  if (!secret) {
    console.error("[getmp4] TURNSTILE_SECRET 未配置");
    return json({ error: "服务器配置错误（缺少 TURNSTILE_SECRET）", code: "missing_secret" }, 500);
  }
  const signingKey = env.SIGNING_KEY;
  if (!signingKey) {
    console.error("[getmp4] SIGNING_KEY 未配置");
    return json({ error: "服务器配置错误（缺少 SIGNING_KEY）", code: "missing_signing_key" }, 500);
  }

  // 3. 服务端校验 token
  let result;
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
      console.error("[getmp4] siteverify HTTP", resp.status);
      return json({ error: "验证服务返回异常", code: `siteverify_http_${resp.status}` }, 503);
    }
    result = await resp.json();
  } catch (err) {
    console.error("[getmp4] 请求 siteverify 失败:", err);
    return json({ error: "验证服务暂时不可用，请稍后重试", code: "siteverify_unreachable" }, 503);
  }

  // 4. 校验未通过
  if (!result.success) {
    const codes = result["error-codes"] || [];
    console.warn("[getmp4] Turnstile 校验未通过:", codes);
    context.waitUntil(
      recordHit(env, request, "fail", codes.length ? codes.join(",") : "turnstile_failed")
    );
    return json(
      { error: "人机验证失败，请刷新页面重新验证", code: "turnstile_failed", codes },
      403
    );
  }

  // 5. 签发通行证
  const pass = await makePass(signingKey, TTL);

  // 访客匿名 ID：老访客沿用，新访客生成一个，365 天有效
  const oldVid = readVid(request);
  const vid = oldVid || newVid();

  // 记一笔“通过验证”，不阻塞响应（本次响应里的 vid 还没进浏览器，得显式传）
  context.waitUntil(recordHit(env, request, "verify", "", vid));

  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  headers.append(
    "Set-Cookie",
    `${COOKIE_NAME}=${pass}; Path=/; Max-Age=${TTL}; HttpOnly; Secure; SameSite=Lax`
  );
  headers.append(
    "Set-Cookie",
    `${VID_COOKIE}=${vid}; Path=/; Max-Age=${VID_TTL}; HttpOnly; Secure; SameSite=Lax`
  );

  return new Response(
    JSON.stringify({ ok: true, url: PLAYLIST_PATH, expiresIn: TTL, type: "hls" }),
    { status: 200, headers }
  );
}

export async function onRequestGet() {
  return json({ error: "Method Not Allowed. 请使用 POST 请求。" }, 405, { Allow: "POST" });
}

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extra,
    },
  });
}
