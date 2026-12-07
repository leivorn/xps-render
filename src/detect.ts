// Light check used by format detection (kept apart from the renderer so every page's
// bundle doesn't pull in the font and ZIP libraries).

/** A ZIP whose file names (in the local headers or the central directory) look like XPS. */
export function isXps(head: Uint8Array, tail: Uint8Array): boolean {
  if (head[0] !== 0x50 || head[1] !== 0x4b) return false;
  const s = new TextDecoder("latin1").decode(head) + new TextDecoder("latin1").decode(tail);
  return /\.fdseq|\.fdoc|\.fpage/i.test(s);
}
