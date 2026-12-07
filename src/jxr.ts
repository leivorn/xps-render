// JPEG XR (HD Photo, .wdp/.jxr) pictures, which WPF programs put in XPS files and no
// browser draws. The header (size, resolution) is read here; pixels come from Microsoft's
// reference decoder, jxrlib (BSD), compiled to WebAssembly (@discourse/jxr, Apache-2.0),
// loaded only when a document actually contains such a picture.

import { fromRgba, type Raster } from "./raster";

export interface JxrInfo {
  width: number;
  height: number;
  dpiX: number;
  dpiY: number;
}

/** "II" 0xBC 0x01: the JPEG XR container (a TIFF-like directory). */
export const isJxr = (b: Uint8Array) => b[0] === 0x49 && b[1] === 0x49 && b[2] === 0xbc && (b[3] === 0x01 || b[3] === 0x00);

export function jxrInfo(b: Uint8Array): JxrInfo | null {
  if (!isJxr(b) || b.length < 8) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const ifd = dv.getUint32(4, true);
  if (ifd + 2 > b.length) return null;
  const count = dv.getUint16(ifd, true);
  let width = 0,
    height = 0,
    dpiX = 0,
    dpiY = 0;
  for (let i = 0; i < count; i++) {
    const p = ifd + 2 + i * 12;
    if (p + 12 > b.length) break;
    const tag = dv.getUint16(p, true);
    const type = dv.getUint16(p + 2, true);
    const int = () => (type === 3 ? dv.getUint16(p + 8, true) : dv.getUint32(p + 8, true));
    if (tag === 0xbc80) width = int();
    else if (tag === 0xbc81) height = int();
    else if (tag === 0xbc82 && type === 11) dpiX = dv.getFloat32(p + 8, true);
    else if (tag === 0xbc83 && type === 11) dpiY = dv.getFloat32(p + 8, true);
  }
  if (!width || !height) return null;
  const ok = (v: number) => Number.isFinite(v) && v >= 1 && v <= 100000;
  return { width, height, dpiX: ok(dpiX) ? dpiX : 96, dpiY: ok(dpiY) ? dpiY : ok(dpiX) ? dpiX : 96 };
}

type Decode = (buf: ArrayBuffer) => Promise<{ width: number; height: number; data: Uint8ClampedArray }>;
let decoder: Promise<Decode> | null = null;

/** Tests (Node) hand in their own initialised decoder; the browser loads the WebAssembly one. */
export function setJxrDecoder(d: Decode | null) {
  decoder = d ? Promise.resolve(d) : null;
}

/** Directory entries as tag → value (offset for arrays). */
function tags(b: Uint8Array): Map<number, number> {
  const out = new Map<number, number>();
  if (!isJxr(b) || b.length < 8) return out;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const ifd = dv.getUint32(4, true);
  if (ifd + 2 > b.length) return out;
  const count = dv.getUint16(ifd, true);
  for (let i = 0; i < count; i++) {
    const p = ifd + 2 + i * 12;
    if (p + 12 > b.length) break;
    const type = dv.getUint16(p + 2, true);
    out.set(dv.getUint16(p, true), type === 3 ? dv.getUint16(p + 8, true) : dv.getUint32(p + 8, true));
  }
  return out;
}

// 8bppGray pixel format GUID {6FDDC324-4E03-4BFE-B185-3D77768DC908}, as stored.
const GRAY8 = [0x24, 0xc3, 0xdd, 0x6f, 0x03, 0x4e, 0xfe, 0x4b, 0xb1, 0x85, 0x3d, 0x77, 0x76, 0x8d, 0xc9, 0x08];

/** A file with transparency may keep it as a separate "alpha plane" (WPF does by default).
 *  The WebAssembly decoder doesn't read that plane, so it is wrapped as a grayscale image of
 *  its own and decoded separately. */
export function alphaPlane(b: Uint8Array): Uint8Array | null {
  const t = tags(b);
  const off = t.get(0xbcc2),
    w = t.get(0xbc80),
    h = t.get(0xbc81);
  // Some writers put the file's length in the byte count; the plane runs to the end at most.
  const len = Math.min(t.get(0xbcc3) ?? 0, b.length - (off ?? 0));
  if (!off || len <= 0 || !w || !h) return null;
  const entries: [number, number, number, number][] = [
    [0xbc01, 1, 16, 0], // pixel format → filled below
    [0xbc80, 4, 1, w],
    [0xbc81, 4, 1, h],
    [0xbcc0, 4, 1, 0], // image offset → filled below
    [0xbcc1, 4, 1, len],
  ];
  const ifdAt = 8,
    ifdSize = 2 + entries.length * 12 + 4,
    guidAt = ifdAt + ifdSize,
    dataAt = guidAt + 16;
  entries[0][3] = guidAt;
  entries[3][3] = dataAt;
  const out = new Uint8Array(dataAt + len);
  const dv = new DataView(out.buffer);
  out.set([0x49, 0x49, 0xbc, 0x01]);
  dv.setUint32(4, ifdAt, true);
  dv.setUint16(ifdAt, entries.length, true);
  entries.forEach(([tag, type, count, value], i) => {
    const p = ifdAt + 2 + i * 12;
    dv.setUint16(p, tag, true);
    dv.setUint16(p + 2, type, true);
    dv.setUint32(p + 4, count, true);
    dv.setUint32(p + 8, value, true);
  });
  out.set(GRAY8, guidAt);
  out.set(b.subarray(off, off + len), dataAt);
  return out;
}

/** The picture's pixels. Throws when the decoder can't load or the data is damaged. */
export async function decodeJxr(bytes: Uint8Array): Promise<Raster> {
  decoder ??= import("@discourse/jxr").then((m) => m.decode as unknown as Decode);
  const decode = await decoder.catch((e) => {
    decoder = null;
    throw new Error(`the JPEG XR decoder couldn't load (${(e as Error)?.message ?? e})`);
  });
  const img = await decode(bytes.slice().buffer);
  if (!img?.width) throw new Error("damaged JPEG XR picture");
  const rgba = img.data;
  const plane = alphaPlane(bytes);
  let alphaKnown = false;
  if (plane) {
    try {
      const a = await decode(plane.slice().buffer);
      if (a?.width === img.width && a.height === img.height) {
        for (let i = 0; i < img.width * img.height; i++) rgba[i * 4 + 3] = a.data[i * 4];
        alphaKnown = true;
      }
    } catch {
      // fall through: drawn opaque rather than not at all
    }
  }
  if (!alphaKnown) {
    // An alpha channel the decoder couldn't read comes back as all zeros: an invisible
    // picture. Show it opaque instead.
    let any = false;
    for (let i = 3; i < rgba.length && !any; i += 4) any = rgba[i] !== 0;
    if (!any) for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
  }
  const info = jxrInfo(bytes);
  return fromRgba(rgba, img.width, img.height, info?.dpiX ?? 96, info?.dpiY ?? 96);
}
