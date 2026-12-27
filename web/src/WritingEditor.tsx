import React, { useMemo, useRef, useState, useLayoutEffect } from "react";
import { useEditorMenu } from "./EditorMenu";
import CodeMirror from "@uiw/react-codemirror";
import { EditorView, keymap, Decoration, WidgetType } from "@codemirror/view";
import { EditorState, Prec, StateEffect, StateField } from "@codemirror/state";
import {
  foldService,
  foldedRanges,
  unfoldEffect,
} from "@codemirror/language";
import type { FileMatches } from "./WritingFind";
import { fileLanguage } from "./fileLanguage";
import { extension, isTexSource } from "./fileTypes";
import { snippetCompletion, acceptCompletion } from "@codemirror/autocomplete";
import { toggleLineComment, indentWithTab } from "@codemirror/commands";
import { vim } from "@replit/codemirror-vim";
import { emacs } from "@replit/codemirror-emacs";
import katex from "katex";
import { acquireSourceFile, pdfFrame, publishPdfFrame } from "./pdfDocument";
import { tr, outline, toUnit } from "./writingUtils";

const mathCommands =
  "mathbb mathcal frac sqrt sum int prod left right nabla alpha beta gamma chi psi rho delta sigma omega begin end item chapter section subsection textbf emph textit underline equation ref eqref label cite citep citet includegraphics input include usepackage newcommand footnote caption".split(
    " ",
  );
const environments =
  "document itemize enumerate figure table tabular equation align align* abstract theorem proof".split(
    " ",
  );
function completions(ctx, texts) {
  const all = Object.values(texts).join("\n");
  const command = ctx.matchBefore(
    /\\(?:begin|(?:eq|auto)?ref|cite\w*|input|includegraphics)\{[^{}]*$/,
  );
  if (command) {
    const name = command.text.split("{")[0].slice(1);
    const options =
      name === "begin"
        ? environments
        : name.startsWith("cite")
          ? Array.from(all.matchAll(/@\w+\s*\{\s*([^,\s]+)/g), (m) => m[1])
          : name.endsWith("ref")
            ? outline(texts)
                .filter((x) => x.label)
                .map((x) => x.text)
            : Object.keys(texts);
    return {
      from: command.from + name.length + 2,
      options: options.map((label) => ({ label, type: "reference" })),
    };
  }
  const before = ctx.matchBefore(/\\[a-zA-Z]*$/);
  if (!before) return null;
  const macros = Array.from(
    all.matchAll(/\\(?:re)?newcommand\{\\(\w+)\}/g),
    (m) => m[1],
  );
  return {
    from: before.from + 1,
    options: [...new Set([...mathCommands, ...macros])]
      .map((label) => ({ label, type: "function" }))
      .concat(
        environments.map((label) =>
          snippetCompletion(
            "begin{" + label + "}\n\t#{}\n\\end{" + label + "}",
            { label, type: "snippet", detail: "environment" },
          ),
        ) as any,
      ),
  };
}
function fold(state, from, to) {
  const line = state.sliceDoc(from, to),
    env = line.match(/\\begin\{([^}]+)}/);
  if (env) {
    const i = state.sliceDoc(to).indexOf("\\end{" + env[1] + "}");
    if (i > 1) return { from: to, to: to + i };
  }
  if (/^\s*\\(?:chapter|(?:sub)*section)\b/.test(line)) {
    const end = state
      .sliceDoc(to)
      .search(/\n\s*\\(?:chapter|(?:sub)*section|end\{document\})/);
    if (end > 1) return { from: to, to: to + end };
  }
  return null;
}
class AuthorCursor extends WidgetType {
  constructor(readonly author: string) {
    super();
  }
  eq(other: AuthorCursor) {
    return other.author === this.author;
  }
  toDOM() {
    const node = document.createElement("span");
    node.className = "wa-author-cursor";
    node.title = this.author;
    return node;
  }
}
function useAtlasDark() {
  const query = useMemo(() => matchMedia("(prefers-color-scheme: dark)"), []);
  const check = () => {
    const theme = document.documentElement.dataset.theme;
    return theme === "dark" || (theme === "system" && query.matches);
  };
  const [dark, setDark] = useState(check);
  useLayoutEffect(() => {
    const refresh = () => setDark(check());
    const observer = new MutationObserver(refresh);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    query.addEventListener("change", refresh);
    refresh();
    return () => {
      observer.disconnect();
      query.removeEventListener("change", refresh);
    };
  }, [query]);
  return dark;
}
const sourceSetup = {
  lineNumbers: true,
  foldGutter: true,
  highlightActiveLine: true,
  bracketMatching: true,
  closeBrackets: true,
};
// Search marks live in the document layer so moving focus to the search
// input doesn't hide them. Only user navigation changes the editor selection.
const markMatches = StateEffect.define<FileMatches | null>();
const fileHighlight = StateField.define({
  create: () => Decoration.none,
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (!effect.is(markMatches)) continue;
      const hits = effect.value;
      if (!hits) return Decoration.none;
      const standard = Decoration.mark({ class: "wa-hit" });
      const current = Decoration.mark({ class: "wa-hit wa-hit-current" });
      return Decoration.set(
        hits.starts.map((at, i) =>
          (hits.index === i ? current : standard).range(at, at + hits.length),
        ),
      );
    }
    return transaction.docChanged ? Decoration.none : value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

function showMatches(view: EditorView, hits: FileMatches | null) {
  if (!hits) {
    if (view.state.field(fileHighlight, false)?.size)
      view.dispatch({ effects: markMatches.of(null) });
    return;
  }
  const from = hits.starts[hits.index],
    to = from + hits.length;
  if (hits.starts[hits.starts.length - 1] + hits.length > view.state.doc.length)
    return;
  const effects: StateEffect<unknown>[] = [markMatches.of(hits)];
  if (!view.hasFocus) {
    foldedRanges(view.state).between(from, to, (start, end) => {
      effects.push(unfoldEffect.of({ from: start, to: end }));
    });
    effects.push(EditorView.scrollIntoView(from, { y: "center" }));
  }
  view.dispatch({
    effects,
    selection: view.hasFocus ? undefined : { anchor: from, head: to },
  });
}

// A PDF jump reveals a line without focusing the editor or changing its selection.
const revealLine = StateEffect.define<{
  from: number;
  pos: number;
  end: number;
} | null>();
const sourceHighlight = StateField.define({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(revealLine)) {
        if (!effect.value) return Decoration.none;
        const { from, pos, end } = effect.value;
        const marks = [Decoration.line({ class: "wa-sync-line" }).range(from)];
        if (end > pos)
          marks.push(
            Decoration.mark({ class: "wa-sync-word" }).range(pos, end),
          );
        return Decoration.set(marks, true);
      }
    }
    return tr.docChanged ? Decoration.none : value;
  },
  provide: (field) => EditorView.decorations.from(field),
});
function showLine(
  view: EditorView,
  sync?: { line: number; column?: number; length?: number },
) {
  if (!sync?.line) {
    if (view.state.field(sourceHighlight, false)?.size)
      view.dispatch({ effects: revealLine.of(null) });
    return;
  }
  const doc = view.state.doc;
  const { from, to } = doc.line(Math.max(1, Math.min(sync.line, doc.lines)));
  const pos = Math.min(to, from + (sync.column || 0));
  const end = Math.min(to, pos + (sync.length || 0));
  const effects: StateEffect<unknown>[] = [revealLine.of({ from, pos, end })];
  foldedRanges(view.state).between(pos, end, (start, stop) => {
    effects.push(unfoldEffect.of({ from: start, to: stop }));
  });
  effects.push(EditorView.scrollIntoView(pos, { y: "center" }));
  view.dispatch({ effects });
}

export function SourceEditor({
  path,
  value,
  edit,
  cursor,
  settings,
  texts,
  jump,
  sync,
  matches,
  restore,
  viewport,
  apiRef,
  peers,
}) {
  const language = extension(path).slice(1) || "text";
  const tex = isTexSource(path);
  const editorMenu = useEditorMenu({ language });
  const atlasDark = useAtlasDark();
  const refs = useRef<any>({});
  refs.current = { cursor, texts, edit };
  const change = React.useCallback(
    (text: string) => refs.current.edit(text),
    [],
  );
  const extensions = useMemo(
    () => [
      editorMenu,
      fileLanguage(language),
      sourceHighlight,
      fileHighlight,
      tex ? foldService.of(fold) : [],
      EditorView.lineWrapping,
      tex ? EditorState.languageData.of(() => [
        {
          commentTokens: { line: "%" },
          autocomplete: (ctx) => completions(ctx, refs.current.texts),
        },
      ]) : [],
      EditorView.contentAttributes.of({
        spellcheck: settings.spell ? "true" : "false",
        lang: settings.lang,
        "aria-label": tex ? tr("LaTeX source", "LaTeX 源码") : path,
      }),
      ...(settings.keys === "vim"
        ? [vim()]
        : settings.keys === "emacs"
          ? [emacs()]
          : []),
      Prec.highest(
        keymap.of([
          { key: "Mod-/", run: toggleLineComment },
          { key: "Tab", run: acceptCompletion },
          indentWithTab,
          {
            key: "Enter",
            run(view) {
              if (!tex) return false;
              const { state } = view,
                pos = state.selection.main.head,
                line = state.doc.lineAt(pos);
              const m = state
                .sliceDoc(line.from, pos)
                .match(/\\begin\{([^}]+)\}\s*$/);
              if (!m || state.sliceDoc(pos).includes("\\end{" + m[1] + "}"))
                return false;
              view.dispatch({
                changes: { from: pos, insert: "\n  \n\\end{" + m[1] + "}" },
                selection: { anchor: pos + 3 },
              });
              return true;
            },
          },
        ]),
      ),
      EditorView.updateListener.of((v) => {
        if (v.selectionSet || v.docChanged) {
          const { from, to } = v.state.selection.main;
          refs.current.cursor(from, to);
        }
      }),
      EditorView.decorations.of((view) => {
        if (!peers.length) return Decoration.none;
        const doc = view.state.doc.toString();
        return Decoration.set(
          peers.flatMap((p) => {
            const start = toUnit(doc, p.start),
              end = toUnit(doc, p.end);
            if (start >= end)
              return [
                Decoration.widget({
                  widget: new AuthorCursor(p.name),
                  side: 1,
                }).range(start),
              ];
            return [
              Decoration.mark({
                class: "wa-peer",
                attributes: { title: p.name },
              }).range(start, end),
            ];
          }),
          true,
        );
      }),
    ],
    [editorMenu, language, tex, path, settings.keys, settings.spell, settings.lang, JSON.stringify(peers)],
  );
  useLayoutEffect(() => {
    const view = apiRef.current;
    if (!view || !jump) return;
    const pos = Math.max(0, Math.min(view.state.doc.length, jump.from));
    view.dispatch({
      selection: {
        anchor: pos,
        head: Math.min(jump.to ?? pos, view.state.doc.length),
      },
      effects: EditorView.scrollIntoView(pos, { y: "center" }),
    });
    view.focus();
  }, [jump]);
  useLayoutEffect(() => {
    if (apiRef.current?.dom.isConnected) showLine(apiRef.current, sync);
  }, [sync]);
  useLayoutEffect(() => {
    if (apiRef.current?.dom.isConnected) showMatches(apiRef.current, matches);
  }, [matches]);
  return (
    <CodeMirror
      className={"file-code wa-code wa-theme-" + settings.theme}
      height="100%"
      value={value}
      theme={
        settings.theme === "dark" || (settings.theme === "atlas" && atlasDark)
          ? "dark"
          : "light"
      }
      extensions={extensions}
      basicSetup={sourceSetup}
      onCreateEditor={(v) => {
        apiRef.current = v;
        const readingPosition = viewport?.restore(v);
        const at =
          jump || (restore && { from: restore.start, to: restore.end });
        if (at) {
          const pos = Math.min(at.from, v.state.doc.length);
          v.dispatch({
            selection: {
              anchor: pos,
              head: Math.min(at.to ?? pos, v.state.doc.length),
            },
            scrollIntoView: !!jump || !readingPosition,
          });
        }
        if (sync) showLine(v, sync);
        if (matches) showMatches(v, matches);
      }}
      onChange={change}
    />
  );
}
export function Formula({ value, source = "", display = false }) {
  const macros = {};
  for (const m of source.matchAll(
    /\\(?:re)?newcommand\{(\\[a-zA-Z]+)\}(?:\[\d+\])?\{((?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*)\}/g,
  ))
    macros[m[1]] = m[2];
  try {
    const html = katex.renderToString(value.replace(/\\label\{[^}]*\}/g, ""), {
      displayMode: display,
      throwOnError: true,
      macros,
      trust: false,
      maxExpand: 500,
      maxSize: 30,
    });
    return (
      <span className="wa-math" dangerouslySetInnerHTML={{ __html: html }} />
    );
  } catch {
    return <code>{value}</code>;
  }
}

type Block = {
  from: number;
  to: number;
  kind: string;
  raw: string;
  start: number;
  end: number;
  env?: string;
};
// All offsets point into the original UTF-16 source. Unsupported syntax remains an editable source island.
export function blocks(src: string) {
  const parts: Block[] = [];
  const special =
    /^(?:[ \t]*)(?:\\begin\{(verbatim\*?|lstlisting|minted|equation\*?|align\*?|gather\*?|tabular\*?|tikzpicture|displaymath)\}|\\(title|part|chapter|(?:sub)*section|paragraph|caption|author)\*?\{|\\(item)\b\s*|(%.*$)|\\\[|(\$\$))/gm;
  let start = 0;
  function add(from, to, kind = "text", left = 0, right = 0, env = "") {
    if (to > from)
      parts.push({
        from,
        to,
        kind,
        raw: src.slice(from, to),
        start: from + left,
        end: to - right,
        env,
      });
  }
  function plain(from, to) {
    for (const m of src.slice(from, to).matchAll(/[^\n]+|\n/g)) {
      const i = from + m.index,
        raw = m[0];
      add(
        i,
        i + raw.length,
        /^\s*$/.test(raw)
          ? "space"
          : /^\s*\\(?:begin|end|documentclass|usepackage|newcommand|renewcommand|def|maketitle|bibliography|centering|input|include\b|date|printbibliography)\b/.test(
                raw,
              )
            ? "raw"
            : "text",
      );
    }
  }
  for (let m; (m = special.exec(src));) {
    let i = m.index,
      j = special.lastIndex,
      k = j,
      kind = "raw",
      suffix = "";
    if (m[1] || m[0].endsWith("\\[") || m[5]) {
      suffix = m[1] ? "\\end{" + m[1] + "}" : m[5] ? "$$" : "\\]";
      k = src.indexOf(suffix, j);
      if (k < j) continue;
      if (m[1]?.startsWith("tabular")) {
        const spec = src
          .slice(j, k)
          .match(/^(?:\[[^\]]+\])?\{(?:[^{}]|\{[^{}]*\})*\}/);
        if (spec) {
          kind = "table";
          j += spec[0].length;
        }
      } else if (!m[1] || /^(equation|align|gather|displaymath)/.test(m[1]))
        kind = "math";
    } else if (m[2]) {
      let depth = 1;
      while (k < src.length && depth) {
        if (src[k] === "\\") k++;
        else if (src[k] === "{") depth++;
        else if (src[k] === "}") depth--;
        k++;
      }
      if (depth) continue;
      k--;
      suffix = "}";
      kind = m[2];
    } else if (m[3]) {
      k = src.indexOf("\n", j);
      if (k < 0) k = src.length;
      kind = "item";
    }
    plain(start, i);
    start = k + suffix.length;
    if (kind === "raw") add(i, start, "raw");
    else add(i, start, kind, j - i, suffix.length, m[1]);
    special.lastIndex = start;
  }
  plain(start, src.length);
  return parts;
}
function PdfFigure({
  src,
  page,
  label,
}: {
  src: string;
  page: number;
  label: string;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);
  React.useEffect(() => {
    const { file: reader, release } = acquireSourceFile(src);
    let cancelled = false;
    let task;
    setFailed(false);
    reader.promise
      .then(async (doc) => {
        if (cancelled) return;
        const p = await doc.getPage(page);
        if (cancelled || !ref.current) return;
        const canvas = ref.current;
        const size = p.getViewport({ scale: 1 });
        const viewport = p.getViewport({
          scale: 1400 / Math.max(size.width, size.height),
        });
        const frame = pdfFrame(Math.ceil(viewport.width), Math.ceil(viewport.height));
        task = p.render({ canvas: frame, viewport });
        try {
          await task.promise;
          if (!cancelled) publishPdfFrame(canvas, frame);
        } finally {
          if (frame.width) frame.width = frame.height = 0;
        }
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      })
      .finally(release);
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [src, page]);
  return (
    <>
      <canvas
        className="wa-figure-preview"
        ref={ref}
        role="img"
        aria-label={label}
        hidden={failed}
      />
      {failed && <code>{label}</code>}
    </>
  );
}

type Hit = { from: number; to: number; current: boolean };
function markedText(text: string, start: number, hits: Hit[]) {
  if (!hits?.length) return text;
  const out: React.ReactNode[] = [];
  let i = 0;
  for (const hit of hits) {
    const from = Math.max(0, hit.from - start),
      to = Math.min(text.length, hit.to - start);
    if (to <= from) continue;
    out.push(
      text.slice(i, from),
      <mark
        className={hit.current ? "wa-hit wa-hit-current" : "wa-hit"}
        key={hit.from}
      >
        {text.slice(from, to)}
      </mark>,
    );
    i = to;
  }
  out.push(text.slice(i));
  return out;
}
function Inline({ value, url, source, start, hits }) {
  const pattern =
    /\\(textbf|emph|textit|underline|cite\w*|ref|eqref|label|includegraphics)(?:\[[^\]]*\])?\{([^{}]*)\}|\$([^$\n]+)\$|\\\((.*?)\\\)/g;
  const out = [];
  let offset = 0;
  for (const m of value.matchAll(pattern)) {
    out.push(markedText(value.slice(offset, m.index), start + offset, hits));
    const x = m[2],
      name = m[1];
    const end = start + m.index + m[0].length;
    const xStart = name ? end - 1 - x.length : end;
    const label = name && markedText(x, xStart, hits);
    // Expose the source of a matched command that has no visible text.
    if (
      hits?.some(
        (h) =>
          h.from < end &&
          h.to > start + m.index &&
          (!name ||
            name === "includegraphics" ||
            h.from < xStart ||
            h.to >= end),
      )
    ) {
      out.push(
        <code key={m.index}>{markedText(m[0], start + m.index, hits)}</code>,
      );
      offset = m.index + m[0].length;
      continue;
    }
    out.push(
      <React.Fragment key={m.index}>
        {!name ? (
          <Formula value={m[3] || m[4]} source={source} />
        ) : name === "textbf" ? (
          <b>{label}</b>
        ) : name === "underline" ? (
          <u>{label}</u>
        ) : name === "textit" || name === "emph" ? (
          <em>{label}</em>
        ) : name === "includegraphics" && /\.pdf$/i.test(x) ? (
          <PdfFigure
            src={url(x)}
            label={x}
            page={Number(m[0].match(/\bpage\s*=\s*(\d+)/)?.[1] || 1)}
          />
        ) : name === "includegraphics" ? (
          <img alt={x} src={url(x)} />
        ) : (
          <span className="wa-citation">
            {name === "label" ? <>#{label}</> : <>[{label}]</>}
          </span>
        )}
      </React.Fragment>,
    );
    offset = m.index + m[0].length;
  }
  out.push(markedText(value.slice(offset), start + offset, hits));
  return <>{out}</>;
}
function Grid({ value, replace }) {
  let offset = 0;
  return (
    <table>
      <tbody>
        {value.split(/\\\\/).map((row, i) => {
          const pos = offset;
          offset += row.length + 2;
          if (
            !row.replace(/\\(?:hline|toprule|midrule|bottomrule)\b/g, "").trim()
          )
            return null;
          let at = pos;
          return (
            <tr key={i}>
              {row.split(/(?<!\\)&/).map((cell, j) => {
                const first = at;
                at += cell.length + 1;
                const prefix =
                  cell.match(
                    /^(?:\s|\\(?:hline|toprule|midrule|bottomrule)\b)*/,
                  )?.[0].length || 0;
                const end = Math.max(prefix, cell.trimEnd().length);
                return (
                  <td key={j}>
                    <input
                      value={cell.slice(prefix, end)}
                      aria-label={
                        tr("Cell ", "单元格 ") + (i + 1) + ", " + (j + 1)
                      }
                      onChange={(e) =>
                        replace(first + prefix, first + end, e.target.value)
                      }
                    />
                  </td>
                );
              })}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
export function VisualEditor({
  value,
  edit,
  cursor,
  url,
  jump,
  source,
  sync,
  matches,
}) {
  const [active, setActive] = useState<number | null>(null),
    box = useRef<HTMLDivElement>(null);
  // Keep the edited source range stable while typing a newline, a macro or an empty paragraph.
  const focus = useRef<{ block: Block; value: string } | null>(null);
  const parts = useMemo(() => {
    const f = focus.current;
    if (active === null || !f || active !== f.block.from || value !== f.value)
      return blocks(value);
    const b = f.block;
    return [
      ...blocks(value.slice(0, b.from)),
      b,
      ...blocks(value.slice(b.to)).map((t) => ({
        ...t,
        from: t.from + b.to,
        to: t.to + b.to,
        start: t.start + b.to,
        end: t.end + b.to,
      })),
    ];
  }, [value, active]);
  function writeBlock(b: Block, text: string) {
    const delta = text.length - (b.end - b.start);
    const next = value.slice(0, b.start) + text + value.slice(b.end);
    focus.current = {
      block: { ...b, to: b.to + delta, end: b.end + delta },
      value: next,
    };
    edit(next);
  }
  useLayoutEffect(() => {
    if (!jump) return;
    const block = parts.find((b) => b.from <= jump.from && b.to > jump.from);
    if (block) {
      setActive(block.from);
      box.current
        ?.querySelector('[data-pos="' + block.from + '"]')
        ?.scrollIntoView({ block: "center" });
    }
  }, [jump]);
  const syncedBlock = useMemo(() => {
    if (!sync) return;
    const offset =
      sync.line === 1
        ? 0
        : value.split("\n", sync.line - 1).join("\n").length + 1;
    return parts.find((b) => b.kind !== "space" && b.to > offset);
  }, [sync, value, parts]);
  useLayoutEffect(() => {
    if (syncedBlock)
      box.current
        ?.querySelector(".wa-sync-line")
        ?.scrollIntoView({ block: "center" });
  }, [sync]);
  const blockHits = useMemo(() => {
    const result = new Map<Block, Hit[]>();
    if (!matches) return result;
    let i = 0;
    for (const b of parts) {
      while (matches.starts[i] < b.to) {
        const from = matches.starts[i],
          to = from + matches.length;
        const hit = { from, to, current: i === matches.index };
        if (!result.has(b)) result.set(b, []);
        result.get(b).push(hit);
        i++;
      }
    }
    return result;
  }, [parts, matches]);
  useLayoutEffect(() => {
    if (matches && !box.current?.contains(document.activeElement))
      box.current
        ?.querySelector(".wa-hit-current")
        ?.scrollIntoView({ block: "center", inline: "nearest" });
  }, [matches]);
  const replace = (from, to, text) =>
    edit(value.slice(0, from) + text + value.slice(to));
  return (
    <div className="wa-visual" ref={box}>
      {parts.map((b) => {
        const content = value.slice(b.start, b.end);
        const open = b.from === active;
        if (b.kind === "space")
          return (
            <span key={b.from} className="wa-space">
              {value[b.from - 1] === "\n" ? " " : ""}
            </span>
          );
        const hits = blockHits.get(b);
        const revealRaw =
          !open &&
          hits?.some(
            (h) =>
              h.from < b.start ||
              h.to > b.end ||
              b.kind === "table" ||
              b.kind === "math",
          );
        const showTable = b.kind === "table" && !open;
        return (
          <div
            className={
              "wa-block wa-" +
              b.kind +
              (b === syncedBlock ? " wa-sync-line" : "")
            }
            tabIndex={0}
            role="group"
            key={b.from}
            data-pos={b.from}
            data-start={b.start}
            data-end={b.to}
            onClick={(e) => {
              if (!open && !(e.target as HTMLElement).closest("input")) {
                setActive(b.from);
                cursor(b.start, b.end, value);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setActive(null);
                e.stopPropagation();
              } else if (e.key === "Enter" && !open) {
                e.preventDefault();
                setActive(b.from);
              }
            }}
          >
            {b.kind === "item" && <span>• </span>}
            {b.kind === "math" && !revealRaw && (
              <Formula
                display
                source={source}
                value={
                  b.env?.startsWith("align")
                    ? "\\begin{aligned}" + content + "\\end{aligned}"
                    : content
                }
              />
            )}
            {revealRaw ? (
              <code>{markedText(b.raw, b.from, hits)}</code>
            ) : showTable ? (
              <Grid
                value={content}
                replace={(a, z, v) => replace(b.start + a, b.start + z, v)}
              />
            ) : open ? (
              <textarea
                autoFocus
                rows={Math.min(18, Math.max(1, content.split("\n").length))}
                value={content}
                aria-label={tr("Edit block", "编辑段落")}
                onSelect={(e) =>
                  cursor(
                    b.start + e.currentTarget.selectionStart,
                    b.start + e.currentTarget.selectionEnd,
                    value,
                  )
                }
                onChange={(e) => writeBlock(b, e.target.value)}
                onBlur={() => {
                  focus.current = null;
                  setActive(null);
                }}
              />
            ) : b.kind === "raw" ? (
              <code>{markedText(content, b.start, hits)}</code>
            ) : b.kind !== "math" ? (
              <Inline
                value={content}
                url={url}
                source={source}
                start={b.start}
                hits={hits}
              />
            ) : null}
          </div>
        );
      })}
      {(!value || value.endsWith("\n")) && active === null && (
        <textarea
          className="wa-append"
          rows={1}
          aria-label={tr("Append paragraph", "追加段落")}
          placeholder={tr("Write a paragraph…", "输入正文…")}
          value=""
          onChange={(e) => {
            const start = value.length;
            setActive(start);
            writeBlock(
              {
                from: start,
                to: start,
                start,
                end: start,
                kind: "text",
                raw: "",
              },
              e.target.value,
            );
          }}
        />
      )}
    </div>
  );
}
