// Pictures in an XPS package: what format each is, its pixel size and resolution (the
// ImageBrush Viewbox is in 1/96 inch of the picture, so both matter), and drawable bytes for
// the screen: PNG and JPEG as stored, TIFF and JPEG XR decoded and re-encoded as PNG.

import { decodeJxr, isJxr, jxrInfo } from "./jxr";
import { find, local, resolve, xmlOf, type XpsDoc } from "./package";
import { encodePng } from "./raster";
import { decodeTiff, tiffInfo } from "./tiff";

export type PicKind = "png" | "jpeg" | "tiff" | "jxr" | "other" | "missing";

export interface PicRef {
  /** The part's key in doc.files ("" when missing). */
  part: string;
  kind: PicKind;
  /** Pixels (0 when unknown) and dots per inch. */
  w: number;
  h: number;
  dpiX: number;
  dpiY: number;
}

export function picKind(part: string, b: Uint8Array): PicKind {
  if (b[0] === 0x89 && b[1] === 0x50) return "png";
  if (b[0] === 0xff && b[1] === 0xd8) return "jpeg";
  if (isJxr(b) || /\.(wdp|jxr|hdp)$/i.test(part)) return "jxr";
  if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 42) || (b[0] === 0x4d && b[1] === 0x4d && b[3] === 42) || /\.tiff?$/i.test(part)) return "tiff";
  return "other";
}

export const MIME: Record<PicKind, string> = { png: "image/png", jpeg: "image/jpeg", tiff: "image/tiff", jxr: "image/vnd.ms-photo", other: "application/octet-stream", missing: "" };

/** What the placeholder box says when a picture can't be shown. */
export function pictureLabel(kind: PicKind): string {
  return kind === "jxr"
    ? "JPEG XR image — not shown"
    : kind === "tiff"
      ? "TIFF image — couldn't be read"
      : kind === "missing"
        ? "Picture missing from the file"
        : "Picture format not supported — not shown";
}

/** The line under the toolbar when some pictures are shown as boxes. */
export function pictureWarning(kind: PicKind): string {
  return kind === "jxr"
    ? "A JPEG XR picture couldn't be decoded; a box marks where it goes."
    : kind === "tiff"
      ? "A TIFF picture couldn't be read; a box marks where it goes."
      : "A picture is in a format this viewer can't draw; a box marks where it goes.";
}

/** Pixel size and DPI from PNG (IHDR/pHYs) or JPEG (JFIF/SOF) headers. */
function pngJpegInfo(b: Uint8Array): { w: number; h: number; dx: number; dy: number } {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let w = 0,
    h = 0,
    dx = 96,
    dy = 96;
  try {
    if (b[0] === 0x89) {
      w = dv.getUint32(16);
      h = dv.getUint32(20);
      for (let p = 8; p + 12 <= b.length; ) {
        const len = dv.getUint32(p);
        const type = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]);
        if (type === "pHYs" && b[p + 16] === 1) {
          dx = dv.getUint32(p + 8) * 0.0254;
          dy = dv.getUint32(p + 12) * 0.0254;
        }
        if (type === "IDAT") break;
        p += 12 + len;
      }
    } else if (b[0] === 0xff) {
      for (let p = 2; p + 9 < b.length; ) {
        if (b[p] !== 0xff) break;
        const m = b[p + 1];
        const len = dv.getUint16(p + 2);
        if (m === 0xe0 && String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]) === "JFIF") {
          const unit = b[p + 11];
          const x = dv.getUint16(p + 12),
            y = dv.getUint16(p + 14);
          if (unit === 1 && x && y) [dx, dy] = [x, y];
          if (unit === 2 && x && y) [dx, dy] = [x * 2.54, y * 2.54];
        }
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
          h = dv.getUint16(p + 5);
          w = dv.getUint16(p + 7);
          break;
        }
        p += 2 + len;
      }
    }
  } catch {
    // Truncated header: size unknown, the brush's Viewbox is used instead.
  }
  return { w, h, dx: dx || 96, dy: dy || 96 };
}

const refs = new WeakMap<XpsDoc, Map<string, PicRef>>();

/** What we know about the picture at `part` (format, pixels, DPI), read from its header. */
export function picRef(doc: XpsDoc, part: string): PicRef {
  let m = refs.get(doc);
  if (!m) refs.set(doc, (m = new Map()));
  const hit = m.get(part);
  if (hit) return hit;
  const key = find(doc.files, part);
  let ref: PicRef;
  if (!key) ref = { part: "", kind: "missing", w: 0, h: 0, dpiX: 96, dpiY: 96 };
  else {
    const b = doc.files.get(key)!;
    const kind = picKind(key, b);
    ref = { part: key, kind, w: 0, h: 0, dpiX: 96, dpiY: 96 };
    try {
      if (kind === "png" || kind === "jpeg") {
        const i = pngJpegInfo(b);
        Object.assign(ref, { w: i.w, h: i.h, dpiX: i.dx, dpiY: i.dy });
      } else if (kind === "tiff") {
        const i = tiffInfo(b);
        Object.assign(ref, { w: i.width, h: i.height, dpiX: i.dpiX, dpiY: i.dpiY });
      } else if (kind === "jxr") {
        const i = jxrInfo(b);
        if (i) Object.assign(ref, { w: i.width, h: i.height, dpiX: i.dpiX, dpiY: i.dpiY });
      }
    } catch {
      // Unreadable header: drawn as a placeholder later.
    }
  }
  m.set(part, ref);
  return ref;
}

// ---------------------------------------------------------------- drawable bytes

type Converted = { png: Uint8Array } | { error: string };
const converted = new WeakMap<XpsDoc, Map<string, Converted>>();
/** Decoded pictures kept per document (PNG bytes, small for scans); oldest dropped first. */
const KEEP = 48;

function cacheOf(doc: XpsDoc) {
  let m = converted.get(doc);
  if (!m) converted.set(doc, (m = new Map()));
  return m;
}

function remember(doc: XpsDoc, part: string, v: Converted) {
  const m = cacheOf(doc);
  m.delete(part);
  m.set(part, v);
  while (m.size > KEEP) m.delete(m.keys().next().value!);
}

/** Bytes a browser can draw for this picture, or null (the caller draws a placeholder).
 *  TIFF is decoded here; JPEG XR only if preparePictures has already decoded it. */
export function drawable(doc: XpsDoc, pic: PicRef): { mime: string; bytes: Uint8Array } | null {
  if (pic.kind === "png" || pic.kind === "jpeg") return { mime: MIME[pic.kind], bytes: doc.files.get(pic.part)! };
  if (pic.kind !== "tiff" && pic.kind !== "jxr") return null;
  let c = cacheOf(doc).get(pic.part);
  if (!c && pic.kind === "tiff") {
    try {
      c = { png: encodePng(decodeTiff(doc.files.get(pic.part)!)) };
    } catch (e) {
      c = { error: (e as Error).message };
    }
    remember(doc, pic.part, c);
  }
  if (!c || "error" in c) return null;
  return { mime: "image/png", bytes: c.png };
}

/** Image parts a page refers to (in the page and in the resource files it loads). */
export function pagePictures(doc: XpsDoc, index: number): string[] {
  const out = new Set<string>();
  const seen = new Set<string>();
  const scan = (part: string) => {
    if (seen.has(part)) return;
    seen.add(part);
    let x: Document;
    try {
      x = xmlOf(doc, part);
    } catch {
      return;
    }
    for (const e of [...x.getElementsByTagName("*")]) {
      const src = e.getAttribute("ImageSource");
      if (src) out.add(resolve(part, src.replace(/^\{ColorConvertedBitmap\s+(\S+).*\}$/, "$1")));
      if (local(e) === "ResourceDictionary" && e.getAttribute("Source")) scan(resolve(part, e.getAttribute("Source")!));
    }
  };
  scan(doc.pages[index].part);
  return [...out];
}

/** Decode the JPEG XR pictures of a page (asynchronous WebAssembly), so `drawable` has them. */
export async function preparePictures(doc: XpsDoc, index: number): Promise<void> {
  for (const part of pagePictures(doc, index)) {
    const pic = picRef(doc, part);
    if (pic.kind !== "jxr" || cacheOf(doc).has(pic.part)) continue;
    let c: Converted;
    try {
      c = { png: encodePng(await decodeJxr(doc.files.get(pic.part)!)) };
    } catch (e) {
      c = { error: (e as Error).message };
    }
    remember(doc, pic.part, c);
  }
}
