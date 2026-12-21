// Wolfram supplies the coordinates, plot bounds and the topology of each
// GraphicsComplex. Never join pieces across a discontinuity or resample a function.
type Vec = number[];
type Mark = {
  kind: string;
  points: Vec[];
  color: Vec;
  width: number;
  point: number;
  dash?: Vec;
  r?: Vec;
  arc?: Vec;
  text?: string;
  colors?: Vec[];
  face: boolean;
};
export type Scene = {
  dim: 2 | 3;
  marks: Mark[];
  bounds: Vec[];
  title: string;
  labels: string[];
  axes: boolean[];
  frame: boolean;
  boxed: boolean;
  view: Vec;
  aspect: number;
  ratios: Vec;
  paper: Vec;
  logs: Vec;
  legend: { label: string; rgb: Vec; dash: Vec }[];
};
export type Camera = {
  yaw: number;
  pitch: number;
  zoom: number;
  x: number;
  y: number;
};
const blue = [0.14, 0.42, 0.67];
const unit = (n: number) => Math.max(0, Math.min(1, n));
const vector = (p: unknown): p is Vec =>
  Array.isArray(p) && p.every(Number.isFinite);
const color = (c: Vec) =>
  "rgba(" +
  c
    .slice(0, 3)
    .map((n) => Math.round(255 * unit(n)))
    .join(",") +
  "," +
  unit(c[3] ?? 1) +
  ")";
const number = (n: number, d: number) => (Number.isFinite(n) ? n : d);
const str = (a: unknown) => (typeof a === "string" ? a.slice(0, 160) : "");
export const label = (x: number) => Number(x.toPrecision(5)).toString();
function physical(s: Scene, i: number, x: number) {
  return label(s.logs[i] > 1 ? s.logs[i] ** x : x);
}
const TAU = 2 * Math.PI;

export function decodeScene(data: any): Scene | null {
  if (![2, 3].includes(data?.dim) || !Array.isArray(data.layers)) return null;
  const dim = data.dim,
    marks: Mark[] = [];
  const bounds = Array.from({ length: dim }, () => [Infinity, -Infinity]);
  const accept = (p: any): p is Vec =>
    Array.isArray(p) && p.length === dim && vector(p);
  const include = (p: Vec, r?: Vec) =>
    p.forEach((n, i) => {
      const d = r?.[i] || 0;
      bounds[i][0] = Math.min(bounds[i][0], n - d);
      bounds[i][1] = Math.max(bounds[i][1], n + d);
    });
  for (const l of data.layers) {
    if (
      !l ||
      ![
        "Line",
        "Point",
        "Polygon",
        "Arrow",
        "Disk",
        "Circle",
        "Text",
        "Sphere",
        "BezierCurve",
        "BSplineCurve",
      ].includes(l.kind)
    )
      continue;
    const grid = l.grid && data.grids?.[l.grid - 1];
    const rgb = vector(l.rgb) && l.rgb.length >= 3 ? l.rgb : blue;
    const col = [...rgb.slice(0, 3), number(l.alpha, rgb[3] ?? 1)];
    const path = (raw: any, depth = 0) => {
      if (depth > 4) return;
      const single = grid ? Number.isInteger(raw) : accept(raw);
      const v = single ? [raw] : raw;
      if (!Array.isArray(v) || !v.length) return;
      if (!(grid ? Number.isInteger(v[0]) : accept(v[0]))) {
        for (const q of v) path(q, depth + 1);
        return;
      }
      const points = grid ? v.map((i) => grid.v?.[i - 1]) : v;
      if (!points.every(accept)) return;
      const colors = grid?.colors?.length
        ? v.map((i) => grid.colors[i - 1])
        : null;
      const r = ["Disk", "Circle", "Sphere"].includes(l.kind)
        ? accept(l.r)
          ? l.r.map(Math.abs)
          : Array(dim).fill(Math.abs(number(l.r, 1)))
        : undefined;
      if (["Polygon", "Line", "Arrow"].includes(l.kind) && points.length < 2)
        return;
      for (const p of points) include(p, r);
      marks.push({
        kind: l.kind,
        points,
        color: col,
        point: Math.max(1, number(l.point, 5)),
        width: Math.max(0.55, number(l.width, grid ? 1 : 1.8)),
        colors: colors?.every((c) => vector(c) && c.length >= 3)
          ? colors
          : undefined,
        face: l.face !== false,
        r,
        arc: vector(l.arc) ? l.arc : [],
        dash: vector(l.dash) ? l.dash.map(Math.abs) : [],
        text: str(l.text),
      });
    };
    path(l.p);
  }
  if (!marks.length) return null;
  for (let i = 0; i < dim; i++) {
    const limits = data.bounds?.[i];
    if (vector(limits) && limits[1] > limits[0]) bounds[i] = limits.slice(0, 2);
    else {
      const [a, b] = bounds[i],
        pad = (b - a) * 0.04 || 1;
      bounds[i] = [a - pad, b + pad];
    }
  }
  return {
    dim,
    marks,
    bounds,
    title: str(data.title),
    labels: Array.isArray(data.labels) ? data.labels.map(str) : [],
    axes: Array.from({ length: dim }, (_, i) => Boolean(data.axes?.[i])),
    frame: !!data.frame,
    boxed: data.boxed !== false,
    logs: vector(data.logs) ? data.logs : [],
    legend: Array.isArray(data.legend)
      ? data.legend.slice(0, 24).map((k) => ({
          label: str(k?.label),
          rgb: vector(k?.rgb) && k.rgb.length >= 3 ? k.rgb : blue,
          dash: vector(k?.dash) ? k.dash.map(Math.abs) : [],
        }))
      : [],
    aspect: number(data.aspect, 0),
    ratios: vector(data.ratios) ? data.ratios : [],
    view: vector(data.view) ? data.view : [],
    paper:
      vector(data.background) && data.background.length >= 3
        ? data.background
        : [1, 1, 1],
  };
}

export function home(s: Scene): Camera {
  const [x, y, z] = s.view.length === 3 ? s.view : [1.3, -2.4, 2];
  return {
    yaw: Math.atan2(x, -y),
    pitch: Math.atan2(z, Math.hypot(x, y)),
    zoom: 1,
    x: 0,
    y: 0,
  };
}

function ticks(a: number, b: number, n: number, base = 0) {
  if (base > 1) {
    const unit = Math.log(base) / Math.LN10,
      decades = (b - a) * unit;
    if (decades > 0.8) {
      const step = Math.max(1, Math.ceil(decades / n)),
        out: number[] = [];
      for (let j = 0; j < n + 2; j++) {
        const i = Math.floor(a * unit) + j * step;
        for (const v of decades <= n * 0.45 ? [1, 2, 5] : [1]) {
          const pos = (i + Math.log10(v)) / unit;
          if (pos >= a - 1e-10 && pos <= b + 1e-10) out.push(pos);
        }
      }
      if (out.length > 1) return out;
    }
  }
  const guess = (b - a) / n,
    order = 10 ** Math.floor(Math.log10(guess));
  const step =
    ([1, 2, 2.5, 5, 10].find((k) => k * order >= guess) || 10) * order;
  const first = Math.ceil(a / step - 1e-10) * step;
  const values: number[] = [];
  if (step > 0)
    for (let i = 0; i < n + 2 && first + i * step <= b + step * 1e-10; i++) {
      const x = first + i * step;
      values.push(Math.abs(x / step) < 1e-9 ? 0 : x);
    }
  return values;
}
type G = CanvasRenderingContext2D;
function line(g: G, x: number, y: number, u: number, v: number) {
  g.beginPath();
  g.moveTo(x, y);
  g.lineTo(u, v);
  g.stroke();
}
export function paint(
  canvas: HTMLCanvasElement,
  s: Scene,
  c: Camera,
  width: number,
  height: number,
) {
  const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
  const w = Math.round(width * dpr),
    h = Math.round(height * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const g = canvas.getContext("2d", { willReadFrequently: s.dim === 3 });
  if (!g || w < 1 || h < 1) return;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = color(s.paper);
  g.fillRect(0, 0, width, height);
  const dark = s.paper[0] * 0.3 + s.paper[1] * 0.6 + s.paper[2] * 0.1 < 0.48;
  const ink = dark ? "#e9edf3" : "#334456",
    faint = dark ? "#ffffff26" : "#34465c1b";
  let top = s.title ? 32 : 10;
  g.textAlign = "center";
  g.fillStyle = ink;
  if (s.title) {
    g.font = "500 13px system-ui";
    g.fillText(s.title, width * 0.5, 20, width - 24);
  }
  g.font = "11px system-ui";
  g.lineWidth = 1;
  if (s.legend.length) {
    g.save();
    g.textAlign = "left";
    const cols = Math.max(
        1,
        Math.min(s.legend.length, Math.floor(width / 115)),
      ),
      span = (width - 12) / cols;
    s.legend.forEach((k, i) => {
      const x = 8 + (i % cols) * span,
        y = top + 6 + 18 * Math.floor(i / cols);
      g.strokeStyle = color(k.rgb);
      g.lineWidth = 2;
      g.setLineDash(k.dash);
      line(g, x, y, x + 19, y);
      g.fillText(k.label, x + 25, y + 4, Math.max(1, span - 32));
    });
    top += 18 * Math.ceil(s.legend.length / cols) + 8;
    g.restore();
  }
  if (s.dim === 3) {
    render3D(g, s, c, width, height, dpr, ink, top);
    return;
  }
  const axes = s.frame || s.axes.some(Boolean);
  const left = axes ? Math.min(58, width * 0.21) : 10,
    right = width - (axes ? 18 : 10);
  const bottom = height - (axes ? (s.labels[0] ? 44 : 28) : 10);
  const [xBounds, yBounds] = s.bounds;
  const view = (b: Vec, offset: number) => {
    const span = (b[1] - b[0]) / c.zoom,
      mid = (b[0] + b[1]) * 0.5 + offset * span;
    return [mid - span * 0.5, mid + span * 0.5];
  };
  const [x0, x1] = view(xBounds, -c.x),
    [y0, y1] = view(yBounds, c.y);
  let sx = (right - left) / (x1 - x0),
    sy = (bottom - top) / (y1 - y0);
  if (!axes && !s.aspect) sx = sy = Math.min(sx, sy);
  const X = (x: number) => (left + right) * 0.5 + (x - (x0 + x1) * 0.5) * sx,
    Y = (y: number) => (top + bottom) * 0.5 - (y - (y0 + y1) * 0.5) * sy;
  if (axes) {
    g.fillStyle = ink;
    g.strokeStyle = faint;
    if (s.frame || s.axes[0]) {
      g.textAlign = "center";
      for (const x of ticks(
        x0,
        x1,
        Math.max(2, Math.floor((right - left) / 74)),
        s.logs[0],
      )) {
        const px = X(x);
        line(g, px, top, px, bottom);
        g.fillText(
          physical(s, 0, x),
          px,
          bottom + 17,
          Math.min(70, 2 * (width - px) - 2),
        );
      }
      if (s.labels[0])
        g.fillText(s.labels[0], (left + right) / 2, height - 7, right - left);
    }
    if (s.frame || s.axes[1]) {
      g.textAlign = "right";
      for (const y of ticks(
        y0,
        y1,
        Math.max(2, Math.floor((bottom - top) / 45)),
        s.logs[1],
      )) {
        const py = Y(y);
        line(g, left, py, right, py);
        g.fillText(
          physical(s, 1, y),
          left - 7,
          py + 4,
          left - (s.labels[1] ? 23 : 9),
        );
      }
      if (s.labels[1]) {
        g.save();
        g.translate(12, (top + bottom) / 2);
        g.rotate(-Math.PI / 2);
        g.textAlign = "center";
        g.fillText(s.labels[1], 0, 0, bottom - top);
        g.restore();
      }
    }
    g.strokeStyle = ink;
    g.globalAlpha = 0.52;
    if (s.frame) g.strokeRect(left, top, right - left, bottom - top);
    else {
      const x = s.logs[0] ? left : Math.min(right, Math.max(left, X(0))),
        y = s.logs[1] ? bottom : Math.min(bottom, Math.max(top, Y(0)));
      if (s.axes[0]) line(g, left, y, right, y);
      if (s.axes[1]) line(g, x, top, x, bottom);
    }
    g.globalAlpha = 1;
  }
  g.save();
  g.beginPath();
  g.rect(left - 1, top - 1, right - left + 2, bottom - top + 2);
  g.clip();
  g.lineJoin = "round";
  g.lineCap = "round";
  for (const m of s.marks) {
    const pts = m.points;
    g.strokeStyle = g.fillStyle = color(m.color);
    g.lineWidth = m.width;
    g.setLineDash(m.dash);
    if (m.r || m.kind === "Point" || m.kind === "Text") {
      for (const [i, [x, y]] of pts.entries()) {
        if (m.colors) g.fillStyle = color(m.colors[i]);
        if (m.kind === "Text") {
          g.textAlign = "center";
          g.fillText(m.text, X(x), Y(y));
          continue;
        }
        g.beginPath();
        if (!m.r) g.arc(X(x), Y(y), m.point * 0.5, 0, TAU);
        else {
          const [a = 0, b = TAU] = m.arc;
          if (m.kind === "Disk" && m.arc.length) g.moveTo(X(x), Y(y));
          g.ellipse(X(x), Y(y), sx * m.r[0], sy * m.r[1], 0, -b, -a);
        }
        if (m.kind === "Circle" || !m.face) g.stroke();
        else g.fill();
      }
      continue;
    }
    g.beginPath();
    g.moveTo(X(pts[0][0]), Y(pts[0][1]));
    if (m.kind === "BezierCurve" && pts.length === 4) {
      g.bezierCurveTo(
        X(pts[1][0]),
        Y(pts[1][1]),
        X(pts[2][0]),
        Y(pts[2][1]),
        X(pts[3][0]),
        Y(pts[3][1]),
      );
    } else
      for (let j = 1; j < pts.length; j++) g.lineTo(X(pts[j][0]), Y(pts[j][1]));
    if (m.kind === "Polygon" && m.face) {
      if (m.colors) {
        const rgb = [0, 1, 2].map(
          (k) => m.colors.reduce((n, c) => n + c[k], 0) / m.colors.length,
        );
        g.fillStyle = g.strokeStyle = color(rgb);
        g.lineWidth = 0.85;
        g.stroke();
      }
      g.fill();
    } else g.stroke();
    if (m.kind === "Arrow" && pts.length > 1) {
      const [a, b] = pts[pts.length - 2],
        [x, y] = pts.at(-1);
      g.save();
      g.translate(X(x), Y(y));
      g.rotate(Math.atan2(Y(y) - Y(b), X(x) - X(a)));
      g.beginPath();
      g.moveTo(0, 0);
      g.lineTo(-9, -4);
      g.lineTo(-9, 4);
      g.fill();
      g.restore();
    }
  }
  g.restore();
  return (x: number, y: number) =>
    x >= left && x <= right && y >= top && y <= bottom
      ? physical(s, 0, (x0 + x1) * 0.5 + (x - (left + right) * 0.5) / sx) +
        ", " +
        physical(s, 1, (y0 + y1) * 0.5 - (y - (top + bottom) * 0.5) / sy)
      : "";
}

// Project the kernel's actual polygons and mesh with a shared depth buffer.
// This also works in an Electron window with hardware acceleration disabled.
function render3D(
  g: G,
  s: Scene,
  c: Camera,
  width: number,
  height: number,
  dpr: number,
  ink: string,
  top: number,
) {
  const cos = Math.cos(c.yaw),
    sin = Math.sin(c.yaw),
    tilt = Math.sin(c.pitch),
    flat = Math.cos(c.pitch);
  const spans = s.bounds.map(([l, h]) => h - l);
  const ratios = s.ratios.length === 3 ? s.ratios : spans;
  const fit =
    (Math.min(width - 44, height - top - 30) * 0.93 * c.zoom) /
    (Math.hypot(...ratios) || 1);
  const scale = ratios.map((v, i) => (v * fit) / spans[i]);
  const center = s.bounds.map(([a, b]) => (a + b) * 0.5);
  const cx = width * 0.5,
    cy = (height + top) * 0.5 - 4;
  const project = ([x, y, z]: Vec) => {
    x = (x - center[0]) * scale[0];
    y = (y - center[1]) * scale[1];
    z = (z - center[2]) * scale[2];
    const toward = x * sin - y * cos;
    return [
      cx + x * cos + y * sin,
      cy + toward * tilt - z * flat,
      toward * flat + z * tilt,
    ];
  };
  const box = Array.from({ length: 8 }, (_, k) =>
    project(s.bounds.map((v, i) => v[(k >> i) & 1])),
  );
  const corner = box.reduce((a, p, i) => (p[2] > box[a][2] ? i : a), 0);
  function cage(front: boolean) {
    g.strokeStyle = ink;
    g.globalAlpha = front ? 0.46 : 0.2;
    g.lineWidth = 0.9;
    if (s.boxed)
      for (let i = 0; i < 8; i++)
        for (const j of [1, 2, 4]) {
          if (i & j) continue;
          if ((i === corner || (i | j) === corner) !== front) continue;
          line(g, box[i][0], box[i][1], box[i | j][0], box[i | j][1]);
        }
    g.globalAlpha = 1;
  }
  cage(false);
  const W = g.canvas.width,
    H = g.canvas.height;
  const raster = g.getImageData(0, 0, W, H),
    pixels = raster.data;
  const zBuf = new Float32Array(W * H).fill(-Infinity);
  const pixel = (
    i: number,
    z: number,
    r: number,
    green: number,
    b: number,
    a: number,
  ) => {
    if (z < zBuf[i]) return;
    zBuf[i] = z;
    const k = i * 4;
    pixels[k] = 255 * r * a + pixels[k] * (1 - a);
    pixels[k + 1] = 255 * green * a + pixels[k + 1] * (1 - a);
    pixels[k + 2] = 255 * b * a + pixels[k + 2] * (1 - a);
  };
  const coords = new Map<Vec, Vec>();
  const pos = (p: Vec) => {
    let q = coords.get(p);
    if (!q) {
      q = project(p);
      q[0] *= dpr;
      q[1] *= dpr;
      coords.set(p, q);
    }
    return q;
  };
  const face = (
    a: Vec,
    b: Vec,
    d: Vec,
    r: Vec,
    t: Vec,
    u: Vec,
    alpha: number,
  ) => {
    const x1 = b[0] - a[0],
      x2 = d[0] - a[0],
      y1 = b[1] - a[1],
      y2 = d[1] - a[1];
    const z1 = (b[2] - a[2]) * dpr,
      z2 = (d[2] - a[2]) * dpr;
    const normal = x1 * y2 - y1 * x2;
    if (Math.abs(normal) < 1e-8) return;
    const nx = y1 * z2 - y2 * z1,
      ny = z1 * x2 - z2 * x1;
    const light =
      0.64 +
      0.46 *
        Math.abs(
          (-0.34 * nx - 0.48 * ny + 0.81 * normal) / Math.hypot(nx, ny, normal),
        );
    const lo = Math.max(0, Math.floor(Math.min(a[0], b[0], d[0]))),
      hi = Math.min(W - 1, Math.ceil(Math.max(a[0], b[0], d[0])));
    const start = Math.max(0, Math.floor(Math.min(a[1], b[1], d[1]))),
      end = Math.min(H - 1, Math.ceil(Math.max(a[1], b[1], d[1])));
    for (let y = start; y <= end; y++)
      for (let x = lo; x <= hi; x++) {
        const dx = x + 0.5 - a[0],
          dy = y + 0.5 - a[1];
        const j = (dx * y2 - dy * x2) / normal,
          k = (dy * x1 - dx * y1) / normal,
          i = 1 - j - k;
        if (i < -1e-7 || j < -1e-7 || k < -1e-7) continue;
        pixel(
          y * W + x,
          i * a[2] + j * b[2] + k * d[2],
          light * (i * r[0] + j * t[0] + k * u[0]),
          light * (i * r[1] + j * t[1] + k * u[1]),
          light * (i * r[2] + j * t[2] + k * u[2]),
          alpha,
        );
      }
  };
  const dot = (
    x: number,
    y: number,
    z: number,
    r: number,
    col: Vec,
    sphere = false,
  ) => {
    const start = Math.max(0, Math.floor(y - r)),
      end = Math.min(H - 1, Math.ceil(y + r));
    for (let j = start; j <= end; j++)
      for (
        let i = Math.max(0, Math.floor(x - r));
        i <= Math.min(W - 1, Math.ceil(x + r));
        i++
      ) {
        const dx = i + 0.5 - x,
          dy = j + 0.5 - y;
        const dst = r * r - dx * dx - dy * dy;
        if (dst < 0) continue;
        const h = sphere ? Math.sqrt(dst) : 0;
        const light = sphere
          ? 0.5 + 0.6 * Math.max(0, (-0.34 * dx - 0.48 * dy + 0.81 * h) / r)
          : 1;
        pixel(
          j * W + i,
          z + h / dpr,
          light * col[0],
          light * col[1],
          light * col[2],
          col[3] ?? 1,
        );
      }
  };
  const text: Mark[] = [];
  for (const m of s.marks) {
    const pts = m.points.map(pos),
      col = m.color;
    if (m.kind === "Polygon" && m.face) {
      for (let i = 2; i < pts.length; i++)
        face(
          pts[0],
          pts[i - 1],
          pts[i],
          m.colors?.[0] || col,
          m.colors?.[i - 1] || col,
          m.colors?.[i] || col,
          col[3],
        );
    } else if (m.kind === "Point" || m.kind === "Sphere") {
      const r = Math.max(0.7, dpr * (m.r ? m.r[0] * scale[0] : m.point * 0.5));
      pts.forEach(([x, y, z], i) =>
        dot(x, y, z, r, m.colors?.[i] || col, !!m.r),
      );
    } else if (m.kind === "Text") text.push(m);
    else
      for (let i = 1; i < pts.length; i++) {
        const [x, y, z] = pts[i - 1],
          q = pts[i];
        const n = Math.min(
          2 * (W + H),
          Math.max(1, Math.ceil(Math.hypot(q[0] - x, q[1] - y) * 1.4)),
        );
        const r = Math.max(0.72, dpr * Math.min(12, m.width) * 0.5);
        for (let j = 0; j <= n; j++) {
          const f = j / n;
          dot(
            x + f * (q[0] - x),
            y + f * (q[1] - y),
            z + f * (q[2] - z) + 0.65,
            r,
            col,
          );
        }
      }
  }
  g.putImageData(raster, 0, 0);
  cage(true);
  g.textAlign = "center";
  g.fillStyle = ink;
  for (const m of text) {
    const [x, y] = project(m.points[0]);
    g.fillText(m.text, x, y);
  }
  for (let i = 0; i < 3; i++) {
    if (!s.axes[i] && !s.labels[i]) continue;
    const bit = 1 << i;
    const edges = [0, 1, 2, 3, 4, 5, 6, 7].filter((k) => !(k & bit));
    const rank = (k: number) =>
      i === 2 ? -box[k][0] - box[k | bit][0] : box[k][1] + box[k | bit][1];
    const best = edges.reduce((a, k) => (rank(k) > rank(a) ? k : a));
    const a = box[best],
      b = box[best | bit],
      len = Math.hypot(a[0] - b[0], a[1] - b[1]);
    if (len < 28) continue;
    const draw = (f: number, label: string, margin: number) => {
      const x = a[0] + f * (b[0] - a[0]),
        y = a[1] + f * (b[1] - a[1]);
      const d = Math.hypot(x - cx, y - cy) || 1;
      g.fillText(
        label,
        Math.max(19, Math.min(width - 19, x + ((x - cx) * margin) / d)),
        Math.max(
          top + 6,
          Math.min(height - 5, y + ((y - cy) * margin) / d + 3),
        ),
        Math.min(len * 0.43, 80),
      );
    };
    if (s.axes[i] && len > 75) {
      draw(0.075, physical(s, i, s.bounds[i][0]), 16);
      draw(0.925, physical(s, i, s.bounds[i][1]), 16);
    }
    draw(0.5, s.labels[i] || "xyz"[i], 19);
  }
}
