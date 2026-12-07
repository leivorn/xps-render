// One XPS page → a scene: groups (transform, clip, opacity, link), paths with fills and
// strokes, and glyph runs, with every resource looked up and every brush resolved. The SVG
// writer (screen, PNG, image PDF) and the vector PDF writer both draw from this, so they
// agree on what the page contains.

import type { Font } from "opentype.js";
import { elements, fontFor, local, num, resolve, resolveTarget, rgbOf, color as parseColor, xmlOf, type XpsDoc } from "./package";
import { mul, parseMatrix, parsePathData, transformSegs, type Matrix, type Seg } from "./path";
import { picRef, type PicRef } from "./pictures";

export interface Color {
  css: string;
  rgb: [number, number, number];
  /** 0–1, including the brush's own opacity. */
  a: number;
}

export interface Stop {
  offset: number;
  color: Color;
}

export type Spread = "pad" | "reflect" | "repeat";
export type TileMode = "none" | "tile" | "flipx" | "flipy" | "flipxy";
export type Rect = [number, number, number, number];

export type Brush =
  | { t: "solid"; color: Color }
  | { t: "linear"; x1: number; y1: number; x2: number; y2: number; stops: Stop[]; spread: Spread; m: Matrix | null; opacity: number }
  | { t: "radial"; cx: number; cy: number; fx: number; fy: number; rx: number; ry: number; stops: Stop[]; spread: Spread; m: Matrix | null; opacity: number }
  | {
      t: "image";
      pic: PicRef;
      /** Where the whole picture lands, in brush space. */
      rect: Rect;
      viewport: Rect;
      tile: TileMode;
      m: Matrix | null;
      opacity: number;
    }
  | {
      t: "visual";
      kids: SceneNode[];
      /** Visual's own space → brush space (Viewbox onto Viewport). */
      map: Matrix;
      viewport: Rect;
      tile: TileMode;
      m: Matrix | null;
      opacity: number;
    };

export interface Geom {
  segs: Seg[];
  rule: "evenodd" | "nonzero";
}

export interface Stroke {
  brush: Brush;
  width: number;
  join: "miter" | "round" | "bevel";
  miter: number;
  cap: "butt" | "round" | "square";
  /** Dash lengths in user units (already multiplied by the width). */
  dash: number[] | null;
  dashOffset: number;
}

export type Link = { uri: string } | { page: number; name: string | null };

export interface Glyph {
  /** Glyph index in the font (null when the font is missing). */
  gid: number | null;
  /** Pen position of the glyph origin, page units. */
  x: number;
  y: number;
  /** The characters this glyph stands for ("" for the 2nd+ glyph of a cluster). */
  chars: string;
}

export interface Run {
  fontPart: string;
  font: Font | null;
  size: number;
  glyphs: Glyph[];
  text: string;
  ox: number;
  oy: number;
  /** Total advance, page units (always ≥ 0). */
  width: number;
  /** Left end of the run (RTL runs grow leftwards from ox). */
  left: number;
  rtl: boolean;
  bold: boolean;
  italic: boolean;
  fill: Brush | null;
}

export type SceneNode =
  | { t: "group"; m: Matrix | null; clip: Geom | null; opacity: number; link: Link | null; name: string | null; kids: SceneNode[] }
  | { t: "path"; geom: Geom; fill: Brush | null; stroke: Stroke | null }
  | { t: "glyphs"; run: Run };

export interface Scene {
  width: number;
  height: number;
  background: Brush | null;
  nodes: SceneNode[];
  /** Text runs in reading order with their baselines (for copy-out). */
  text: { s: string; y: number }[];
}

interface Ctx {
  doc: XpsDoc;
  part: string;
  /** Resource dictionaries, innermost first. */
  scopes: Map<string, Element>[];
  text: { s: string; y: number }[];
  depth: number;
}

function keyOf(e: Element) {
  for (const a of Array.from(e.attributes)) if (a.localName === "Key" || a.name.endsWith(":Key")) return a.value;
  return null;
}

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

/** A Transform given as an attribute (matrix or resource) or a MatrixTransform element. */
function transformOf(c: Ctx, e: Element, name: string): Matrix | null {
  const p = prop(e, name);
  if (p.attr) {
    const res = lookup(c, p.attr);
    return parseMatrix(res ? res.getAttribute("Matrix") : p.attr);
  }
  return parseMatrix(p.el?.getAttribute("Matrix"));
}

const pt = (s: string | null) => (s ?? "0,0").split(/[\s,]+/).map(Number) as [number, number];

function geometry(c: Ctx, e: Element, name: string): Geom | null {
  const p = prop(e, name);
  if (p.attr) {
    const res = lookup(c, p.attr);
    if (res) return geometryElement(c, res);
    const { segs, rule } = parsePathData(p.attr);
    return { segs, rule: rule ?? "evenodd" };
  }
  if (p.el) return geometryElement(c, p.el);
  return null;
}

function geometryElement(c: Ctx, g: Element): Geom | null {
  if (local(g) !== "PathGeometry") return null;
  const rule = g.getAttribute("FillRule") === "NonZero" ? "nonzero" : "evenodd";
  const tf = transformOf(c, g, "Transform");
  const figs = g.getAttribute("Figures");
  let segs: Seg[] = [];
  if (figs) segs = parsePathData(figs).segs;
  else {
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
    segs = parsePathData(parts.join(" ")).segs;
  }
  return { segs: transformSegs(segs, tf), rule };
}

function mkColor(css: string, a: number): Color {
  return { css, rgb: rgbOf(css), a: Math.max(0, Math.min(1, a)) };
}

const rect = (s: string | null, d: Rect): Rect => {
  const v = (s ?? "").split(/[\s,]+/).filter(Boolean).map(Number);
  return v.length === 4 && v.every(Number.isFinite) ? (v as Rect) : d;
};

const TILE: Record<string, TileMode> = { Tile: "tile", FlipX: "flipx", FlipY: "flipy", FlipXY: "flipxy" };

function brush(c: Ctx, e: Element, name: string): Brush | null {
  const p = prop(e, name);
  let b: Element | null = p.el;
  if (p.attr) {
    const res = lookup(c, p.attr);
    if (res) b = res;
    else {
      const col = parseColor(p.attr);
      return col ? { t: "solid", color: mkColor(col[0], col[1]) } : null;
    }
  }
  if (!b) return null;
  const op = num(b.getAttribute("Opacity"), 1);
  switch (local(b)) {
    case "SolidColorBrush": {
      const col = parseColor(b.getAttribute("Color"));
      return col ? { t: "solid", color: mkColor(col[0], col[1] * op) } : null;
    }
    case "LinearGradientBrush":
    case "RadialGradientBrush": {
      const stops = elements(elements(b).find((x) => /GradientStops$/.test(local(x))) ?? b)
        .filter((x) => local(x) === "GradientStop")
        .map((s) => {
          const col = parseColor(s.getAttribute("Color")) ?? ["#000000", 1];
          return { offset: num(s.getAttribute("Offset")), color: mkColor(col[0], col[1]) };
        });
      if (!stops.length) return null;
      const spread = ({ Reflect: "reflect", Repeat: "repeat" } as Record<string, Spread>)[b.getAttribute("SpreadMethod") ?? ""] ?? "pad";
      const m = transformOf(c, b, "Transform");
      if (local(b) === "LinearGradientBrush") {
        const [x1, y1] = pt(b.getAttribute("StartPoint"));
        const [x2, y2] = pt(b.getAttribute("EndPoint"));
        return { t: "linear", x1, y1, x2, y2, stops, spread, m, opacity: op };
      }
      const [cx, cy] = pt(b.getAttribute("Center"));
      const [fx, fy] = pt(b.getAttribute("GradientOrigin"));
      return { t: "radial", cx, cy, fx, fy, rx: num(b.getAttribute("RadiusX")), ry: num(b.getAttribute("RadiusY")), stops, spread, m, opacity: op };
    }
    case "ImageBrush": {
      const src = resolve(c.part, (b.getAttribute("ImageSource") ?? "").replace(/^\{ColorConvertedBitmap\s+(\S+).*\}$/, "$1"));
      const pic = picRef(c.doc, src);
      if (pic.kind === "missing") c.doc.warnings.add("A picture this document uses isn't inside the file; its place is marked on the page.");
      const [vbx, vby, vbw, vbh] = rect(b.getAttribute("Viewbox"), [0, 0, 1, 1]);
      const viewport = rect(b.getAttribute("Viewport"), [0, 0, 1, 1]);
      const [vpx, vpy, vpw, vph] = viewport;
      // Viewbox is in the image's own units: 1/96 inch, from its pixel size and DPI.
      const iw = pic.w ? (pic.w * 96) / pic.dpiX : vbw;
      const ih = pic.h ? (pic.h * 96) / pic.dpiY : vbh;
      const sx = vbw ? vpw / vbw : 1,
        sy = vbh ? vph / vbh : 1;
      return {
        t: "image",
        pic,
        rect: [vpx - vbx * sx, vpy - vby * sy, iw * sx, ih * sy],
        viewport,
        tile: TILE[b.getAttribute("TileMode") ?? ""] ?? "none",
        m: transformOf(c, b, "Transform"),
        opacity: op,
      };
    }
    case "VisualBrush": {
      if (c.depth > 6) return null;
      const vp = prop(b, "Visual");
      const visual = vp.attr ? lookup(c, vp.attr) : vp.el;
      if (!visual) return null;
      const [vbx, vby, vbw, vbh] = rect(b.getAttribute("Viewbox"), [0, 0, 1, 1]);
      const viewport = rect(b.getAttribute("Viewport"), [0, 0, 1, 1]);
      const [vpx, vpy, vpw, vph] = viewport;
      if (!vbw || !vbh || !vpw || !vph) return null;
      const sx = vpw / vbw,
        sy = vph / vbh;
      c.depth++;
      const node = element(c, visual);
      c.depth--;
      return {
        t: "visual",
        kids: node ? [node] : [],
        map: [sx, 0, 0, sy, vpx - vbx * sx, vpy - vby * sy],
        viewport,
        tile: TILE[b.getAttribute("TileMode") ?? ""] ?? "none",
        m: transformOf(c, b, "Transform"),
        opacity: op,
      };
    }
    default:
      return null;
  }
}

/** Transform, clip, opacity, link and name shared by every element: a group when needed. */
function wrap(c: Ctx, e: Element, kids: SceneNode[]): SceneNode | null {
  if (!kids.length) return null;
  const m = transformOf(c, e, "RenderTransform");
  const clip = geometry(c, e, "Clip");
  const opacity = num(e.getAttribute("Opacity"), 1);
  if (prop(e, "OpacityMask").attr || prop(e, "OpacityMask").el) c.doc.warnings.add("Some see-through effects (opacity masks) are drawn without their fade.");
  const uri = e.getAttribute("FixedPage.NavigateUri");
  let link: Link | null = null;
  if (uri) {
    if (/^(https?:|mailto:)/i.test(uri)) link = { uri };
    else link = resolveTarget(c.doc, c.part, uri);
  }
  const name = e.getAttribute("Name");
  if (!m && !(clip && clip.segs.length) && opacity >= 1 && !link && !name && kids.length === 1) return kids[0];
  return { t: "group", m, clip: clip && clip.segs.length ? clip : null, opacity: Math.max(0, Math.min(1, opacity)), link, name, kids };
}

function path(c: Ctx, e: Element): SceneNode | null {
  const g = geometry(c, e, "Data");
  if (!g?.segs.length) return null;
  const fill = brush(c, e, "Fill");
  const sb = brush(c, e, "Stroke");
  if (!fill && !sb) return null;
  let stroke: Stroke | null = null;
  if (sb) {
    const w = num(e.getAttribute("StrokeThickness"), 1);
    const dash = (e.getAttribute("StrokeDashArray") ?? "").split(/[\s,]+/).filter(Boolean).map((x) => Number(x) * w);
    stroke = {
      brush: sb,
      width: w,
      join: ({ Round: "round", Bevel: "bevel" } as Record<string, "round" | "bevel">)[e.getAttribute("StrokeLineJoin") ?? ""] ?? "miter",
      miter: num(e.getAttribute("StrokeMiterLimit"), 10),
      cap: ({ Round: "round", Square: "square", Triangle: "round" } as Record<string, "round" | "square">)[e.getAttribute("StrokeStartLineCap") ?? e.getAttribute("StrokeEndLineCap") ?? ""] ?? "butt",
      dash: dash.length && dash.every(Number.isFinite) && dash.some((x) => x > 0) ? dash : null,
      dashOffset: num(e.getAttribute("StrokeDashOffset")) * w,
    };
  }
  return wrap(c, e, [{ t: "path", geom: g, fill, stroke }]);
}

interface Entry {
  index: number | null;
  advance: number | null;
  u: number;
  v: number;
  /** Characters and glyphs in this entry's cluster (only on its first glyph). */
  chars: number;
  glyphs: number;
}

/** The Indices attribute: "(chars:glyphs)index,advance,uOffset,vOffset;…" */
function indices(s: string | null): Entry[] {
  if (!s) return [];
  return s.split(";").map((part) => {
    let chars = 1,
      glyphs = 1;
    const m = part.match(/^\s*\((\d+)(?::(\d+))?\)/);
    if (m) {
      chars = Number(m[1]);
      glyphs = m[2] ? Number(m[2]) : 1;
      part = part.slice(m[0].length);
    }
    const [i, adv, u, v] = part.split(",");
    return {
      index: i !== undefined && i.trim() !== "" ? Number(i) : null,
      advance: adv !== undefined && adv.trim() !== "" ? Number(adv) : null,
      u: num(u),
      v: num(v),
      chars,
      glyphs,
    };
  });
}

function glyphs(c: Ctx, e: Element): SceneNode | null {
  const fontRef = e.getAttribute("FontUri");
  const size = num(e.getAttribute("FontRenderingEmSize"));
  if (!fontRef || !size) return null;
  const fontPart = resolve(c.part, fontRef);
  const font = fontFor(c.doc, fontPart);
  let text = e.getAttribute("UnicodeString") ?? "";
  if (text.startsWith("{}")) text = text.slice(2);
  const entries = indices(e.getAttribute("Indices"));
  const ox = num(e.getAttribute("OriginX")),
    oy = num(e.getAttribute("OriginY"));
  const rtl = num(e.getAttribute("BidiLevel")) % 2 === 1;
  const sims = e.getAttribute("StyleSimulations") ?? "";
  const chars = [...text];

  // Walk glyphs: explicit entries first, then one glyph per remaining character.
  let x = ox;
  let ci = 0;
  const out: Glyph[] = [];
  const emit = (gIndex: number | null, ch: string | undefined, adv: number | null, u: number, v: number, label: string) => {
    let gid: number | null = null;
    let advWidth = 0;
    if (font) {
      const glyph = gIndex !== null ? font.glyphs.get(gIndex) : ch ? font.charToGlyph(ch) : null;
      if (glyph) {
        gid = glyph.index;
        advWidth = ((glyph.advanceWidth ?? 0) * size) / font.unitsPerEm;
      }
    }
    const advance = adv !== null ? (adv * size) / 100 : font ? advWidth : size * 0.5;
    const gx = rtl ? x - advance : x;
    out.push({ gid, x: gx + (u * size) / 100, y: oy - (v * size) / 100, chars: label });
    x = rtl ? x - advance : x + advance;
  };
  let left = 0; // glyphs still to come in the current cluster
  for (const en of entries) {
    if (left > 0) {
      // 2nd+ glyph of a cluster: no characters of its own.
      emit(en.index, undefined, en.advance, en.u, en.v, "");
      left--;
      continue;
    }
    const label = chars.slice(ci, ci + en.chars).join("");
    emit(en.index, chars[ci], en.advance, en.u, en.v, label);
    ci += en.chars;
    left = en.glyphs - 1;
  }
  for (; ci < chars.length; ci++) emit(null, chars[ci], null, 0, 0, chars[ci]);
  if (!out.length && !text) return null;
  if (text.trim()) c.text.push({ s: text, y: oy });
  const run: Run = {
    fontPart,
    font,
    size,
    glyphs: out,
    text,
    ox,
    oy,
    width: Math.abs(x - ox),
    left: Math.min(x, ox),
    rtl,
    bold: /Bold/.test(sims),
    italic: /Italic/.test(sims),
    fill: brush(c, e, "Fill"),
  };
  return wrap(c, e, [{ t: "glyphs", run }]);
}

function element(c: Ctx, e: Element): SceneNode | null {
  switch (local(e)) {
    case "Path":
      return path(c, e);
    case "Glyphs":
      return glyphs(c, e);
    case "Canvas": {
      c.scopes.unshift(resources(c, e));
      const kids = children(c, e);
      c.scopes.shift();
      return wrap(c, e, kids);
    }
    default:
      return null;
  }
}

function children(c: Ctx, parent: Element): SceneNode[] {
  const out: SceneNode[] = [];
  for (const e of elements(parent)) {
    const n = element(c, e);
    if (n) out.push(n);
  }
  return out;
}

export function buildScene(doc: XpsDoc, index: number): Scene {
  const page = doc.pages[index];
  const fp = xmlOf(doc, page.part).documentElement;
  const width = num(fp.getAttribute("Width"), page.width || 816);
  const height = num(fp.getAttribute("Height"), page.height || 1056);
  const c: Ctx = { doc, part: page.part, scopes: [], text: [], depth: 0 };
  c.scopes.unshift(resources(c, fp));
  const nodes = children(c, fp);
  const background = brush(c, fp, "Background");
  return { width, height, background, nodes, text: c.text };
}

/** Runs on one baseline join with a space; a new baseline starts a new line. */
export function sceneText(s: Scene): string {
  let text = "";
  let lastY: number | null = null;
  for (const t of s.text) {
    text += lastY === null ? t.s : Math.abs(t.y - lastY) > 1 ? `\n${t.s}` : ` ${t.s}`;
    lastY = t.y;
  }
  return text;
}

/** A brush's transform composed after `inner` (for patterns placed inside another space). */
export const brushMatrix = (b: { m: Matrix | null }, ctm: Matrix): Matrix => (b.m ? mul(b.m, ctm) : ctm);
