// TIFF pictures inside XPS (scanners and some print drivers store pages this way). UTIF.js
// (MIT) reads the file and undoes the compression — none, CCITT G3/G4, LZW, PackBits,
// Deflate, JPEG; this module turns its samples into a Raster: bilevel scans stay 1 bit,
// grays stay gray, palettes, CMYK, 16-bit and premultiplied alpha are converted.

import UTIF from "utif";
import type { Raster } from "./raster";

export interface TiffInfo {
  width: number;
  height: number;
  dpiX: number;
  dpiY: number;
}

type Ifd = Record<string, number[] | undefined> & { width?: number; height?: number; data?: Uint8Array; isLE?: boolean };

const MAX_PIXELS = 120_000_000;

// UTIF hands JPEG-compressed strips to pdf.js's JPEG decoder, which guesses whether to turn
// YCbCr into RGB. TIFF says it outright (Photometric 6 = YCbCr, 2 = RGB already), so the
// decoder is wrapped to be told; `B` is its colour-transform flag (utif pinned at 3.1.0).
let jpegTransform = -1;
const U = UTIF as unknown as { JpegDecoder: new () => { B: number } };
if (!(U.JpegDecoder as unknown as { wrapped?: boolean }).wrapped) {
  const Base = U.JpegDecoder;
  const Wrapped = function () {
    const d = new Base();
    d.B = jpegTransform;
    return d;
  } as unknown as typeof U.JpegDecoder & { wrapped?: boolean };
  Wrapped.wrapped = true;
  U.JpegDecoder = Wrapped;
}

function firstImage(bytes: Uint8Array): { ifd: Ifd; ifds: Ifd[]; buf: ArrayBuffer } {
  const buf = bytes.slice().buffer;
  let ifds: Ifd[];
  try {
    ifds = UTIF.decode(buf) as Ifd[];
  } catch {
    throw new Error("damaged TIFF");
  }
  const ifd = ifds.find((d) => d.t256 && d.t257);
  if (!ifd) throw new Error("TIFF without an image");
  return { ifd, ifds, buf };
}

function dpi(ifd: Ifd): [number, number] {
  const unit = ifd.t296?.[0] ?? 2;
  const f = unit === 3 ? 2.54 : unit === 2 ? 1 : 0;
  const x = (ifd.t282?.[0] ?? 0) * f;
  const y = (ifd.t283?.[0] ?? 0) * f;
  const ok = (v: number) => Number.isFinite(v) && v >= 1 && v <= 100000;
  const dx = ok(x) ? x : ok(y) ? y : 96;
  const dy = ok(y) ? y : dx;
  return [dx, dy];
}

/** Size and resolution, from the header alone. */
export function tiffInfo(bytes: Uint8Array): TiffInfo {
  const { ifd } = firstImage(bytes);
  const [dpiX, dpiY] = dpi(ifd);
  return { width: ifd.t256![0], height: ifd.t257![0], dpiX, dpiY };
}

/** The first image in the file, decoded. Throws with a short reason when it can't be. */
export function decodeTiff(bytes: Uint8Array): Raster {
  const { ifd, ifds, buf } = firstImage(bytes);
  const width = ifd.t256![0],
    height = ifd.t257![0];
  if (!width || !height || width * height > MAX_PIXELS) throw new Error("TIFF too large to draw");
  if ((ifd.t284?.[0] ?? 1) === 2) throw new Error("planar TIFF isn't supported");
  // Adobe's Deflate code is the same as the standard one.
  if (ifd.t259?.[0] === 32946) ifd.t259 = [8];
  const photometric = ifd.t262?.[0] ?? (ifd.t259?.[0] === 7 ? 6 : 1);
  if (!ifd.t262) ifd.t262 = [photometric];
  jpegTransform = photometric === 6 ? 1 : photometric === 2 || photometric === 5 ? 0 : -1;
  try {
    UTIF.decodeImage(buf, ifd, ifds);
  } catch (e) {
    throw new Error(`TIFF data couldn't be decoded (${(e as Error)?.message ?? "error"})`);
  }
  const data = ifd.data;
  if (!data || !data.length) throw new Error("TIFF compression isn't supported");
  const ph = ifd.t262![0];
  const bps = ifd.t258?.[0] ?? 1;
  const spp = ifd.t277?.[0] ?? ifd.t258?.length ?? 1;
  const extra = ifd.t338?.[0]; // 1 = premultiplied alpha, 2 = straight alpha
  const [dpiX, dpiY] = dpi(ifd);
  const n = width * height;
  const stride = Math.ceil((width * bps * spp) / 8);
  // Sample `s` of pixel (x, y) scaled to 0–255.
  const sample = (x: number, y: number, s: number): number => {
    const row = y * stride;
    if (bps === 8) return data[row + x * spp + s] ?? 0;
    if (bps === 16) return data[row + (x * spp + s) * 2 + 1] ?? 0; // UTIF stores 16-bit little-endian
    const bit = (x * spp + s) * bps;
    const v = ((data[row + (bit >> 3)] ?? 0) >> (8 - bps - (bit & 7))) & ((1 << bps) - 1);
    return Math.round((v * 255) / ((1 << bps) - 1));
  };

  if ((ph === 0 || ph === 1) && bps === 1 && spp === 1) {
    // Bilevel: keep 1 bit per pixel; Raster's convention is 1 = white.
    const rb = Math.ceil(width / 8);
    const out = new Uint8Array(rb * height);
    for (let y = 0; y < height; y++)
      for (let i = 0; i < rb; i++) {
        const v = data[y * stride + i] ?? 0;
        out[y * rb + i] = ph === 0 ? ~v & 0xff : v;
      }
    return { width, height, channels: 1, bits: 1, data: out, dpiX, dpiY };
  }
  if (ph === 0 || ph === 1) {
    const alpha = spp > 1 && extra !== undefined;
    const out = new Uint8Array(n * (alpha ? 2 : 1));
    for (let y = 0, o = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        let g = sample(x, y, 0);
        if (ph === 0) g = 255 - g;
        if (alpha) {
          const a = sample(x, y, 1);
          out[o++] = extra === 1 && a ? Math.min(255, Math.round((g * 255) / a)) : g;
          out[o++] = a;
        } else out[o++] = g;
      }
    return { width, height, channels: alpha ? 2 : 1, bits: 8, data: out, dpiX, dpiY };
  }
  if (ph === 2) {
    if (spp < 3) throw new Error("unusual RGB TIFF");
    const alpha = spp > 3;
    const premul = alpha && extra === 1;
    const out = new Uint8Array(n * (alpha ? 4 : 3));
    for (let y = 0, o = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const a = alpha ? sample(x, y, 3) : 255;
        for (let c = 0; c < 3; c++) {
          const v = sample(x, y, c);
          out[o++] = premul ? (a ? Math.min(255, Math.round((v * 255) / a)) : 0) : v;
        }
        if (alpha) out[o++] = a;
      }
    return { width, height, channels: alpha ? 4 : 3, bits: 8, data: out, dpiX, dpiY };
  }
  if (ph === 3) {
    const map = ifd.t320;
    if (!map) throw new Error("palette TIFF without a palette");
    const size = 1 << bps;
    const out = new Uint8Array(n * 3);
    for (let y = 0, o = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const bit = x * bps;
        const i = bps === 8 ? data[y * stride + x] : ((data[y * stride + (bit >> 3)] ?? 0) >> (8 - bps - (bit & 7))) & (size - 1);
        out[o++] = (map[i] ?? 0) >> 8;
        out[o++] = (map[size + i] ?? 0) >> 8;
        out[o++] = (map[2 * size + i] ?? 0) >> 8;
      }
    return { width, height, channels: 3, bits: 8, data: out, dpiX, dpiY };
  }
  if (ph === 5 && spp >= 4) {
    const out = new Uint8Array(n * 3);
    for (let y = 0, o = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const k = 1 - sample(x, y, 3) / 255;
        for (let c = 0; c < 3; c++) out[o++] = Math.round((255 - sample(x, y, c)) * k);
      }
    return { width, height, channels: 3, bits: 8, data: out, dpiX, dpiY };
  }
  throw new Error(`TIFF colour type ${ph} isn't supported`);
}
