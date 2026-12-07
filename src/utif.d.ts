// UTIF.js ships no types; only what tiff.ts uses.
declare module "utif" {
  const UTIF: {
    decode(buf: ArrayBuffer): Record<string, unknown>[];
    decodeImage(buf: ArrayBuffer, ifd: Record<string, unknown>, ifds?: Record<string, unknown>[]): void;
  };
  export default UTIF;
}
