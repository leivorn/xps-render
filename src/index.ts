// Public API.
export { openXps, renderPage, prefixIds, pageText, deobfuscate, color, imageMime, resolve, resolveTarget, XpsError } from "./xps";
export { buildScene, sceneText, picRef, drawable, preparePictures, pagePictures, pictureLabel } from "./xps";
export type { XpsDoc, XpsPage, RenderedPage, ParseXml, OutlineItem, Target, Scene, SceneNode, PicRef, PicKind, ImageUrl } from "./xps";
export { decodeTiff } from "./tiff";
export { decodeJxr } from "./jxr";
export { isXps } from "./detect";
