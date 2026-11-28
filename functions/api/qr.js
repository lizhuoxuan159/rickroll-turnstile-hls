/**
 * GET /api/qr?token=xxxxxxxxxxxxxxxx&s=wechat
 *
 * 邮件里的二维码图片。只接受本站 share token，输出固定为 share-view 地址，
 * 不开放任意文本编码，免得被人当成免费二维码服务。
 * token 不变 → 图片不变，所以可以放心长缓存。
 */

import { isChannel } from "../_lib/share.js";
import { qrPng } from "../_lib/qr.js";

const TOKEN_RE = /^[a-f0-9]{16}$/;

export async function onRequestGet(context) {
  const { request } = context;
  const url = new URL(request.url);
  const token = String(url.searchParams.get("token") || "").toLowerCase().trim();
  const raw = url.searchParams.get("s") || "direct";
  const channel = isChannel(raw) ? raw : "direct";

  if (!TOKEN_RE.test(token)) {
    return new Response("Bad token", {
      status: 400,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  }

  const link = `${url.origin}/share-view?token=${token}&s=${channel}`;
  const png = await qrPng(link, { scale: 6, margin: 4 });

  return new Response(png, {
    headers: {
      "Content-Type": "image/png",
      "Content-Length": String(png.length),
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}
