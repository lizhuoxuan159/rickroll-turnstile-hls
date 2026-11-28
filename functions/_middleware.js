/**
 * 全站中间件：为 HLS 媒体目录 /media/ 加一道签名 Cookie 门禁。
 * 清单（index.m3u8）和每一个分片请求都会经过这里校验，
 * 因此没有通行证的人即使猜到目录也拿不到任何一段视频。
 */

import { COOKIE_NAME, MEDIA_PREFIX, checkPass, readCookie } from "./_lib/pass.js";
import { recordHit } from "./_lib/stats.js";

/**
 * 已废弃的历史路径。这些文件早已从项目里删除，但 Pages 的边缘缓存 / 历史部署
 * 残留仍可能把它们吐出来，所以在这个入口一律掐掉，不留后门。
 */
const GONE_PATHS = new Set([
  "/rickroll.262f03ae798b6c7a64eb3d56e78507d8",
  "/rickroll.bin",
  "/rickroll.ca",
  "/rickroll.3838494skck",
  "/rickroll.mp4",
]);

/**
 * 允许用 iframe 嵌入本站页面的父页面白名单。
 * 'self' 让 verify.lizhuoxuan.com 自己嵌自己也放行，便于本地调试；
 * 其余一律拒绝，别的站点嵌进来只会看到空白。
 */
const FRAME_ANCESTORS =
  "frame-ancestors 'self' https://lizhuoxuan.com https://*.lizhuoxuan.com";

/**
 * 给所有 HTML 响应补 CSP frame-ancestors。
 * public/_headers 只对静态文件生效，/view 等 Functions 返回的页面必须在这里兜一层。
 * 只写 frame-ancestors 一条指令，未列出的指令不生效，不影响页面自身加载脚本和视频。
 */
function withFrameGuard(res) {
  const type = res.headers.get("Content-Type") || "";
  if (!type.includes("text/html")) return res;
  const headers = new Headers(res.headers);
  headers.set("Content-Security-Policy", FRAME_ANCESTORS);
  // 这个头不支持域名白名单（ALLOW-FROM 早已废弃），留着只会把 iframe 一起干掉
  headers.delete("X-Frame-Options");
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

export async function onRequest(context) {
  const { request, env, next } = context;
  const url = new URL(request.url);

  if (GONE_PATHS.has(url.pathname)) {
    return new Response("Not Found", {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  }

  if (url.pathname.startsWith(MEDIA_PREFIX)) {
    const secret = env.SIGNING_KEY;
    const pass = readCookie(request, COOKIE_NAME);

    if (!secret) {
      console.error("[middleware] SIGNING_KEY 未配置");
      return new Response("Server misconfigured", { status: 500 });
    }
    if (!(await checkPass(secret, pass))) {
      return new Response("Forbidden", {
        status: 403,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
  }

  // 只记真正“打开页面”的请求：浏览器导航一定带 Accept: text/html，
  // 分片、图片、预取之类不会命中。这样即便来人看完就走、一次都没点验证，也能看到。
  if (request.method === "GET" && url.pathname === "/") {
    const accept = request.headers.get("Accept") || "";
    if (accept.includes("text/html")) {
      context.waitUntil(recordHit(env, request, "open"));
    }
  }

  return withFrameGuard(await next());
}
