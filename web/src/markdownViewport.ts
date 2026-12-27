import type { EditorView } from "@codemirror/view";
import type { MarkdownIt } from "markdown-it";

// Markdown-it maps are zero-based, with an exclusive end. Only mark document
// previews, not chat messages. Prefer leaf blocks so their extents don't overlap.
export function markdownLines(md: MarkdownIt) {
  md.core.ruler.push("atlas_source_lines", ({ env, tokens }) => {
    const offset = env?.sourceLine;
    if (typeof offset !== "number") return;
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      // Tight lists omit the paragraph tag. Put its range on the item.
      const block = token.type === "list_item_open" && tokens[i + 1]?.hidden
        ? tokens[i + 1] : token;
      if (token.hidden || !block.map ||
          !/^(paragraph_open|heading_open|tr_open|code_block|fence|hr)$/.test(block.type)) continue;
      token.attrSet("data-md-line", String(offset + block.map[0]));
      token.attrSet("data-md-end", String(offset + block.map[1]));
    }
  });
}

type Pane = EditorView | HTMLElement;
type Anchor = { ratio: number; line?: number };
const clamp = (n: number) => Math.max(0, Math.min(1, n));
const inset = 12;

// Use a fractional source line, not a pixel offset. Long wrapped paragraphs,
// formulas and code blocks can have very different heights in the two views.
function mapBlocks(root: HTMLElement, value: number, toLine: boolean) {
  const blocks = root.querySelectorAll<HTMLElement>("[data-md-line]");
  if (!blocks.length) return;
  const top = root.getBoundingClientRect().top - root.scrollTop;
  let lo = 0, hi = blocks.length;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1, block = blocks[mid];
    const start = toLine ? block.getBoundingClientRect().top - top : +block.dataset.mdLine;
    if (start <= value) lo = mid;
    else hi = mid;
  }
  const block = blocks[lo], rect = block.getBoundingClientRect();
  const start = +block.dataset.mdLine, end = +block.dataset.mdEnd;
  const y = rect.top - top;
  const next = blocks[lo + 1];
  // Treat whitespace between blocks separately from the text inside them.
  if (next && value >= (toLine ? y + rect.height : end)) {
    const gap = next.getBoundingClientRect().top - rect.bottom;
    const lines = +next.dataset.mdLine - end;
    if (gap > 0 && lines > 0) return toLine
      ? end + clamp((value - y - rect.height) / gap) * lines
      : y + rect.height + clamp((value - end) / lines) * gap;
  }
  return toLine
    ? start + clamp((value - y) / Math.max(1, rect.height)) * (end - start)
    : y + clamp((value - start) / Math.max(1, end - start)) * rect.height;
}

function editorBlock(view: EditorView, value: number, toLine: boolean) {
  const doc = view.state.doc;
  // A just-unhidden editor can still report the padding it measured while
  // hidden. Using that cached documentTop loses a few pixels on every switch.
  const content = view.contentDOM;
  const padding = parseFloat(content.ownerDocument.defaultView!.getComputedStyle(content).paddingTop);
  const top = content.getBoundingClientRect().top + padding * view.scaleY
    - view.scrollDOM.getBoundingClientRect().top + view.scrollDOM.scrollTop;
  const block = toLine
    ? view.lineBlockAtHeight(Math.max(0, value - top))
    : view.lineBlockAt(doc.line(Math.max(1, Math.min(doc.lines, Math.floor(value) + 1))).from);
  const start = doc.lineAt(block.from).number - 1;
  const lines = doc.lineAt(block.to).number - start;
  return toLine
    ? start + clamp((value - top - block.top) / Math.max(1, block.height)) * lines
    : top + block.top + clamp((value - start) / lines) * block.height;
}

function scroller(pane: Pane) {
  return "scrollDOM" in pane ? pane.scrollDOM : pane;
}

// The literature notepad uses a textarea. Measure its wrapped lines only
// during a toggle without touching the live field, its selection or its undo.
function textareaBlock(field: HTMLTextAreaElement, value: number, toLine: boolean) {
  const style = getComputedStyle(field), mirror = document.createElement("div");
  Object.assign(mirror.style, {
    position: "fixed", top: "0", left: "0", visibility: "hidden", pointerEvents: "none",
    width: field.clientWidth + "px", boxSizing: "border-box", padding: style.padding,
    font: style.font, lineHeight: style.lineHeight, letterSpacing: style.letterSpacing,
    tabSize: style.tabSize, whiteSpace: style.whiteSpace, overflowWrap: style.overflowWrap,
    wordBreak: style.wordBreak,
  });
  field.value.split("\n").forEach((text, i) => {
    const line = document.createElement("div");
    line.dataset.mdLine = String(i);
    line.dataset.mdEnd = String(i + 1);
    line.textContent = text || "\u200b";
    mirror.append(line);
  });
  document.body.append(mirror);
  try { return mapBlocks(mirror, value, toLine); }
  finally { mirror.remove(); }
}

function translate(pane: Pane, value: number, toLine: boolean) {
  if ("scrollDOM" in pane) return editorBlock(pane, value, toLine);
  return pane.tagName === "TEXTAREA"
    ? textareaBlock(pane as HTMLTextAreaElement, value, toLine)
    : mapBlocks(pane, value, toLine);
}

// One handoff per explicit mode change. Nothing follows the cursor or measures
// the document on scroll, and explicit jumps (search, citations) remain separate.
export class MarkdownViewport {
  private pending?: Anchor;
  private rendered: HTMLElement | null = null;
  private restored = new WeakMap<HTMLElement, { top: number; height: number; anchor: Anchor }>();
  private frame?: number;

  capture(editor?: Pane | null) {
    if (this.frame != null) cancelAnimationFrame(this.frame);
    const pane = this.rendered ?? editor;
    this.pending = undefined;
    if (!pane) return;
    const el = scroller(pane);
    if (!el.clientHeight) return;
    // A preview can collapse blank lines or fit entirely in one screen.
    // If it hasn't moved, return the original anchor without rounding again.
    const previous = this.restored.get(el);
    if (previous && previous.top === el.scrollTop && previous.height === el.scrollHeight) {
      this.pending = previous.anchor;
      return;
    }
    const max = el.scrollHeight - el.clientHeight;
    const ratio = el.scrollTop <= 1 ? 0 : el.scrollTop >= max - 1 ? 1 : el.scrollTop / max;
    this.pending = { ratio, line: ratio > 0 && ratio < 1 ? translate(pane, el.scrollTop + inset, true) : undefined };
  }

  restore(pane?: Pane | null) {
    const anchor = this.pending;
    if (!pane || !anchor) return false;
    this.pending = undefined;
    const el = scroller(pane);
    const target = () => {
      const y = anchor.line == null ? undefined : translate(pane, anchor.line, false);
      return y == null ? anchor.ratio * (el.scrollHeight - el.clientHeight) : y - inset;
    };
    // Flush the initial CodeMirror measurement before using wrapped line heights.
    if ("scrollDOM" in pane) pane.lineBlockAtHeight(0);
    el.scrollTop = target();
    if ("scrollDOM" in pane) {
      // CodeMirror estimates off-screen heights until it mounts the target lines.
      this.frame = requestAnimationFrame(() => {
        this.frame = undefined;
        if (el.isConnected && el.clientHeight) {
          pane.lineBlockAtHeight(el.scrollTop);
          el.scrollTop = target();
        }
      });
    } else if (el.tagName !== "TEXTAREA") {
      this.restored.set(el, { top: el.scrollTop, height: el.scrollHeight, anchor });
    }
    return true;
  }

  attach = (pane: HTMLDivElement | null) => {
    this.rendered = pane;
    if (pane) this.restore(pane);
  };
}
