import { StateField, type EditorState, type Range } from "@codemirror/state";
import {
  EditorView,
  Decoration,
  WidgetType,
  type DecorationSet,
} from "@codemirror/view";
import { isolateHistory } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import { markdownLanguage } from "@codemirror/lang-markdown";
import { sourceLabel, sourceLocation } from "./noteCitation";
import { fileURL, tr } from "./ExplorationCommon";
import type { Row } from "./shared";
import { citationsIn, inCode } from "./explorationReferences";
import { notePdf } from "./notePdf";

function bounds(rects: number[][]) {
  return rects.reduce(
    ([l, t, r, b], p) => [
      Math.min(l, p[0]),
      Math.min(t, p[1]),
      Math.max(r, p[2]),
      Math.max(b, p[3]),
    ],
    [1, 1, 0, 0],
  );
}

export function citationMarkdown(src, pick, kind?: string) {
  const page = pick.pdf_page_index;
  const section = page ?? pick.section ?? 0;
  const visual =
    page != null &&
    (kind === "equation" || pick.location === "region" || !pick.quote);
  const label = sourceLabel(
    page != null ? "page" : src.format === "epub" ? "chapter" : "section",
    pick.printed_page_label || section + 1,
  ).replace(/[\[\]\r\n]/g, " ");
  const rects = pick.rects?.length
    ? (visual ? [bounds(pick.rects)] : pick.rects).map((r) =>
        r.map((n) => +n.toFixed(5)),
      )
    : undefined;
  const tag = encodeURIComponent(
    JSON.stringify(
      page != null
        ? {
            pdf_page_index: page,
            rects,
            coordinates: "pdf-normalized",
            ...(visual ? { location: "region" } : {}),
          }
        : { section, offset: pick.offset, quote: pick.quote?.slice(0, 110) },
    ),
  )
    .replaceAll(")", "%29")
    .replaceAll("(", "%28");
  const quote =
    !visual && pick.quote
      ? pick.quote
          .trim()
          .split(/\r?\n/)
          .map((line) => "> " + line.replace(/([\\\x60*_[\]<>$!])/g, "\\$1"))
          .join("\n") + "\n\n"
      : "";
  return {
    label,
    md:
      "\n\n" +
      quote +
      "[" +
      label +
      "](#source/" +
      src.id +
      "/" +
      tag +
      ")\n\n",
  };
}

// Both the Markdown preview and the live editor use the original document.
// A plain text link remains usable if the original has become unavailable.
export function showReference(link: HTMLAnchorElement, base: string, names: Record<string, string> = {}) {
  const hash = link.getAttribute("href") || "";
  const [, id, encoded] = hash.split("/");
  if (!/^source_[a-f0-9]+$/.test(id) || !encoded) return;
  let point;
  try {
    point = JSON.parse(decodeURIComponent(encoded));
  } catch {
    return;
  }
  const title = link.dataset.originalLabel ?? link.textContent;
  link.dataset.originalLabel = title;
  link.classList.add("ex-reference");
  const prefix = names[id] && sourceLocation(title) ? names[id] + " · " : "";
  link.title = prefix + title;
  link.textContent = prefix + (sourceLocation(title)?.short || title);
  const box = point?.rects?.[0];
  if (
    point?.location !== "region" ||
    !Number.isSafeInteger(point.pdf_page_index) ||
    !Array.isArray(box) ||
    box.length !== 4 ||
    !box.every((n) => Number.isFinite(n) && n >= 0 && n <= 1) ||
    box[2] <= box[0] ||
    box[3] <= box[1]
  )
    return;
  const crop = document.createElement("span");
  crop.className = "note-pdf-object";
  link.prepend(crop);
  link.classList.add("ex-visual");
  const dispose = notePdf(
    crop,
    fileURL(base, { id }),
    point.pdf_page_index,
    box,
  );
  return () => {
    dispose();
    crop.remove();
  };
}

// A pasted image has a stable source id. Recover a truncated legacy link only
// inside this project, and only if the remaining prefix is unambiguous.
function imageMatches(text: string, ids: string[]) {
  const pattern =
    /!\[([^\]\n]*)\]\(#image\/(source_[a-f0-9]{8,20})(\)|(?=[ \t]*\r?$))/gm;
  return Array.from(text.matchAll(pattern), (m) => {
    const [raw, label, prefix] = m;
    const matches = ids.filter((key) => key.startsWith(prefix));
    const id = matches.length === 1 ? matches[0] : "";
    const fixed = id ? "![" + label + "](#image/" + id + ")" : raw;
    return { raw, label, id, fixed, from: m.index! };
  });
}

export function previewImages(text: string, ids: string[]) {
  // Rendering never writes a repair into a user's file, including code samples.
  let body = text;
  const repairs = imageMatches(text, ids).filter((m) => m.raw !== m.fixed);
  if (!repairs.length) return body;
  const tree = markdownLanguage.parser.parse(text);
  for (const m of repairs.reverse()) {
    if (!inCode(tree, m.from))
      body =
        body.slice(0, m.from) + m.fixed + body.slice(m.from + m.raw.length);
  }
  return body;
}

function figureControls(
  view: EditorView,
  el: HTMLElement,
  raw: string,
  fixed = raw,
) {
  function action(label: string, next: string, glyph: string) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "ex-figure-action";
    button.title = label;
    button.ariaLabel = label;
    button.textContent = glyph;
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const start = view.posAtDOM(el, 0);
      const from = [start, start - raw.length].find(
        (i) => i >= 0 && view.state.sliceDoc(i, i + raw.length) === raw,
      );
      if (from == null) return;
      view.dispatch({
        changes: { from, to: from + raw.length, insert: next },
        selection: { anchor: from + next.length },
        userEvent: next ? "input" : "delete",
        annotations: isolateHistory.of("full"),
      });
      view.focus();
    });
    return button;
  }
  const tools = document.createElement("span");
  tools.className = "ex-figure-tools";
  if (raw !== fixed) {
    const label = tr("Repair link", "修复链接");
    tools.append(action(label, fixed, label));
  }
  tools.append(action(tr("Remove from note", "从笔记移除"), "", "×"));
  el.append(tools);
}

class ImageWidget extends WidgetType {
  constructor(
    readonly base: string,
    readonly image: ReturnType<typeof imageMatches>[number],
    readonly open: (hash: string) => void,
  ) {
    super();
  }
  eq(other: ImageWidget) {
    return (
      this.base === other.base &&
      this.image.raw === other.image.raw &&
      this.image.id === other.image.id
    );
  }
  toDOM(view: EditorView) {
    const { id, raw, fixed, label } = this.image;
    const el = document.createElement("span");
    el.className = "ex-note-image";
    const link = document.createElement("a");
    const unavailable = () => {
      link.textContent =
        (label || tr("Image", "图片")) +
        " · " +
        tr("Image unavailable", "图片不可用");
      link.removeAttribute("href");
      view.requestMeasure();
    };
    if (id) {
      const img = document.createElement("img");
      img.alt = label;
      img.addEventListener("load", () => view.requestMeasure());
      img.addEventListener("error", unavailable);
      img.src = fileURL(this.base, { id });
      link.title = tr("Open image", "打开图片");
      link.href = "#image/" + id;
      link.addEventListener("mousedown", (e) => e.preventDefault());
      link.addEventListener("click", (e) => {
        e.preventDefault();
        this.open("#image/" + id);
      });
      link.append(img);
    } else unavailable();
    el.append(link);
    figureControls(view, el, raw, fixed);
    return el;
  }
}

// CodeMirror may reuse a DOM node across equal widgets after editing.
const disposers = new WeakMap<HTMLElement, () => void>();
class SourceWidget extends WidgetType {
  constructor(
    readonly base: string,
    readonly label: string,
    readonly hash: string,
    readonly names: Record<string, string>,
    readonly raw: string,
    readonly open: (hash: string) => void,
  ) {
    super();
  }
  eq(other: SourceWidget) {
    return (
      other.hash === this.hash &&
      other.names[this.hash.split("/")[1]] === this.names[this.hash.split("/")[1]] &&
      other.label === this.label &&
      other.base === this.base
    );
  }
  toDOM(view: EditorView) {
    const link = document.createElement("a");
    link.href = this.hash;
    link.textContent = this.label;
    link.addEventListener("mousedown", (e) => e.preventDefault());
    link.addEventListener("click", (e) => {
      e.preventDefault();
      this.open(this.hash);
    });
    const dispose = showReference(link, this.base, this.names);
    if (dispose) {
      const box = document.createElement("span");
      box.className = "ex-crop";
      box.append(link);
      figureControls(view, box, this.raw);
      disposers.set(box, dispose);
      return box;
    }
    return link;
  }
  destroy(dom: HTMLElement) {
    disposers.get(dom)?.();
    disposers.delete(dom);
  }
}

export function sourceLinks(
  base: string,
  open: (hash: string) => void,
  images: string[],
  names: Record<string, string> = {},
) {
  function build(state: EditorState) {
    const items: Range<Decoration>[] = [];
    const tree = syntaxTree(state);
    const text = state.doc.toString();
    for (const image of imageMatches(text, images)) {
      if (inCode(tree, image.from)) continue;
      const block = state.doc.lineAt(image.from).text === image.raw;
      const widget = new ImageWidget(base, image, open);
      items.push(
        Decoration.replace({ widget, block }).range(
          image.from,
          image.from + image.raw.length,
        ),
      );
    }
    for (const { label, hash, from } of citationsIn(text, tree)) {
      const raw = "[" + label + "](" + hash + ")";
      const widget = new SourceWidget(base, label, hash, names, raw, open);
      const block = state.doc.lineAt(from).text === raw;
      items.push(Decoration.replace({ widget, block }).range(from, from + raw.length));
    }
    return Decoration.set(items, true);
  }
  return StateField.define<DecorationSet>({
    create: build,
    update: (value, tr) => (tr.docChanged ? build(tr.state) : value),
    provide: (field) => [
      EditorView.decorations.from(field),
      EditorView.atomicRanges.of((v) => v.state.field(field)),
    ],
  });
}
