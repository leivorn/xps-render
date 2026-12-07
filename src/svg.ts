// A page's scene → one standalone SVG. Glyph outlines come from the embedded fonts
// (opentype.js), are defined once per page and placed with <use>, under an invisible
// stretched <text> layer for selection and find. Ids carry a per-page prefix: many pages'
// SVGs share one HTML document. Pictures that can't be shown get a labelled box, never a
// silent gap.

import type { Glyph as OtGlyph } from "opentype.js";
import { type Box, type Matrix, isIdentity, mapBox, mul, segBounds, segsToSvg } from "./path";
import { pictureLabel, pictureWarning, type PicRef } from "./pictures";
import { buildScene, sceneText, type Brush, type Geom, type Rect, type Run, type SceneNode, type TileMode } from "./scene";
import type { XpsDoc } from "./package";

export interface RenderedPage {
  svg: string;
  text: string;
  width: number;
  height: number;
}

/** A picture → a URL the SVG can show (blob: for the screen, data: for rasterising), or
 *  null when it can't be drawn (a placeholder box is drawn instead). */
export type ImageUrl = (pic: PicRef) => string | null;

interface Ctx {
  doc: XpsDoc;
  defs: string[];
  ids: number;
  image: ImageUrl;
  glyphs: Map<string, string>;
  prefix: string;
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const id = (c: Ctx, p: string) => `${c.prefix}${p}${++c.ids}`;
const matrix = (m: Matrix | null) => (m && !isIdentity(m) ? `matrix(${m.map(r3).join(" ")})` : "");
const tfAttr = (m: Matrix | null, name = "transform") => (matrix(m) ? ` ${name}="${matrix(m)}"` : "");

function clipDef(c: Ctx, g: Geom): string {
  const cid = id(c, "c");
  c.defs.push(`<clipPath id="${cid}"><path d="${segsToSvg(g.segs)}" clip-rule="${g.rule}"/></clipPath>`);
  return cid;
}

function rectClip(c: Ctx, [x, y, w, h]: Rect): string {
  const cid = id(c, "c");
  c.defs.push(`<clipPath id="${cid}"><rect x="${r3(x)}" y="${r3(y)}" width="${r3(w)}" height="${r3(h)}"/></clipPath>`);
  return cid;
}

/** Copies of one tile's content for the flip modes: [dx, dy, flipX, flipY] in tile units. */
function tileCopies(tile: TileMode): [number, number, boolean, boolean][] {
  if (tile === "flipx") return [[0, 0, false, false], [1, 0, true, false]];
  if (tile === "flipy") return [[0, 0, false, false], [0, 1, false, true]];
  if (tile === "flipxy") return [[0, 0, false, false], [1, 0, true, false], [0, 1, false, true], [1, 1, true, true]];
  return [[0, 0, false, false]];
}

/** Matrix placing copy (dx, dy, fx, fy) of a w×h tile. */
export function copyMatrix(w: number, h: number, [dx, dy, fx, fy]: [number, number, boolean, boolean]): Matrix {
  return [fx ? -1 : 1, 0, 0, fy ? -1 : 1, fx ? (dx + 1) * w : dx * w, fy ? (dy + 1) * h : dy * h];
}

/** A pattern brush (tiled picture or visual): its content drawn in one tile at (0,0). */
function patternDef(c: Ctx, b: Extract<Brush, { t: "image" | "visual" }>, content: string): string {
  const [vpx, vpy, vpw, vph] = b.viewport;
  const copies = tileCopies(b.tile);
  const cw = b.tile === "flipx" || b.tile === "flipxy" ? 2 : 1;
  const ch = b.tile === "flipy" || b.tile === "flipxy" ? 2 : 1;
  const pid = id(c, "p");
  const body = copies.map((k) => (k[2] || k[3] || k[0] || k[1] ? `<g transform="${matrix(copyMatrix(vpw, vph, k))}">${content}</g>` : content)).join("");
  c.defs.push(`<pattern id="${pid}" patternUnits="userSpaceOnUse" x="${r3(vpx)}" y="${r3(vpy)}" width="${r3(vpw * cw)}" height="${r3(vph * ch)}"${tfAttr(b.m, "patternTransform")}>${body}</pattern>`);
  return pid;
}

/** Content of one tile, with the tile's top-left at (0,0). */
function tileContent(c: Ctx, b: Extract<Brush, { t: "image" | "visual" }>, href: string | null): string {
  const [vpx, vpy] = b.viewport;
  if (b.t === "image") {
    const [x, y, w, h] = b.rect;
    return `<image href="${esc(href!)}" x="${r3(x - vpx)}" y="${r3(y - vpy)}" width="${r3(w)}" height="${r3(h)}" preserveAspectRatio="none"/>`;
  }
  return `<g transform="${matrix(mul(b.map, [1, 0, 0, 1, -vpx, -vpy]))}">${nodes(c, b.kids)}</g>`;
}

/** A plain paint for fill/stroke: "#hex", "url(#id)", with its opacity; null = draw nothing. */
function paint(c: Ctx, b: Brush): { paint: string; opacity: number } | null {
  switch (b.t) {
    case "solid":
      return { paint: b.color.css, opacity: b.color.a };
    case "linear":
    case "radial": {
      const stops = b.stops.map((s) => `<stop offset="${r3(s.offset)}" stop-color="${s.color.css}" stop-opacity="${r3(s.color.a)}"/>`).join("");
      const gid = id(c, "g");
      const head = `id="${gid}" gradientUnits="userSpaceOnUse" spreadMethod="${b.spread}"`;
      if (b.t === "linear") c.defs.push(`<linearGradient ${head}${tfAttr(b.m, "gradientTransform")} x1="${b.x1}" y1="${b.y1}" x2="${b.x2}" y2="${b.y2}">${stops}</linearGradient>`);
      else {
        // An ellipse: a circle of radius rx, squashed vertically about the centre.
        const squash = b.rx && b.ry && b.rx !== b.ry ? `translate(${b.cx} ${b.cy}) scale(1 ${r3(b.ry / b.rx)}) translate(${-b.cx} ${-b.cy})` : "";
        const gt = [matrix(b.m), squash].filter(Boolean).join(" ");
        c.defs.push(`<radialGradient ${head}${gt ? ` gradientTransform="${gt}"` : ""} cx="${b.cx}" cy="${b.cy}" fx="${b.fx}" fy="${b.fy}" r="${b.rx}">${stops}</radialGradient>`);
      }
      return { paint: `url(#${gid})`, opacity: b.opacity };
    }
    case "image": {
      const href = c.image(b.pic);
      if (!href) return null;
      return { paint: `url(#${patternDef(c, b, tileContent(c, b, href))})`, opacity: b.opacity };
    }
    case "visual":
      return { paint: `url(#${patternDef(c, b, tileContent(c, b, null))})`, opacity: b.opacity };
  }
}

/** The labelled box drawn where a picture can't be shown, inside `region` (page units). */
export function placeholder(region: Box, label: string): string {
  const w = region.x1 - region.x0,
    h = region.y1 - region.y0;
  if (w <= 0 || h <= 0) return "";
  const fs = Math.min(14, h * 0.2, (w * 0.9) / (label.length * 0.52));
  const text = fs >= 4 ? `<text x="${r3(region.x0 + w / 2)}" y="${r3(region.y0 + h / 2 + fs * 0.35)}" font-size="${r3(fs)}" font-family="Helvetica, Arial, sans-serif" text-anchor="middle" fill="#5E5A78">${esc(label)}</text>` : "";
  return `<g class="xps-missing"><rect x="${r3(region.x0)}" y="${r3(region.y0)}" width="${r3(w)}" height="${r3(h)}" fill="#F1F0F7"/><rect x="${r3(region.x0 + 0.5)}" y="${r3(region.y0 + 0.5)}" width="${r3(Math.max(0, w - 1))}" height="${r3(Math.max(0, h - 1))}" fill="none" stroke="#A9A5C2" stroke-width="1" stroke-dasharray="4 3"/>${text}</g>`;
}

/** Where a picture fill would have appeared: the shape's box, cut to the picture's box. */
export function pictureRegion(geom: Geom, b: Extract<Brush, { t: "image" }>): Box | null {
  const shape = segBounds(geom.segs);
  if (!shape) return null;
  if (b.tile !== "none") return shape;
  const [x, y, w, h] = b.rect;
  const pic = mapBox({ x0: x, y0: y, x1: x + w, y1: y + h }, b.m ?? [1, 0, 0, 1, 0, 0]);
  const out = { x0: Math.max(shape.x0, pic.x0), y0: Math.max(shape.y0, pic.y0), x1: Math.min(shape.x1, pic.x1), y1: Math.min(shape.y1, pic.y1) };
  return out.x1 > out.x0 && out.y1 > out.y0 ? out : null;
}

function renderPath(c: Ctx, n: Extract<SceneNode, { t: "path" }>): string {
  const { geom, stroke } = n;
  let fill = n.fill;
  let picture = "";
  if (fill?.t === "image" || fill?.t === "visual") {
    // A picture fill that isn't tiled: the picture, clipped to the shape (no pattern needed).
    const b = fill;
    const href = b.t === "image" ? c.image(b.pic) : null;
    if (b.t === "image" && !href) {
      const region = pictureRegion(geom, b);
      if (region) picture = `<g clip-path="url(#${clipDef(c, geom)})">${placeholder(region, pictureLabel(b.pic.kind))}</g>`;
      if (b.pic.kind !== "missing") c.doc.warnings.add(pictureWarning(b.pic.kind));
      fill = null;
    } else if (b.tile === "none") {
      const inner = tileContent(c, b, href);
      const placed = `<g transform="${matrix(mul([1, 0, 0, 1, b.viewport[0], b.viewport[1]], b.m ?? [1, 0, 0, 1, 0, 0]))}" clip-path="url(#${rectClip(c, [0, 0, b.viewport[2], b.viewport[3]])})">${inner}</g>`;
      picture = `<g clip-path="url(#${clipDef(c, geom)})"${b.opacity < 1 ? ` opacity="${r3(b.opacity)}"` : ""}>${placed}</g>`;
      fill = null;
    }
    if (!stroke) return picture;
  }
  const a: string[] = [`d="${segsToSvg(geom.segs)}"`, `fill-rule="${geom.rule}"`];
  const f = fill ? paint(c, fill) : null;
  a.push(f ? `fill="${f.paint}"` : `fill="none"`);
  if (f && f.opacity < 1) a.push(`fill-opacity="${r3(f.opacity)}"`);
  const s = stroke ? paint(c, stroke.brush) : null;
  if (stroke && s) {
    a.push(`stroke="${s.paint}"`, `stroke-width="${r3(stroke.width)}"`);
    if (s.opacity < 1) a.push(`stroke-opacity="${r3(s.opacity)}"`);
    a.push(`stroke-linejoin="${stroke.join}"`, `stroke-miterlimit="${stroke.miter}"`, `stroke-linecap="${stroke.cap}"`);
    if (stroke.dash) a.push(`stroke-dasharray="${stroke.dash.map(r3).join(" ")}"`, `stroke-dashoffset="${r3(stroke.dashOffset)}"`);
  }
  if (!f && !s) return picture;
  return `${picture}<path ${a.join(" ")}/>`;
}

/** A glyph outline in font units (y down), defined once per page. */
function glyphDef(c: Ctx, fontKey: string, glyph: OtGlyph, unitsPerEm: number): string | null {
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

function renderGlyphs(c: Ctx, run: Run): string {
  const { font, size, ox, oy } = run;
  const p = (run.fill && paint(c, run.fill)) ?? { paint: "#000", opacity: 1 };
  if (!font) {
    if (!run.text) return "";
    // Fallback: plain SVG text in a generic face.
    return `<text x="${r3(ox)}" y="${r3(oy)}" font-size="${r3(size)}" font-family="Arial, Helvetica, sans-serif" fill="${p.paint}"${p.opacity < 1 ? ` fill-opacity="${r3(p.opacity)}"` : ""} xml:space="preserve">${esc(run.text)}</text>`;
  }
  const scale = size / font.unitsPerEm;
  const uses: string[] = [];
  for (const g of run.glyphs) {
    if (g.gid === null) continue;
    const glyph = font.glyphs.get(g.gid);
    const gid = glyph && glyphDef(c, run.fontPart, glyph, font.unitsPerEm);
    if (gid) uses.push(`<use href="#${gid}" transform="translate(${r3(g.x)} ${r3(g.y)}) scale(${+scale.toPrecision(6)})"/>`);
  }
  let shape = "";
  if (uses.length) {
    const bold = run.bold ? ` stroke="${p.paint}" stroke-width="${r3((size * 0.025) / scale)}" stroke-linejoin="round"` : "";
    shape = `<g fill="${p.paint}"${p.opacity < 1 ? ` fill-opacity="${r3(p.opacity)}"` : ""}${bold}>${uses.join("")}</g>`;
    if (run.italic) shape = `<g transform="translate(${r3(ox)} ${r3(oy)}) skewX(-20) translate(${r3(-ox)} ${r3(-oy)})">${shape}</g>`;
  }
  // Invisible, stretched text over the glyphs: selection, copy and search.
  if (run.text.trim() && run.width > 0)
    shape += `<text class="xps-t" x="${r3(run.left)}" y="${r3(oy)}" font-size="${r3(size)}" textLength="${r3(run.width)}" lengthAdjust="spacingAndGlyphs" fill="transparent" xml:space="preserve">${esc(run.text)}</text>`;
  return shape;
}

function node(c: Ctx, n: SceneNode): string {
  switch (n.t) {
    case "path":
      return renderPath(c, n);
    case "glyphs":
      return renderGlyphs(c, n.run);
    case "group": {
      const inner = nodes(c, n.kids);
      if (!inner) return "";
      const clip = n.clip ? ` clip-path="url(#${clipDef(c, n.clip)})"` : "";
      const attrs = `${tfAttr(n.m)}${clip}${n.opacity < 1 ? ` opacity="${r3(n.opacity)}"` : ""}`;
      let out = attrs ? `<g${attrs}>${inner}</g>` : inner;
      // The clip is in the group's own (transformed) space: SVG applies transform first.
      if (n.link && "uri" in n.link) out = `<a href="${esc(n.link.uri)}" target="_blank" rel="noopener noreferrer">${out}</a>`;
      else if (n.link) out = `<a href="#xps-page-${n.link.page + 1}" class="xps-goto" data-page="${n.link.page}">${out}</a>`;
      return out;
    }
  }
}

function nodes(c: Ctx, ns: SceneNode[]): string {
  return ns.map((n) => node(c, n)).join("");
}

/** One page as a standalone SVG. */
export function renderPage(doc: XpsDoc, index: number, image: ImageUrl): RenderedPage {
  const scene = buildScene(doc, index);
  const { width, height } = scene;
  const c: Ctx = { doc, defs: [], ids: 0, image, glyphs: new Map(), prefix: `p${index}-` };
  const body = nodes(c, scene.nodes);
  const bg = scene.background ? paint(c, scene.background) : null;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}"><defs>${c.defs.join("")}</defs><rect width="${width}" height="${height}" fill="${bg?.paint ?? "#fff"}"/>${body}</svg>`;
  return { svg, text: sceneText(scene), width, height };
}

/** The same SVG with every id and reference renamed, for a second copy in one document
 *  (a thumbnail next to its page). */
export function prefixIds(svg: string, prefix: string) {
  return svg.replace(/(id="|url\(#|href="#(?!xps-page))/g, `$1${prefix}`);
}

/** Text of a page without drawing it (no pictures decoded). */
export function pageText(doc: XpsDoc, index: number): string {
  return sceneText(buildScene(doc, index));
}
