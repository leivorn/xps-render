// XPS / OpenXPS (ECMA-388): a ZIP of XAML "fixed pages". This opens the package, finds
// the pages through the fixed-document sequence, and renders each page to SVG:
// Canvas/Path/Glyphs, solid/image/gradient brushes, transforms, clips, opacity and
// resources. Text is drawn from the embedded fonts' own glyph outlines (opentype.js), so
// it looks exactly as printed, with an invisible text layer on top for selection and
// search. Embedded fonts are usually obfuscated (.odttf): the first 32 bytes are XORed
// with the GUID in the font's file name.

import { unzipSync } from "fflate";
import opentype, { type Font } from "opentype.js";

export class XpsError extends Error {}

export type ParseXml = (text: string) => Document;

export interface XpsPage {
  width: number;
  height: number;
  part: string;
}

export interface XpsDoc {
  pages: XpsPage[];
  title: string;
  author: string;
  /** Kind of package: Microsoft XPS or OpenXPS (ECMA-388). */
  flavor: "XPS" | "OpenXPS";
  files: Map<string, Uint8Array>;
  parseXml: ParseXml;
  fonts: Map<string, Font | null>;
  xml: Map<string, Document>;
  warnings: Set<string>;
}

// ---------------------------------------------------------------- package

const norm = (p: string) => {
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return out.join("/");
};

/** Resolve a part reference against the part it appears in. */
export function resolve(from: string, ref: string) {
  const clean = decodeURIComponentSafe(ref.split("#")[0]);
  if (clean.startsWith("/")) return norm(clean);
  const dir = from.includes("/") ? from.slice(0, from.lastIndexOf("/")) : "";
  return norm(`${dir}/${clean}`);
}

function decodeURIComponentSafe(s: string) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function elements(n: Node): Element[] {
  const out: Element[] = [];
  for (let c = n.firstChild; c; c = c.nextSibling) if (c.nodeType === 1) out.push(c as Element);
  return out;
}

const local = (e: Element) => e.localName || e.nodeName.replace(/^.*:/, "");

function find(files: Map<string, Uint8Array>, part: string) {
  if (files.has(part)) return part;
  const lower = part.toLowerCase();
  for (const k of files.keys()) if (k.toLowerCase() === lower) return k;
  return null;
}

function xmlOf(doc: XpsDoc, part: string): Document {
  const cached = doc.xml.get(part);
  if (cached) return cached;
  const key = find(doc.files, part);
  if (!key) throw new XpsError(`The package is missing ${part}.`);
  let text = new TextDecoder().decode(doc.files.get(key)!);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  // UTF-16 parts (some printers write them).
  const raw = doc.files.get(key)!;
  if ((raw[0] === 0xff && raw[1] === 0xfe) || (raw[0] === 0xfe && raw[1] === 0xff)) text = new TextDecoder(raw[0] === 0xff ? "utf-16le" : "utf-16be").decode(raw).replace(/^﻿/, "");
  const x = doc.parseXml(text);
  doc.xml.set(part, x);
  return x;
}

export { isXps } from "./detect";

export function openXps(bytes: Uint8Array, parseXml: ParseXml): XpsDoc {
  let files: Map<string, Uint8Array>;
  try {
    const z = unzipSync(bytes);
    files = new Map(Object.entries(z).map(([k, v]) => [norm(k), v]));
  } catch {
    throw new XpsError("This file isn't a readable XPS package (the ZIP container is damaged).");
  }
  const doc: XpsDoc = { pages: [], title: "", author: "", flavor: "XPS", files, parseXml, fonts: new Map(), xml: new Map(), warnings: new Set() };

  // Root: _rels/.rels → fixed representation (the .fdseq).
  let seq = "";
  if (find(files, "_rels/.rels")) {
    for (const r of [...xmlOf(doc, "_rels/.rels").getElementsByTagName("*")].filter((e) => local(e) === "Relationship")) {
      const type = r.getAttribute("Type") ?? "";
      const target = r.getAttribute("Target") ?? "";
      if (/fixedrepresentation$/i.test(type)) seq = resolve("", target);
      if (/openxps/i.test(type)) doc.flavor = "OpenXPS";
      if (/core-properties$/i.test(type)) {
        try {
          const core = xmlOf(doc, resolve("", target));
          const pick = (n: string) => [...core.getElementsByTagName("*")].find((e) => local(e) === n)?.textContent?.trim() ?? "";
          doc.title = pick("title");
          doc.author = pick("creator");
        } catch {
          // properties are optional
        }
      }
    }
  }
  if (!seq) seq = [...files.keys()].find((k) => /\.fdseq$/i.test(k)) ?? "";
  if (!seq) throw new XpsError("No document was found inside this XPS package.");
  if ([...files.keys()].some((k) => /openxps|\.oxps/i.test(k))) doc.flavor = "OpenXPS";

  const seqXml = xmlOf(doc, seq);
  if (seqXml.documentElement.namespaceURI?.includes("openxps")) doc.flavor = "OpenXPS";
  for (const ref of [...seqXml.getElementsByTagName("*")].filter((e) => local(e) === "DocumentReference")) {
    const fdoc = resolve(seq, ref.getAttribute("Source") ?? "");
    let fx: Document;
    try {
      fx = xmlOf(doc, fdoc);
    } catch {
      doc.warnings.add("A document listed in the package is missing.");
      continue;
    }
    for (const pc of [...fx.getElementsByTagName("*")].filter((e) => local(e) === "PageContent")) {
      const part = resolve(fdoc, pc.getAttribute("Source") ?? "");
      doc.pages.push({ part, width: Number(pc.getAttribute("Width")) || 0, height: Number(pc.getAttribute("Height")) || 0 });
    }
  }
  if (!doc.pages.length) throw new XpsError("This XPS package has no pages.");
  return doc;
}

// ---------------------------------------------------------------- fonts

const validFont = (b: Uint8Array) => {
  const tag = String.fromCharCode(b[0], b[1], b[2], b[3]);
  return (b[0] === 0 && b[1] === 1 && b[2] === 0 && b[3] === 0) || tag === "OTTO" || tag === "true" || tag === "ttcf";
};

/** Undo ECMA-388 font obfuscation: XOR the first 32 bytes with the file-name GUID, its
 *  16 hex pairs taken in reverse order. */
export function deobfuscate(bytes: Uint8Array, name: string): Uint8Array {
  const hexs = name.replace(/\.[^.]*$/, "").replace(/[^0-9a-f]/gi, "");
  if (hexs.length !== 32) return bytes;
  const pairs = Array.from({ length: 16 }, (_, i) => parseInt(hexs.slice(i * 2, i * 2 + 2), 16));
  const out = bytes.slice();
  for (let i = 0; i < 32 && i < out.length; i++) out[i] ^= pairs[15 - (i % 16)];
  return out;
}

function fontFor(doc: XpsDoc, part: string): Font | null {
  if (doc.fonts.has(part)) return doc.fonts.get(part)!;
  let font: Font | null = null;
  const key = find(doc.files, part);
  if (key) {
    let b = doc.files.get(key)!;
    if (!validFont(b)) b = deobfuscate(b, key.split("/").pop() ?? "");
    try {
      font = opentype.parse(b.slice().buffer);
    } catch {
      doc.warnings.add("A font in this document couldn't be read; its text is drawn in a fallback font.");
    }
  } else doc.warnings.add("A font this document uses isn't inside the file; its text is drawn in a fallback font.");
  doc.fonts.set(part, font);
  return font;
}

// ---------------------------------------------------------------- values

const num = (s: string | null | undefined, d = 0) => {
  const n = Number(s);
  return s != null && s !== "" && Number.isFinite(n) ? n : d;
};
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function toSrgb(v: number) {
  const c = Math.max(0, Math.min(1, v));
  return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

/** XPS color → [css rgb, alpha]. "#RRGGBB", "#AARRGGBB", "sc#A,R,G,B", "ContextColor …". */
export function color(s: string | null): [string, number] | null {
  if (!s) return null;
  s = s.trim();
  if (s.startsWith("#")) {
    const h = s.slice(1);
    if (h.length === 8) return [`#${h.slice(2)}`, parseInt(h.slice(0, 2), 16) / 255];
    if (h.length === 6) return [`#${h}`, 1];
    if (h.length === 4) return [`#${h[1]}${h[1]}${h[2]}${h[2]}${h[3]}${h[3]}`, parseInt(h[0] + h[0], 16) / 255];
    if (h.length === 3) return [`#${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}`, 1];
  }
  if (/^sc#/i.test(s)) {
    const v = s.slice(3).split(/[\s,]+/).map(Number);
    const [a, r, g, b] = v.length === 4 ? v : [1, ...v];
    const to = (x: number) => Math.round(toSrgb(x) * 255);
    return [`rgb(${to(r)},${to(g)},${to(b)})`, Math.max(0, Math.min(1, a))];
  }
  if (/^ContextColor/i.test(s)) {
    const v = s.replace(/^ContextColor\s+\S+\s*/i, "").split(/[\s,]+/).map(Number);
    const a = v[0];
    const ch = v.slice(1);
    if (ch.length >= 4) {
      const [c, m, y, k] = ch;
      const to = (x: number) => Math.round(255 * (1 - Math.min(1, x + k)));
      return [`rgb(${to(c)},${to(m)},${to(y)})`, a];
    }
    if (ch.length === 3) return [`rgb(${Math.round(ch[0] * 255)},${Math.round(ch[1] * 255)},${Math.round(ch[2] * 255)})`, a];
  }
  return null;
}

function matrix(s: string | null | undefined): string {
  if (!s) return "";
  const v = s.split(/[\s,]+/).filter(Boolean).map(Number);
  if (v.length !== 6 || v.some((x) => !Number.isFinite(x))) return "";
  if (v[0] === 1 && v[1] === 0 && v[2] === 0 && v[3] === 1 && v[4] === 0 && v[5] === 0) return "";
  return `matrix(${v.map(r3).join(" ")})`;
}

const pt = (s: string | null) => (s ?? "0,0").split(/[\s,]+/).map(Number) as [number, number];

/** Abbreviated geometry ("F1 M 0,0 L 10,10 Z") → SVG path data and fill rule. */
function miniGeometry(s: string): { d: string; rule: "evenodd" | "nonzero" } {
  let rule: "evenodd" | "nonzero" = "evenodd";
  const d = s.replace(/^\s*F\s*([01])/i, (_m, f) => {
    rule = f === "1" ? "nonzero" : "evenodd";
    return "";
  });
  return { d: d.trim(), rule };
}

// ---------------------------------------------------------------- rendering

interface Ctx {
  doc: XpsDoc;
  part: string;
  defs: string[];
  ids: number;
  /** Resource dictionaries, innermost first. */
  scopes: Map<string, Element>[];
  image: (part: string, mime: string) => string | null;
  /** Text runs with their baselines, for copy-out. */
  text: { s: string; y: number }[];
  /** Glyph outlines already defined on this page. */
  glyphs: Map<string, string>;
  /** Page-unique prefix for ids: several pages' SVGs share one HTML document. */
  prefix: string;
}

const id = (c: Ctx, p: string) => `${c.prefix}${p}${++c.ids}`;

function resources(c: Ctx, holder: Element): Map<string, Element> {
  const m = new Map<string, Element>();
  const prop = elements(holder).find((e) => /\.Resources$/.test(local(e)));
  if (!prop) return m;
  for (const dict of elements(prop).filter((e) => local(e) === "ResourceDictionary")) {
    const src = dict.getAttribute("Source");
    if (src) {
      try {
        const remote = xmlOf(c.doc, resolve(c.part, src)).documentElement;
        for (const r of elements(remote)) {
          const k = keyOf(r);
          if (k) m.set(k, r);
        }
      } catch {
        c.doc.warnings.add("A shared resource file is missing; some shapes may not appear.");
      }
    }
    for (const r of elements(dict)) {
      const k = keyOf(r);
      if (k) m.set(k, r);
    }
  }
  return m;
}

function brushTransform(b: Element): string {
  const attr = b.getAttribute("Transform");
  if (attr) return matrix(attr);
  const p = elements(b).find((x) => /\.Transform$/.test(local(x)));
  return matrix(p ? elements(p)[0]?.getAttribute("Matrix") : null);
}

function keyOf(e: Element) {
  for (const a of Array.from(e.attributes)) if (a.localName === "Key" || a.name.endsWith(":Key")) return a.value;
  return null;
}

function lookup(c: Ctx, ref: string): Element | null {
  const k = ref.match(/^\{\s*StaticResource\s+([^}\s]+)\s*\}$/)?.[1];
  if (!k) return null;
  for (const s of c.scopes) if (s.has(k)) return s.get(k)!;
  return null;
}

/** A property given as an attribute or as a property element (Path.Fill, Canvas.Clip…). */
function prop(e: Element, name: string): { attr: string | null; el: Element | null } {
  const attr = e.getAttribute(name);
  const pe = elements(e).find((x) => local(x) === `${local(e)}.${name}`);
  return { attr, el: pe ? (elements(pe)[0] ?? null) : null };
}

function geometry(c: Ctx, e: Element, name: string): { d: string; rule: "evenodd" | "nonzero"; transform: string } | null {
  const p = prop(e, name);
  if (p.attr) {
    const res = lookup(c, p.attr);
    if (res) return geometryElement(res);
    return { ...miniGeometry(p.attr), transform: "" };
  }
  if (p.el) return geometryElement(p.el);
  return null;
}

function geometryElement(g: Element): { d: string; rule: "evenodd" | "nonzero"; transform: string } | null {
  if (local(g) !== "PathGeometry") return null;
  const rule = g.getAttribute("FillRule") === "NonZero" ? "nonzero" : "evenodd";
  const transform = matrix(g.getAttribute("Transform"));
  const figs = g.getAttribute("Figures");
  if (figs) return { d: miniGeometry(figs).d, rule, transform };
  const parts: string[] = [];
  for (const f of elements(g).filter((x) => local(x) === "PathFigure")) {
    parts.push(`M${pt(f.getAttribute("StartPoint")).join(",")}`);
    for (const s of elements(f)) {
      const pts = (s.getAttribute("Points") ?? "").trim();
      switch (local(s)) {
        case "PolyLineSegment":
          parts.push(`L${pts}`);
          break;
        case "PolyBezierSegment":
          parts.push(`C${pts}`);
          break;
        case "PolyQuadraticBezierSegment":
          parts.push(`Q${pts}`);
          break;
        case "ArcSegment": {
          const [rx, ry] = pt(s.getAttribute("Size"));
          parts.push(`A${rx},${ry} ${num(s.getAttribute("RotationAngle"))} ${s.getAttribute("IsLargeArc") === "true" ? 1 : 0} ${s.getAttribute("SweepDirection") === "Clockwise" ? 1 : 0} ${pt(s.getAttribute("Point")).join(",")}`);
          break;
        }
      }
    }
    if (f.getAttribute("IsClosed") === "true") parts.push("Z");
  }
  return { d: parts.join(" "), rule, transform };
}

const IMG_MIME = (part: string, b: Uint8Array) =>
  b[0] === 0x89 && b[1] === 0x50 ? "image/png" : b[0] === 0xff && b[1] === 0xd8 ? "image/jpeg" : /\.tiff?$/i.test(part) || (b[0] === 0x49 && b[1] === 0x49) || (b[0] === 0x4d && b[1] === 0x4d) ? "image/tiff" : /\.(wdp|jxr)$/i.test(part) ? "image/vnd.ms-photo" : "application/octet-stream";

/** Pixel size and DPI from PNG (IHDR/pHYs) or JPEG (JFIF/SOF) headers. */
function imageInfo(b: Uint8Array): { w: number; h: number; dx: number; dy: number } {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let w = 0,
    h = 0,
    dx = 96,
    dy = 96;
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
  return { w, h, dx: dx || 96, dy: dy || 96 };
}

/** A brush → an SVG paint ("#hex" or "url(#id)") and its opacity. */
type Paint = { paint: string; opacity: number; image?: string };

function brush(c: Ctx, e: Element, name: string): Paint | null {
  const p = prop(e, name);
  let b: Element | null = p.el;
  if (p.attr) {
    const res = lookup(c, p.attr);
    if (res) b = res;
    else {
      const col = color(p.attr);
      return col ? { paint: col[0], opacity: col[1] } : null;
    }
  }
  if (!b) return null;
  const op = num(b.getAttribute("Opacity"), 1);
  switch (local(b)) {
    case "SolidColorBrush": {
      const col = color(b.getAttribute("Color"));
      return col ? { paint: col[0], opacity: col[1] * op } : null;
    }
    case "LinearGradientBrush":
    case "RadialGradientBrush": {
      const stops = elements(elements(b).find((x) => /GradientStops$/.test(local(x))) ?? b)
        .filter((x) => local(x) === "GradientStop")
        .map((s) => {
          const col = color(s.getAttribute("Color")) ?? ["#000", 1];
          return `<stop offset="${r3(num(s.getAttribute("Offset")))}" stop-color="${col[0]}" stop-opacity="${r3(col[1])}"/>`;
        })
        .join("");
      const gid = id(c, "g");
      const spread = { Reflect: "reflect", Repeat: "repeat" }[b.getAttribute("SpreadMethod") ?? ""] ?? "pad";
      const tf = brushTransform(b);
      const head = `id="${gid}" gradientUnits="userSpaceOnUse" spreadMethod="${spread}"`;
      if (local(b) === "LinearGradientBrush") {
        const [x1, y1] = pt(b.getAttribute("StartPoint"));
        const [x2, y2] = pt(b.getAttribute("EndPoint"));
        c.defs.push(`<linearGradient ${head}${tf ? ` gradientTransform="${tf}"` : ""} x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}">${stops}</linearGradient>`);
      } else {
        const [cx, cy] = pt(b.getAttribute("Center"));
        const [fx, fy] = pt(b.getAttribute("GradientOrigin"));
        const rx = num(b.getAttribute("RadiusX")),
          ry = num(b.getAttribute("RadiusY"));
        // An ellipse: a circle of radius rx, squashed vertically about the centre.
        const squash = rx && ry && rx !== ry ? `translate(${cx} ${cy}) scale(1 ${r3(ry / rx)}) translate(${-cx} ${-cy})` : "";
        const gt = [tf, squash].filter(Boolean).join(" ");
        c.defs.push(`<radialGradient ${head}${gt ? ` gradientTransform="${gt}"` : ""} cx="${cx}" cy="${cy}" fx="${fx}" fy="${fy}" r="${rx}">${stops}</radialGradient>`);
      }
      return { paint: `url(#${gid})`, opacity: op };
    }
    case "ImageBrush": {
      const src = resolve(c.part, (b.getAttribute("ImageSource") ?? "").replace(/^\{ColorConvertedBitmap\s+(\S+).*\}$/, "$1"));
      const key = find(c.doc.files, src);
      if (!key) {
        c.doc.warnings.add("A picture this document uses isn't inside the file.");
        return null;
      }
      const bytes = c.doc.files.get(key)!;
      const mime = IMG_MIME(key, bytes);
      const href = c.image(key, mime);
      if (!href) {
        c.doc.warnings.add(mime === "image/tiff" ? "Some pictures are TIFF images, which browsers can't draw; they're left blank." : "Some pictures use a format browsers can't draw; they're left blank.");
        return null;
      }
      const info = imageInfo(bytes);
      const [vbx, vby, vbw, vbh] = (b.getAttribute("Viewbox") ?? "0,0,1,1").split(/[\s,]+/).map(Number);
      const [vpx, vpy, vpw, vph] = (b.getAttribute("Viewport") ?? "0,0,1,1").split(/[\s,]+/).map(Number);
      // Viewbox is in the image's own units: 1/96 inch, from its pixel size and DPI.
      const iw = info.w ? (info.w * 96) / info.dx : vbw;
      const ih = info.h ? (info.h * 96) / info.dy : vbh;
      const sx = vbw ? vpw / vbw : 1,
        sy = vbh ? vph / vbh : 1;
      const tile = b.getAttribute("TileMode") ?? "None";
      const tf = brushTransform(b);
      const img = `<image href="${esc(href)}" x="${r3(vpx - vbx * sx)}" y="${r3(vpy - vby * sy)}" width="${r3(iw * sx)}" height="${r3(ih * sy)}" preserveAspectRatio="none"/>`;
      // Not tiled: the caller clips the picture to the shape (no pattern needed).
      if (tile === "None") return { paint: "none", opacity: op, image: tf ? `<g transform="${tf}">${img}</g>` : img };
      const pid = id(c, "p");
      c.defs.push(
        `<pattern id="${pid}" patternUnits="userSpaceOnUse" x="${vpx}" y="${vpy}" width="${vpw}" height="${vph}"${tf ? ` patternTransform="${tf}"` : ""}><image href="${esc(href)}" x="${r3(-vbx * sx)}" y="${r3(-vby * sy)}" width="${r3(iw * sx)}" height="${r3(ih * sy)}" preserveAspectRatio="none"/></pattern>`,
      );
      return { paint: `url(#${pid})`, opacity: op };
    }
    default:
      c.doc.warnings.add("Some fills use features this viewer doesn't draw yet (visual brushes).");
      return null;
  }
}

/** Transform, clip, opacity and link wrapping shared by every element. */
function wrap(c: Ctx, e: Element, inner: string): string {
  if (!inner) return "";
  const tfAttr = e.getAttribute("RenderTransform");
  let tf = "";
  if (tfAttr) tf = lookup(c, tfAttr)?.getAttribute("Matrix") ? matrix(lookup(c, tfAttr)!.getAttribute("Matrix")) : matrix(tfAttr);
  else {
    const p = elements(e).find((x) => local(x) === `${local(e)}.RenderTransform`);
    const m = p && elements(p)[0];
    if (m) tf = matrix(m.getAttribute("Matrix"));
  }
  const clip = geometry(c, e, "Clip");
  let clipAttr = "";
  if (clip?.d) {
    const cid = id(c, "c");
    c.defs.push(`<clipPath id="${cid}"><path d="${esc(clip.d)}" clip-rule="${clip.rule}"${clip.transform ? ` transform="${clip.transform}"` : ""}/></clipPath>`);
    clipAttr = ` clip-path="url(#${cid})"`;
  }
  const op = num(e.getAttribute("Opacity"), 1);
  const attrs = `${tf ? ` transform="${tf}"` : ""}${clipAttr}${op < 1 ? ` opacity="${r3(op)}"` : ""}`;
  let out = attrs ? `<g${attrs}>${inner}</g>` : inner;
  const link = e.getAttribute("FixedPage.NavigateUri");
  if (link && /^(https?:|mailto:)/i.test(link)) out = `<a href="${esc(link)}" target="_blank" rel="noopener noreferrer">${out}</a>`;
  return out;
}

function renderPath(c: Ctx, e: Element): string {
  const g = geometry(c, e, "Data");
  if (!g?.d) return "";
  let fill = brush(c, e, "Fill");
  const stroke = brush(c, e, "Stroke");
  if (!fill && !stroke) return "";
  let picture = "";
  if (fill?.image) {
    // A picture fill: the image, clipped to the shape.
    const cid = id(c, "c");
    c.defs.push(`<clipPath id="${cid}"><path d="${esc(g.d)}" clip-rule="${g.rule}"${g.transform ? ` transform="${g.transform}"` : ""}/></clipPath>`);
    picture = `<g clip-path="url(#${cid})"${fill.opacity < 1 ? ` opacity="${r3(fill.opacity)}"` : ""}>${fill.image}</g>`;
    fill = null;
    if (!stroke) return wrap(c, e, picture);
  }
  const a: string[] = [`d="${esc(g.d)}"`, `fill-rule="${g.rule}"`];
  a.push(fill ? `fill="${fill.paint}"` : `fill="none"`);
  if (fill && fill.opacity < 1) a.push(`fill-opacity="${r3(fill.opacity)}"`);
  if (stroke) {
    const w = num(e.getAttribute("StrokeThickness"), 1);
    a.push(`stroke="${stroke.paint}"`, `stroke-width="${r3(w)}"`);
    if (stroke.opacity < 1) a.push(`stroke-opacity="${r3(stroke.opacity)}"`);
    const join = { Round: "round", Bevel: "bevel" }[e.getAttribute("StrokeLineJoin") ?? ""] ?? "miter";
    a.push(`stroke-linejoin="${join}"`, `stroke-miterlimit="${num(e.getAttribute("StrokeMiterLimit"), 10)}"`);
    const cap = { Round: "round", Square: "square", Triangle: "round" }[e.getAttribute("StrokeStartLineCap") ?? e.getAttribute("StrokeEndLineCap") ?? ""] ?? "butt";
    a.push(`stroke-linecap="${cap}"`);
    const dash = e.getAttribute("StrokeDashArray");
    if (dash) {
      const v = dash.split(/[\s,]+/).filter(Boolean).map((x) => r3(Number(x) * w));
      if (v.length && v.some((x) => x > 0)) a.push(`stroke-dasharray="${v.join(" ")}"`, `stroke-dashoffset="${r3(num(e.getAttribute("StrokeDashOffset")) * w)}"`);
    }
  }
  const body = `${picture}<path ${a.join(" ")}${g.transform ? ` transform="${g.transform}"` : ""}/>`;
  return wrap(c, e, body);
}

interface GlyphEntry {
  index: number | null;
  advance: number | null;
  u: number;
  v: number;
  chars: number;
}

/** The Indices attribute: "(chars:glyphs)index,advance,uOffset,vOffset;…" */
function indices(s: string | null): GlyphEntry[] {
  if (!s) return [];
  return s.split(";").map((part) => {
    let chars = 1;
    const m = part.match(/^\s*\((\d+)(?::(\d+))?\)/);
    if (m) {
      chars = Number(m[1]);
      part = part.slice(m[0].length);
    }
    const [i, adv, u, v] = part.split(",");
    return {
      index: i !== undefined && i.trim() !== "" ? Number(i) : null,
      advance: adv !== undefined && adv.trim() !== "" ? Number(adv) : null,
      u: num(u),
      v: num(v),
      chars,
    };
  });
}

function renderGlyphs(c: Ctx, e: Element): string {
  const fontRef = e.getAttribute("FontUri");
  const size = num(e.getAttribute("FontRenderingEmSize"));
  if (!fontRef || !size) return "";
  const font = fontFor(c.doc, resolve(c.part, fontRef));
  let text = e.getAttribute("UnicodeString") ?? "";
  if (text.startsWith("{}")) text = text.slice(2);
  const entries = indices(e.getAttribute("Indices"));
  const ox = num(e.getAttribute("OriginX")),
    oy = num(e.getAttribute("OriginY"));
  const rtl = num(e.getAttribute("BidiLevel")) % 2 === 1;
  const fill = brush(c, e, "Fill");
  const sims = e.getAttribute("StyleSimulations") ?? "";
  const chars = [...text];

  // Walk glyphs: explicit entries first, then one glyph per remaining character. Each
  // glyph's outline is defined once per page (in font units) and placed with <use>.
  let x = ox;
  let ci = 0;
  const uses: string[] = [];
  const scale = font ? size / font.unitsPerEm : 1;
  const fontKey = font ? resolve(c.part, fontRef) : "";
  const emit = (gIndex: number | null, ch: string | undefined, adv: number | null, u: number, v: number) => {
    let glyph = null;
    if (font) glyph = gIndex !== null ? font.glyphs.get(gIndex) : ch ? font.charToGlyph(ch) : null;
    const advance = adv !== null ? (adv * size) / 100 : glyph && font ? ((glyph.advanceWidth ?? 0) * size) / font.unitsPerEm : size * 0.5;
    const gx = rtl ? x - advance : x;
    if (glyph && font) {
      const gid = glyphDef(c, fontKey, glyph, font.unitsPerEm);
      if (gid) uses.push(`<use href="#${gid}" transform="translate(${r3(gx + (u * size) / 100)} ${r3(oy - (v * size) / 100)}) scale(${+scale.toPrecision(6)})"/>`);
    }
    x = rtl ? x - advance : x + advance;
  };
  for (const en of entries) {
    emit(en.index, chars[ci], en.advance, en.u, en.v);
    ci += en.chars;
  }
  for (; ci < chars.length; ci++) emit(null, chars[ci], null, 0, 0);

  if (!font && text) {
    // Fallback: plain SVG text in a generic face.
    const col = fill ?? { paint: "#000", opacity: 1 };
    c.text.push({ s: text, y: oy });
    return wrap(c, e, `<text x="${r3(ox)}" y="${r3(oy)}" font-size="${r3(size)}" font-family="Arial, Helvetica, sans-serif" fill="${col.paint}"${col.opacity < 1 ? ` fill-opacity="${r3(col.opacity)}"` : ""} xml:space="preserve">${esc(text)}</text>`);
  }
  if (!uses.length) return "";
  const paint = fill ?? { paint: "#000", opacity: 1 };
  const bold = /Bold/.test(sims) ? ` stroke="${paint.paint}" stroke-width="${r3((size * 0.025) / scale)}" stroke-linejoin="round"` : "";
  let shape = `<g fill="${paint.paint}"${paint.opacity < 1 ? ` fill-opacity="${r3(paint.opacity)}"` : ""}${bold}>${uses.join("")}</g>`;
  if (/Italic/.test(sims)) shape = `<g transform="translate(${r3(ox)} ${r3(oy)}) skewX(-20) translate(${r3(-ox)} ${r3(-oy)})">${shape}</g>`;
  // Invisible, stretched text over the glyphs: selection, copy and search.
  const width = Math.abs(x - ox);
  if (text.trim() && width > 0) {
    c.text.push({ s: text, y: oy });
    shape += `<text class="xps-t" x="${r3(rtl ? x : ox)}" y="${r3(oy)}" font-size="${r3(size)}" textLength="${r3(width)}" lengthAdjust="spacingAndGlyphs" fill="transparent" xml:space="preserve">${esc(text)}</text>`;
  }
  return wrap(c, e, shape);
}

/** A glyph outline in font units (y down), defined once per page. */
function glyphDef(c: Ctx, fontKey: string, glyph: opentype.Glyph, unitsPerEm: number): string | null {
  const key = `${fontKey}#${glyph.index}`;
  let gid = c.glyphs.get(key);
  if (gid === undefined) {
    // Font size = units per em gives the outline in font units (y already flipped down).
    const d = glyph.getPath(0, 0, unitsPerEm).toPathData(1);
    gid = d ? `${c.prefix}y${c.glyphs.size}` : "";
    if (d) c.defs.push(`<path id="${gid}" d="${d}"/>`);
    c.glyphs.set(key, gid);
  }
  return gid || null;
}

function renderChildren(c: Ctx, parent: Element): string {
  return elements(parent)
    .map((e) => {
      switch (local(e)) {
        case "Path":
          return renderPath(c, e);
        case "Glyphs":
          return renderGlyphs(c, e);
        case "Canvas": {
          c.scopes.unshift(resources(c, e));
          const inner = renderChildren(c, e);
          c.scopes.shift();
          return wrap(c, e, inner);
        }
        default:
          return "";
      }
    })
    .join("");
}

export interface RenderedPage {
  svg: string;
  text: string;
  width: number;
  height: number;
}

/** One page as a standalone SVG. `image` turns an image part into a URL (blob: for the
 *  screen, data: for rasterising), or null when the browser can't draw that format. */
export function renderPage(doc: XpsDoc, index: number, image: (part: string, mime: string) => string | null): RenderedPage {
  const page = doc.pages[index];
  const fp = xmlOf(doc, page.part).documentElement;
  const width = num(fp.getAttribute("Width"), page.width || 816);
  const height = num(fp.getAttribute("Height"), page.height || 1056);
  const c: Ctx = { doc, part: page.part, defs: [], ids: 0, scopes: [], image, text: [], glyphs: new Map(), prefix: `p${index}-` };
  c.scopes.unshift(resources(c, fp));
  const body = renderChildren(c, fp);
  const bg = brush(c, fp, "Background");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}"><defs>${c.defs.join("")}</defs><rect width="${width}" height="${height}" fill="${bg?.paint ?? "#fff"}"/>${body}</svg>`;
  // Runs on one baseline join with a space; a new baseline starts a new line.
  let text = "";
  let lastY: number | null = null;
  for (const t of c.text) {
    text += lastY === null ? t.s : Math.abs(t.y - lastY) > 1 ? `\n${t.s}` : ` ${t.s}`;
    lastY = t.y;
  }
  return { svg, text, width, height };
}

/** The same SVG with every id and reference renamed, for a second copy in one document
 *  (a thumbnail next to its page). */
export function prefixIds(svg: string, prefix: string) {
  return svg.replace(/(id="|url\(#|href="#)/g, `$1${prefix}`);
}

export function imageMime(part: string, bytes: Uint8Array) {
  return IMG_MIME(part, bytes);
}
