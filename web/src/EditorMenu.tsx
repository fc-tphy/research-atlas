import React, { useLayoutEffect, useMemo, useRef } from "react";
import { EditorView } from "@codemirror/view";
import {
  undo,
  redo,
  undoDepth,
  redoDepth,
  selectAll,
  copyLineDown,
  deleteLine,
  isolateHistory,
  indentLess,
  indentMore,
  selectLine,
  moveLineDown,
  moveLineUp,
} from "@codemirror/commands";
import { openSearchPanel, gotoLine } from "@codemirror/search";
import { sourceLanguage, languageNames } from "./researchLanguages";
import { tr } from "./writingUtils";
import { fileChatAction, useDesk, type EntryAction } from "./workspaceUI";

export type EditorActions = (view: EditorView) => EntryAction[];
type Context = {
  language: string;
  // Context is resolved at the cursor, e.g. inside a fenced Python block.
  resolve?: (view: EditorView) => string | undefined;
  actions?: EditorActions;
  activate?: (view: EditorView) => void;
  script?: boolean;
};
const mac = /Mac|iPhone|iPad/.test(navigator.platform);
const mod = mac ? "⌘" : "Ctrl+";
const desktop = navigator.userAgent.includes("AtlasDesktop/");

function Options({
  items,
  rect,
  label,
  close,
}: {
  items: EntryAction[];
  rect: DOMRect;
  label: string;
  close: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = ref.current!;
    const x =
      rect.right + node.offsetWidth + 6 < innerWidth
        ? rect.right - 2
        : rect.left - node.offsetWidth + 2;
    node.style.left =
      Math.max(6, Math.min(x, innerWidth - node.offsetWidth - 6)) + "px";
    node.style.top =
      Math.max(6, Math.min(rect.top - 4, innerHeight - node.offsetHeight - 6)) +
      "px";
  }, [rect]);
  return (
    <div
      ref={ref}
      role="menu"
      aria-label={label}
      className="resource-menu editor-menu"
    >
      {items.map((item) => (
        <button
          role="menuitem"
          key={item.label}
          disabled={item.disabled}
          data-divider={item.divider || undefined}
          onClick={() => {
            close();
            item.run?.();
          }}
        >
          {item.label}
          {item.shortcut && <kbd aria-hidden="true">{item.shortcut}</kbd>}
        </button>
      ))}
    </div>
  );
}
export function moreActions(label: string, items: EntryAction[]): EntryAction {
  return {
    label,
    submenu: true,
    preview: (rect, close) => <Options {...{ items, rect, label, close }} />,
  };
}
function surround(view: EditorView, before: string, after: string) {
  const { state } = view;
  const { from, to } = state.selection.main;
  const value = state.sliceDoc(from, to);
  view.dispatch({
    changes: { from, to, insert: before + value + after },
    selection: { anchor: from + before.length, head: to + before.length },
    scrollIntoView: true,
    annotations: isolateHistory.of("full"),
    userEvent: "input",
  });
}
function toggle(view: EditorView, marker: string, end?: string) {
  const { doc, selection } = view.state;
  const { from, to, empty } = selection.main;
  const first = doc.lineAt(from),
    last = doc.lineAt(empty ? to : to - 1);
  if (end) {
    const a = empty ? first.from : from,
      b = empty ? last.to : to;
    const value = doc.sliceString(a, b);
    const inside =
      value.startsWith(marker) &&
      value.endsWith(end) &&
      value.length >= marker.length + end.length;
    const outside =
      !inside &&
      a >= marker.length &&
      doc.sliceString(a - marker.length, a) === marker &&
      doc.sliceString(b, b + end.length) === end;
    const text = inside ? value.slice(marker.length, -end.length) : value;
    const insert = inside || outside ? text : marker + text + end;
    const start = outside ? a - marker.length : a;
    view.dispatch({
      changes: { from: start, to: outside ? b + end.length : b, insert },
      selection: { anchor: start, head: start + insert.length },
      annotations: isolateHistory.of("full"),
      userEvent: "input",
    });
    return;
  }
  const lines = [];
  for (let n = first.number; n <= last.number; n++) {
    const line = doc.line(n);
    if (!line.text.trim() && first.number !== last.number) continue;
    const pos = marker === "*" ? 0 : line.text.search(/\S|$/);
    lines.push({ from: line.from + pos, body: line.text.slice(pos) });
  }
  const strip = lines.every((x) => x.body.startsWith(marker));
  view.dispatch({
    changes: lines.map(({ from, body }) =>
      strip
        ? {
            from,
            to: from + marker.length + Number(body[marker.length] === " "),
          }
        : { from, insert: marker + " " },
    ),
    annotations: isolateHistory.of("full"),
    userEvent: "input",
  });
}
// Only change whitespace. JSON.parse + stringify would round large integers,
// drop duplicate keys, and reorder numeric keys in research data.
function formatJson(view: EditorView) {
  const { state } = view;
  const sel = state.selection.main;
  const from = sel.empty ? 0 : sel.from,
    to = sel.empty ? state.doc.length : sel.to;
  const text = state.sliceDoc(from, to);
  try {
    JSON.parse(text);
  } catch (e) {
    const match = /position (\d+)/.exec(String(e));
    if (match)
      view.dispatch({
        selection: { anchor: from + Math.min(Number(match[1]), text.length) },
        scrollIntoView: true,
      });
    message(view, String(e));
    return;
  }
  let depth = 0,
    previous = "",
    out = "";
  const indent = () => "\n" + "  ".repeat(depth);
  for (const [token] of text.matchAll(
    /"(?:[^"\\]|\\.)*"|[{}\[\],:]|[^\s{}\[\],:"]+/g,
  )) {
    if (token === "}" || token === "]") {
      depth--;
      if (previous !== "{" && previous !== "[") out += indent();
    } else if (previous === "{" || previous === "[" || previous === ",")
      out += indent();
    out += token === ":" ? ": " : token;
    if (token === "{" || token === "[") depth++;
    previous = token;
  }
  if (text.endsWith("\n")) out += "\n";
  view.dispatch({ changes: { from, to, insert: out }, userEvent: "input" });
}
function message(view: EditorView, text: string) {
  const node = document.createElement("div");
  node.className = "editor-notice";
  node.setAttribute("role", "status");
  node.textContent = text;
  view.dom.append(node);
  setTimeout(() => node.remove(), 4000);
}
type Pair = [string, string?];
const comments: Record<string, Pair> = {
  python: ["#"],
  sage: ["#"],
  cadabra: ["#"],
  julia: ["#"],
  r: ["#"],
  shell: ["#"],
  javascript: ["//"],
  c: ["//"],
  cpp: ["//"],
  fortran: ["!"],
  latex: ["%"],
  wolfram: ["(*", "*)"],
  form: ["*"],
  maxima: ["/*", "*/"],
  octave: ["%"],
  toml: ["#"],
  yaml: ["#"],
  markdown: ["<!--", "-->"],
  sql: ["--"],
  html: ["<!--", "-->"],
  css: ["/*", "*/"],
  xml: ["<!--", "-->"],
  lua: ["--"],
};
const aliases: Record<string, string> = {
  md: "markdown",
  qmd: "markdown",
  rmd: "markdown",
  yml: "yaml",
  ts: "javascript",
  tsx: "javascript",
  jsx: "javascript",
  ir: "r",
  htm: "html",
  svg: "xml",
  wolframlanguage: "wolfram",
  wolframengine: "wolfram",
  ipykernel: "python",
  wf: "wolfram",
  nb: "wolfram",
  cnb: "json",
  ipynb: "json",
  zsh: "shell",
  h: "c",
  hpp: "cpp",
  f77: "fortran",
  m: "octave",
  matlab: "octave",
  sty: "latex",
  tikz: "latex",
  pgf: "latex",
  dtx: "latex",
  ins: "latex",
  bbx: "latex",
  cbx: "latex",
  lbx: "latex",
  cls: "latex",
  ltx: "latex",
  bibtex: "bib",
  python3: "python",
};
function languageTools(view: EditorView, context: Context) {
  const ext = (context.resolve?.(view) || context.language)
    .toLowerCase()
    .replace(/^\./, "");
  const lang =
    sourceLanguage(ext) || (Object.hasOwn(aliases, ext) ? aliases[ext] : ext);
  const toolName = (
    {
      ts: "TypeScript",
      tsx: "TSX",
      jsx: "JSX",
      m: "MATLAB / Octave",
      matlab: "MATLAB",
      markdown: "Markdown",
      md: "Markdown",
      qmd: "Quarto",
      rmd: "R Markdown",
      bib: "BibTeX",
      bibtex: "BibTeX",
      lua: "Lua",
      svg: "SVG",
    } as Record<string, string>
  )[ext];
  const wrap = (label: string, left: string, right = ""): EntryAction => ({
    label,
    run: () => surround(view, left, right),
  });
  const cmd = (name: string) => wrap(name + "(…)", name + "(", ")");
  const wl = (name: string) => wrap(name + "[…]", name + "[", "]");
  const tex = (name: string) =>
    wrap("\\" + name + "{…}", "\\" + name + "{", "}");
  const insert = (
    label: string,
    text: string,
    indent = false,
  ): EntryAction => ({
    label,
    run: () => {
      const line = view.state.doc.lineAt(view.state.selection.main.head);
      const prefix = indent ? line.text.match(/^[ \t]*/)?.[0] || "" : "";
      view.dispatch({
        changes: { from: line.from, insert: prefix + text + "\n" },
        annotations: isolateHistory.of("full"),
        userEvent: "input",
      });
    },
  });
  const tools: EntryAction[] = [];
  switch (lang) {
    case "python":
      tools.push(
        cmd("print"),
        cmd("type"),
        cmd("len"),
        cmd("help"),
        cmd("dir"),
        wrap("with … as …:", "with ", " as value:\n    "),
        insert(tr("Insert breakpoint", "插入断点"), "breakpoint()", true),
      );
      break;
    case "wolfram":
      tools.push(
        ...[
          "Simplify",
          "FullSimplify",
          "Expand",
          "Factor",
          "N",
          "TraditionalForm",
          "TeXForm",
        ].map(wl),
      );
      break;
    case "maxima":
      tools.push(
        cmd("ratsimp"),
        cmd("factor"),
        cmd("expand"),
        cmd("float"),
        cmd("tex"),
      );
      break;
    case "sage":
      tools.push(
        cmd("factor"),
        cmd("expand"),
        cmd("show"),
        cmd("latex"),
        cmd("numerical_approx"),
      );
      break;
    case "cadabra":
      tools.push(
        cmd("canonicalise"),
        cmd("eliminate_metric"),
        cmd("rename_dummies"),
        cmd("collect_terms"),
        cmd("distribute"),
      );
      break;
    case "form":
      tools.push(
        insert(tr("Insert sort barrier", "插入排序指令"), ".sort"),
        insert(tr("Print expressions", "插入表达式打印指令"), "Print +s;"),
        wrap("Local F = …;", "Local F = ", ";"),
      );
      break;
    case "julia":
      tools.push(
        wrap("@show …", "@show "),
        cmd("typeof"),
        cmd("size"),
        cmd("display"),
        wrap("begin … end", "begin\n", "\nend"),
      );
      break;
    case "r":
      tools.push(
        cmd("str"),
        cmd("summary"),
        cmd("head"),
        cmd("plot"),
        cmd("print"),
      );
      break;
    case "javascript":
      tools.push(
        cmd("console.log"),
        cmd("console.table"),
        cmd("JSON.stringify"),
        wrap("typeof (…)", "typeof (", ")"),
      );
      break;
    case "shell":
      tools.push(
        wrap(tr("Quote as a string", "加双引号"), '"', '"'),
        wrap(tr("Command substitution", "命令替换"), "$(", ")"),
        wrap(tr("Parameter expansion", "参数展开"), "$" + "{", "}"),
        insert(tr("Check exit status", "输出退出状态"), "echo $?"),
      );
      break;
    case "c":
      tools.push(
        wrap("sizeof(…)", "sizeof(", ")"),
        wrap("assert(…);", "assert(", ");"),
        wrap("#include <…>", "#include <", ">"),
      );
      break;
    case "cpp":
      tools.push(
        wrap("std::cout << …", "std::cout << ", " << '\\n';"),
        cmd("std::move"),
        wrap("static_assert(…);", "static_assert(", ");"),
        wrap("#include <…>", "#include <", ">"),
      );
      break;
    case "fortran":
      tools.push(
        wrap("print *, …", "print *, "),
        cmd("shape"),
        cmd("size"),
        cmd("allocated"),
      );
      break;
    case "octave":
      tools.push(cmd("disp"), cmd("size"), cmd("class"), cmd("plot"));
      break;
    case "lua":
      tools.push(
        cmd("print"),
        cmd("type"),
        cmd("tostring"),
        wrap("do … end", "do\n", "\nend"),
      );
      break;
    case "sql":
      tools.push(
        wrap("SELECT … FROM", "SELECT ", " FROM "),
        wrap("WHERE (…)", "WHERE (", ")"),
        cmd("COUNT"),
        wrap("DISTINCT …", "DISTINCT "),
      );
      break;
    case "html":
      tools.push(
        wrap("<strong>", "<strong>", "</strong>"),
        wrap("<a>", '<a href="">', "</a>"),
        wrap("<code>", "<code>", "</code>"),
      );
      break;
    case "xml":
      tools.push(
        wrap("CDATA", "<![CDATA[", "]]>"),
        wrap(tr("Attribute value", "属性值"), '"', '"'),
      );
      if (ext === "svg") tools.push(wrap("<g>", "<g>", "</g>"));
      break;
    case "css":
      tools.push(
        cmd("var"),
        cmd("calc"),
        wrap("@media", "@media (min-width: 640px) {\n", "\n}"),
      );
      break;
    case "markdown":
      tools.push(
        wrap(tr("Bold", "加粗"), "**", "**"),
        wrap(tr("Italics", "斜体"), "*", "*"),
        wrap(tr("Inline code", "行内代码"), "\x60", "\x60"),
        wrap(tr("Code block", "代码块"), "\x60\x60\x60\n", "\n\x60\x60\x60"),
        wrap(tr("Link", "链接"), "[", "]()"),
        wrap(tr("Inline math", "行内公式"), "$", "$"),
        wrap(tr("Display math", "独立公式"), "$$\n", "\n$$"),
      );
      if (ext === "qmd" || ext === "rmd") {
        for (const engine of ext === "qmd"
          ? ["python", "r", "julia"]
          : ["r", "python"]) {
          tools.push(
            wrap(
              tr("Code chunk", "代码块") + " · " + engine,
              "\x60\x60\x60{" + engine + "}\n",
              "\n\x60\x60\x60",
            ),
          );
        }
      }
      break;
    case "latex":
      tools.push(
        ...["textbf", "emph", "cite", "ref", "label", "mathbb", "mathcal"].map(
          tex,
        ),
        wrap(
          tr("Equation", "公式环境"),
          "\\begin{equation}\n",
          "\n\\end{equation}",
        ),
        wrap(tr("Inline math", "行内公式"), "\\(", "\\)"),
      );
      break;
    case "bib":
      tools.push(
        wrap(tr("Protect capitalization", "保留大小写"), "{", "}"),
        wrap(
          "@article",
          "@article{",
          ",\n  author = {},\n  title = {},\n  year = {}\n}",
        ),
        wrap("doi = {…}", "doi = {", "},"),
      );
      break;
    case "json":
      tools.push(
        {
          label: tr("Format JSON", "格式化 JSON"),
          run: () => formatJson(view),
        },
        wrap(tr("Array", "数组"), "[", "]"),
        wrap(tr("Object", "对象"), "{", "}"),
      );
      break;
    case "yaml":
      tools.push(
        wrap(tr("Sequence item", "列表项"), "- "),
        wrap(tr("Block scalar", "多行文本"), "|\n  "),
      );
      break;
    case "toml":
      tools.push(
        wrap(tr("Table", "表"), "[", "]"),
        wrap(tr("Array of tables", "表数组"), "[[", "]]"),
      );
      break;
  }
  const comment = Object.hasOwn(comments, lang) ? comments[lang] : undefined;
  const actions: EntryAction[] = [];
  if (comment)
    actions.push({
      label: tr("Toggle comment", "切换注释"),
      run: () => toggle(view, ...comment),
    });
  if (
    context.script &&
    [
      "py",
      "pyw",
      "cdb",
      "sage",
      "r",
      "jl",
      "js",
      "mjs",
      "cjs",
      "ts",
      "sh",
      "m",
    ].includes(context.language.toLowerCase().replace(/^\./, "")) &&
    comment
  )
    actions.push(
      insert(
        tr("Start cell at this line", "从当前行开始新单元"),
        comment[0] + " %%",
      ),
    );
  if (tools.length)
    actions.push(
      moreActions(
        (toolName ||
          languageNames[lang] ||
          { markdown: "Markdown", bib: "BibTeX" }[lang] ||
          lang.toUpperCase()) + tr(" tools", " 工具"),
        tools,
      ),
    );
  return actions;
}
function menuActions(view: EditorView, context: Context): EntryAction[] {
  const { state } = view;
  const locked = state.readOnly || !state.facet(EditorView.editable);
  const selected = state.selection.ranges.some((r) => !r.empty);
  const run = (fn: () => void) => () => {
    if (!view.dom.isConnected) return;
    view.focus();
    fn();
  };
  const copy =
    (cut = false) =>
    async () => {
      const text = selected
        ? state.selection.ranges
            .map((r) => state.sliceDoc(r.from, r.to))
            .join("\n")
        : state.doc.lineAt(state.selection.main.head).text + "\n";
      try {
        await navigator.clipboard.writeText(text);
        if (
          cut &&
          view.dom.isConnected &&
          state.doc === view.state.doc &&
          state.selection.eq(view.state.selection)
        ) {
          if (!selected) deleteLine(view);
          else
            view.dispatch({
              ...state.replaceSelection(""),
              annotations: isolateHistory.of("full"),
              userEvent: "delete.cut",
            });
        }
      } catch {
        message(
          view,
          tr("Use the keyboard shortcut to copy.", "请使用快捷键复制。"),
        );
      }
    };
  const paste = async () => {
    // The desktop app uses a trusted click and the native Paste command.
    if (desktop) return;
    try {
      const text = await navigator.clipboard.readText();
      if (
        text &&
        view.dom.isConnected &&
        state.doc === view.state.doc &&
        state.selection.eq(view.state.selection)
      )
        view.dispatch({
          ...state.replaceSelection(text),
          scrollIntoView: true,
          userEvent: "input.paste",
        });
    } catch {
      message(view, tr("Paste with " + mod + "V", "请按 " + mod + "V 粘贴"));
    }
  };
  const hasText =
    selected || (state.selection.ranges.length === 1 && state.doc.length > 0);
  const actions: EntryAction[] = [
    {
      label: selected ? tr("Cut", "剪切") : tr("Cut line", "剪切当前行"),
      shortcut: mod + "X",
      disabled: locked || !hasText,
      run: copy(true),
    },
    {
      label: selected ? tr("Copy", "复制") : tr("Copy line", "复制当前行"),
      shortcut: mod + "C",
      disabled: !hasText,
      run: copy(),
    },
    {
      label: tr("Paste", "粘贴"),
      shortcut: mod + "V",
      disabled: locked,
      nativePaste: desktop,
      run: paste,
    },
    {
      label: tr("Select all", "全选"),
      shortcut: mod + "A",
      run: () => selectAll(view),
    },
    {
      label: tr("Undo", "撤销"),
      shortcut: mod + "Z",
      disabled: locked || !undoDepth(state),
      run: () => undo(view),
      divider: true,
    },
    {
      label: tr("Redo", "重做"),
      shortcut: mac ? "⇧⌘Z" : "Ctrl+Shift+Z",
      disabled: locked || !redoDepth(state),
      run: () => redo(view),
    },
    {
      label: locked ? tr("Find", "查找") : tr("Find and replace", "查找与替换"),
      run: () => openSearchPanel(view),
    },
  ];
  const extra = context.actions?.(view) || [];
  if (extra.length)
    actions.push({ ...extra[0], divider: true }, ...extra.slice(1));
  const lines: EntryAction[] = [
    { label: tr("Go to line…", "跳到行…"), run: () => gotoLine(view) },
    { label: tr("Select line", "选中整行"), run: () => selectLine(view) },
  ];
  if (!locked) {
    lines.push(
      {
        label: tr("Duplicate line", "复制当前行到下方"),
        run: () => copyLineDown(view),
      },
      { label: tr("Move line up", "上移一行"), run: () => moveLineUp(view) },
      {
        label: tr("Move line down", "下移一行"),
        run: () => moveLineDown(view),
      },
      { label: tr("Indent", "增加缩进"), run: () => indentMore(view) },
      { label: tr("Outdent", "减少缩进"), run: () => indentLess(view) },
    );
    actions.push(...languageTools(view, context));
  }
  actions.push(moreActions(tr("Lines and indentation", "行与缩进"), lines));
  return actions.map((a) => (a.run ? { ...a, run: run(a.run) } : a));
}

// One stable extension. Read current handlers only on invocation so typing,
// focus changes and notebook execution never reinstall editor state.
export function useEditorMenu(context: Context) {
  const desk = useDesk();
  const latest = useRef(context);
  latest.current = context;
  const setMenu = desk?.setMenu;
  return useMemo(
    () =>
      EditorView.domEventHandlers({
        contextmenu(e, view) {
          if (!setMenu || e.defaultPrevented) return false;
          e.preventDefault();
          e.stopPropagation();
          const location =
            e.clientX || e.clientY
              ? view.posAtCoords({ x: e.clientX, y: e.clientY })
              : null;
          const sel = view.state.selection;
          if (
            location != null &&
            !sel.ranges.some((r) => location >= r.from && location <= r.to)
          )
            view.dispatch({ selection: { anchor: location } });
          view.focus();
          latest.current.activate?.(view);
          const rect = view.coordsAtPos(view.state.selection.main.head);
          const pointer = !!(e.clientX || e.clientY);
          const actions = menuActions(view, latest.current);
          // Keep the immutable view state while the menu has focus. Avoid
          // copying a large selection just to open the context menu.
          const state = view.state;
          const ranges = state.selection.ranges.filter(r => !r.empty);
          const send = fileChatAction(desk, view.contentDOM, ranges.length
            ? () => ranges.map(r => state.sliceDoc(r.from, r.to)).join("\n") : "");
          if (send) actions.splice(2, 0, send);
          setMenu({
            editor: true,
            origin: view.contentDOM,
            x: pointer ? e.clientX : rect?.left || 0,
            y: pointer ? e.clientY : rect?.bottom || 0,
            actions,
          });
          return true;
        },
      }),
    [setMenu],
  );
}
