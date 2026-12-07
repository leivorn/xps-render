// Decoded pictures (from TIFF and JPEG XR, which browsers can't draw) and a small PNG
// writer, so they can be shown as ordinary <image>s. Runs the same in the browser and Node.

import { zlibSync } from "fflate";

/** Pixels, row by row. `bits` 1 is only used with one channel: 1 = white, rows padded to a
 *  byte (as in PNG and PDF). Alpha, when present, is straight (not premultiplied). */
export interface Raster {
  width: number;
  height: number;
  channels: 1 | 2 | 3 | 4;
  bits: 1 | 8;
  data: Uint8Array;
  /** Resolution, dots per inch (96 when the file doesn't say). */
  dpiX: number;
  dpiY: number;
}

/** RGBA → the smallest of gray / RGB / RGBA that keeps every pixel. */
export function fromRgba(rgba: Uint8Array | Uint8ClampedArray, width: number, height: number, dpiX = 96, dpiY = 96): Raster {
  const n = width * height;
  let opaque = true,
    gray = true;
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    if (rgba[p + 3] !== 255) opaque = false;
    if (rgba[p] !== rgba[p + 1] || rgba[p] !== rgba[p + 2]) gray = false;
    if (!opaque && !gray) break;
  }
  const channels = gray ? (opaque ? 1 : 2) : opaque ? 3 : 4;
  if (channels === 4) return { width, height, channels, bits: 8, data: rgba instanceof Uint8Array ? rgba : new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.length), dpiX, dpiY };
  const out = new Uint8Array(n * channels);
  for (let i = 0, o = 0; i < n; i++) {
    const p = i * 4;
    if (channels === 1) out[o++] = rgba[p];
    else if (channels === 2) {
      out[o++] = rgba[p];
      out[o++] = rgba[p + 3];
    } else {
      out[o++] = rgba[p];
      out[o++] = rgba[p + 1];
      out[o++] = rgba[p + 2];
    }
  }
  return { width, height, channels, bits: 8, data: out, dpiX, dpiY };
}

/** Bytes per row as stored in `data`. */
export const rowBytes = (r: Raster) => (r.bits === 1 ? Math.ceil(r.width / 8) : r.width * r.channels);

/** Colour and alpha split for writers that keep them apart (PDF images and soft masks). */
export function splitAlpha(r: Raster): { color: Uint8Array; colorChannels: 1 | 3; bits: 1 | 8; alpha: Uint8Array | null } {
  if (r.channels === 1 || r.channels === 3) return { color: r.data, colorChannels: r.channels, bits: r.bits, alpha: null };
  const cc = r.channels === 2 ? 1 : 3;
  const n = r.width * r.height;
  const color = new Uint8Array(n * cc);
  const alpha = new Uint8Array(n);
  let any = false;
  for (let i = 0; i < n; i++) {
    const p = i * r.channels;
    for (let c = 0; c < cc; c++) color[i * cc + c] = r.data[p + c];
    alpha[i] = r.data[p + cc];
    if (alpha[i] !== 255) any = true;
  }
  return { color, colorChannels: cc as 1 | 3, bits: 8, alpha: any ? alpha : null };
}

// ---------------------------------------------------------------- PNG

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start: number, end: number) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A PNG of the raster (gray 1-bit or 8-bit, gray+alpha, RGB or RGBA), with its DPI. */
export function encodePng(r: Raster): Uint8Array {
  const stride = rowBytes(r);
  // Filter: "Up" for photos and scans alike is a cheap, decent default.
  const raw = new Uint8Array((stride + 1) * r.height);
  for (let y = 0; y < r.height; y++) {
    const o = y * (stride + 1);
    const row = y * stride;
    raw[o] = y ? 2 : 0;
    if (y) for (let x = 0; x < stride; x++) raw[o + 1 + x] = (r.data[row + x] - r.data[row - stride + x]) & 0xff;
    else raw.set(r.data.subarray(0, stride), o + 1);
  }
  const idat = zlibSync(raw, { level: 6 });
  const colorType = { 1: 0, 2: 4, 3: 2, 4: 6 }[r.channels];
  const chunks: [string, Uint8Array][] = [];
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, r.width);
  dv.setUint32(4, r.height);
  ihdr[8] = r.bits;
  ihdr[9] = colorType;
  chunks.push(["IHDR", ihdr]);
  const phys = new Uint8Array(9);
  const pv = new DataView(phys.buffer);
  pv.setUint32(0, Math.round(r.dpiX / 0.0254));
  pv.setUint32(4, Math.round(r.dpiY / 0.0254));
  phys[8] = 1;
  chunks.push(["pHYs", phys]);
  chunks.push(["IDAT", idat]);
  chunks.push(["IEND", new Uint8Array(0)]);
  const size = 8 + chunks.reduce((s, [, d]) => s + 12 + d.length, 0);
  const out = new Uint8Array(size);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ov = new DataView(out.buffer);
  let p = 8;
  for (const [type, data] of chunks) {
    ov.setUint32(p, data.length);
    for (let i = 0; i < 4; i++) out[p + 4 + i] = type.charCodeAt(i);
    out.set(data, p + 8);
    ov.setUint32(p + 8 + data.length, crc32(out, p + 4, p + 8 + data.length));
    p += 12 + data.length;
  }
  return out;
}
