// XPS path geometry → absolute segments (move, line, cubic, close), shared by the SVG and
// PDF writers. Reads the abbreviated syntax (ECMA-388 §14.4.3: F, M, L, H, V, C, Q, S, T, A,
// Z, upper and lower case) and PathFigure markup; arcs and quadratics become cubics, so every
// backend only needs four operators and transforms are exact (affine maps keep Béziers).

export type Matrix = [number, number, number, number, number, number];

export type Seg = { op: "M" | "L"; x: number; y: number } | { op: "C"; x1: number; y1: number; x2: number; y2: number; x: number; y: number } | { op: "Z" };

export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** `a` then `b` (row-vector convention, as in XPS, SVG and PDF matrices). */
export function mul(a: Matrix, b: Matrix): Matrix {
  return [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];
}

export function invert(m: Matrix): Matrix | null {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!det || !Number.isFinite(det)) return null;
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
}

export const apply = (m: Matrix, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

export const isIdentity = (m: Matrix | null | undefined) => !m || (m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0);

export function parseMatrix(s: string | null | undefined): Matrix | null {
  if (!s) return null;
  const v = s.split(/[\s,]+/).filter(Boolean).map(Number);
  if (v.length !== 6 || v.some((x) => !Number.isFinite(x))) return null;
  return v as Matrix;
}

export function transformSegs(segs: Seg[], m: Matrix | null): Seg[] {
  if (!m || isIdentity(m)) return segs;
  return segs.map((s) => {
    if (s.op === "Z") return s;
    const [x, y] = apply(m, s.x, s.y);
    if (s.op === "C") {
      const [x1, y1] = apply(m, s.x1, s.y1);
      const [x2, y2] = apply(m, s.x2, s.y2);
      return { op: "C", x1, y1, x2, y2, x, y };
    }
    return { op: s.op, x, y };
  });
}

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Bounds of the points and control points (a little generous for curves, never short). */
export function segBounds(segs: Seg[]): Box | null {
  let b: Box | null = null;
  const add = (x: number, y: number) => {
    if (!b) b = { x0: x, y0: y, x1: x, y1: y };
    else {
      b.x0 = Math.min(b.x0, x);
      b.y0 = Math.min(b.y0, y);
      b.x1 = Math.max(b.x1, x);
      b.y1 = Math.max(b.y1, y);
    }
  };
  for (const s of segs) {
    if (s.op === "Z") continue;
    if (s.op === "C") {
      add(s.x1, s.y1);
      add(s.x2, s.y2);
    }
    add(s.x, s.y);
  }
  return b;
}

/** A box's corners through a matrix, boxed again. */
export function mapBox(b: Box, m: Matrix): Box {
  const pts = [apply(m, b.x0, b.y0), apply(m, b.x1, b.y0), apply(m, b.x0, b.y1), apply(m, b.x1, b.y1)];
  return { x0: Math.min(...pts.map((p) => p[0])), y0: Math.min(...pts.map((p) => p[1])), x1: Math.max(...pts.map((p) => p[0])), y1: Math.max(...pts.map((p) => p[1])) };
}

export function unionBox(a: Box | null, b: Box | null): Box | null {
  if (!a) return b;
  if (!b) return a;
  return { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) };
}

const fmt = (n: number) => String(Math.round(n * 1000) / 1000);

/** Segments as SVG path data. */
export function segsToSvg(segs: Seg[]): string {
  return segs
    .map((s) => (s.op === "Z" ? "Z" : s.op === "C" ? `C${fmt(s.x1)},${fmt(s.y1)} ${fmt(s.x2)},${fmt(s.y2)} ${fmt(s.x)},${fmt(s.y)}` : `${s.op}${fmt(s.x)},${fmt(s.y)}`))
    .join(" ");
}

// ---------------------------------------------------------------- parsing

const TOKEN = /([A-Za-z])|([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)/g;

/** Abbreviated geometry ("F1 M 0,0 L 10,10 Z") → segments and the fill rule it names. */
export function parsePathData(s: string): { segs: Seg[]; rule: "evenodd" | "nonzero" | null } {
  const toks: (string | number)[] = [];
  for (const m of s.matchAll(TOKEN)) toks.push(m[1] ?? Number(m[2]));
  const segs: Seg[] = [];
  let rule: "evenodd" | "nonzero" | null = null;
  let i = 0;
  let cmd = "";
  let cx = 0,
    cy = 0,
    sx = 0,
    sy = 0;
  // Last control point, for S (cubic) and T (quadratic) reflections.
  let lastC: [number, number] | null = null;
  let lastQ: [number, number] | null = null;
  let open = false;
  const NEED: Record<string, number> = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7 };
  const ensureStart = () => {
    if (!open) {
      segs.push({ op: "M", x: cx, y: cy });
      sx = cx;
      sy = cy;
      open = true;
    }
  };
  const quad = (qx: number, qy: number, x: number, y: number) => {
    segs.push({ op: "C", x1: cx + (2 / 3) * (qx - cx), y1: cy + (2 / 3) * (qy - cy), x2: x + (2 / 3) * (qx - x), y2: y + (2 / 3) * (qy - y), x, y });
  };
  while (i < toks.length) {
    const t = toks[i];
    if (typeof t === "string") {
      i++;
      cmd = t;
      const C = cmd.toUpperCase();
      if (C === "F") {
        if (typeof toks[i] === "number") rule = toks[i++] === 1 ? "nonzero" : "evenodd";
        cmd = "";
      } else if (C === "Z") {
        if (open) segs.push({ op: "Z" });
        cx = sx;
        cy = sy;
        open = false;
        lastC = lastQ = null;
        cmd = "";
      } else if (!NEED[C]) cmd = "";
      continue;
    }
    if (!cmd) {
      i++;
      continue;
    }
    const C = cmd.toUpperCase();
    const need = NEED[C];
    const args = toks.slice(i, i + need);
    if (args.length < need || args.some((a) => typeof a !== "number")) break; // truncated data
    i += need;
    const v = args as number[];
    const rel = cmd !== C;
    const ox = rel ? cx : 0,
      oy = rel ? cy : 0;
    switch (C) {
      case "M":
        cx = sx = v[0] + ox;
        cy = sy = v[1] + oy;
        segs.push({ op: "M", x: cx, y: cy });
        open = true;
        lastC = lastQ = null;
        cmd = rel ? "l" : "L"; // further pairs are lines
        break;
      case "L":
      case "H":
      case "V":
        ensureStart();
        if (C === "L") {
          cx = v[0] + ox;
          cy = v[1] + oy;
        } else if (C === "H") cx = v[0] + ox;
        else cy = v[0] + oy;
        segs.push({ op: "L", x: cx, y: cy });
        lastC = lastQ = null;
        break;
      case "C":
      case "S": {
        ensureStart();
        let x1: number, y1: number, rest: number[];
        if (C === "C") {
          x1 = v[0] + ox;
          y1 = v[1] + oy;
          rest = v.slice(2);
        } else {
          x1 = lastC ? 2 * cx - lastC[0] : cx;
          y1 = lastC ? 2 * cy - lastC[1] : cy;
          rest = v;
        }
        const x2 = rest[0] + ox,
          y2 = rest[1] + oy,
          x = rest[2] + ox,
          y = rest[3] + oy;
        segs.push({ op: "C", x1, y1, x2, y2, x, y });
        lastC = [x2, y2];
        lastQ = null;
        cx = x;
        cy = y;
        break;
      }
      case "Q":
      case "T": {
        ensureStart();
        let qx: number, qy: number, x: number, y: number;
        if (C === "Q") [qx, qy, x, y] = [v[0] + ox, v[1] + oy, v[2] + ox, v[3] + oy];
        else [qx, qy, x, y] = [lastQ ? 2 * cx - lastQ[0] : cx, lastQ ? 2 * cy - lastQ[1] : cy, v[0] + ox, v[1] + oy];
        quad(qx, qy, x, y);
        lastQ = [qx, qy];
        lastC = null;
        cx = x;
        cy = y;
        break;
      }
      case "A": {
        ensureStart();
        const x = v[5] + ox,
          y = v[6] + oy;
        arcTo(segs, cx, cy, v[0], v[1], v[2], v[3] !== 0, v[4] !== 0, x, y);
        lastC = lastQ = null;
        cx = x;
        cy = y;
        break;
      }
    }
  }
  return { segs, rule };
}

/** SVG/XPS endpoint arc → cubic Béziers (at most 90° each). */
export function arcTo(segs: Seg[], x0: number, y0: number, rx: number, ry: number, rotDeg: number, large: boolean, sweep: boolean, x: number, y: number) {
  if (x0 === x && y0 === y) return;
  rx = Math.abs(rx);
  ry = Math.abs(ry);
  if (!rx || !ry) {
    segs.push({ op: "L", x, y });
    return;
  }
  const phi = (rotDeg * Math.PI) / 180;
  const cos = Math.cos(phi),
    sin = Math.sin(phi);
  const dx = (x0 - x) / 2,
    dy = (y0 - y) / 2;
  const x1p = cos * dx + sin * dy,
    y1p = -sin * dx + cos * dy;
  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lambda > 1) {
    rx *= Math.sqrt(lambda);
    ry *= Math.sqrt(lambda);
  }
  const num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
  const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
  let co = den ? Math.sqrt(Math.max(0, num / den)) : 0;
  if (large === sweep) co = -co;
  const cxp = (co * rx * y1p) / ry,
    cyp = (-co * ry * x1p) / rx;
  const cx = cos * cxp - sin * cyp + (x0 + x) / 2,
    cy = sin * cxp + cos * cyp + (y0 + y) / 2;
  const ang = (ux: number, uy: number, vx: number, vy: number) => {
    const a = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
    return a;
  };
  const t1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dt = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!sweep && dt > 0) dt -= 2 * Math.PI;
  if (sweep && dt < 0) dt += 2 * Math.PI;
  const n = Math.max(1, Math.ceil(Math.abs(dt) / (Math.PI / 2) - 1e-9));
  const step = dt / n;
  const k = (4 / 3) * Math.tan(step / 4);
  const pt = (t: number): [number, number] => {
    const ex = rx * Math.cos(t),
      ey = ry * Math.sin(t);
    return [cos * ex - sin * ey + cx, sin * ex + cos * ey + cy];
  };
  const dpt = (t: number): [number, number] => {
    const ex = -rx * Math.sin(t),
      ey = ry * Math.cos(t);
    return [cos * ex - sin * ey, sin * ex + cos * ey];
  };
  let t = t1;
  for (let i = 0; i < n; i++) {
    const t2 = t + step;
    const [ax, ay] = pt(t);
    const [bx, by] = i === n - 1 ? [x, y] : pt(t2);
    const [dax, day] = dpt(t);
    const [dbx, dby] = dpt(t2);
    segs.push({ op: "C", x1: ax + k * dax, y1: ay + k * day, x2: bx - k * dbx, y2: by - k * dby, x: bx, y: by });
    t = t2;
  }
}
