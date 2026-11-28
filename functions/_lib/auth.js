/**
 * /view 与 /share 共用的会话校验。
 * 会话 Cookie（view_auth）由 TOTP 通过后签发，签的是 SESSION_SECRET|TOTP_SECRET，
 * 任一密钥变更都会让所有旧会话立刻失效。
 */

import { checkPass, readCookie } from "./pass.js";

export const AUTH_COOKIE = "view_auth";

export function authKey(env) {
  return `${env.SESSION_SECRET || ""}|${env.TOTP_SECRET || ""}`;
}

export async function isViewAuthed(request, env) {
  if (!env.SESSION_SECRET || !env.TOTP_SECRET) return false;
  return checkPass(authKey(env), readCookie(request, AUTH_COOKIE));
}
