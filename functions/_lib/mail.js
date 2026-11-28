/**
 * Resend 邮件发送。
 * 只需要两个配置：RESEND_API_KEY、MAIL_FROM（形如 `Rickroll <share@example.com>`）。
 * 域名必须在 Resend 后台验证过，否则 API 会直接返回 403。
 */

const ENDPOINT = "https://api.resend.com/emails";

export function mailConfigured(env) {
  return !!(env.RESEND_API_KEY && env.MAIL_FROM);
}

/**
 * @returns {{ok: boolean, id?: string, err?: string}}
 */
export async function sendMail(env, { to, subject, html, text, attachments }) {
  const key = (env.RESEND_API_KEY || "").trim();
  const from = (env.MAIL_FROM || "").trim();
  if (!key || !from) return { ok: false, err: "未配置 RESEND_API_KEY / MAIL_FROM" };

  let res;
  try {
    res = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [to],
        subject,
        html,
        text: text || undefined,
        attachments: attachments && attachments.length ? attachments : undefined,
      }),
    });
  } catch (e) {
    return { ok: false, err: `请求失败：${e && e.message ? e.message : e}` };
  }

  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  if (!res.ok) {
    const msg =
      (data && (data.message || (data.error && data.error.message) || data.error)) ||
      `HTTP ${res.status}`;
    return { ok: false, err: String(msg).slice(0, 300) };
  }
  return { ok: true, id: (data && data.id) || "" };
}
