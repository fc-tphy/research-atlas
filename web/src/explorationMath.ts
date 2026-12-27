import { EditorState, StateField, type Range } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  WidgetType,
  type DecorationSet,
} from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import katex from "katex";

// Decorations are only a view. Moving the caret into a formula always exposes
// the exact Markdown, including unknown macros, for ordinary editing and undo.
class Formula extends WidgetType {
  constructor(
    readonly tex: string,
    readonly block: boolean,
  ) {
    super();
  }
  eq(other: Formula) {
    return other.tex === this.tex && other.block === this.block;
  }
  toDOM(view: EditorView) {
    const el = document.createElement("span");
    el.className = "ex-formula" + (this.block ? " display" : "");
    el.title = this.tex;
    try {
      katex.render(this.tex, el, {
        displayMode: this.block,
        trust: false,
        maxSize: 10,
        maxExpand: 1000,
        throwOnError: true,
      });
    } catch (e) {
      el.classList.add("invalid");
      el.textContent = this.tex;
      el.title = String(e);
    }
    el.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const anchor = view.posAtDOM(el) + 1;
      view.dispatch({
        selection: { anchor: Math.min(anchor, view.state.doc.length) },
      });
      view.focus();
    });
    return el;
  }
}
function decorations(state: EditorState) {
  const text = state.doc.toString();
  const tree = syntaxTree(state);
  const items: Range<Decoration>[] = [];
  const selected = state.selection.ranges;
  const markTypes: Record<string, string> = {
    StrongEmphasis: "ex-strong",
    Emphasis: "ex-em",
    InlineCode: "ex-inline-code",
    QuoteMark: "ex-quote-mark",
  };
  tree.iterate({
    enter(node) {
      if (node.name === "FencedCode" || node.name === "CodeBlock") return false;
      const cls = markTypes[node.name];
      if (cls && node.to > node.from)
        items.push(Decoration.mark({ class: cls }).range(node.from, node.to));
      if (node.name === "QuoteMark") {
        const line = state.doc.lineAt(node.from);
        if (line.from === node.from)
          items.push(
            Decoration.line({ class: "ex-quote-line" }).range(line.from),
          );
      }
    },
  });
  for (const match of text.matchAll(/==[^=\n]+?==/g)) {
    const from = match.index!;
    if (!tree.resolveInner(from, 1).type.is("Paragraph")) continue;
    items.push(Decoration.mark({ class: "ex-highlight" }).range(from, from + match[0].length));
  }
  const pattern =
    /^(#{1,6})[ \t]+|(?<!\\)(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([^\n]+?)\\\)|\$(?![\s$])([^$\n]+?)\$)/gm;
  for (const match of text.matchAll(pattern)) {
    const from = match.index!,
      to = from + match[0].length;
    let node = tree.resolveInner(from, 1);
    while (
      node.parent &&
      !/^(InlineCode|FencedCode|CodeBlock|HTMLBlock|URL)$/.test(node.name)
    )
      node = node.parent;
    if (node.parent) continue;
    if (match[1]) {
      items.push(
        Decoration.line({ class: "ex-heading ex-h" + match[1].length }).range(
          from,
        ),
      );
      items.push(Decoration.mark({ class: "ex-hash" }).range(from, to));
      continue;
    }
    if (selected.some((s) => s.from <= to && s.to >= from)) continue;
    const widget = new Formula(
      match[2] ?? match[3] ?? match[4] ?? match[5],
      !!(match[2] || match[3]),
    );
    items.push(Decoration.replace({ widget }).range(from, to));
  }
  return Decoration.set(items, true);
}
export const naturalEditing = StateField.define<DecorationSet>({
  create: decorations,
  update: (value, tr) =>
    tr.docChanged || (tr.selection && tr.state.selection.main.empty)
      ? decorations(tr.state)
      : value,
  provide: (field) => EditorView.decorations.from(field),
});
