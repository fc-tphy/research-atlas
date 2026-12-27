import { visiblePoll } from "./visiblePoll";
import React, {
  useState,
  useEffect,
  useRef,
  useMemo,
  useImperativeHandle,
  forwardRef,
} from "react";
import { SourcePicker } from "./ExplorationSources";
import { useDesk } from "./workspaceUI";
import { useEditorMenu } from "./EditorMenu";
import CodeMirror from "@uiw/react-codemirror";
import { EditorView } from "@codemirror/view";
import { fileLanguage } from "./fileLanguage";
import { extension, isMarkdownFile, isTableFile } from "./fileTypes";
import FileTable from "./FileTable";
import {
  FileCode,
  Image,
  Bold,
  Italic,
  Link2,
  MoreHorizontal,
  Highlighter,
  Quote,
  Send,
  Table2,
  FilePenLine,
  Eye,
  Sigma,
  Type,
  Check,
  FolderOpen,
} from "lucide-react";
import { MarkdownBody, scrollToHeading } from "./FileMarkdown";
import { MarkdownViewport } from "./markdownViewport";
import { atButton, Nearby } from "./Nearby";
import { PaneClose } from "./WorkspacePanes";
import { citationsIn, sourceNames } from "./explorationReferences";
import {
  previewImages,
  showReference,
  sourceLinks,
} from "./explorationCitation";
import { naturalEditing } from "./explorationMath";
import { api, Row } from "./shared";
import {
  tr,
  get,
  store,
  short,
  Icon,
  upload,
  fileURL,
  useDraftSlot,
} from "./ExplorationCommon";

const extensions = [
  EditorView.lineWrapping,
  EditorView.contentAttributes.of({ spellcheck: "false" }),
];
export function Preview({ base, text, onLink, images, names }: any) {
  const allowedImages = useMemo(
    () => (images == null ? null : new Set(images.split("|"))),
    [images],
  );
  const rendered = useMemo(
    () => previewImages(text, (images || "").split("|")),
    [text, images],
  );
  const preview = useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    const disposers = Array.from(
      preview.current.querySelectorAll<HTMLAnchorElement>(
        'a[href^="#source/"]',
      ),
      (a) => showReference(a, base, names),
    );
    return () => disposers.forEach((d) => d?.());
  }, [base, rendered, names]);
  return (
    <div
      ref={preview}
      className="ex-preview"
      onClickCapture={(e) => {
        const target = e.target as Element;
        const id = target
          .closest("img")
          ?.getAttribute("src")
          ?.match(/\/sources\/(source_[a-f0-9]+)\/file$/)?.[1];
        if (id && onLink) {
          e.preventDefault();
          e.stopPropagation();
          onLink("#image/" + id);
          return;
        }
        const a = target.closest("a");
        let link = a?.getAttribute("href") || "";
        if (!a || !link || /^mailto:/i.test(link)) return;
        if (/^https?:/i.test(link)) {
          if (a.origin !== location.origin) return;
          link = a.pathname + a.search + a.hash;
        }
        if (link.startsWith("#") && !/^#(?:source|image|note|footnote)\/|^#(?:pdf[-_]?)?page=/i.test(link)) {
          e.preventDefault();
          scrollToHeading(e.currentTarget, a.hash);
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        if (link.startsWith("#footnote/"))
          e.currentTarget.lastElementChild?.lastElementChild?.scrollIntoView({
            block: "end",
          });
        else {
          const selection = window.getSelection();
          if (selection?.isCollapsed || !a.contains(selection?.anchorNode))
            onLink?.(link);
        }
      }}
    >
      <MarkdownBody
        text={rendered}
        highlights
        imageSource={(path) =>
          /^#image\/source_[0-9a-f]+$/.test(path) &&
          (!allowedImages || allowedImages.has(path.slice(7)))
            ? fileURL(base, { id: path.slice(7) })
            : undefined
        }
        open={() => {}}
      />
    </div>
  );
}

// One draft slot, revision and autosave queue per note, even when the note
// appears in a second pane or as the companion of a source.
export function NoteSession({
  initial,
  read = api,
  base,
  id,
  storage,
  view,
  rev,
  reload,
  changed,
  publish,
}: any) {
  const key = useDraftSlot(storage + ":draft:" + id);
  const prepared = useRef(initial);
  const [row, R] = useState<Row | null>(null),
    [value, V] = useState(""),
    [err, E] = useState(""),
    [status, S] = useState(""),
    [conflict, C] = useState<Row | null>(null);
  const text = useRef(""),
    doc = useRef<Row | null>(null),
    saving = useRef<Promise<any> | null>(null),
    timer = useRef<number>(0),
    mounted = useRef(true),
    blocked = useRef(false);
  const dirty = () => doc.current && doc.current.text !== text.current;
  const showError = (e) => {
    if (mounted.current) E(e.message || String(e));
  };
  function persist() {
    if (!doc.current) return;
    try {
      if (dirty())
        store(key, {
          text: text.current,
          version: doc.current.version,
          project: view.id,
          id,
        });
      else localStorage.removeItem(key);
    } catch {
      showError(
        tr(
          "Draft storage full. Keep this note open until saved.",
          "草稿存储已满，请等保存完成再关闭。",
        ),
      );
    }
  }
  function accept(n: Row, body = n.text) {
    doc.current = n;
    text.current = body;
    if (mounted.current) {
      R(n);
      V(body);
      E("");
      S(body === n.text ? "saved" : "dirty");
      changed();
    }
  }
  function compare(n: Row) {
    blocked.current = true;
    C(n);
    S("conflict");
  }
  async function load(prepared?: Row) {
    if (!mounted.current || saving.current || blocked.current) return;
    const before = doc.current;
    const query = before
      ? "?" +
        new URLSearchParams({
          since: before.version,
          revision: before.revision,
        })
      : "";
    const n = prepared || await (before ? api : read)(base + "/notes/" + id + query);
    if (doc.current !== before || n.unchanged) return;
    if (!mounted.current || saving.current || blocked.current) return;
    if (!doc.current) {
      const local = get(key, null);
      accept(n, local?.text ?? n.text);
      if (local && local.text === n.text) persist();
      if (local && local.text !== n.text) {
        if (local.version !== n.version) compare(n);
        else {
          S("recovered");
          schedule();
        }
      }
    } else if (
      n.version !== doc.current.version ||
      n.revision !== doc.current.revision ||
      n.name !== doc.current.name
    ) {
      if (dirty()) compare(n);
      else accept(n);
    }
  }
  function flush() {
    window.clearTimeout(timer.current);
    if (saving.current) return saving.current.then(() => flush());
    if (blocked.current)
      return Promise.reject(
        new Error(
          tr(
            "Resolve the note conflict before continuing.",
            "请先解决当前笔记的版本冲突。",
          ),
        ),
      );
    if (!dirty()) return Promise.resolve();
    const payload = {
      op: "save",
      id,
      version: doc.current.version,
      revision: doc.current.revision,
      metadata_only: true,
      text: text.current,
    };
    S("saving");
    saving.current = api(base + "/edit", "POST", payload)
      .then((n) => {
        accept({ ...n, text: payload.text }, text.current);
        persist();
        if (mounted.current) reload().catch(showError);
      })
      .catch(async (e) => {
        // Keep the draft blocked until the user has compared both versions.
        // Some 409 responses omit the disk copy. A normal poll would skip it
        // while saving.current still holds this request.
        if (e.status === 409) {
          const other = e.data?.context?.text != null ? e.data.context
            : await api(base + "/notes/" + id).catch(() => null);
          if (other && mounted.current) {
            compare(other);
            throw e;
          }
        }
        S("dirty");
        showError(e);
        throw e;
      })
      .finally(() => {
        saving.current = null;
      });
    return saving.current;
  }
  function schedule() {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => flush().catch(() => {}), 650);
  }
  function change(value: string) {
    text.current = value;
    V(value);
    persist();
    S(blocked.current ? "conflict" : dirty() ? "dirty" : "saved");
    changed();
    if (!blocked.current) schedule();
  }
  React.useLayoutEffect(() => {
    if (!key) return;
    mounted.current = true;
    const focus = () => load().catch(showError);
    load(prepared.current).catch(showError);
    prepared.current = null;
    const stop = visiblePoll(focus, 6000, { focus: true });
    return () => {
      mounted.current = false;
      stop();
      clearTimeout(timer.current);
      flush().catch(() => {});
    };
  }, [id, key]);
  const loadedRev = useRef(rev);
  useEffect(() => {
    if (doc.current && loadedRev.current !== rev) load().catch(showError);
    loadedRev.current = rev;
  }, [rev]);

  const citations = useMemo(() => citationsIn(value || ""), [value]);
  React.useLayoutEffect(() => {
    const model = {
      citations,
      row,
      value,
      err,
      status,
      conflict,
      change,
      accept,
      persist,
      flush,
      text,
      doc,
      blocked,
      C,
      showError,
    };
    publish((old) => ({ ...old, [id]: model }));
  }, [row, value, err, status, conflict, key]);
  React.useLayoutEffect(
    () => () =>
      publish((old) => {
        const next = { ...old };
        delete next[id];
        return next;
      }),
    [id, publish],
  );
  return null;
}

function NoteFormatting({ children }: { children: React.ReactNode }) {
  const [anchor, setAnchor] = useState<ReturnType<typeof atButton> | null>(null);
  const label = tr("Formatting and insert", "格式与插入");
  const close = () => setAnchor(null);
  return (
    <>
      <Icon
        className="ex-icon ex-format-toggle"
        title={label}
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        onClick={(e) => setAnchor(anchor ? null : atButton(e.currentTarget))}
      >
        <Type />
      </Icon>
      {anchor ? (
        <Nearby anchor={anchor} close={close} label={label} className="ex-format-pop">
          <div className="ex-format-tools" onChange={close} onClick={e => { if ((e.target as Element).closest("button")) close(); }}>{children}</div>
        </Nearby>
      ) : (
        <div className="ex-format-tools">{children}</div>
      )}
    </>
  );
}

export const NotePad = forwardRef(function NotePad(
  {
    base,
    id,
    storage,
    view,
    session,
    slot,
    close,
    reload,
    picker,
    onLink,
    popup,
    menu,
    changed,
    anchor,
  }: any,
  ref,
) {
  const ui = storage + ":editor:" + id + (slot ? ":" + slot : "");
  const {
    row,
    value,
    err,
    status,
    conflict,
    change,
    accept,
    persist,
    flush,
    text,
    doc,
    blocked,
    C,
    showError,
  } = session;
  const [mode, M] = useState(() => {
    const name = view.notes.find((item: Row) => item.id === id)?.name ?? "";
    return get(
      ui + ":mode",
      /\.(md|markdown)$/i.test(name) ? "edit" : "source",
    );
  });
  const editor = useRef<EditorView | null>(null),
    resolution = useRef<HTMLDetailsElement>(null),
    scroll = useRef<HTMLDivElement>(null),
    input = useRef<HTMLInputElement>(null);
  const openRef = useRef(onLink);
  openRef.current = onLink;
  const { images, sourceById } = useMemo(() => {
    const sources = [...view.sources, ...(view.citationSources ?? [])];
    return {
      images: sources
        .filter((s) => s.format === "image")
        .map((s) => s.id)
        .join("|"),
      sourceById: new Map<string, Row>(sources.map((s) => [s.id, s])),
    };
  }, [view.sources, view.citationSources]);
  const meta = view.notes.find((n) => n.id === id) || row;
  const markdownFile = isMarkdownFile(meta?.name);
  const viewport = useMemo(() => new MarkdownViewport(), [ui]);
  function switchMode(next: string) {
    if (markdownFile && mode !== next)
      viewport.capture(mode === "preview" ? scroll.current : editor.current);
    M(next);
  }
  const language = markdownFile ? "markdown" : extension(meta?.name).slice(1) || "text";
  const editorMenu = useEditorMenu({ language });
  const sourceExtensions = useMemo(
    () => [fileLanguage(language), ...extensions, editorMenu], [language, editorMenu],
  );
  const citations = session.citations;
  const ids = [...new Set<string>([
    ...(meta?.refs || []).map(r => r.id).filter(id => sourceById.has(id)),
    ...citations.map(c => c.id),
  ])];
  const names = useMemo(() => sourceNames(ids, sourceById), [ids.join("|"), sourceById]);
  const editing = useMemo(
    () => [
      ...sourceExtensions,
      naturalEditing,
      sourceLinks(base, (hash) => openRef.current(hash), images.split("|"), names),
    ],
    [base, images, sourceExtensions, names],
  );
  const handlers = useRef({ change, changed });
  handlers.current = { change, changed };
  // Keep CodeMirror's selection plugin alive for the whole pointer gesture.
  const sourceMode = mode === "source";
  const setup = useMemo(
    () => ({
      syntaxHighlighting: sourceMode,
      lineNumbers: sourceMode,
      foldGutter: false,
      highlightActiveLine: false,
      autocompletion: false,
      bracketMatching: false,
      closeBrackets: false,
      highlightActiveLineGutter: false,
    }),
    [sourceMode],
  );
  const selectionUpdated = React.useCallback(
    (u) => {
      if (!u.selectionSet) return;
      store(ui, {
        top: u.view.scrollDOM.scrollTop,
        cursor: u.state.selection.main.head,
      });
      handlers.current.changed();
    },
    [ui],
  );
  const edited = React.useCallback(
    (value: string) => handlers.current.change(value),
    [],
  );
  function insert(value: string, after = false) {
    const ed = editor.current;
    if (mode === "preview" && after && doc.current) {
      change(text.current + value);
      requestAnimationFrame(() => {
        if (scroll.current)
          scroll.current.scrollTop = scroll.current.scrollHeight;
      });
      return;
    }
    if (!ed || mode === "preview") {
      change(text.current + value);
      M("edit");
      return;
    }
    const { from, to } = ed.state.selection.main;
    const at = after ? to : from;
    ed.dispatch({
      changes: { from: at, to, insert: value },
      selection: { anchor: at + value.length },
      scrollIntoView: true,
    });
    ed.focus();
  }
  function wrap(mark: string) {
    const ed = editor.current;
    if (!ed || mode === "preview" || blocked.current) return;
    const { from, to } = ed.state.selection.main;
    const width = mark.length;
    const remove =
      from >= width &&
      ed.state.sliceDoc(from - width, from) === mark &&
      ed.state.sliceDoc(to, to + width) === mark;
    const body = ed.state.sliceDoc(from, to);
    const anchor = remove ? from - width : from + width;
    ed.dispatch({
      changes: remove
        ? { from: from - width, to: to + width, insert: body }
        : { from, to, insert: mark + body + mark },
      selection: { anchor, head: anchor + body.length },
      scrollIntoView: true,
      userEvent: "input",
    });
    ed.focus();
  }
  function prefixLines(prefix: string) {
    const ed = editor.current;
    if (!ed || mode === "preview" || blocked.current) return;
    const { from, to } = ed.state.selection.main;
    const doc = ed.state.doc;
    const changes = [];
    const last = doc.lineAt(Math.max(from, to - 1)).number;
    for (let i = doc.lineAt(from).number; i <= last; i++) {
      const line = doc.line(i);
      const skip = prefix === "> " ? 0 : line.text.match(/^#{1,6}[ \t]+/)?.[0].length || 0;
      changes.push({ from: line.from, to: line.from + skip, insert: prefix });
    }
    ed.dispatch({ changes, userEvent: "input" });
    ed.focus();
  }
  function jump(line: string) {
    const ed = editor.current;
    if (!ed || !line) return;
    const value = text.current,
      from = value.indexOf(line);
    if (from < 0 || from !== value.lastIndexOf(line)) {
      showError(
        tr(
          "The original block changed or is ambiguous.",
          "原段落已变化或无法唯一定位。",
        ),
      );
      return;
    }
    M("edit");
    ed.dispatch({
      selection: { anchor: from, head: from + line.length },
      effects: EditorView.scrollIntoView(from, { y: "center" }),
    });
  }
  useImperativeHandle(ref, () => ({
    flush,
    insert,
    jump,
    get: () =>
      doc.current
        ? {
            note: id,
            text: text.current,
            version: doc.current.version,
            selection:
              editor.current?.state.sliceDoc(
                editor.current.state.selection.main.from,
                editor.current.state.selection.main.to,
              ) || "",
          }
        : {},
    replace: (t: string) => {
      change(t);
      M("edit");
    },
  }));
  useEffect(() => {
    if (!anchor || !row) return;
    const timer = setTimeout(() => {
      if (!anchor.hash) return jump(anchor.text);
      const item = citationsIn(text.current).filter(c => c.hash === anchor.hash)[anchor.occurrence];
      if (!item) return showError(tr("This citation has changed.", "这处引用已变化。"));
      const ed = editor.current;
      const flash = (el?: Element) => el?.animate?.(
        [{ backgroundColor: "var(--surface-hover)", outline: "2px solid var(--green)" },
          { backgroundColor: "transparent", outline: "2px solid transparent" }], 1400);
      if (mode === "preview") {
        const link = [...scroll.current.querySelectorAll("a")].filter(
          a => a.getAttribute("href") === item.hash)[item.occurrence];
        link?.scrollIntoView({ block: "center" });
        flash(link);
      } else if (ed) {
        ed.dispatch({ effects: EditorView.scrollIntoView(item.from, { y: "center" }) });
        ed.requestMeasure({ read: view => view.domAtPos(item.from).node,
          write: node => {
            const el = node.nodeType === 1 ? node as Element : node.parentElement;
            const links = [...ed.contentDOM.querySelectorAll("a")].filter(a => a.getAttribute("href") === item.hash);
            flash(links.find(a => ed.posAtDOM(a) === item.from) || el.closest(".cm-line"));
          } });
      }
    }, 40);
    return () => clearTimeout(timer);
  }, [anchor, row?.id]);
  React.useLayoutEffect(() => {
    store(ui + ":mode", mode);
    if (viewport.restore(mode === "preview" ? scroll.current : editor.current)) return;
    if (mode === "preview" && scroll.current)
      scroll.current.scrollTop = get(ui + ":preview", 0);
  }, [ui, viewport, mode, row?.id]);
  async function image(file: File) {
    if (!file) return;
    try {
      const r = await upload(base, file);
      insert(
        "\n![" + file.name.replace(/[\[\]]/g, "") + "](#image/" + r.id + ")\n",
      );
      await reload();
    } catch (e) {
      showError(e);
    }
  }
  const desk = useDesk();
  const [selection, select] = useState<{ x: number; y: number; body: string }>();
  const lastEdit = useRef(mode === "preview" ? (markdownFile ? "edit" : "source") : mode);
  useEffect(() => {
    if (mode !== "preview") lastEdit.current = mode;
  }, [mode]);
  useEffect(() => {
    if (!selection) return;
    const hide = (e: Event) => {
      if (!(e.target as Element)?.closest?.(".ex-selected-text")) select(undefined);
    };
    window.addEventListener("pointerdown", hide, true);
    window.addEventListener("keydown", hide, true);
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    return () => {
      window.removeEventListener("pointerdown", hide, true);
      window.removeEventListener("keydown", hide, true);
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("resize", hide);
    };
  }, [selection]);
  function selectedText(e: React.MouseEvent) {
    const ed = editor.current;
    if (!ed || !markdownFile || e.button || (e.target as Element).closest("a, button")) return;
    const { from, to } = ed.state.selection.main;
    if (from === to) return;
    const body = ed.state.sliceDoc(from, to);
    if (!body.trim()) return;
    const box = e.currentTarget.getBoundingClientRect();
    select({ body, x: Math.max(6, Math.min(e.clientX - box.left - 50, box.width - 112)),
      y: e.clientY - box.top < 44 ? e.clientY - box.top + 18 : e.clientY - box.top - 46 });
  }
  const title = short(meta?.name);
  if (!row)
    return (
      <div className="ex-muted" data-opening={!err}>
        {err || "…"}
        <PaneClose close={close} corner />
      </div>
    );
  return (
    <div
      data-chat-path={meta.name}
      className="ex-pad"
      onKeyDown={(e) => {
        if (
          markdownFile &&
          (e.metaKey || e.ctrlKey) &&
          !e.altKey &&
          !e.shiftKey &&
          mode !== "preview" &&
          ["b", "i"].includes(e.key)
        ) {
          e.preventDefault();
          wrap(e.key === "b" ? "**" : "*");
          return;
        }
        if ((e.metaKey || e.ctrlKey) && e.key === "s") {
          e.preventDefault();
          flush().catch(() => {});
        }
      }}
      onPasteCapture={(e) => {
        if (e.clipboardData.files[0]?.type.startsWith("image/")) {
          e.preventDefault();
          e.stopPropagation();
          image(e.clipboardData.files[0]);
        }
      }}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) e.preventDefault();
      }}
      onDropCapture={(e) => {
        const file = e.dataTransfer.files[0];
        if (file?.type.startsWith("image/")) {
          e.preventDefault();
          e.stopPropagation();
          const ed = editor.current;
          const pos = ed?.posAtCoords({ x: e.clientX, y: e.clientY });
          if (pos != null && mode !== "preview")
            ed.dispatch({ selection: { anchor: pos } });
          image(file);
        }
      }}
    >
      <header className="ex-padhead" data-pane-drag>
        <div className="ex-line">
          <button
            title={meta.name}
            className="ex-title"
            onClick={() => menu("move", meta)}
          >
            <FilePenLine size={14} />
            <span translate="no">{title}</span>
          </button>
          <span className="ex-spacer" />
          {mode !== "preview" && <NoteFormatting>
            {markdownFile && <>
              <select className="ex-style" aria-label={tr("Paragraph style", "段落样式")}
                title={tr("Paragraph style", "段落样式")} value=""
                onChange={e => prefixLines(e.target.value.trim() ? e.target.value : "")}>
                <option disabled value="">Aa</option>
                <option value=" ">{tr("Body", "正文")}</option>
                {[1, 2, 3].map(n => <option key={n} value={"#".repeat(n) + " "}>H{n}</option>)}
              </select>
              <Icon title={tr("Bold", "粗体") + "  ⌘B"} onClick={() => wrap("**")}><Bold /></Icon>
              <Icon title={tr("Italic", "斜体") + "  ⌘I"} onClick={() => wrap("*")}><Italic /></Icon>
            </>}
            <Icon title={tr("Insert equation", "插入公式")} onClick={() => wrap("$")}><Sigma /></Icon>
            <Icon title={tr("Insert note link", "插入笔记链接")} onClick={() => popup("noteLink", meta)}><Link2 /></Icon>
          </NoteFormatting>}
          <SourcePicker {...picker} ids={ids} byId={sourceById} citations={citations}
            open={(target, where) => {
              const ref = meta.refs?.find(r => r.id === target);
              const origin = meta.capture?.origin;
              const section = ref && ref.location === origin?.location ? origin?.section : undefined;
              picker.open(target, where || (section == null ? undefined : { section, pdf_page_index: section }));
            }} />
          <div className="ex-choices">
            <Icon title={mode === "preview" ? tr("Edit", "编辑") : tr("Preview", "预览")}
              onClick={() => switchMode(mode === "preview" ? lastEdit.current : "preview")}>
              {mode === "preview" ? <FilePenLine /> : <Eye />}
            </Icon>
          </div>
          <Icon title={tr("Note actions", "笔记操作")}
            onClick={e => menu("actions", meta, e, "", undefined, <>
              <button data-toggle-source onClick={() => switchMode(sourceMode ? "edit" : "source")}>
                {sourceMode ? <FilePenLine/> : <FileCode/>}
                {sourceMode ? tr("Edit", "编辑") : markdownFile ? tr("Markdown source", "Markdown 源码") : tr("Source", "源码")}
              </button>
              <button onClick={() => input.current?.click()}><Image/>{tr("Insert image", "插入图片")}</button>
              {markdownFile && <button onClick={() => insert("\n\n| A | B |\n| --- | --- |\n|   |   |\n\n")}>
                <Table2/>{tr("Insert table", "插入表格")}</button>}
              <hr/>
            </>)}>
            <MoreHorizontal />
          </Icon>
          <PaneClose close={close} />
        </div>
      </header>
      <input
        hidden
        type="file"
        ref={input}
        accept="image/*"
        onChange={(e) => {
          image(e.target.files[0]);
          e.target.value = "";
        }}
      />
      {err && <div role="alert">{err}</div>}
      {conflict && (
        <details ref={resolution} open className="ex-conflict">
          <summary>
            {tr(
              "Another version exists. Your draft is safe.",
              "磁盘版本已变更，当前草稿已保留。",
            )}
          </summary>
          <pre>{conflict.text}</pre>
          <div className="ex-line">
            <button
              onClick={() => {
                accept(conflict);
                blocked.current = false;
                C(null);
                persist();
              }}
            >
              {tr("Use disk file", "使用磁盘版本")}
            </button>
            <button
              onClick={() => {
                accept(conflict, text.current);
                blocked.current = false;
                C(null);
                persist();
                flush().catch(() => {});
              }}
            >
              {tr("Save my draft as a new revision", "将草稿保存为新版本")}
            </button>
          </div>
        </details>
      )}
      <div className={"ex-editor " + mode + (mode === "source" ? " file-code" : "")} hidden={mode === "preview"} onMouseUp={selectedText}>
        {selection && <div className="ex-selected-text" style={{left: selection.x, top: selection.y}}
          onMouseDown={e => e.preventDefault()} onClick={() => select(undefined)}>
          <Icon title={tr("Highlight", "高亮")} onClick={() => wrap("==")}><Highlighter/></Icon>
          <Icon title={tr("Block quote", "引用段落")} onClick={() => prefixLines("> ")}><Quote/></Icon>
          <Icon title={tr("Send to AI", "发给 AI")} onClick={() => desk.sendToChat({ text: selection.body, consent: true })}><Send/></Icon>
        </div>}
        <CodeMirror
          value={value}
          height="100%"
          theme="none"
          extensions={mode === "source" ? sourceExtensions : editing}
          basicSetup={setup}
          onChange={edited}
          onUpdate={selectionUpdated}
          placeholder={tr(
            "Write an idea, a question, or a formula…",
            "写下想法、疑问或公式…",
          )}
          onCreateEditor={(v) => {
            editor.current = v;
            const pos = get(ui, {});
            const at = Math.min(pos.cursor || 0, v.state.doc.length);
            const host = v.dom.closest<HTMLElement>(".ex-editor");
            v.dispatch({ selection: { anchor: at } });
            requestAnimationFrame(() => {
              if (v.dom.isConnected && !host?.hidden)
                v.scrollDOM.scrollTop = pos.top || 0;
            });
            v.scrollDOM.onscroll = () => {
              if (host?.hidden) return;
              store(ui, {
                top: v.scrollDOM.scrollTop,
                cursor: v.state.selection.main.head,
              });
            };
          }}
        />
      </div>
      {mode === "preview" && (isTableFile(meta.name) ? (
        <FileTable text={value} separator={extension(meta.name) === ".tsv" ? "\t" : ","} source={() => M("source")} />
      ) : (
        <div
          className="ex-reading"
          ref={scroll}
          onScroll={(e) => store(ui + ":preview", e.currentTarget.scrollTop)}
        >
          <Preview base={base} text={value} onLink={onLink} images={images} names={names} />
        </div>
      ))}
      <footer className="ex-line">
        <button
          className="ex-path"
          title={view.path + "/" + meta.name}
          onClick={() => api(base + "/reveal", "PUT", { id }).catch(showError)}
        >
          <FolderOpen size={13} />
          <span>
            {view.title} / {meta.name}
          </span>
        </button>
        <button className="ex-status" onClick={() => {
          if (resolution.current) {
            resolution.current.open = true;
            resolution.current.querySelector("summary")?.focus();
          } else flush().catch(() => {});
        }}>
          {status === "saved" ? (
            <>
              <Check size={13} />
              {tr("Saved", "已保存")}
            </>
          ) : status === "saving" ? (
            tr("Saving…", "保存中…")
          ) : status === "recovered" ? (
            tr("Recovered", "已恢复")
          ) : status === "conflict" ? (
            tr("Resolve conflict", "处理冲突")
          ) : (
            tr("Draft", "草稿")
          )}
        </button>
      </footer>
    </div>
  );
});
