import React, { useEffect, useState } from "react";
import {
  ArrowRight,
  FileText,
  Check,
  RotateCcw,
  Folder,
  ArrowUpRight,
} from "lucide-react";
import { api, Modal, Row } from "./shared";
import { short, tr, Picker } from "./ExplorationCommon";
import { Preview } from "./ExplorationNote";
export function Dialogs({
  dialog,
  detachSource,
  base,
  shelf,
  view,
  close,
  request,
  act,
  go,
  open,
  openSource,
  pad,
  reload,
  openNote,
}: any) {
  const { type, item: n, parent = "" } = dialog;
  const [title, T] = useState(
      type === "move" ? n.name : ["new", "folder"].includes(type) ? parent : "",
    ),
    [parentFolder, chooseParent] = useState<Row | null>(null),
    [pid, P] = useState(view.id),
    [rows, R] = useState<Row[]>([]),
    [detail, D] = useState<Row | null>(null),
    [error, E] = useState(""),
    [busy, B] = useState(false);
  const run = async (f) => {
    B(true);
    E("");
    try {
      await f();
    } catch (e) {
      E(e.message);
    } finally {
      B(false);
    }
  };
  useEffect(() => {
    if (type === "history")
      run(async () => {
        R(await api(base + "/history/" + n.id));
      });
  }, [type]);
  useEffect(() => {
    if (type === "versions")
      run(async () => R(await api(base + "/sources/" + n.id + "/versions")));
    if (type === "linked" || type === "legacy")
      run(async () => {
        const result = await api(
          type === "linked" ? "exploration/links/" + n.id : "objects/" + n.id,
        );
        D(result);
      });
  }, [type, n?.id]);
  if (type === "linked" || type === "legacy")
    return (
      <Modal
        className="ex-modal"
        title={detail?.title || detail?.name || tr("Linked note", "关联笔记")}
        close={close}
      >
        <div className="ex-form">
          {detail && (
            <>
              <div className="ex-reading">
                <Preview
                  base={
                    type === "linked" ? "exploration/" + detail.project : base
                  }
                  text={
                    type === "linked"
                      ? detail.text
                      : [
                          detail.data.goal,
                          detail.data.body,
                          detail.data.description,
                        ]
                          .filter(Boolean)
                          .join("\n\n") || detail.title
                  }
                />
              </div>
              {type === "linked" && (
                <>
                  {n.anchor && <blockquote>{n.anchor}</blockquote>}
                  <button
                    className="ex-main"
                    onClick={() => {
                      close();
                      open(
                        { kind: "exploration-note", id: n.id },
                        { anchor: n.anchor },
                      );
                    }}
                  >
                    {tr("Open in original project", "进入所属项目")}
                    <ArrowUpRight size={14} />
                  </button>
                </>
              )}
            </>
          )}
          {error && <div role="alert">{error}</div>}
        </div>
      </Modal>
    );
  if (type === "versions") {
    const same = (r: Row) =>
      r.version === n.version && r.asset === n.asset && r.sha === n.sha;
    return (
      <Modal
        className="ex-modal"
        title={tr("Source versions", "来源版本")}
        close={close}
      >
        <div className="ex-form">
          <b>{n.title}</b>
          <small>
            {tr("Cited version", "引用版本")} ·{" "}
            {n.label || n.filename || n.path} · {n.version?.slice(0, 16)}
          </small>
          {n.kind === "web" && (
            <button
              onClick={() =>
                run(async () => {
                  await api(base + "/import", "PUT", { url: n.url });
                  await reload();
                  R(await api(base + "/sources/" + n.id + "/versions"));
                })
              }
              disabled={busy}
            >
              {tr("Check website for changes", "检查网页更新")}
            </button>
          )}
          <div className="ex-pick">
            {rows.map((r, i) => (
              <button
                key={i}
                disabled={busy || same(r)}
                onClick={() =>
                  run(async () => {
                    const s = r.id ? r : await request({ op: "source", ...r });
                    await reload();
                    close();
                    openSource(s.id);
                  })
                }
              >
                {same(r) ? <Check size={14} /> : <ArrowUpRight size={14} />}
                <span>
                  {r.label || r.filename || r.title}
                  <small>
                    {r.version?.slice(0, 16)}{" "}
                    {r.sha && " · " + r.sha.slice(0, 12)}{" "}
                    {same(r) && " · " + tr("Current", "当前版本")}
                  </small>
                </span>
              </button>
            ))}
          </div>
          <small>
            {tr(
              "Open a version to compare. Existing citations will keep their original version.",
              "选择版本打开对照。已有引用仍指向原来的版本。",
            )}
          </small>
          {error && <div role="alert">{error}</div>}
        </div>
      </Modal>
    );
  }
  if (type === "find")
    return <Find close={close} open={open} view={view} shelf={shelf} />;
  if (type === "deliver")
    return (
      <Handoff {...{ base, view, close, request, open, reload, n, pad }} />
    );
  if (type === "trashAttachment" || type === "detachSource") {
    const detach = type === "detachSource";
    const count = detach
      ? view.notes.filter((note) => note.refs.some((r) => r.id === n.id)).length
      : 0;
    return (
      <Modal
        className="ex-modal ex-trash-confirm"
        close={close}
        title={
          detach
            ? tr("Remove linked source?", "移除关联资料？")
            : tr("Delete attachment?", "删除附件？")
        }
      >
        <strong translate="no">{n.title}</strong>
        <p>
          {detach
            ? tr(
                `Remove this source from the project${count ? " and " + count + (count === 1 ? " linked note" : " linked notes") : ""}. The original, annotations and citations in your notes will stay available.`,
                `将解除此项目${count ? "和 " + count + " 篇笔记" : ""}与该资料的关联。原文、批注和笔记正文中的引用都会保留。`,
              )
            : tr(
                "This moves the file to project trash. Notes keep their links. Undo the deletion to display it again.",
                "文件将移到项目回收站。笔记中的引用会保留，撤销删除即可恢复显示。",
              )}
        </p>
        {error && <p role="alert">{error}</p>}
        <div className="ex-actions">
          <button onClick={close}>{tr("Cancel", "取消")}</button>
          <button
            className="danger"
            disabled={busy}
            onClick={() =>
              run(async () => {
                if (detach) await detachSource(n.id);
                else {
                  await request({ op: "trash_attachment", source: n.id });
                  await reload();
                }
                close();
              })
            }
          >
            {detach
              ? tr("Remove link", "移除关联")
              : tr("Delete attachment", "删除附件")}
          </button>
        </div>
      </Modal>
    );
  }
  if (["book", "link", "source", "noteLink"].includes(type)) {
    return (
      <Picker
        view={view}
        title={
          type === "book"
            ? tr("New note from library", "从文献创建笔记")
            : type === "noteLink"
              ? tr("Insert note link", "插入笔记链接")
              : tr("Link source", "关联资料")
        }
        start={type === "noteLink" ? "notes" : "work"}
        beforeImport={() => pad.current?.flush()}
        base={base}
        exclude={n?.id}
        close={close}
        onChoose={async (r) => {
          if (type === "noteLink") {
            pad.current?.insert(
              "[" +
                short(r.title).replace(/[\[\]]/g, "") +
                "](#note/" +
                r.note +
                (r.anchor
                  ? "/" + encodeURIComponent(r.anchor).replaceAll(")", "%29")
                  : "") +
                ")",
            );
            close();
            return;
          }
          let result;
          if (r.existing) {
            if (type === "book")
              result = await request({
                op: "save",
                source: r.existing.id,
                location: r.location,
                name: titleFor(r.existing.title),
                text: "",
              });
            else if (n)
              result = await request({
                op: "link",
                id: n.id,
                source: r.existing.id,
                location: r.location || undefined,
              });
            else result = r.existing;
          } else {
            const { id: ignored, ...params } = r;
            result = await request({
              op: "source",
              ...params,
              ...(type === "book"
                ? { new: true, text: "", name: titleFor(r.title || r.path) }
                : n
                  ? { id: n.id }
                  : {}),
            });
          }
          await reload();
          close();
          if (type === "book") openNote(result.id);
          if (type === "source") openSource(result.id);
        }}
      />
    );
  }
  if (type === "history")
    return (
      <Modal
        className="ex-modal"
        title={tr("Revision history", "历史版本")}
        close={close}
      >
        <div className="ex-form">
          {view.dir?.startsWith("/") && (
            <small>
              <code translate="no" title={view.path + "/.atlas/history/"}>
                .atlas/history/
              </code>
            </small>
          )}
          {detail ? (
            <>
              <button onClick={() => D(null)}>‹ {short(n.name)}</button>
              <pre>{detail.text}</pre>
              <button
                className="ex-main"
                onClick={() =>
                  run(async () => {
                    if (detail.project !== view.id || detail.name !== n.name) {
                      const latest = await api(base + "/notes/" + n.id);
                      const moved = await request({
                        op: "move",
                        id: n.id,
                        target: detail.project,
                        name: detail.name,
                        version: latest.version,
                      });
                      if (detail.text !== moved.text)
                        await api(
                          "exploration/" + detail.project + "/edit",
                          "POST",
                          {
                            op: "save",
                            id: n.id,
                            version: moved.version,
                            text: detail.text,
                          },
                        );
                      close();
                      open({ kind: "exploration-note", id: n.id });
                      return;
                    }
                    pad.current?.replace(detail.text);
                    await pad.current?.flush();
                    close();
                  })
                }
              >
                <RotateCcw size={14} />
                {tr("Restore version", "恢复此版本")}
              </button>
            </>
          ) : (
            <div className="ex-pick">
              {rows.map((r) => (
                <button
                  key={r.id}
                  onClick={() =>
                    run(async () =>
                      D(
                        await api(
                          base + "/history/" + n.id + "?revision=" + r.id,
                        ),
                      ),
                    )
                  }
                >
                  <FileText size={15} />
                  <span>
                    {r.name}
                    <small>
                      {new Date(r.time * 1000).toLocaleString()} · {r.actor}
                    </small>
                  </span>
                </button>
              ))}
            </div>
          )}
          {error && <div role="alert">{error}</div>}
        </div>
      </Modal>
    );
  const titleForDialog = {
    new: tr("New note", "新建笔记"),
    project: tr("New exploration", "新建探索项目"),
    folder: tr("New folder", "新建文件夹"),
    move: tr("Rename or move", "重命名或移动"),
  }[type];
  return (
    <Modal className="ex-modal" close={close} title={titleForDialog}>
      <form
        className="ex-form"
        onSubmit={(e) => {
          e.preventDefault();
          run(async () => {
            if (type === "project") {
              const x = await api("exploration/projects", "POST", {
                title,
                folder_token: parentFolder?.folder_token,
              });
              close();
              go(x.id);
              return;
            }
            if (type === "folder") await request({ op: "folder", name: title });
            if (type === "new") {
              const x = await request({ op: "save", name: title, text: "" });
              await reload();
              close();
              openNote(x.id);
              return;
            }
            if (type === "move") {
              await pad.current?.flush();
              const source = await api(base + "/notes/" + n.id);
              const x = await request({
                op: "move",
                id: n.id,
                target: pid,
                version: source.version,
                name: title,
              });
              if (pid !== view.id) {
                close();
                open({ kind: "exploration-note", id: x.id });
                return;
              }
            }
            await reload();
            close();
          });
        }}
      >
        {type === "move" && (
          <select value={pid} onChange={(e) => P(e.target.value)}>
            {shelf.items.map((x) => (
              <option key={x.id} value={x.id}>
                {x.title}
              </option>
            ))}
          </select>
        )}
        <input
          autoFocus
          required={type !== "new"}
          value={title}
          placeholder={
            type === "project"
              ? tr("Project name", "项目名称")
              : type === "folder"
                ? tr("Folder name", "文件夹名称")
                : tr("Name or folder/name.md", "名称或 文件夹/名称.md")
          }
          onFocus={(e) => {
            if (type === "move") e.target.select();
          }}
          onChange={(e) => T(e.target.value)}
        />
        {type === "project" ? (
          <>
            <div className="ex-line">
              <span>{tr("Save under", "保存位置")}</span>
              <span className="ex-spacer" />
              {parentFolder && (
                <button type="button" onClick={() => chooseParent(null)}>
                  {tr("Use default", "恢复默认")}
                </button>
              )}
              <button
                className="ex-choose-folder"
                type="button"
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    const result = await api(
                      "exploration/choose-folder",
                      "POST",
                      {},
                    );
                    if (!result.cancelled) chooseParent(result);
                  })
                }
              >
                <Folder size={15} />
                {tr("Choose folder…", "选择文件夹…")}
              </button>
            </div>
            <small className="ex-location">
              {parentFolder
                ? parentFolder.path + "/" + title.trim()
                : shelf.base}
            </small>
          </>
        ) : (
          <small>
            {tr("Use / to create nested folders.", "使用 / 创建多级目录。")}
          </small>
        )}
        {error && <div role="alert">{error}</div>}
        <button className="ex-main" disabled={busy}>
          {type === "move" ? tr("Save", "保存") : tr("Create", "创建")}
          <ArrowRight size={15} />
        </button>
      </form>
    </Modal>
  );
}
function titleFor(title: string) {
  return title
    ?.replace(/[/\\:\n]/g, " ")
    .replace(/^[. ]+/, "")
    .slice(0, 48);
}
function Find({ close, open, view, shelf }: any) {
  const [q, Q] = useState(""),
    [rows, R] = useState<Row[]>([]),
    [pid, P] = useState(view.id);
  useEffect(() => {
    let live = true;
    const id = setTimeout(
      () =>
        api(
          "exploration/find?q=" +
            encodeURIComponent(q) +
            "&owner=" +
            encodeURIComponent(pid),
        ).then((x) => live && R(x)),
      130,
    );
    return () => {
      clearTimeout(id);
      live = false;
    };
  }, [q, pid]);
  return (
    <Modal
      className="ex-modal"
      close={close}
      title={tr("Search notes", "搜索笔记")}
    >
      <div className="ex-form">
        <div className="ex-choices">
          <button aria-pressed={!!pid} onClick={() => P(view.id)}>
            {tr("This project", "当前项目")}
          </button>
          <button aria-pressed={!pid} onClick={() => P("")}>
            {tr("All projects", "全部项目")}
          </button>
        </div>
        <input
          value={q}
          autoFocus
          placeholder={tr("Search notes", "搜索笔记")}
          onChange={(e) => Q(e.target.value)}
        />
        <div className="ex-pick">
          {rows.map((n) => (
            <button
              key={n.id}
              onClick={() => {
                close();
                open(n);
              }}
            >
              <FileText size={15} />
              <span>
                {n.title}
                <small>
                  {shelf.items.find((o) => o.id === n.project)?.title} ·{" "}
                  {n.excerpt}
                </small>
              </span>
            </button>
          ))}
        </div>
      </div>
    </Modal>
  );
}

function Handoff({ base, n, view, close, request, open, reload, pad }: any) {
  const [target, A] = useState(n.target || "research"),
    [draft, D] = useState<Row | null>(null),
    [dest, S] = useState(""),
    [name, N] = useState(""),
    [targets, T] = useState<Row[]>([]),
    [files, F] = useState<Row[]>([]),
    [err, E] = useState(""),
    [busy, B] = useState(false),
    [title, J] = useState(short(n.title || n.name)),
    [at, U] = useState(""),
    [summary, M] = useState("");
  const load = async (id) => D(await api(base + "/drafts/" + id));
  useEffect(() => {
    if (n.target) load(n.id).catch((e) => E(e.message));
  }, []);
  useEffect(() => {
    let live = true;
    S("");
    N("");
    F([]);
    if (target !== "literature")
      api("exploration/find?kind=" + target)
        .then((x) => {
          if (live) T(x);
        })
        .catch((e) => E(e.message));
    return () => {
      live = false;
    };
  }, [target]);
  useEffect(() => {
    let live = true;
    if (dest && target === "writing")
      api("exploration/find?kind=writing&owner=" + dest)
        .then((x) => {
          if (live) F(x.filter((f) => f.text));
        })
        .catch((e) => E(e.message));
    return () => {
      live = false;
    };
  }, [dest]);
  const works = view.sources.filter(
    (r) => r.file && !r.work && draft?.sources.some((t) => t.id === r.id),
  );
  const moduleName = {
    research: tr("Research", "研究"),
    writing: tr("Writing", "写作"),
    literature: tr("Library", "馆藏"),
  };
  return (
    <Modal
      title={
        draft
          ? tr("Review handoff", "确认交接")
          : tr("Prepare a draft", "准备交接草案")
      }
      className="ex-modal"
      close={close}
    >
      <form
        className="ex-form"
        onSubmit={async (e) => {
          e.preventDefault();
          E("");
          B(true);
          try {
            if (!draft) {
              await pad.current?.flush();
              const latest = await api(base + "/notes/" + n.id);
              const r = await request({
                op: "prepare",
                target,
                id: n.id,
                version: latest.version,
                summary,
              });
              await load(r.id);
              await reload();
            } else {
              await api(base + "/drafts/" + draft.id + "/receive", "POST", {
                version: draft.version,
                target,
                destination: dest,
                source: name,
                name,
                head: files.find((f) => f.path === name)?.head,
                at: at ? Number(at) : null,
                title,
              });
              await load(draft.id);
              await reload();
            }
          } catch (e) {
            E(e.message);
          } finally {
            B(false);
          }
        }}
      >
        <select
          value={target}
          disabled={!!draft || busy}
          onChange={(e) => A(e.target.value)}
        >
          {Object.keys(moduleName).map((k) => (
            <option value={k} key={k}>
              {moduleName[k]}
            </option>
          ))}
        </select>
        {!draft ? (
          <>
            <b>{n.name}</b>
            <textarea
              placeholder={tr(
                "Question, evidence, open points and next steps…",
                "问题、依据、待验证的部分和下一步…",
              )}
              rows={4}
              value={summary}
              onChange={(e) => M(e.target.value)}
            />
            <small>
              {tr(
                "Creates a Markdown draft in this exploration.",
                "先在当前探索项目保存 Markdown 草案。",
              )}
            </small>
          </>
        ) : (
          <>
            <pre>{draft.text}</pre>
            {target === "literature" ? (
              <>
                <select
                  required
                  value={name}
                  onChange={(e) => N(e.target.value)}
                >
                  <option value="">
                    {tr("Select a new source", "选择新来源")}
                  </option>
                  {works.map((r) => (
                    <option value={r.id} key={r.id}>
                      {r.title}
                    </option>
                  ))}
                </select>
                {!works.length && (
                  <small>
                    {tr(
                      "No new files. Link an imported file to this note first.",
                      "没有新文件。请先将导入的资料关联到笔记。",
                    )}
                  </small>
                )}
              </>
            ) : (
              <>
                <select
                  required={target === "writing"}
                  value={dest}
                  onChange={(e) => {
                    S(e.target.value);
                    N("");
                  }}
                >
                  <option value="">
                    {target === "writing"
                      ? tr("Choose manuscript", "选择稿件")
                      : tr("Create a research project", "新建研究课题")}
                  </option>
                  {targets.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.title}
                    </option>
                  ))}
                </select>
                {target === "research" && !dest && (
                  <input
                    required
                    placeholder={tr("Research title", "课题名称")}
                    value={title}
                    onChange={(e) => J(e.target.value)}
                  />
                )}
                {target === "writing" && dest && (
                  <>
                    <select
                      required
                      value={name}
                      onChange={(e) => N(e.target.value)}
                    >
                      <option value="">{tr("Choose file", "选择文件")}</option>
                      {files.map((f) => (
                        <option key={f.path}>{f.path}</option>
                      ))}
                    </select>
                    <input
                      type="number"
                      min="0"
                      value={at}
                      onChange={(e) => U(e.target.value)}
                      placeholder={tr(
                        "Character offset (default: end of file)",
                        "字符位置（留空则为末尾）",
                      )}
                    />
                  </>
                )}
              </>
            )}
            {draft.receipts.map((r) => (
              <button
                type="button"
                key={r.id}
                onClick={() =>
                  open({
                    id: r.destination,
                    kind: {
                      research: "project",
                      writing: "manuscript",
                      literature: "work",
                    }[target],
                  })
                }
              >
                <Check size={14} />
                {r.action === "proposed"
                  ? tr("Revision suggested", "已提交修订建议")
                  : tr("Received", "已接收")}{" "}
                ·{" "}
                {targets.find((x) => x.id === r.destination)?.title ||
                  r.artifact}
                <ArrowUpRight size={14} />
              </button>
            ))}
          </>
        )}
        {err && <div role="alert">{err}</div>}
        <button className="ex-main" disabled={busy || (!draft && n.target)}>
          {!draft
            ? tr("Save draft", "保存草案")
            : target === "research"
              ? dest
                ? tr("Add to project", "加入已有研究")
                : tr("Create project", "创建课题")
              : target === "literature"
                ? tr("Import into library", "导入馆藏")
                : tr("Suggest revision", "提交修订建议")}
          <ArrowRight size={14} />
        </button>
      </form>
    </Modal>
  );
}
