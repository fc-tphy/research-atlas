import { referenceText } from "./pdfReferenceText";
import { Util } from "pdfjs-dist";
import { canonicalLabel, type DestinationKind, type ReadingNavigation, type Target } from "./pdfNavigation";
import type {
  PDFDocumentProxy,
  PDFPageProxy,
  TextItem,
} from "pdfjs-dist/types/src/display/api";

type Kind = DestinationKind | "destination";
export type Reference = {
  kind: Kind;
  number?: string;
  author?: string;
  year?: string;
  ranges?: [number, number][];
  years?: string[];
  coauthors?: string[];
  literal?: string;
  dest?: any;
  key: string;
};
export type ReferencePreview = {
  kind: Kind;
  number?: string;
  page: number;
  y: number;
  text: string;
  image?: string;
  overview?: boolean;
  entries?: { number: string; text: string; page: number; y: number }[];
  missing?: string[];
  alternatives?: boolean;
  search?: string;
  region?: number[];
};
type Line = {
  text: string;
  x: number;
  y: number;
  right: number;
  bottom: number;
  h: number;
};
type Layout = {
  lines: Line[];
  width: number;
  height: number;
  split: boolean;
  page: PDFPageProxy;
};
const figure =
  /(?:fig(?:ure)?s?\.?|图|tables?\.?|表)\s*([A-Z]?\d+(?:\.\d+)*[a-z]?(?:\([a-z]\))?|[IVX]+)(?!\w)/gi;
const bracket = /\[\s*\d+(?:\s*[,;，、‐‑‒–—−-]\s*\d+)*\s*\]|\b(?:refs?\.?|references?)\s*\d+(?:\s*[,;‐‑‒–—−-]\s*\d+)*/gi;
const dash = /[‐‑‒–—−-]/;
const sectionLabel = String.raw`(?:[IlVXLCDM1\\]+[a-f6è]?|H[iIl][a-f]|[0-9]+(?:\.\d+)*[a-z]?)(?:\s*[\[(][ivx]+[\])])?`;
const sectionRef = new RegExp(String.raw`(?:§+\s*|\b(?:sections?|sects?\.?)\s+)(${sectionLabel})(?:\s*(?:,|and|&)\s*${sectionLabel})*(?![a-z])`, "gi");
const eqLabel = String.raw`[A-Z]?\.?\d+(?:[.\-]\d+)*[a-z]?`;
const eqList = new RegExp(String.raw`(?:\beq(?:uation)?s?\.?|公式|方程)\s*[\[(（]?\s*(${eqLabel})(?:\s*[\])）]?\s*(?:,|and|&|–)\s*[\[(（]?\s*(?:${eqLabel}|[a-z]\b))*\s*[\])）]?`, "gi");
const equationNumber = /[（(]([A-Z]?\.?\d+(?:[.\-]\d+)*[a-z]?|[A-Z][lI])[）)]$/i;
const surname = String.raw`\p{Lu}[\p{L}\p{M}’'-]+`;
const date = String.raw`(?:17|18|19|20)\d{2}`;
const suffix = String.raw`(?:Z\?|¿z|ft|[«öè6a-z])`;
const authorYear = new RegExp(String.raw`\b(${surname}(?:,\s*${surname})*(?:,?\s+(?:and|&)\s+${surname}|\s+et\s+al\.?)?)\s*(?:,\s*|\(\s*|\s+)(${date}${suffix}?(?:\s*[,;]\s*(?:${date}${suffix}?|[ab])\b)*)\)?`, "gu");
function yearLabel(raw: string) {
  return raw.replace(/(19\d\d)(?:Z\?|ft|[è6])$/, "$1b").replace(/(19\d\d)(?:¿z|[«ö])$/, "$1a").toLowerCase();
}
const bibNumber = /^\s*(?:\[(\d+)\]|(\d+)[.)])\s*/;
const caption =
  /^\s*(fig(?:ure)?\.?|图|tab(?:le)?\.?|表)\s*([A-Z]?\d+(?:\.\d+)*[a-z]?|[IVX]+)(?=[\s:：.．),，、]|$)/i;
const canon = (s: string) =>
  s.toLocaleLowerCase().replace(/[^a-z0-9\p{L}]/gu, "");
const family = (s: string): Kind => (/^(tab|表)/i.test(s) ? "table" : "figure");

function authorReference(m: RegExpMatchArray): Reference {
  const authors = [...m[1].matchAll(new RegExp(surname, "gu"))].map(v => v[0]);
  const firstYear = m[2].slice(0, 4);
  const years = m[2].split(/\s*[,;]\s*/).map(v => yearLabel(v.length === 1 ? firstYear + v : v));
  return {kind:"citation", author:authors[0], coauthors:authors.slice(1), year:years[0], years,
    literal:m[0], key:"author:" + JSON.stringify([authors,years])};
}

function semanticHit(x: number, y: number, nativeCitation: boolean, navigation?: ReadingNavigation, layer?: HTMLElement | null): Reference | undefined {
  const hit = referenceText(x, y, layer);
  if (!hit) return;
  for (const m of hit.text.matchAll(figure)) {
    if (hit.offset >= m.index && hit.offset <= m.index + m[0].length)
      return {
        kind: family(m[0]),
        number: m[1],
        key: family(m[0]) + ":" + m[1],
      };
  }
  for (const m of hit.text.matchAll(eqList)) {
    const offset = hit.offset - m.index;
    if (offset < 0 || offset > m[0].length) continue;
    const after = hit.text.slice(m.index+m[0].length).match(/^\s*(?:of|in)\s+(.+)/i);
    const external = after && [...after[1].matchAll(authorYear)][0];
    if (external?.index === 0) return authorReference(external);
    const items = [...m[0].matchAll(new RegExp(eqLabel + "|[a-z](?=\\s*[)\\]])", "gi"))];
    const selected = items.find(v => v.index + v[0].length >= offset) || items.at(-1);
    if (!selected) continue;
    const number = /^[a-z]$/i.test(selected[0]) ? m[1].replace(/[a-z]$/i, "") + selected[0] : selected[0];
    return { kind: "equation", number, key: "equation:" + number };
  }
  for (const m of hit.text.matchAll(sectionRef)) {
    const offset = hit.offset-m.index;
    if (offset < 0 || offset > m[0].length) continue;
    const prefix = m[0].length-m[0].replace(/^(?:§+\s*|(?:sections?|sects?\.?)\s+)/i,"").length;
    const items = [...m[0].slice(prefix).matchAll(new RegExp(sectionLabel+"(?![a-z])","gi"))];
    const item = items.find(v => prefix+v.index+v[0].length >= offset) || items.at(-1);
    if (!item) continue;
    const number = item[0], key = canonicalLabel(number);
    const candidates = (navigation?.targets || []).filter(t => t.kind === "section");
    const labels = [key, canonicalLabel(number.replace(/[l1\\]/g,"I").replace(/^H(?=[iI])/,"II").replace(/[6è]/g,"b"))];
    const target = candidates.find(t => labels.includes(canonicalLabel(t.label)));
    return {kind:"section",number:target?.label || number,key:"section:"+(target?.label || number)};
  }
  const groups = [...hit.text.matchAll(bracket)];
  if (!groups.length && nativeCitation)
    groups.push(...hit.text.matchAll(/\d+(?:\s*[‐‑‒–—−-]\s*\d+)+/g));
  for (const m of groups) {
    const i = hit.offset - m.index;
    if (i < 0 || i > m[0].length) continue;
    const nums = [...m[0].matchAll(/\d+/g)];
    const number = (nums.find((n) => i <= n.index + n[0].length) ||
      nums.at(-1))[0];
    if (dash.test(m[0])) {
      const ranges: [number, number][] = [];
      for (const part of m[0].matchAll(/(\d+)(?:\s*[‐‑‒–—−-]\s*(\d+))?/g)) {
        const start = Number(part[1]), end = Number(part[2] || part[1]);
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) continue;
        ranges.push([start, end]);
      }
      if (ranges.length) return { kind: "citation", number, ranges, literal: m[0], key: "range:" + JSON.stringify(ranges) };
    }
    return { kind: "citation", number, key: "citation:" + number };
  }
  for (const m of hit.text.matchAll(authorYear)) {
    if (hit.offset >= m.index && hit.offset <= m.index + m[0].length) return authorReference(m);
  }
  // Some scans abbreviate authors or have nonstandard section labels. Only use aliases anchored at import.
  for (const target of navigation?.targets || []) {
    for (const alias of target.aliases || []) {
      if (alias.length < 3) continue;
      const at = hit.text.toLowerCase().indexOf(alias.toLowerCase(), Math.max(0, hit.offset - alias.length));
      if (at >= 0 && at <= hit.offset && hit.offset <= at + alias.length)
        return { kind: target.kind, number: target.label, key: target.kind + ":" + target.label };
    }
  }
}
export function referenceAt(
  link: any,
  x: number,
  y: number,
  navigation?: ReadingNavigation,
  layer?: HTMLElement | null,
): Reference | undefined {
  const dest = link?.dest;
  const semantic = semanticHit(x, y, typeof dest === "string" && /^(cite|bib|ref)[.:_-]/i.test(dest), navigation, layer);
  if (semantic?.ranges || (semantic?.years?.length || 0) > 1) return { ...semantic, dest };
  if (!dest) return semantic;
  const name = typeof dest === "string" ? dest : "";
  const fig = name.match(
    /^(fig(?:ure)?|tab(?:le)?)[.:_-](?:caption[.:_-])?([A-Z]?\d+(?:\.\d+)*[a-z]?|[IVX]+)$/i,
  );
  const eq = /^(?:equation\*?|eq|amsmath)[.:_-](.+)$/i.exec(name);
  const namedNumber =
    eq && /^[A-Z]?\.?\d+(?:[.\-]\d+)*[a-z]?$/i.test(eq[1]) ? eq[1] : undefined;
  const kind = fig
    ? family(fig[1])
    : eq || semantic?.kind === "equation"
      ? "equation"
      : /^(cite|bib|ref)[.:_-]/i.test(name)
        ? "citation"
        : semantic?.kind || "destination";
  return {
    ...semantic,
    kind,
    number: fig?.[2] || semantic?.number || namedNumber,
    dest,
    key: "link:" + link.id + ":" + JSON.stringify(dest),
  };
}

async function pageLayout(doc: PDFDocumentProxy, n: number): Promise<Layout> {
  const page = await doc.getPage(n + 1),
    v = page.getViewport({ scale: 1 });
  const content = await page.getTextContent();
  const parts: Line[] = [];
  for (const item of content.items) {
    if (!("str" in item) || !item.str.trim()) continue;
    const a = item as TextItem,
      m = Util.transform(v.transform, a.transform);
    const h = Math.hypot(m[2], m[3]) || 1,
      len = Math.hypot(m[0], m[1]) || 1;
    const ascent = content.styles[a.fontName]?.ascent ?? 0.8;
    const points = [0, a.width * v.scale].flatMap((along) =>
      [ascent, ascent - 1].map((up) => [
        m[4] + (along * m[0]) / len + up * m[2],
        m[5] + (along * m[1]) / len + up * m[3],
      ]),
    );
    parts.push({
      text: a.str,
      x: Math.min(...points.map((p) => p[0])),
      right: Math.max(...points.map((p) => p[0])),
      y: Math.min(...points.map((p) => p[1])),
      bottom: Math.max(...points.map((p) => p[1])),
      h,
    });
  }
  parts.sort((a, b) => a.y - b.y || a.x - b.x);
  const rows: Line[][] = [];
  for (const part of parts) {
    const row = rows.at(-1);
    // A small math glyph can sit above or below the rest of its line.
    const sameRow = row?.some((other) => {
      const smaller = Math.min(other.h, part.h);
      const larger = Math.max(other.h, part.h);
      if (Math.abs(other.y - part.y) < Math.max(2, smaller * 0.37)) return true;
      const overlap =
        Math.min(other.bottom, part.bottom) - Math.max(other.y, part.y);
      const gap = Math.max(other.x - part.right, part.x - other.right);
      return (
        smaller < larger * 0.86 && overlap > smaller * 0.45 && gap <= larger
      );
    });
    if (sameRow) row.push(part);
    else rows.push([part]);
  }
  const lines: Line[] = [];
  for (const row of rows) {
    let current: Line | undefined;
    for (const part of row.sort((a, b) => a.x - b.x)) {
      const gap = current ? part.x - current.right : Infinity;
      if (!current || gap > Math.max(10, part.h * 1.45) || gap < -part.h) {
        current = { ...part };
        lines.push(current);
      } else {
        current.text +=
          (gap > part.h * 0.09 && !/\s$/.test(current.text) ? " " : "") +
          part.text;
        current.right = Math.max(current.right, part.right);
        current.bottom = Math.max(current.bottom, part.bottom);
      }
    }
  }
  const mid = v.width / 2;
  const left = lines.filter(
    (l) => l.x < mid * 0.6 && l.right > mid * 0.65 && l.right < mid + 3,
  ).length;
  const right = lines.filter(
    (l) => l.x >= mid - 4 && l.x < mid * 1.25 && l.right > mid * 1.4,
  ).length;
  const crossing = lines.filter(
    (l) => l.x < mid - 10 && l.right > mid + 10,
  ).length;
  return {
    page,
    width: v.width,
    height: v.height,
    lines,
    split: Math.min(left, right) >= 3 && crossing < left + right,
  };
}
const layouts = new WeakMap<PDFDocumentProxy, Map<number, Promise<Layout>>>();
function layout(doc: PDFDocumentProxy, n: number) {
  let pages = layouts.get(doc);
  if (!pages) layouts.set(doc, (pages = new Map()));
  if (!pages.has(n)) {
    if (pages.size >= 48) pages.delete(pages.keys().next().value);
    pages.set(
      n,
      pageLayout(doc, n).catch((e) => {
        pages.delete(n);
        throw e;
      }),
    );
  }
  return pages.get(n)!;
}
const destinations = new WeakMap<
  PDFDocumentProxy,
  ReturnType<PDFDocumentProxy["getDestinations"]>
>();
function names(doc: PDFDocumentProxy) {
  let p = destinations.get(doc);
  if (!p) {
    p = doc.getDestinations();
    destinations.set(doc, p);
  }
  return p;
}
function samePage(a: any, b: any) {
  return (
    a === b ||
    (!!a && !!b && a.num != null && a.num === b.num && a.gen === b.gen)
  );
}
function xy(data: any[], l: Layout) {
  const v = l.page.getViewport({ scale: 1 }),
    view = v.viewBox;
  const how = data[1]?.name;
  if (
    how === "FitR" &&
    data.slice(2, 6).length === 4 &&
    data.slice(2, 6).every(Number.isFinite)
  ) {
    const [x1, y1, x2, y2] = v.convertToViewportRectangle(data.slice(2, 6));
    return {
      x: (x1 + x2) / 2,
      y: (y1 + y2) / 2,
      width: Math.abs(x2 - x1),
      height: Math.abs(y2 - y1),
    };
  }
  const [x, y] = v.convertToViewportPoint(
    (how === "XYZ" || how === "FitR" ? data[2] : null) ?? view[0],
    (how === "XYZ"
      ? data[3]
      : how === "FitR"
        ? data[5]
        : ["FitH", "FitBH"].includes(how)
          ? data[2]
          : null) ?? view[3],
  );
  return { x, y };
}
function bounds(l: Layout, x: number) {
  const half = l.width / 2;
  return !l.split
    ? [0, l.width]
    : x >= half - 3
      ? [half - 4, l.width]
      : [0, half];
}
function column(l: Layout, b: number[]) {
  return l.lines.filter((line) => line.x >= b[0] - 2 && line.x < b[1] - 3);
}
function textLines(lines: Line[]) {
  return lines
    .map((l) => l.text.trim())
    .join(" ")
    .replace(/-\s+(?=\p{Ll})/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}
function isCaption(line: Line, hit: Reference) {
  const m = line.text.match(caption);
  return (
    m &&
    family(m[1]) === hit.kind &&
    (!hit.number || canon(m[2]) === canon(hit.number))
  );
}
function printedEquation(line: Line) {
  const text = line.text.replace(/\s+/g, "");
  const match = equationNumber.exec(text);
  if (
    match &&
    (match.index === 0 || /[=≃≈∑∫]/.test(text.slice(0, match.index)))
  )
    return match[1].replace(/^([A-Z])[lI]$/, (_, prefix) => prefix + "1");
}

function sourceRegion(l: Layout, box: number[]) {
  const v = l.page.getViewport({scale:1}), [x0,y0,x1,y1] = v.viewBox;
  const points = [v.convertToPdfPoint(box[0],box[1]), v.convertToPdfPoint(box[2],box[3])];
  const xs = points.map(p => (p[0]-x0)/(x1-x0)), ys = points.map(p => (y1-p[1])/(y1-y0));
  return [Math.min(...xs),Math.min(...ys),Math.max(...xs),Math.max(...ys)].map(v => Math.min(1,Math.max(0,v)));
}
async function centeredExcerpt(
  l: Layout,
  page: number,
  point: { x: number; y: number; width?: number; height?: number },
  signal: AbortSignal,
  tag?: Line,
  equation = false,
  number?: string,
): Promise<ReferencePreview> {
  const [left, right] =
    point.width > l.width / 2
      ? [0, l.width]
      : bounds(l, tag ? (tag.x + tag.right) / 2 : point.x);
  const center = Math.max(
    0,
    Math.min(l.height, tag ? (tag.y + tag.bottom) / 2 : point.y),
  );
  const height = Math.max(
    (point.height || 0) + 12,
    Math.min(l.height * 0.32, (right - left) * 0.44),
  );
  // Keep the target centered even near a page edge; PDF.js paints the surrounding margin white.
  const image = await excerptImage(
    l,
    [left, center - height / 2, right, center + height / 2],
    false,
    signal,
  );
  return {
    kind: equation ? "equation" : "destination",
    number,
    page,
    y: center / l.height,
    text: "",
    image: image?.image,
    region: equation ? sourceRegion(l, [left, center-(tag?.h || 11)*1.8, right,center+(tag?.h || 11)*1.8]) : undefined,
    overview: true,
  };
}
async function excerptImage(
  l: Layout,
  box: number[],
  trim: boolean,
  signal: AbortSignal,
) {
  const [x, y, right, bottom] = box,
    w = right - x,
    h = bottom - y;
  if (w < 2 || h < 2) return;
  const scale = Math.min(2.3, 1250 / w, 1250 / h),
    canvas = document.createElement("canvas");
  canvas.width = Math.ceil(w * scale);
  canvas.height = Math.ceil(h * scale);
  const ctx = canvas.getContext("2d", { willReadFrequently: trim })!;
  const render = l.page.render({
    canvas,
    canvasContext: ctx,
    viewport: l.page.getViewport({ scale }),
    transform: [1, 0, 0, 1, -x * scale, -y * scale],
    background: "white",
  });
  const cancel = () => render.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (signal.aborted) cancel();
    await render.promise;
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener("abort", cancel);
  }
  if (!trim) return { image: canvas.toDataURL("image/png"), top: y };
  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  let x0 = canvas.width,
    x1 = 0,
    y0 = canvas.height,
    y1 = 0;
  for (let row = 0; row < canvas.height; row++) {
    let count = 0,
      mn = canvas.width,
      mx = 0;
    for (let col = 0; col < canvas.width; col++) {
      const p = (row * canvas.width + col) * 4;
      if (Math.min(pixels[p], pixels[p + 1], pixels[p + 2]) < 214) {
        count++;
        mn = Math.min(mn, col);
        mx = col;
      }
    }
    if (count > 2) {
      x0 = Math.min(x0, mn);
      x1 = Math.max(x1, mx);
      y0 = Math.min(y0, row);
      y1 = row;
    }
  }
  if (x1 - x0 < 8 || y1 - y0 < 8) return;
  x0 = Math.max(0, x0 - 6);
  y0 = Math.max(0, y0 - 6);
  const result = document.createElement("canvas");
  result.width = Math.min(canvas.width - x0, x1 - x0 + 7);
  result.height = Math.min(canvas.height - y0, y1 - y0 + 7);
  result.getContext("2d")!.drawImage(canvas, -x0, -y0);
  return { image: result.toDataURL("image/png"), top: y + y0 / scale,
    region:sourceRegion(l,[x+x0/scale,y+y0/scale,x+(x0+result.width)/scale,y+(y0+result.height)/scale]) };
}
async function figurePreview(
  l: Layout,
  n: number,
  line: Line,
  hit: Reference,
  signal: AbortSignal,
): Promise<ReferencePreview> {
  const box = bounds(l, line.x);
  if (line.x < l.width / 2 - 8 && line.right > l.width / 2 + 8) {
    box[0] = 0;
    box[1] = l.width;
  }
  const lines = column(l, box),
    idx = lines.indexOf(line),
    cap = [line];
  for (const part of lines.slice(idx + 1, idx + 14)) {
    const prev = cap.at(-1);
    if (
      part.y - prev.bottom > Math.max(4, prev.h * 0.7) ||
      part.y < prev.y + 2 ||
      caption.test(part.text) ||
      part.h > line.h * 1.22 ||
      (hit.kind === "table" && part.text.trim().split(/\s+/).length < 3)
    )
      break;
    cap.push(part);
  }
  const prose = (p: Line) =>
    p.text.length >= 38 &&
    p.right - p.x > (box[1] - box[0]) * 0.55 &&
    /\p{L}{3}/u.test(p.text);
  const above = lines.slice(0, idx).filter(prose).at(-1);
  const top = Math.max(l.height * 0.045, above ? above.bottom + 3 : 0);
  const capEnd = cap.at(-1).bottom;
  const next = lines.find(
    (p) => p.y > capEnd + 4 && (prose(p) || caption.test(p.text)),
  );
  const up = [box[0] + 3, top, box[1] - 3, line.y - 2];
  const down = [
    box[0] + 3,
    capEnd + 2,
    box[1] - 3,
    Math.min(l.height * 0.96, next?.y - 2 || l.height * 0.96),
  ];
  let crop: Awaited<ReturnType<typeof excerptImage>>;
  for (const region of hit.kind === "table" ? [down, up] : [up, down]) {
    if (region[3] - region[1] < l.height * 0.04) continue;
    crop = await excerptImage(l, region, true, signal);
    if (crop) break;
  }
  return {
    kind: hit.kind,
    number: hit.number || line.text.match(caption)?.[2],
    page: n,
    y: Math.min(line.y, crop?.top ?? line.y) / l.height,
    text: textLines(cap),
    image: crop?.image,
    region: crop?.region,
  };
}
function bibText(l: Layout, line: Line, nextY?: number) {
  const lines = column(l, bounds(l, line.x)),
    idx = lines.indexOf(line),
    entry = [line];
  for (const p of lines.slice(idx + 1)) {
    const prev = entry.at(-1);
    if (p.y <= line.y + 1) continue;
    if (
      nextY != null
        ? p.y >= nextY - 1
        : bibNumber.test(p.text) ||
          p.y - prev.bottom > Math.max(6, prev.h * 0.85) ||
          (p.x <= line.x + 2 && /^(\p{Lu}[\p{L}’'-]+,|—\.)/u.test(p.text))
    )
      break;
    if (entry.length >= 24 || p.y > l.height * 0.965) break;
    entry.push(p);
  }
  return textLines(entry);
}

function tidyBibliography(text: string) {
  const accents: Record<string,string> = {"´":"\u0301","¨":"\u0308","^":"\u0302","ˇ":"\u030c","˜":"\u0303"};
  return text.replace(/(\p{L})\s+([´¨^ˇ˜])(?=\s*\p{L})/gu, "$1$2").replace(/([´¨^ˇ˜])\s*(\p{L})/gu, (_, accent, letter) => (letter + accents[accent]).normalize("NFC"))
    .replace(/(\p{L})\s+([\u0300-\u036f])/gu, "$1$2").normalize("NFC")
    .replace(/\s+([,.;:)])/g, "$1").replace(/([/-])\s+(?=[\p{L}\d])/gu, "$1");
}

function bibliographyColumns(l: Layout) {
  const markers = l.lines.filter(line => /^\s*\[\d+\]|^\s*\d+[.)]\s/.test(line.text));
  const left = markers.some(line => line.x < l.width * .32);
  const right = markers.find(line => line.x > l.width * .46 && line.x < l.width * .69);
  const cut = left && right ? right.x - right.h * .6 : Infinity;
  const sorted = (rows: Line[]) => {
    const result: Line[][] = [];
    for (const line of rows.filter(v => v.y < l.height * .969).sort((a,b) => a.y-b.y || a.x-b.x)) {
      const row = result.at(-1);
      if (row && Math.abs(line.y-row[0].y) < Math.max(2, Math.min(line.h,row[0].h)*.52)) row.push(line);
      else result.push([line]);
    }
    return result.flatMap(row => row.sort((a,b) => a.x-b.x));
  };
  return [sorted(l.lines.filter(v => v.x < cut)), ...(Number.isFinite(cut) ? [sorted(l.lines.filter(v => v.x >= cut))] : [])];
}

// A bibliography entry can change font several times on one baseline or continue in
// the next column or page. Use printed entry numbers as the boundaries.
async function numberedEntry(doc: PDFDocumentProxy, page: number, label: string, signal: AbortSignal) {
  const l = await layout(doc,page);
  const cols = bibliographyColumns(l);
  const isStart = (line: Line) => line.text.match(bibNumber)?.slice(1).includes(label);
  const col = cols.findIndex(lines => lines.some(isStart));
  if (col < 0) return;
  const initial = cols[col], at = initial.findIndex(isStart), first = initial[at];
  const parts = [first];
  const collect = (lines: Line[], continuation: boolean) => {
    let prev = continuation ? undefined : parts.at(-1);
    for (const v of lines) {
      if (/^\d+$/.test(v.text.trim()) && (v.y < l.height*.08 || v.y > l.height*.9)) continue;
      if (bibNumber.test(v.text) || /^(?:references|bibliography|appendix|acknowledg[e]?ments?)\b/i.test(v.text)) return true;
      if (prev && v.y-prev.bottom > Math.max(14,prev.h*1.45)) return true;
      if (parts.length >= 100) return true;
      parts.push(v); prev=v;
    }
    return false;
  };
  let done = collect(initial.slice(at+1),false);
  if (!done && cols[col+1]) done = collect(cols[col+1],true);
  if (!done && page+1 < doc.numPages) {
    signal.throwIfAborted();
    const next = bibliographyColumns(await layout(doc,page+1))[0];
    const nextTag = next.find(v => bibNumber.test(v.text));
    if (nextTag?.text.match(bibNumber)?.slice(1).includes(String(Number(label)+1))) collect(next,true);
  }
  return {number:label, text:tidyBibliography(textLines(parts)), page, y:first.y/l.height};
}

function storedTarget(nav: ReadingNavigation | undefined, hit: Reference) {
  if (!nav) return;
  const candidates = nav.targets.filter(t => t.kind === hit.kind);
  const byLabel = hit.number && candidates.filter(t => canonicalLabel(t.label) === canonicalLabel(hit.number) ||
    (hit.kind === "figure" && t.label.startsWith(hit.number + "(")));
  if (byLabel?.length)
    return byLabel.sort((a, b) => (b.priority || 0) - (a.priority || 0))[0];

}

function authorPreview(hit: Reference, nav?: ReadingNavigation): ReferencePreview | undefined {
  if (!hit.author) return;
  const first = canonicalLabel(hit.author);
  const candidates = (nav?.targets || []).filter(t => t.kind === "citation" &&
    canonicalLabel(t.author || t.label.split(/\s+/)[0]) === first);
  if (!candidates.length) return;
  const selected: Target[] = [], missing: string[] = [];
  for (const year of hit.years || [hit.year]) {
    const matching = candidates.filter(t => {
      const printed = t.label.match(/(?:17|18|19|20)\d{2}[a-z]?\b/i)?.[0]?.toLowerCase() || t.year;
      return printed && (printed === year || (year.length === 4 && printed.slice(0,4) === year));
    });
    const withNames = matching.filter(t => (hit.coauthors || []).every(name =>
      canonicalLabel(t.text || t.quote).includes(canonicalLabel(name)) ||
      t.aliases?.some(a => canonicalLabel(a).includes(canonicalLabel(name)))));
    const entries = withNames.length ? withNames : matching.filter(t => /^[.‐–—-]+\s/.test(t.quote) && matching.length === 1);
    if (entries.length) selected.push(...entries);
    else missing.push([hit.author, year].join(" "));
  }
  if (selected.length === 1 && !missing.length)
    return { kind: "citation", number: selected[0].label, page: selected[0].page, y: selected[0].y, text: selected[0].text || selected[0].quote };
  const rows = [...new Set(selected.length ? selected : candidates)];
  return {kind:"citation", number:hit.literal, page:rows[0].page, y:rows[0].y, text:"",
    entries:rows.map(t => ({number:t.label, text:t.text || t.quote, page:t.page, y:t.y})), missing,
    alternatives:!selected.length, search:missing.length ? hit.author : undefined};
}

async function storedPreview(doc: PDFDocumentProxy, t: Target, nav: ReadingNavigation, signal: AbortSignal): Promise<ReferencePreview> {
  if (t.kind === "citation" && /^\d+$/.test(t.label)) {
    const entry = await numberedEntry(doc, t.page, t.label, signal);
    if (entry) return {kind:"citation", ...entry};
  }
  if (t.kind === "citation" || t.kind === "section")
    return { kind: t.kind, number: t.label, page: t.page, y: t.y, text: t.text || t.title || t.quote };
  let l = await layout(doc, t.page);
  signal.throwIfAborted();
  if (!l.lines.length && nav.ocr[t.page]?.length) {
    l = { ...l, lines: nav.ocr[t.page].map(({text, box: [x, y, r, b]}) => ({
      text, x: x * l.width, right: r * l.width, y: y * l.height, bottom: b * l.height, h: (b-y)*l.height,
    })) };
  }
  const quote = canonicalLabel(t.quote);
  const line = l.lines.filter(p => {
    const v = canonicalLabel(p.text);
    return v && (v === quote || (v.length > 5 && (v.startsWith(quote) || quote.startsWith(v))));
  }).sort((a,b) => Math.hypot(a.y / l.height - t.y, a.x / l.width - t.x) -
                      Math.hypot(b.y / l.height - t.y, b.x / l.width - t.x))[0];
  if (line && t.kind !== "equation")
    return figurePreview(l, t.page, line, { kind: t.kind, number: t.label, key: t.quote }, signal);
  const crop = await centeredExcerpt(l, t.page, {x: t.x*l.width, y: t.y*l.height}, signal, line, t.kind === "equation", t.label);
  return { ...crop, kind: t.kind, text: t.kind === "equation" ? "" : t.quote };
}

async function citationGroup(doc: PDFDocumentProxy, hit: Reference, signal: AbortSignal, nav?: ReadingNavigation): Promise<ReferencePreview> {
  const ranges = hit.ranges;
  const all = new Map<number, { number: string; text: string; page: number; y: number }>();
  const wanted = (n: number) => ranges.some(([lo, hi]) => lo <= n && n <= hi);
  for (const t of nav?.targets || []) {
    if (t.kind === "citation" && /^\d+$/.test(t.label) && wanted(+t.label))
      all.set(+t.label, { number: t.label, text: t.text || t.quote, page: t.page, y: t.y });
  }
  const complete = () => ranges.every(([a,b]) =>
    b-a < all.size && Array.from({length:b-a+1}, (_,i) => a+i).every(n => all.has(n)));
  if (!complete()) {
    // Read each bibliography page just once, even for a long range.
    for (let n = doc.numPages - 1; n >= 0 && !complete(); n--) {
      signal.throwIfAborted();
      const l = await layout(doc, n);
      for (const p of l.lines) {
        const match = p.text.match(bibNumber);
        if (!match || p.text.slice(match[0].length).trim().length < 3) continue;
        const num = Number(match[1] || match[2]);
        if (wanted(num) && !all.has(num))
          all.set(num, {number:String(num), text:bibText(l, p), page:n, y:p.y/l.height});
      }
    }
  }
  if (hit.dest && hit.number && !all.has(+hit.number)) {
    const native = await resolveReference(doc, {...hit, ranges: undefined}, signal, nav);
    if (native?.text) all.set(+hit.number, {number:hit.number, text:native.text, page:native.page, y:native.y});
  }
  for (const [number, entry] of all) {
    signal.throwIfAborted();
    const printed = await numberedEntry(doc, entry.page, entry.number, signal);
    if (printed) all.set(number, printed);
  }
  const ordered = [...all.keys()].sort((a,b) => a-b), entries = ordered.map(n => all.get(n));
  const gaps: string[] = [];
  const gap = (lo: number, hi: number) => gaps.push(lo === hi ? String(lo) : lo + "–" + hi);
  for (const [lo, hi] of ranges) {
    let next = lo;
    for (const n of ordered) {
      if (n < next || n > hi) continue;
      if (next < n) gap(next, n-1);
      next = n+1;
    }
    if (next <= hi) gap(next, hi);
  }
  return { kind:"citation", number:hit.literal, page:entries[0]?.page ?? -1, y:entries[0]?.y ?? 0, text:"", entries, missing:gaps,
    search:gaps.length ? gaps[0].split("–")[0] : undefined };
}

export async function resolveReference(
  doc: PDFDocumentProxy,
  hit: Reference,
  signal: AbortSignal,
  navigation?: ReadingNavigation,
): Promise<ReferencePreview | null> {
  signal.throwIfAborted();
  if (hit.ranges) return citationGroup(doc, hit, signal, navigation);
  let dest =
    typeof hit.dest === "string"
      ? await doc.getDestination(hit.dest)
      : hit.dest;
  if (!dest && (hit.kind === "figure" || hit.kind === "table") && hit.number)
    dest = await doc.getDestination(hit.kind + "." + hit.number);
  if (!dest && hit.kind === "equation" && hit.number)
    dest = await doc.getDestination("equation." + hit.number);
  if (dest?.[0] != null) {
    const n =
      typeof dest[0] === "number" ? dest[0] : await doc.getPageIndex(dest[0]);
    const l = await layout(doc, n),
      point = xy(dest, l);
    signal.throwIfAborted();
    const lines = column(l, bounds(l, point.x));
    const closest = (list: Line[]) =>
      list.reduce<Line | undefined>(
        (best, p) =>
          !best || Math.abs(p.y - point.y) < Math.abs(best.y - point.y)
            ? p
            : best,
        undefined,
      );
    const fig = closest(l.lines.filter((p) => isCaption(p, hit)));
    if (fig) return figurePreview(l, n, fig, hit, signal);
    if (hit.kind === "equation" || hit.kind === "destination") {
      const tags = l.lines.filter((line) => printedEquation(line));
      const number = hit.number?.toLowerCase();
      const exact =
        number &&
        closest(
          tags.filter((line) => printedEquation(line).toLowerCase() === number),
        );
      const nearby = closest(lines.filter((line) => printedEquation(line)));
      const tag =
        exact ||
        (nearby && Math.abs(nearby.y - point.y) <= Math.max(26, nearby.h * 3)
          ? nearby
          : undefined);
      if (tag || hit.kind === "equation")
        return centeredExcerpt(
          l,
          n,
          point,
          signal,
          tag,
          true,
          tag ? printedEquation(tag) : hit.number,
        );
    }
    if (hit.kind === "destination") {
      const nearby = closest(
        lines.filter((p) => caption.test(p.text) || bibNumber.test(p.text)),
      );
      if (nearby && Math.abs(nearby.y - point.y) < Math.max(18, nearby.h * 2)) {
        const m = nearby.text.match(caption);
        if (m)
          return figurePreview(
            l,
            n,
            nearby,
            { ...hit, kind: family(m[1]), number: m[2] },
            signal,
          );
        hit = {
          ...hit,
          kind: "citation",
          number: nearby.text.match(bibNumber).slice(1).find(Boolean),
        };
      }
    }
    if (hit.kind === "citation") {
      if (hit.number && /^\d+$/.test(hit.number)) {
        const entry = await numberedEntry(doc, n, hit.number, signal);
        if (entry) return {kind:"citation", ...entry};
      }
      const numbered =
        hit.number &&
        lines.find((p) =>
          p.text.match(bibNumber)?.slice(1).includes(hit.number),
        );
      const line =
        numbered ||
        closest(lines.filter((p) => p.y >= point.y - 4)) ||
        closest(lines);
      if (line) {
        const b = bounds(l, point.x),
          all = await names(doc);
        const following = Object.entries(all)
          .filter(
            ([name, d]) =>
              /^(cite|bib|ref)[.:_-]/i.test(name) && samePage(d[0], dest[0]),
          )
          .map(([, d]) => xy(d, l))
          .filter(
            (p) =>
              p.y > line.y + line.h * 0.5 && p.x >= b[0] - 3 && p.x < b[1] - 3,
          )
          .sort((a, b) => a.y - b.y)[0];
        return {
          kind: "citation",
          number: hit.number,
          page: n,
          y: line.y / l.height,
          text: bibText(l, line, following?.y),
        };
      }
    }
    return centeredExcerpt(l, n, point, signal);
  }
  const authors = authorPreview(hit, navigation);
  if (authors) return authors;
  const stored = storedTarget(navigation, hit);
  if (stored) return storedPreview(doc, stored, navigation, signal);
  // PDFs without link annotations still have searchable captions and bibliography labels.
  for (let i = 0; i < doc.numPages; i++) {
    signal.throwIfAborted();
    const n = hit.kind === "citation" ? doc.numPages - 1 - i : i;
    const l = await layout(doc, n);
    if (hit.kind === "figure" || hit.kind === "table") {
      const line = l.lines.find(
        (p) =>
          isCaption(p, hit) &&
          p.text.replace(caption, "").trim().length > 3 &&
          !/^\s*(?:fig(?:ure)?|table)\.?\s*\w+\s+(?:shows?|illustrates?|presents?|is|we)\b/i.test(
            p.text,
          ),
      );
      if (line) return figurePreview(l, n, line, hit, signal);
    } else if (hit.kind === "equation" && hit.number) {
      const tag = l.lines.find(
        (line) =>
          (printedEquation(line)?.toLowerCase() === hit.number.toLowerCase() ||
           printedEquation(line)?.toLowerCase() === hit.number.toLowerCase() + "a"),
      );
      if (tag) return centeredExcerpt(l, n, tag, signal, tag, true, hit.number);
    } else if (hit.kind === "citation") {
      const line = l.lines.find((p) =>
        hit.number
          ? p.text.match(bibNumber)?.slice(1).includes(hit.number) &&
            p.text.replace(bibNumber, "").trim().length > 4
          : hit.author &&
            canon(p.text.replace(bibNumber, "")).startsWith(
              canon(hit.author),
            ) &&
            (/[,(]\s*(?:[A-Z]\.\s*|\d{4})/.test(p.text) || bibNumber.test(p.text)) && p.text.includes(hit.year),
      );
      if (line)
        return {
          kind: "citation",
          number: hit.number,
          page: n,
          y: line.y / l.height,
          text: bibText(l, line),
        };
    }
  }
  const search = hit.author || hit.literal || hit.number;
  return search ? { kind: hit.kind, number: hit.number || hit.literal, page: -1, y: 0, text: "", search } : null;
}
