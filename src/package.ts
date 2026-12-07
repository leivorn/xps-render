// XPS / OpenXPS (ECMA-388) packages: a ZIP of XAML "fixed pages". This opens the package,
// finds the pages through the fixed-document sequence, reads the document outline and link
// targets, and loads the embedded fonts. Embedded fonts are usually obfuscated (.odttf):
// the first 32 bytes are XORed with the GUID in the font's file name.

import { unzipSync } from "fflate";
import opentype, { type Font } from "opentype.js";

export class XpsError extends Error {}

export type ParseXml = (text: string) => Document;

export interface XpsPage {
  width: number;
  height: number;
  part: string;
}

/** One entry of the document's outline (its table of contents), already resolved. */
export interface OutlineItem {
  title: string;
  /** 1 = top level. */
  level: number;
  page: number;
  /** Named element the entry points at, when it names one. */
  name: string | null;
}

/** Where an internal link or outline entry goes. */
export interface Target {
  page: number;
  name: string | null;
}

export interface XpsDoc {
  pages: XpsPage[];
  title: string;
  author: string;
  subject: string;
  keywords: string;
  /** Kind of package: Microsoft XPS or OpenXPS (ECMA-388). */
  flavor: "XPS" | "OpenXPS";
  files: Map<string, Uint8Array>;
  parseXml: ParseXml;
  fonts: Map<string, Font | null>;
  /** De-obfuscated font files, by part. */
  fontData: Map<string, Uint8Array | null>;
  xml: Map<string, Document>;
  warnings: Set<string>;
  outline: OutlineItem[];
  /** Link target names (from the documents' LinkTargets) → page index. */
  targets: Map<string, number>;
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

export function elements(n: Node): Element[] {
  const out: Element[] = [];
  for (let c = n.firstChild; c; c = c.nextSibling) if (c.nodeType === 1) out.push(c as Element);
  return out;
}

export const local = (e: Element) => e.localName || e.nodeName.replace(/^.*:/, "");

const all = (d: Document | Element, name: string) => [...d.getElementsByTagName("*")].filter((e) => local(e) === name);

export function find(files: Map<string, Uint8Array>, part: string) {
  if (files.has(part)) return part;
  const lower = part.toLowerCase();
  for (const k of files.keys()) if (k.toLowerCase() === lower) return k;
  return null;
}

export function xmlOf(doc: XpsDoc, part: string): Document {
  const cached = doc.xml.get(part);
  if (cached) return cached;
  const key = find(doc.files, part);
  if (!key) throw new XpsError(`The package is missing ${part}.`);
  const raw = doc.files.get(key)!;
  let text: string;
  // UTF-16 parts (some printers write them).
  if ((raw[0] === 0xff && raw[1] === 0xfe) || (raw[0] === 0xfe && raw[1] === 0xff)) text = new TextDecoder(raw[0] === 0xff ? "utf-16le" : "utf-16be").decode(raw);
  else text = new TextDecoder().decode(raw);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const x = doc.parseXml(text);
  doc.xml.set(part, x);
  return x;
}

/** The relationships of a part (its _rels/<name>.rels), as [type, target part]. */
function relsOf(doc: XpsDoc, part: string): [string, string][] {
  const dir = part.includes("/") ? part.slice(0, part.lastIndexOf("/") + 1) : "";
  const relPart = `${dir}_rels/${part.slice(dir.length)}.rels`;
  if (!find(doc.files, relPart)) return [];
  try {
    return all(xmlOf(doc, relPart), "Relationship").map((r) => [r.getAttribute("Type") ?? "", resolve(part, r.getAttribute("Target") ?? "")]);
  } catch {
    return [];
  }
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
  const doc: XpsDoc = {
    pages: [],
    title: "",
    author: "",
    subject: "",
    keywords: "",
    flavor: "XPS",
    files,
    parseXml,
    fonts: new Map(),
    fontData: new Map(),
    xml: new Map(),
    warnings: new Set(),
    outline: [],
    targets: new Map(),
  };

  // Root: _rels/.rels → fixed representation (the .fdseq).
  let seq = "";
  if (find(files, "_rels/.rels")) {
    for (const r of all(xmlOf(doc, "_rels/.rels"), "Relationship")) {
      const type = r.getAttribute("Type") ?? "";
      const target = r.getAttribute("Target") ?? "";
      if (/fixedrepresentation$/i.test(type)) seq = resolve("", target);
      if (/openxps/i.test(type)) doc.flavor = "OpenXPS";
      if (/core-properties$/i.test(type)) {
        try {
          const core = xmlOf(doc, resolve("", target));
          const pick = (n: string) => all(core, n)[0]?.textContent?.trim() ?? "";
          doc.title = pick("title");
          doc.author = pick("creator");
          doc.subject = pick("subject");
          doc.keywords = pick("keywords");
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
  const structures: string[] = [];
  const structOf = (part: string) => {
    for (const [type, target] of relsOf(doc, part)) if (/documentstructure$/i.test(type) && !structures.includes(target)) structures.push(target);
  };
  structOf(seq);
  for (const ref of all(seqXml, "DocumentReference")) {
    const fdoc = resolve(seq, ref.getAttribute("Source") ?? "");
    let fx: Document;
    try {
      fx = xmlOf(doc, fdoc);
    } catch {
      doc.warnings.add("A document listed in the package is missing.");
      continue;
    }
    structOf(fdoc);
    for (const pc of all(fx, "PageContent")) {
      const part = resolve(fdoc, pc.getAttribute("Source") ?? "");
      const index = doc.pages.length;
      doc.pages.push({ part, width: Number(pc.getAttribute("Width")) || 0, height: Number(pc.getAttribute("Height")) || 0 });
      for (const lt of all(pc, "LinkTarget")) {
        const name = lt.getAttribute("Name");
        if (name && !doc.targets.has(name)) doc.targets.set(name, index);
      }
    }
  }
  if (!doc.pages.length) throw new XpsError("This XPS package has no pages.");

  for (const sp of structures) {
    try {
      for (const e of all(xmlOf(doc, sp), "OutlineEntry")) {
        const title = (e.getAttribute("Description") ?? "").trim();
        const target = resolveTarget(doc, sp, e.getAttribute("OutlineTarget") ?? "");
        if (title && target) doc.outline.push({ title, level: Math.max(1, Math.min(9, Number(e.getAttribute("OutlineLevel")) || 1)), ...target });
      }
    } catch {
      // A damaged outline only loses the bookmarks.
    }
  }
  return doc;
}

/** An internal link (NavigateUri or OutlineTarget) → page and named element, or null when
 *  it points outside the document. */
export function resolveTarget(doc: XpsDoc, from: string, uri: string): Target | null {
  if (!uri || /^[a-z][a-z0-9+.-]*:/i.test(uri)) return null;
  const hash = uri.indexOf("#");
  const name = hash >= 0 ? decodeURIComponentSafe(uri.slice(hash + 1)) : "";
  const path = hash >= 0 ? uri.slice(0, hash) : uri;
  if (path) {
    const part = resolve(from, path).toLowerCase();
    const page = doc.pages.findIndex((p) => p.part.toLowerCase() === part);
    if (page >= 0) return { page, name: name || null };
  }
  if (name && doc.targets.has(name)) return { page: doc.targets.get(name)!, name };
  return null;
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

/** The font file at `part`, de-obfuscated (null when it isn't in the package). */
export function fontBytes(doc: XpsDoc, part: string): Uint8Array | null {
  if (doc.fontData.has(part)) return doc.fontData.get(part)!;
  const key = find(doc.files, part);
  let b: Uint8Array | null = null;
  if (key) {
    b = doc.files.get(key)!;
    if (!validFont(b)) b = deobfuscate(b, key.split("/").pop() ?? "");
  }
  doc.fontData.set(part, b);
  return b;
}

export function fontFor(doc: XpsDoc, part: string): Font | null {
  if (doc.fonts.has(part)) return doc.fonts.get(part)!;
  let font: Font | null = null;
  const b = fontBytes(doc, part);
  if (b) {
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

export const num = (s: string | null | undefined, d = 0) => {
  const n = Number(s);
  return s != null && s !== "" && Number.isFinite(n) ? n : d;
};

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

/** "#5B4BFF" or "rgb(1,2,3)" → 0–255 channels. */
export function rgbOf(css: string): [number, number, number] {
  if (css.startsWith("#") && css.length === 7) return [parseInt(css.slice(1, 3), 16), parseInt(css.slice(3, 5), 16), parseInt(css.slice(5, 7), 16)];
  const m = css.match(/rgb\((\d+),(\d+),(\d+)\)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}
