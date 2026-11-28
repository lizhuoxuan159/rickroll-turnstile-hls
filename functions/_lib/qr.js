/**
 * 在 Worker 里直接画二维码 PNG，不依赖任何外部服务。
 * 二维码矩阵来自 qrcode-generator（UMD，打包时由 esbuild 转成 CJS 默认导出），
 * PNG 由自己拼：灰度 8bit、无交错、IDAT 用 CompressionStream('deflate') 压。
 * 用途：邮件正文里的 <img>，以及邮件附件。
 */

import qrcodeFactory from "./qrcode.umd.js";

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const head = new Uint8Array(4);
  new DataView(head.buffer).setUint32(0, data.length);
  const tag = new TextEncoder().encode(type);
  const body = new Uint8Array(tag.length + data.length);
  body.set(tag, 0);
  body.set(data, tag.length);
  const tail = new Uint8Array(4);
  new DataView(tail.buffer).setUint32(0, crc32(body));
  const out = new Uint8Array(4 + body.length + 4);
  out.set(head, 0);
  out.set(body, 4);
  out.set(tail, 4 + body.length);
  return out;
}

async function deflate(bytes) {
  const cs = new CompressionStream("deflate"); // zlib 包装，正是 PNG IDAT 需要的
  const stream = new Blob([bytes]).stream().pipeThrough(cs);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * @param {string} text 要编码的内容
 * @param {{scale?: number, margin?: number}} opts scale=每模块像素，margin=静区模块数
 * @returns {Promise<Uint8Array>} PNG 字节
 */
export async function qrPng(text, opts = {}) {
  const scale = Math.max(2,Math.min(12, opts.scale || 6));
  const margin = opts.margin == null ? 4 : opts.margin;

  const qr = qrcodeFactory(0, "M"); // 0 = 按内容自动选版本，M 级纠错
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const size = (n + margin * 2) * scale;
  const stride = size + 1; // 每行开头一个 filter 字节

  const raw = new Uint8Array(stride * size).fill(255);
  for (let y = 0; y < size; y++) raw[y * stride] = 0;

  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!qr.isDark(r, c)) continue;
      const x0 = (c + margin) * scale;
      const y0 = (r + margin) * scale;
      for (let dy = 0; dy < scale; dy++) {
        const base = (y0 + dy) * stride + 1 + x0;
        raw.fill(0, base, base + scale);
      }
    }
  }

  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, size);
  dv.setUint32(4, size);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grayscale
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filter
  ihdr[12] = 0; // no interlace

  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", await deflate(raw)),
    chunk("IEND", new Uint8Array(0)),
  ];

  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** 分块转 base64，避免大数组 String.fromCharCode 爆栈 */
export function toBase64(bytes) {
  let s = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(s);
}
