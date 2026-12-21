import React, { useState, useEffect, useRef } from "react";
import { currentLanguage } from "./locale";
import { api, asBase64, Modal, Row } from "./shared";
import {
  Check,
  Paperclip,
  ChevronRight,
  FileText,
  Folder,
  Search,
  BookOpen,
  Upload,
  Globe,
} from "lucide-react";
import "./exploration.css";
import { LinkFolders, browseFiles } from "./ExplorationLinkFolders";

const sourceTypes = ".pdf,.epub,.md,.markdown,.txt,.tex,.bib,.htm,.html,.doc,.docx,.docm,.xls,.xlsx,.xlsm,.ppt,.pptx,.pptm,.rtf,.odt,.ods,.odp,.key,.pages,.numbers,.npy,.npz,.csv,.tsv,.zip,.tar,.tgz,.gz,.bz2,.xz,.7z,.rar,.jar,.whl,.kmz,.json,.py,.ipynb,.wl,.jl,.r,.log,.xml,.toml,.yaml,.yml,.org,.rst,.qmd,.rmd,.eps,.ps,.heic,.heif,.tif,.tiff,.psd,.svg,image/*,audio/*,video/*";
export const tr = (en: string, zh: string) =>
  currentLanguage() === "zh" ? zh : en;
export const short = (name: string) =>
  name?.split("/").pop()?.replace(/\.(md|markdown)$/i, "");
export const get = (k: string, init: any) => {
  try {
    return JSON.parse(localStorage.getItem(k) ?? "null") ?? init;
  } catch {
    return init;
  }
};
export const store = (k: string, value: any) =>
  localStorage.setItem(k, JSON.stringify(value));
export const fileURL = (base: string, s: Row) =>
  "/api/v1/" + base + "/sources/" + s.id + "/file";
export function Icon({ title, children, pressed, ...props }: any) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={pressed}
      className="ex-icon"
      {...props}
    >
      {children}
    </button>
  );
}
export const upload = async (base: string, file: File) => {
  const encoded = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
  return api(base + "/import", "PUT", { name: file.name, data: encoded });
};

// Each open editor owns a draft slot until unmount. Browser locks are released
// on a crash, so the next visit can reclaim an abandoned draft without copying
// text being typed in another window.
export function useDraftSlot(prefix: string) {
  const [slot, setSlot] = useState("");
  React.useLayoutEffect(() => {
    let live = true,
      release: () => void;
    const held = new Promise<void>((end) => {
      release = end;
    });
    const claim = async () => {
      let keys: string[] = [];
      try {
        const prior = sessionStorage.getItem(prefix);
        keys = Object.keys(localStorage).filter(
          (k) => k === prefix || k.startsWith(prefix + ":slot:"),
        );
        if (prior && keys.includes(prior))
          keys = [prior, ...keys.filter((k) => k !== prior)];
      } catch {}
      const fresh = prefix + ":slot:" + crypto.randomUUID();
      // A new UUID has no existing owner. Request the lock in this same task
      // before typing is possible. Recovery still waits for exclusive access.
      if (!keys.length) setSlot(fresh);
      for (const k of [...keys, fresh]) {
        if (!live) return;
        await navigator.locks.request(
          k,
          { ifAvailable: true },
          async (lock) => {
            if (!lock || !live) return;
            try {
              sessionStorage.setItem(prefix, k);
            } catch {}
            setSlot(k);
            await held;
          },
        );
      }
    };
    claim().catch(() => {
      if (live) setSlot(current =>
        current.startsWith(prefix + ":slot:") ? current : prefix,
      );
    });
    return () => {
      live = false;
      release();
    };
  }, [prefix]);
  return slot === prefix || slot.startsWith(prefix + ":slot:") ? slot : "";
}
export function QuickCapture(props: any) {
  const slot = useDraftSlot("atlas-capture:" + props.library);
  return slot ? <CaptureForm {...props} slot={slot} /> : null;
}
function CaptureForm({
  slot: key,
  page,
  root,
  obj,
  editor,
  context,
  selection,
  currentWork,
  close,
  done,
}: any) {
  const initial = get(key, {});
  const [projects, P] = useState<Row[]>([]),
    [pid, S] = useState(
      initial.project || (page === "learning" ? root?.id : "") || "",
    ),
    [text, T] = useState(initial.text || ""),
    [err, E] = useState(""),
    [busy, B] = useState(false);
  const capture = useRef(initial.capture || crypto.randomUUID());
  const [origin, setOrigin] = useState<Row | undefined>(() =>
    initial.capture
      ? initial.origin
      : currentWork
        ? currentWork
        : page === "literature" &&
            (obj?.kind === "work" || selection?.locator?.work_id)
          ? {
              kind: "work",
              work: selection?.locator?.work_id || obj.id,
              asset: selection?.locator?.asset_id,
            }
          : page === "learning" &&
              root?.id === context?.project &&
              context?.source
            ? {
                kind: "source",
                source: context.source,
                section: context.section,
                location: "§ " + ((context.section ?? 0) + 1),
              }
            : page === "learning" &&
                root?.id === context?.project &&
                context?.note
              ? { kind: "note", note: context.note }
              : ["writing", "research"].includes(page) &&
                  root?.id &&
                  editor?.owner === root.id &&
                  editor.name
                ? {
                    kind: page,
                    owner: root.id,
                    path: editor.name,
                    location: editor.writing
                      ? "§ " + editor.writing.start + "–" + editor.writing.end
                      : editor.selection?.slice(0, 200),
                  }
                : undefined,
  );
  useEffect(() => {
    api("exploration/projects", "PUT")
      .then((x) => {
        P(x.items);
        S((old) => (x.items.some((i) => i.id === old) ? old : x.default));
      })
      .catch((e) => E(e.message));
  }, []);
  const change = (value: string, id = pid, ref = origin) => {
    T(value);
    try {
      store(key, {
        project: id,
        capture: capture.current,
        text: value,
        origin: ref,
      });
    } catch {
      E(
        tr(
          "Cannot keep a local draft. Save now.",
          "无法缓存草稿，请立即保存。",
        ),
      );
    }
  };
  async function add(file: File) {
    if (!file || !pid) return;
    B(true);
    try {
      const r = await upload("exploration/" + pid, file);
      change(text + "\n![" + r.title + "](#image/" + r.id + ")\n");
    } catch (e) {
      E(e.message);
    } finally {
      B(false);
    }
  }
  async function save() {
    if (!text.trim() || busy || !pid) return;
    B(true);
    try {
      await api("exploration/" + pid + "/edit", "POST", {
        op: "save",
        capture: capture.current,
        text,
        origin,
        location: origin?.location,
      });
      if (get(key, {})?.capture === capture.current)
        localStorage.removeItem(key);
      done();
    } catch (e) {
      if (e.status === 409) {
        capture.current = crypto.randomUUID();
        change(text);
      }
      E(e.message);
      B(false);
    }
  }
  return (
    <Modal
      title={tr("Quick note", "随手记")}
      close={close}
      className="ex-modal"
    >
      <div className="ex-form">
        <select
          disabled={busy || text.includes("#image/")}
          value={pid}
          onChange={(e) => {
            S(e.target.value);
            change(text, e.target.value);
          }}
        >
          {projects.map((i) => (
            <option key={i.id} value={i.id}>
              {i.title}
            </option>
          ))}
        </select>
        <textarea
          autoFocus
          readOnly={busy}
          placeholder={tr("Write down a thought…", "记下刚刚想到的事…")}
          rows={6}
          value={text}
          onChange={(e) => change(e.target.value)}
          onPaste={(e) => {
            if (e.clipboardData.files[0]) {
              e.preventDefault();
              add(e.clipboardData.files[0]);
            }
          }}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") save();
          }}
        />
        {origin && (
          <button
            type="button"
            onClick={() => {
              setOrigin(undefined);
              store(key, { project: pid, capture: capture.current, text });
            }}
          >
            {tr("Linked to the current item · Remove", "关联当前内容 · 移除")}{" "}
            {origin.location?.slice(0, 50)}
          </button>
        )}
        {err && <div role="alert">{err}</div>}
        <div className="ex-line">
          <label className="ex-textbtn">
            <Paperclip size={15} />
            {tr("Image", "图片")}
            <input
              hidden
              type="file"
              accept="image/*"
              onChange={(e) => add(e.target.files[0])}
            />
          </label>
          <span className="ex-spacer" />
          <button
            className="ex-main"
            onClick={save}
            disabled={busy || !text.trim() || !pid}
          >
            {tr("Save note", "保存笔记")} <Check size={14} />
          </button>
        </div>
      </div>
    </Modal>
  );
}

export function Picker({
  view,
  start = "work",
  onChoose,
  close,
  title,
  base,
  exclude = "",
  beforeImport,
}: any) {
  const importKey = useRef({ file: null as File | null, id: "" });
  async function importLibrary(file: File) {
    if (!file) return;
    await beforeImport?.();
    if (importKey.current.file !== file)
      importKey.current = { file, id: crypto.randomUUID() };
    const { items } = await api("imports", "POST", {
      name: file.name,
      base64: await asBase64(file),
      idempotency_key: importKey.current.id,
    });
    const row = items[0];
    if (items.length !== 1 || !row.work?.id)
      throw new Error(
        tr(
          "Select the imported work from your library.",
          "请在馆藏中选择刚导入的作品。",
        ),
      );
    await onChoose({
      kind: "work",
      work: row.work.id,
      asset: row.asset?.id || row.asset || "",
      version: row.version_id,
      title: row.work.title,
      location: loc,
    });
  }
  const [kind, K] = useState(start),
    [q, Q] = useState(""),
    [items, L] = useState<Row[]>([]),
    [err, E] = useState(""),
    [owner, O] = useState(""),
    [path, D] = useState(""),
    [busy, B] = useState(false),
    [loc, V] = useState(""),
    [note, N] = useState<Row | null>(null),
    [branch, setBranch] = useState(""),
    [loading, loadingNow] = useState(false),
    [offset, nextPage] = useState(0),
    [more, morePages] = useState<number | null>(null);
  const scoped = kind === "writing" || kind === "research";
  const heading =
    branch ||
    (kind === "local"
      ? view.title
      : kind === "work"
        ? tr("All works", "全部馆藏")
        : kind === "notes"
          ? tr("All notes", "全部笔记")
          : tr("Choose a project", "选择项目"));
  function selectFolder(o: string, p: string, name: string) {
    if (o !== owner || p !== path || offset || (!scoped && q)) L([]);
    O(o);
    D(p);
    setBranch(name);
    nextPage(0);
    Q("");
  }
  useEffect(() => {
    let current = true;
    E("");
    if (!offset) L([]);
    morePages(null);
    loadingNow(false);
    if (kind === "web" || kind === "local" || (scoped && !owner)) return;
    loadingNow(true);
    const id = setTimeout(
      async () => {
        try {
          const x: Row[] = scoped
            ? await browseFiles(kind, owner, path)
            : await api(
                "exploration/find?" +
                  new URLSearchParams({
                    kind,
                    q,
                    owner,
                    path,
                    offset: String(offset),
                  }),
              );
          if (!current) return;
          const results = x.filter((r) => r.id !== exclude && !r.dir);
          L((old) => (offset ? [...old, ...results] : results));
          if (!scoped && x.length >= (kind === "work" ? 75 : 100))
            morePages(
              offset +
                (kind === "work"
                  ? new Set(x.map((r) => r.work)).size
                  : x.length),
            );
        } catch (e) {
          if (current) E(e.message);
        } finally {
          if (current) loadingNow(false);
        }
      },
      q ? 140 : 0,
    );
    return () => {
      current = false;
      clearTimeout(id);
    };
  }, [kind, scoped ? "" : q, owner, path, offset, exclude]);
  const visible =
    kind === "local"
      ? [
          ...view.localFiles,
          ...view.sources.filter((s) => s.file && !s.local),
          ...view.notes
            .filter((n) => n.id !== exclude)
            .map((n) => ({
              ...n,
              file: n.name,
              title: n.name.split("/").pop(),
            })),
        ].filter(
          (r) =>
            (!path || r.file.startsWith(path + "/")) &&
            (r.title + " " + r.file)
              .toLowerCase()
              .includes(q.trim().toLowerCase()),
        )
      : scoped
        ? items.filter((row) =>
            (row.name || row.title || "")
              .toLowerCase()
              .includes(q.trim().toLowerCase()),
          )
        : items;
  async function use(fn) {
    B(true);
    E("");
    try {
      await fn();
    } catch (e) {
      E(e.message);
    } finally {
      B(false);
    }
  }
  async function choose(r: Row, anchor?: string) {
    await use(async () => {
      if (kind === "local") {
        if (r.refs)
          await onChoose({
            kind: "note",
            note: r.id,
            title: r.name,
            location: loc,
          });
        else {
          const existing = r.id.startsWith("disk:")
            ? await api(base + "/edit", "POST", {
                op: "open_file",
                name: r.file,
                stamp: r.stamp,
              })
            : r;
          await onChoose({ existing, location: loc });
        }
      } else if (kind === "notes") {
        if (start === "notes" && !note) {
          N(await api("exploration/links/" + r.id));
          return;
        }
        await onChoose({
          kind: "note",
          note: r.id,
          title: r.name || r.title,
          location: loc,
          anchor,
        });
      } else if (kind === "work") await onChoose({ ...r, location: loc });
      else if (!owner) {
        O(r.id);
        Q("");
      } else if (r.dir) {
        D(r.path);
      } else await onChoose({ kind, owner, path: r.path, location: loc });
    });
  }
  return (
    <Modal className="ex-modal ex-link-picker" title={title} close={close}>
      <div className="ex-form">
        {start !== "notes" && (
          <div className="ex-choices">
            {[
              ["work", tr("Library", "馆藏")],
              ["local", tr("This project", "当前项目")],
              ["notes", tr("Notes", "笔记")],
              ["research", tr("Research", "研究")],
              ["writing", tr("Writing", "写作")],
              ["web", tr("Import", "导入")],
            ].map(([k, t]) => (
              <button
                key={k}
                aria-pressed={kind === k}
                onClick={() => {
                  if (kind === k) return;
                  L([]);
                  K(k);
                  selectFolder("", "", "");
                  N(null);
                }}
              >
                {t}
              </button>
            ))}
          </div>
        )}
        {kind === "web" ? (
          <>
            <label className="ex-drop">
              <Upload size={18} />
              {tr("Open a local copy", "导入本地副本")}
              <input
                hidden
                type="file"
                disabled={busy}
                accept={sourceTypes}
                onChange={(e) => {
                  const f = e.target.files[0];
                  if (f)
                    use(async () =>
                      onChoose({ existing: await upload(base, f) }),
                    );
                }}
              />
            </label>
            <form
              className="ex-line"
              onSubmit={(e) => {
                e.preventDefault();
                use(async () =>
                  onChoose({
                    existing: await api(base + "/import", "PUT", { url: q }),
                  }),
                );
              }}
            >
              <input
                required
                type="url"
                placeholder="https://"
                value={q}
                onChange={(e) => Q(e.target.value)}
              />
              <button className="ex-main" disabled={busy}>
                <Globe size={14} />
                {tr("Save", "保存")}
              </button>
            </form>
          </>
        ) : note ? (
          <>
            <button onClick={() => N(null)}>‹ {short(note.name)}</button>
            <div className="ex-pick">
              <button disabled={busy} onClick={() => choose(note)}>
                <FileText size={15} />
                {tr("Entire note", "整篇笔记")}
              </button>
              {note.text.split(/\n/).map(
                (line, i) =>
                  line.trim() && (
                    <button key={i} onClick={() => choose(note, line)}>
                      <small>¶ {i + 1}</small>
                      <span>{line}</span>
                    </button>
                  ),
              )}
            </div>
          </>
        ) : (
          <>
            <div className="ex-link-browser">
              <LinkFolders
                view={view}
                key={kind}
                kind={kind}
                owner={owner}
                path={path}
                choose={selectFolder}
              />
              <div className="ex-link-matches">
                <strong title={heading}>{heading}</strong>
                <input
                  autoFocus
                  type="search"
                  disabled={scoped && !owner}
                  placeholder={
                    kind === "work"
                      ? tr(
                          "Title, author, DOI or ISBN",
                          "题名、作者、DOI 或 ISBN",
                        )
                      : tr("Search…", "搜索…")
                  }
                  value={q}
                  onChange={(e) => {
                    if (!scoped) L([]);
                    Q(e.target.value);
                    nextPage(0);
                  }}
                />
                <div className="ex-pick" aria-busy={loading}>
                  {visible.map((r, i) => (
                    <button
                      key={i}
                      disabled={busy}
                      title={[
                        r.title || r.path || r.name,
                        r.authors?.join(", "),
                        r.year,
                        r.filename,
                      ]
                        .filter(Boolean)
                        .join("\n")}
                      onClick={() => choose(r)}
                    >
                      {r.dir ? (
                        <Folder size={16} />
                      ) : kind === "work" ? (
                        <BookOpen size={16} />
                      ) : (
                        <FileText size={16} />
                      )}
                      <span>
                        <b>{r.title || r.name}</b>
                        {kind === "work" && (
                          <small>
                            {[
                              r.authors?.length > 1
                                ? r.authors[0] + " et al."
                                : r.authors?.[0],
                              r.year,
                              r.edition,
                              r.label,
                              r.isbn && "ISBN " + r.isbn,
                              r.format === "metadata"
                                ? tr("Bibliography only", "仅书目")
                                : r.filename,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </small>
                        )}
                        {kind === "local" && (
                          <small>
                            {r.local || r.refs
                              ? r.file
                              : tr("Attachments", "附件")}
                          </small>
                        )}
                        {kind === "notes" && <small>{r.excerpt}</small>}
                      </span>
                      <ChevronRight size={14} />
                    </button>
                  ))}
                  {!visible.length && !(scoped && !owner) && (
                    <small>
                      {loading
                        ? tr("Loading…", "加载中…")
                        : tr("No matches", "没有匹配项")}
                    </small>
                  )}
                  {more !== null && (
                    <button className="ex-more" onClick={() => nextPage(more)}>
                      {tr("Load more", "加载更多")}
                    </button>
                  )}
                </div>
              </div>
            </div>
            {kind === "work" && (
              <label className="ex-textbtn">
                <Upload size={14} />
                {tr("Import into library and link…", "导入馆藏并关联…")}
                <input
                  hidden
                  type="file"
                  accept={sourceTypes}
                  disabled={busy}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) use(() => importLibrary(file));
                  }}
                />
              </label>
            )}
            {start !== "notes" && (
              <input
                placeholder={tr(
                  "Chapter or printed page (optional)",
                  "章节或印刷页码（可选）",
                )}
                value={loc}
                onChange={(e) => V(e.target.value)}
              />
            )}
          </>
        )}
        {busy && <small>{tr("Opening…", "正在打开…")}</small>}
        {err && <div role="alert">{err}</div>}
      </div>
    </Modal>
  );
}
