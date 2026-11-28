/**
 * POST /api/renew
 * 播放期间的通行证滑动续期。
 *
 * 为什么需要：HLS 播放全程跨越约 212 秒，而 Cookie 只有 220 秒。
 * 一旦中途暂停、或循环播放第二遍，分片请求就会因为 Cookie 过期拿到 403。
 * 只要当前 Cookie 仍然有效（未被篡改、未过期），就再签发一张新的。
 * 拿不到 Cookie 的人（没通过 Turnstile）无法调用成功。
 */

import { COOKIE_NAME, checkPass, makePass, readCookie } from "../_lib/pass.js";

const TTL = 220;

export async function onRequestPost(context) {
  const { request, env } = context;

  const signingKey = env.SIGNING_KEY;
  if (!signingKey) {
    console.error("[renew] SIGNING_KEY 未配置");
    return json({ error: "服务器配置错误（缺少 SIGNING_KEY）", code: "missing_signing_key" }, 500);
  }

  const pass = readCookie(request, COOKIE_NAME);
  if (!(await checkPass(signingKey, pass))) {
    return json({ error: "通行证无效或已过期，请重新验证", code: "pass_invalid" }, 403);
  }

  const next = await makePass(signingKey, TTL);
  return new Response(JSON.stringify({ ok: true, expiresIn: TTL }), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Set-Cookie": `${COOKIE_NAME}=${next}; Path=/; Max-Age=${TTL}; HttpOnly; Secure; SameSite=Lax`,
    },
  });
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
