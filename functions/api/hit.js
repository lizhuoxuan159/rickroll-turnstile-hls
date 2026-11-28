/**
 * POST /api/hit           视频开始播放时上报一次
 * POST /api/hit?k=beat    播放中每 10 秒一次心跳，用于「正在观看」
 *
 * 两者都需要有效通行证，避免被陌生人刷数据。
 * 只接受 play / beat 两种 kind，其它一律按 play 处理，防止伪造统计事件。
 */

import { COOKIE_NAME, checkPass, readCookie } from "../_lib/pass.js";
import { recordHit } from "../_lib/stats.js";

export async function onRequestPost(context) {
  const { request, env } = context;

  const pass = readCookie(request, COOKIE_NAME);
  if (!env.SIGNING_KEY || !(await checkPass(env.SIGNING_KEY, pass))) {
    return new Response(null, { status: 403, headers: { "Cache-Control": "no-store" } });
  }

  const kind = new URL(request.url).searchParams.get("k") === "beat" ? "beat" : "play";

  // 不阻塞响应，前端也不需要等结果
  context.waitUntil(recordHit(env, request, kind));
  return new Response(null, {
    status: 204,
    headers: { "Cache-Control": "no-store" },
  });
}
