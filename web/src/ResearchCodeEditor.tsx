import { useEditorMenu, type EditorActions } from "./EditorMenu";
import { sourceLanguage } from "./researchLanguages";
import React, { useMemo, useRef } from "react";
import CodeMirror, {
  Decoration,
  EditorView,
  StateField,
  ViewUpdate,
  WidgetType,
  type DecorationSet,
  type Text,
} from "@uiw/react-codemirror";
import { fileLanguage } from "./fileLanguage";
import { sourceCells } from "./researchCells";
import { t } from "./locale";
import { cellUsageSummary } from "./CellUsage";
import type { NativeResult } from "./ResearchCellView";

class CellRunLink extends WidgetType {
  constructor(
    readonly index: number,
    readonly run: (index: number) => void,
    readonly disabled: boolean,
    readonly actionLabel: string,
    readonly result?: NativeResult,
  ) {
    super();
  }
  eq(other: CellRunLink) {
    return (
      this.index === other.index &&
      this.disabled === other.disabled &&
      this.run === other.run &&
      this.actionLabel === other.actionLabel &&
      this.result === other.result
    );
  }
  toDOM() {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "rs-code-lens";
    button.disabled = this.disabled;
    button.textContent = "▷  " + this.actionLabel;
    button.setAttribute("aria-label", this.actionLabel);
    button.title = this.actionLabel;
    button.addEventListener("mousedown", (e) => e.preventDefault());
    button.addEventListener("click", () => this.run(this.index));
    const usage = cellUsageSummary(this.result?.job.resources);
    if (!usage) return button;
    const line = document.createElement("div");
    line.className = "rs-code-lens-line";
    const stats = document.createElement("span");
    stats.className = "rs-cell-usage";
    stats.title = usage.tip;
    stats.setAttribute("aria-label", usage.description);
    stats.textContent = usage.items.join(" · ");
    line.append(button, stats);
    return line;
  }
}
function cellLenses(
  language: string,
  run: (i: number) => void,
  disabled: boolean,
  runtimes?: Record<string, { available: boolean }>,
  results?: Record<number, NativeResult>,
  executing?: number,
) {
  const build = (doc: Text) =>
    Decoration.set(
      sourceCells(doc.toString(), language).flatMap((c, i) => {
        const family = c.kind === "代码" && sourceLanguage(c.language);
        if (!family) return [];
        const label = t(
          runtimes?.[family]?.available ? "运行单元" : "选择运行程序",
        );
        const result =
          i !== executing &&
          results?.[i]?.source.replace(/\r\n?/g, "\n") === c.value
            ? results[i]
            : undefined;
        return [
          Decoration.widget({
            widget: new CellRunLink(i, run, disabled, label, result),
            block: true,
            side: -1,
          }).range(doc.lineAt(c.from).from),
        ];
      }),
      true,
    );
  return StateField.define<DecorationSet>({
    create: (s) => build(s.doc),
    update: (d, tr) => (tr.docChanged ? build(tr.newDoc) : d),
    provide: (f) => EditorView.decorations.from(f),
  });
}

const setup = {
  foldGutter: false,
  highlightActiveLine: false,
  highlightActiveLineGutter: false,
  autocompletion: false,
};
export default function ResearchCodeEditor({
  value,
  language,
  label,
  locked = false,
  compact = false,
  onChange,
  onSelection,
  onReady,
  onActive,
  lineNumbers,
  initialState,
  onRunSection,
  contextActions,
  contextLanguage,
  script,
  disableRun = false,
  runtimes,
  results,
  executing,
}: {
  value: string;
  language: string;
  label: string;
  locked?: boolean;
  compact?: boolean;
  onChange: (v: string) => void;
  onSelection?: (v: string) => void;
  onReady?: (view: EditorView) => void;
  onActive?: (view: EditorView) => void;
  lineNumbers?: boolean;
  initialState?: React.ComponentProps<typeof CodeMirror>["initialState"];
  contextActions?: EditorActions;
  contextLanguage?: (view: EditorView) => string | undefined;
  script?: boolean;
  onRunSection?: (index: number) => void;
  disableRun?: boolean;
  results?: Record<number, NativeResult>;
  executing?: number;
  runtimes?: Record<string, { available: boolean }>;
}) {
  const menu = useEditorMenu({
    language,
    actions: contextActions,
    activate: onActive,
    resolve: contextLanguage,
    script,
  });
  const listeners = useRef({ onChange, onActive, onSelection });
  listeners.current = { onChange, onActive, onSelection };
  const change = React.useCallback(
    (text: string) => listeners.current.onChange(text),
    [],
  );
  const update = React.useCallback((u: ViewUpdate) => {
    const { onActive, onSelection } = listeners.current;
    if ((u.selectionSet || u.focusChanged) && u.view.hasFocus)
      onActive?.(u.view);
    if (u.selectionSet && onSelection) {
      const { from, to } = u.state.selection.main;
      onSelection(u.state.sliceDoc(from, Math.min(to, from + 2400)));
    }
  }, []);
  const runRef = useRef(onRunSection);
  runRef.current = onRunSection;
  const lens = useMemo(
    () =>
      onRunSection
        ? cellLenses(
            language,
            (i) => runRef.current?.(i),
            disableRun,
            runtimes,
            results,
            executing,
          )
        : [],
    [language, !!onRunSection, disableRun, runtimes, results, executing],
  );
  const extensions = useMemo(
    () => [
      fileLanguage(language),
      menu,
      lens,
      EditorView.contentAttributes.of({
        "aria-label": label,
        spellcheck: "false",
      }),
      ...(/^(\.?md|markdown|\.?txt)$/i.test(language)
        ? [EditorView.lineWrapping]
        : []),
    ],
    [language, label, lens, menu],
  );
  const basic = useMemo(
    () => ({
      ...setup,
      foldGutter: !compact,
      highlightActiveLine: !compact,
      highlightActiveLineGutter: !compact,
      lineNumbers: lineNumbers ?? !compact,
    }),
    [compact, lineNumbers],
  );
  return (
    <CodeMirror
      className={"rs-code" + (compact ? " rs-code-cell" : "")}
      value={value}
      initialState={initialState}
      theme="none"
      extensions={extensions}
      readOnly={locked}
      editable={!locked}
      basicSetup={basic}
      indentWithTab
      onCreateEditor={onReady}
      onChange={change}
      onUpdate={update}
    />
  );
}
