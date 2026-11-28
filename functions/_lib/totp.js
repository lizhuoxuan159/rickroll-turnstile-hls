/**
 * TOTP（RFC 6238）：HMAC-SHA1 / 30 秒步长 / 6 位数字。
 * 只依赖 Web Crypto，不引第三方库。
 */

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Decode(input) {
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of String(input).replace(/=+$/, "").toUpperCase().replace(/\s/g, "")) {
    const idx = ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

async function hotp(keyBytes, counter) {
  const msg = new ArrayBuffer(8);
  const view = new DataView(msg);
  view.setUint32(0, Math.floor(counter / 4294967296), false);
  view.setUint32(4, counter >>> 0, false);

  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"]
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));

  const offset = sig[sig.length - 1] & 0x0f;
  const code =
    ((sig[offset] & 0x7f) << 24) |
    ((sig[offset + 1] & 0xff) << 16) |
    ((sig[offset + 2] & 0xff) << 8) |
    (sig[offset + 3] & 0xff);

  return String(code % 1000000).padStart(6, "0");
}

/**
 * @param {string} secret base32 密钥
 * @param {string} token  用户输入的 6 位码
 * @param {number} window 前后各允许几个时间片（1 = ±30 秒）
 */
export async function verifyTotp(secret, token, window = 1) {
  if (!secret) return false;
  const t = String(token || "").replace(/\D/g, "");
  if (t.length !== 6) return false;

  const keyBytes = base32Decode(secret);
  if (!keyBytes.length) return false;

  const step = Math.floor(Date.now() / 1000 / 30);
  for (let i = -window; i <= window; i++) {
    if ((await hotp(keyBytes, step + i)) === t) return true;
  }
  return false;
}
