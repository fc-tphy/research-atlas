import { useFileSurface } from "./appearance";
import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowUpRight, Eye, FilePenLine, Highlighter, Trash2 } from "lucide-react";
import { createPortal } from "react-dom";
import Answer from "./Answer";
import { MarkdownViewport } from "./markdownViewport";
import "./reading-notes.css";
import { pens, type PdfMark } from "./PdfMarkup";
import { api, Busy, ErrorLine, type Row, useLoad } from "./shared";
import { t } from "./locale";
import { englishCitations, sourceLabel, type SourceUnit } from "./noteCitation";
import { remember, stored, useDesk } from "./workspaceUI";

type Mark = PdfMark & { anchor_id: string };
type FileMarks = { id: string; filename: string; marks: Mark[] };
type PageProps = { w: Row; rev: number; open: (item: Row) => void };

export function PaperAnnotations({ w, rev, open }: PageProps) {
  const [revision, update] = useState(0), [busy, wait] = useState(""), [error, fail] = useState("");
  const assets = w.assets || [];
  const ids = assets.map((a: Row) => a.id).join(",");
  useEffect(() => {
    const changed = (e: Event) => {
      if (ids.split(",").includes((e as CustomEvent).detail)) update(n => n + 1);
    };
    window.addEventListener("atlas:pdf-marks", changed);
    return () => window.removeEventListener("atlas:pdf-marks", changed);
  }, [ids]);
  const [groups, loadError] = useLoad(() => Promise.all(assets.map(async (a: Row) => ({
    id: a.id, filename: a.filename, marks: await api("literature/assets/" + a.id + "/annotations"),
  }))), [ids, rev, revision]);
  async function erase(mark: Mark) {
    wait(mark.id); fail("");
    try {
      await api("literature/assets/" + mark.asset_id + "/annotations/erase", "POST",
        { marks: [{ id: mark.id, rev: mark.rev }] });
      window.dispatchEvent(new CustomEvent("atlas:pdf-marks", { detail: mark.asset_id }));
    } catch (e) { fail((e as Error).message); } finally { wait(""); }
  }
  const files: FileMarks[] = (groups || []).filter((file: FileMarks) => file.marks.length);
  return <div className="paper-marks">
    <ErrorLine text={error || loadError} />
    {!groups && !loadError ? <Busy /> : !files.length && !loadError ?
      <p className="paper-notes-empty"><Highlighter size={16} />{t("这篇文献还没有注释或批注。")}</p> : null}
    {files.map(file => <section key={file.id} aria-label={file.filename}>
      {assets.length > 1 && <h4 title={file.filename}>{file.filename}</h4>}
      {file.marks.map((mark, i) => {
        const { label, icon: Icon } = pens[mark.style] || pens.highlight;
        return <React.Fragment key={mark.id}>
          {(i === 0 || file.marks[i - 1].pdf_page_index !== mark.pdf_page_index) &&
            <h5>{t("第 {page} 页", { page: mark.printed_page_label || mark.pdf_page_index + 1 })}</h5>}
          <article className="paper-mark" data-mark={mark.id} data-style={mark.style}
            style={{ "--mark-color": mark.color } as React.CSSProperties}>
            <button className="paper-mark-source" title={t("定位原文")} onClick={() => open({ id: mark.anchor_id, kind: "anchor" })}>
              <span className="mark-kind"><Icon size={14} />{t(label)}</span>
              {mark.quote && <q>{mark.quote}</q>}
              {mark.body && <span className="mark-comment">{mark.body}</span>}
              {mark.style === "ink" && mark.points.length > 1 &&
                <svg className="mark-stroke" viewBox={strokeView(mark.points)} aria-hidden="true">
                  <polyline points={mark.points.map(([x, y]) => x + "," + y).join(" ")} fill="none" stroke={mark.color}
                    strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" vectorEffect="non-scaling-stroke" />
                </svg>}
              <ArrowUpRight className="mark-jump" size={13} />
            </button>
            <button className="mark-delete" title={t("删除批注")} aria-label={t("删除批注")} disabled={!!busy}
              onClick={() => erase(mark)}><Trash2 size={14} /></button>
          </article>
        </React.Fragment>;
      })}
    </section>)}
  </div>;
}

function strokeView(points: number[][]) {
  const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
  const x = Math.min(...xs), y = Math.min(...ys);
  return [x - .003, y - .003, Math.max(...xs) - x + .006, Math.max(...ys) - y + .006].join(" ");
}

const inbox = (name: string, wid: string) => name + ":note-excerpts:" + wid;
type QueuedExcerpt = { markdown: string; id: string; visual: boolean };
export function queueExcerpt(name: string, wid: string, excerpt: { id: string; page: string | number; unit?: SourceUnit; quote: string; file?: string; math?: string; label?: string }) {
  const key = inbox(name, wid);
  const label = sourceLabel(excerpt.unit || "page", excerpt.page);
  const source = "[" + label + "](#atlas-source-" + excerpt.id + ")";
  const content = excerpt.math ? "$$\n" + excerpt.math + "\n$$" : excerpt.file ?
    "![" + (excerpt.label || "Source excerpt").replace(/[\[\]\\\n]/g," ") + "](atlas-excerpts/" + excerpt.id + "." + excerpt.file + ")" :
    excerpt.quote.trim().split(/\r?\n/).map(line => "> " + line.replace(/([\\\x60*_[\]<>$!])/g, "\\$1")).join("\n");
  const queued: QueuedExcerpt = { markdown: content + "\n\n" + source, id: excerpt.id, visual: !!(excerpt.file || excerpt.math) };
  remember(key, [...stored<(string | QueuedExcerpt)[]>(key, []), queued]);
  window.dispatchEvent(new CustomEvent("atlas:note-excerpt", { detail: wid }));
}

type Snapshot = { base: string; body: string; legacy?: string[]; conflict?: boolean };
type Draft = { base: string; body: string; original: string };
type NotebookState = { file?: Snapshot; draft?: Draft; busy: boolean; error: string; conflict?: boolean };

// The writer outlives the dock. Switching papers while a save is in flight keeps
// edits attached to the original work and serializes the next revision.
class Notebook {
  state: NotebookState;
  listeners = new Set<() => void>();
  timer?: ReturnType<typeof setTimeout>;
  loading?: Promise<void>;
  private writeGeneration = 0;
  url: string;
  constructor(readonly space: string, wid: string) {
    this.url = "literature/works/" + wid + "/notebook";
    this.state = { draft: stored(space, null), busy: false, error: "" };
  }
  subscribe = (f: () => void) => { this.listeners.add(f); return () => { this.listeners.delete(f); }; };
  snapshot = () => this.state;
  update(changes: Partial<NotebookState>) {
    this.state = {...this.state, ...changes};
    if ("draft" in changes) {
      if (changes.draft) remember(this.space, changes.draft);
      else localStorage.removeItem(this.space);
    }
    this.listeners.forEach(f => f());
  }
  async load() {
    if (this.loading || this.state.busy) return this.loading;
    const generation = this.writeGeneration;
    this.loading = (async () => {
      try {
        const file: Snapshot = await api(this.url);
        if (generation !== this.writeGeneration) return;
        file.body = englishCitations(file.body);
        let draft = this.state.draft;
        if (draft) draft = {...draft, original:englishCitations(draft.original), body:englishCitations(draft.body)};
        if (!draft && !stored(this.space + ":drafts-imported",false)) {
          const old = this.space.replace(/:notebook$/, "");
          const extra = [...(file.legacy || []), "new"].flatMap(id => {
            const legacy = stored<{ body: string } | null>(old + ":draft:" + id, null);
            const body = legacy?.body && englishCitations(legacy.body);
            return body?.trim() && !file.body.includes(body) ? [body] : [];
          });
          if (extra.length) draft = {base:file.base, original:file.body, body:[file.body, ...extra].filter(Boolean).join("\n\n")};
        }
        if (draft?.body === file.body) draft = undefined;
        const conflict = !!draft && draft.base !== file.base;
        this.update({file, draft, conflict, error:""});
        remember(this.space + ":drafts-imported",true);
        if (draft && !conflict) this.schedule();
      } catch (e) {
        if (generation === this.writeGeneration) this.update({error:(e as Error).message});
      }
      finally { this.loading = undefined; trimNotebooks(); }
    })();
    return this.loading;
  }
  edit(body: string) {
    const {file, draft} = this.state;
    if (!file) return;
    this.update({draft:{base:draft?.base || file.base, original:draft?.original ?? file.body, body}, error:""});
    this.schedule();
  }
  schedule() { clearTimeout(this.timer); this.timer = setTimeout(() => { void this.save(); }, 650); }
  async save() {
    clearTimeout(this.timer);
    const {draft, busy, conflict} = this.state;
    if (!draft || busy || conflict) return;
    this.writeGeneration++;
    this.update({busy:true, error:""});
    try {
      const file: Snapshot = await api(this.url, "POST", {base:draft.base, body:draft.body});
      const latest = this.state.draft;
      if (file.conflict) { this.update({file, conflict:true, busy:false}); return; }
      this.update({file, busy:false, draft:latest && latest.body !== draft.body ?
        {...latest, base:file.base, original:file.body} : undefined});
      if (this.state.draft) this.schedule();
      else trimNotebooks();
    } catch (e) { this.update({busy:false, error:(e as Error).message}); }
  }
  combine() {
    const {file,draft} = this.state;
    const addition = draft.body.startsWith(draft.original) ? draft.body.slice(draft.original.length) : draft.body;
    const body = [file.body, addition.trim()].filter(Boolean).join("\n\n");
    this.update({conflict:false, draft:{base:file.base, original:file.body, body}});
    this.schedule();
  }
}
const notebooks = new Map<string, Notebook>();

// Only discard clean snapshots. Writers, unsaved edits, conflicts and visible
// notebooks stay pinned regardless of how quickly the user switches papers.
function trimNotebooks() {
  for (const [key, book] of notebooks) {
    if (notebooks.size <= 8) break;
    const {draft, busy, conflict, error} = book.state;
    if (!book.listeners.size && !book.loading && !busy && !draft && !conflict && !error)
      notebooks.delete(key);
  }
}

export function PaperNotes({ w, open }: PageProps) {
  const desk = useDesk(), key = desk.key + ":reading-notes:" + w.id + ":notebook";
  if (!notebooks.has(key)) notebooks.set(key,new Notebook(key,w.id));
  const book = notebooks.get(key)!;
  const {file,draft,conflict,error} = useSyncExternalStore(book.subscribe,book.snapshot);
  const [preview, setPreview] = useState(false);
  const textarea = useRef<HTMLTextAreaElement>(null), cursor = useRef<[number,number] | null>(null);
  const pending = useRef<number | null>(null);
  const previewPane = useRef<HTMLDivElement>(null), pendingSource = useRef("");
  const viewport = React.useMemo(() => new MarkdownViewport(), [key]);
  function togglePreview() {
    const field = textarea.current;
    if (field) cursor.current = [field.selectionStart, field.selectionEnd];
    viewport.capture(preview ? previewPane.current : field);
    setPreview(!preview);
  }
  useLayoutEffect(() => {
    if (viewport.restore(preview ? previewPane.current : textarea.current) && !preview && cursor.current)
      textarea.current?.setSelectionRange(...cursor.current);
  }, [viewport, preview]);
  const body = draft?.body ?? file?.body ?? "";
  useEffect(() => {
    notebooks.delete(key);
    notebooks.set(key, book);
    void book.load();
    trimNotebooks();
    return () => { void book.save(); };
  }, [book,key]);
  useEffect(() => {
    if (!file) return;
    const key = inbox(desk.key,w.id);
    function consume() {
      const snippets = stored<(string | QueuedExcerpt)[]>(key, []);
      if (!snippets.length) return;
      const state = book.snapshot(), value = state.draft?.body ?? state.file.body;
      const b = Math.min(value.length, cursor.current?.[1] ?? value.length);
      const a = b;
      const blocks = snippets.map(snippet => englishCitations(typeof snippet === "string" ? snippet : snippet.markdown));
      const head = value.slice(0, a);
      const tail = value.slice(b);
      const before = !head || head.endsWith("\n\n") ? "" : head.endsWith("\n") ? "\n" : "\n\n";
      const after = tail.startsWith("\n\n") ? "" : tail.startsWith("\n") ? "\n" : "\n\n";
      const insertion = before + blocks.join("\n\n") + after;
      book.edit(value.slice(0,a) + insertion + value.slice(b));
      localStorage.removeItem(key);
      pending.current = a + insertion.length;
      cursor.current = [pending.current, pending.current];
      const last = snippets.at(-1);
      if (typeof last !== "string" && last) {
        pendingSource.current = last.id;
        if (last.visual) setPreview(true);
      }
    }
    consume();
    const listener = (e: Event) => { if ((e as CustomEvent).detail === w.id) consume(); };
    window.addEventListener("atlas:note-excerpt",listener);
    return () => window.removeEventListener("atlas:note-excerpt",listener);
  },[!!file,book,desk.key,w.id]);
  useLayoutEffect(() => {
    if (pending.current === null || !textarea.current) return;
    const n = pending.current; pending.current = null; cursor.current = [n,n];
    textarea.current.focus({preventScroll:true}); textarea.current.setSelectionRange(n,n);
  },[body,preview]);
  useLayoutEffect(() => {
    const pane = previewPane.current, id = pendingSource.current;
    if (!pane || !id) return;
    pendingSource.current = "";
    const link = pane.querySelector<HTMLAnchorElement>('a[href="#atlas-source-' + CSS.escape(id) + '"]');
    const citation = link?.closest("figure") || link;
    if (!citation) return;
    function reveal() {
      const box = citation.getBoundingClientRect(), view = pane.getBoundingClientRect();
      const delta = box.top < view.top || box.height > view.height
        ? box.top - view.top : Math.max(0, box.bottom - view.bottom);
      if (Math.abs(delta) > 1) pane.scrollTop += delta;
    }
    reveal();
    // A PDF or image acquires its true height after the Markdown has appeared.
    const observer = new ResizeObserver(reveal);
    observer.observe(citation);
    const stop = () => observer.disconnect();
    pane.addEventListener("wheel", stop, { passive: true });
    pane.addEventListener("pointerdown", stop);
    return () => {
      stop();
      pane.removeEventListener("wheel", stop);
      pane.removeEventListener("pointerdown", stop);
    };
  }, [body, preview]);
  const actions = document.getElementById("dock-note-actions");
  const surface = useFileSurface(".md");
  return <div className="paper-note-editor" {...surface}>
    {actions && createPortal(<button type="button" aria-pressed={preview} aria-label={t(preview ? "编辑笔记" : "预览笔记")}
      title={t(preview ? "编辑笔记" : "预览笔记")} onClick={togglePreview}>
      {preview ? <FilePenLine size={14}/> : <Eye size={14}/>}</button>, actions)}
    {error && <div role="alert">{error} <button onClick={() => file ? book.save() : book.load()}>{t("重试")}</button></div>}
    {conflict && <div className="paper-note-conflict" role="status">{t("原笔记已更新，草稿已保留。")}
      <button onClick={() => book.combine()}>{t("将两份修改合入笔记")}</button></div>}
    {!file ? (!error && <Busy/>) : preview ?
      <div className="paper-note-preview" ref={previewPane}><Answer run={{answer:body}} readingNote sourceLine={0} open={open}/></div> :
      <textarea ref={textarea} value={body} aria-label={t("笔记正文")} placeholder={t("记笔记…")} spellCheck={false}
        onSelect={e => { cursor.current = [e.currentTarget.selectionStart,e.currentTarget.selectionEnd]; }}
        onChange={e => book.edit(e.target.value)} onKeyDown={e => {
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); void book.save(); }
        }} />}
  </div>;
}
