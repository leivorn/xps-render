# xps-render

Render XPS and OpenXPS (.xps, .oxps) pages to SVG in the browser or Node: paths, brushes, TIFF and JPEG XR pictures, and text drawn from the embedded (de-obfuscated) fonts.

**Try it in the browser:** [unstuckfile.com/xps-viewer](https://unstuckfile.com/xps-viewer) — the same code, running on your device, nothing uploaded.

## Install

```sh
npm install xps-render
```

## Usage

```ts
import { openXps, renderPage, preparePictures, drawable } from "xps-render";

// Any DOM parser works: the browser's, or @xmldom/xmldom in Node.
const doc = openXps(bytes, (xml) => new DOMParser().parseFromString(xml, "application/xml"));
await preparePictures(doc, 0); // decodes JPEG XR pictures (WebAssembly); TIFF is decoded on demand
const page = renderPage(doc, 0, (pic) => {
  const d = drawable(doc, pic); // PNG/JPEG as stored, TIFF and JPEG XR as PNG; null → a labelled box
  return d ? URL.createObjectURL(new Blob([d.bytes], { type: d.mime })) : null;
});
container.innerHTML = page.svg; // page.text has the text, line by line; doc.outline the bookmarks
```

## What it handles

- Canvas, Path and Glyphs; solid, linear, radial, image and visual brushes with tiling; transforms, clips, opacity, resource dictionaries, links and the document outline.
- Text is drawn from the embedded fonts' glyph outlines (opentype.js), with an invisible text layer for selection and search.
- Pictures: PNG and JPEG as stored; TIFF (incl. CCITT G4, LZW, Deflate, PackBits, JPEG) via UTIF.js; JPEG XR via jxrlib compiled to WebAssembly. Pictures that can't be decoded are drawn as a labelled box.
- Not drawn: opacity masks (shapes are drawn without the fade).

## Credits

Written from ECMA-388 (Open XML Paper Specification); font parsing by opentype.js, ZIP by fflate, TIFF by UTIF.js (all MIT); JPEG XR by @discourse/jxr (Apache-2.0) around jxrlib (BSD).

## Licence

MIT © 2026 Unstuck (https://unstuckfile.com)
