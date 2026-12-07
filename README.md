# xps-render

Render XPS and OpenXPS (.xps, .oxps) pages to SVG in the browser or Node: paths, brushes, images and text drawn from the embedded (de-obfuscated) fonts.

**Try it in the browser:** [unstuckfile.com/xps-viewer](https://unstuckfile.com/xps-viewer) — the same code, running on your device, nothing uploaded.

## Install

```sh
npm install xps-render
```

## Usage

```ts
import { openXps, renderPage } from "xps-render";

// Any DOM parser works: the browser's, or @xmldom/xmldom in Node.
const doc = openXps(bytes, (xml) => new DOMParser().parseFromString(xml, "application/xml"));
const page = renderPage(doc, 0, (part, mime) => URL.createObjectURL(new Blob([doc.files.get(part)!], { type: mime })));
container.innerHTML = page.svg; // page.text has the text, line by line
```

## What it handles

- Canvas, Path and Glyphs; solid, linear, radial and image brushes; transforms, clips, opacity, resource dictionaries and links.
- Text is drawn from the embedded fonts' glyph outlines (opentype.js), with an invisible text layer for selection and search.
- Not drawn: TIFF and JPEG XR pictures, visual brushes and opacity masks.

## Credits

Written from ECMA-388 (Open XML Paper Specification); font parsing by opentype.js, ZIP by fflate (both MIT).

## Licence

MIT © 2026 Unstuck (https://unstuckfile.com)
