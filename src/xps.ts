// XPS / OpenXPS (ECMA-388) in one import: open the package (package.ts), build a page's
// scene (scene.ts) and draw it as SVG (svg.ts). The vector PDF writer (pdf-vector.ts) is
// imported on its own, so the viewer doesn't load it until a PDF is asked for.

export { openXps, resolve, resolveTarget, deobfuscate, fontBytes, color, XpsError, isXps } from "./package";
export type { XpsDoc, XpsPage, ParseXml, OutlineItem, Target } from "./package";
export { renderPage, prefixIds, pageText, type RenderedPage, type ImageUrl } from "./svg";
export { buildScene, sceneText, type Scene, type SceneNode } from "./scene";
export { picRef, picKind, drawable, preparePictures, pagePictures, pictureLabel, MIME, type PicRef, type PicKind } from "./pictures";

import { MIME, picKind } from "./pictures";

/** MIME type of a picture part, from its first bytes (and name). */
export function imageMime(part: string, bytes: Uint8Array) {
  return MIME[picKind(part, bytes)];
}
