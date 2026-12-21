import { contentLanguage } from "./workspaceUI";
import { useAppearance } from "./appearance";
import { t } from "./locale";
import React, { useEffect, useRef, useState } from "react";
import { atButton, Nearby } from "./Nearby";
import { useEditorMenu } from "./EditorMenu";
import CodeMirror from "@uiw/react-codemirror";
import { markdown } from "@codemirror/lang-markdown";
import katex from "katex";
import "katex/dist/katex.min.css";
import {
  BookMarked,
  Check,
  ChevronDown,
  Code2,
  FileText,
  History,
  MoreHorizontal,
  Play,
  Plus,
  Save,
  Undo2,
} from "lucide-react";
import {
  api,
  Button,
  Empty,
  ErrorLine,
  Field,
  L,
  Modal,
  Row,
  stamp,
  useLoad,
} from "./shared";

function CompiledPdfPreview({ build }: { build: string }) {
  const { paper, paperColors, customPaper } = useAppearance();
  const { ink, background } = paperColors;
  const [low, high] = paper === "night" ? [background, ink] : [ink, background];
  const channel = (hex: string, at: number) =>
    parseInt(hex.slice(at, at + 2), 16);
  // A native PDF is a separate browser surface. Screen then multiply maps
  // black to low and white to high, using the same endpoints as the reader.
  const screen = [1, 3, 5].map((at) =>
    Math.round((255 * channel(low, at)) / channel(high, at)),
  );
  return (
    <div
      className="compiled-pdf-preview"
      data-paper={customPaper && paper !== "night" ? "custom" : paper}
      style={
        {
          "--preview-screen": "rgb(" + screen.join(" ") + ")",
          "--preview-high": high,
        } as React.CSSProperties
      }
    >
      <iframe title={t("编译 PDF")} src={"/api/v1/builds/" + build + "/pdf"} />
    </div>
  );
}

const MathPreview = React.memo(function MathPreview({ body }: any) {
  return (
    <div className="math-preview" lang={contentLanguage(body)}>
      {body
        .split(/(\$\$[\s\S]+?\$\$|\$[^$\n]+?\$)/g)
        .map((s: string, i: number) =>
          s.startsWith("$") ? (
            <span
              key={i}
              dangerouslySetInnerHTML={{
                __html: katex.renderToString(
                  s.slice(
                    s.startsWith("$$") ? 2 : 1,
                    s.startsWith("$$") ? -2 : -1,
                  ),
                  {
                    throwOnError: false,
                    trust: false,
                    displayMode: s.startsWith("$$"),
                  },
                ),
              }}
            />
          ) : (
            <span key={i}>{s}</span>
          ),
        )}
    </div>
  );
});
export function Editor({ obj, act, refresh, ask, onFile }: any) {
  const { mode } = useAppearance();
  const mid = obj.id,
    isMan = obj.kind === "manuscript";
  const [anchors, AS] = useState<Row[]>([]),
    [checkId, CI] = useState(""),
    [anchorId, AI] = useState(""),
    [purpose, PU] = useState("");
  const [more, setMore] = useState<ReturnType<typeof atButton> | null>(null);
  const [files, setFiles] = useState<Row[]>([]),
    [name, setName] = useState(""),
    [base, setBase] = useState(0),
    [text, setText] = useState(""),
    [baseline, setBaseline] = useState(""),
    [tab, setTab] = useState("source"),
    [panel, setPanel] = useState(""),
    [data, setData] = useState<any>(null),
    [err, fail] = useState(""),
    [builds, setBuilds] = useState<Row[]>([]),
    [works, setWorks] = useState<Row[]>([]),
    [wid, setWid] = useState(""),
    [newName, setNewName] = useState(""),
    [auto, autoSave] = useState(true);
  const dirty = text !== baseline,
    view = useRef<any>(null),
    version = useRef(0),
    saving = useRef<Promise<any> | null>(null),
    head = useRef({ name: "", rev: 0, body: "" }),
    draft = useRef(""),
    dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  useEffect(() => {
    onFile?.({ owner: mid, name });
    return () => onFile?.(null);
  }, [mid, name, onFile]);
  const menu = useEditorMenu({language:name.split(".").pop()});
  async function load(n: string, guard: number) {
    const file = await api(
      "documents/" + mid + "/file?name=" + encodeURIComponent(n),
    );
    if (guard !== version.current) return;
    head.current = { name: n, rev: file.rev, body: file.body ?? "" };
    draft.current = file.body ?? "";
    setName(n);
    setText(file.body ?? "");
    setBaseline(file.body ?? "");
    setBase(file.rev);
    fail("");
  }
  useEffect(() => {
    const guard = ++version.current;
    setName("");
    setText("");
    setBaseline("");
    setPanel("");
    setBuilds([]);
    api("documents/" + mid + "/files")
      .then(async (fs) => {
        if (guard !== version.current) return;
        setFiles(fs);
        const n = obj.data.entry || fs[0]?.name;
        if (n) await load(n, guard);
      })
      .catch((e) => fail(e.message));
    return () => {
      version.current++;
    };
  }, [mid]);
  useEffect(() => {
    let live = true;
    async function poll() {
      try {
        const fs = await api("documents/" + mid + "/files");
        if (!live) return;
        setFiles(fs);
        const head = fs.find((f: Row) => f.name === name);
        if (
          head &&
          head.rev !== base &&
          !dirtyRef.current &&
          !saving.current &&
          name
        )
          await load(name, version.current);
        if (isMan) {
          const bs = await api("builds?owner=" + mid);
          if (live) setBuilds(bs);
        }
      } catch (e) {
        if (live) fail(e.message);
      }
    }
    const t = setInterval(poll, 2400);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [mid, name, base]);
  async function save() {
    if (saving.current) return saving.current;
    if (!head.current.name || draft.current === head.current.body) return;
    const guard = version.current;
    async function flush() {
      let res;
      while (version.current === guard && draft.current !== head.current.body) {
        const sent = draft.current,
          current = head.current;
        res = await api("documents/" + mid + "/changes", "POST", {
          edits: [
            { name: current.name, base_revision: current.rev, body: sent },
          ],
        });
        if (version.current !== guard) break;
        head.current = {
          name: current.name,
          rev: res.files[0].rev,
          body: sent,
        };
        setBase(head.current.rev);
        setBaseline(sent);
        fail("");
      }
      return res;
    }
    saving.current = flush();
    try {
      return await saving.current;
    } catch (e) {
      if (e.data?.change_id) {
        setData(
          (await api("change-sets?scope=" + mid)).find(
            (x: Row) => x.id === e.data.change_id,
          ),
        );
        setPanel("conflict");
        autoSave(false);
      }
      throw e;
    } finally {
      saving.current = null;
    }
  }
  useEffect(() => {
    (window as any).__atlasSave = save;
    return () => {
      delete (window as any).__atlasSave;
    };
  }, [text, base, baseline, name]);
  useEffect(() => {
    if (!auto || !dirty) return;
    const t = setTimeout(() => save().catch((e) => fail(e.message)), 1400);
    return () => clearTimeout(t);
  }, [auto, text, base]);
  useEffect(() => {
    function leave(e: BeforeUnloadEvent) {
      if (dirtyRef.current) {
        e.preventDefault();
        e.returnValue = "";
      }
    }
    window.addEventListener("beforeunload", leave);
    return () => window.removeEventListener("beforeunload", leave);
  }, []);
  const latest = builds.find((b) => b.status === "succeeded");
  const stale =
    latest &&
    (dirty || files.some((f) => latest.manifest[f.name]?.sha !== f.sha));
  const sel = () => {
    const v = view.current;
    return v
      ? v.state.sliceDoc(v.state.selection.main.from, v.state.selection.main.to)
      : "";
  };
  async function history() {
    setData(await api("change-sets?scope=" + mid));
    setPanel("history");
  }
  const status = dirty ? t("有未保存修改") : t("修订 ") + base;
  const buildStatus = tab === "build" && latest
    ? t("PDF · 构建") + latest.seq + " · " + latest.digest.slice(0, 12) +
      (stale ? " · " + t("有尚未编译的修改") : "")
    : "";
  return (
    <section className="editor">
      <div className="editor-bar">
        <select
          aria-label={t("工程文件")}
          value={name}
          onChange={(e) => {
            const n = e.target.value;
            act(async () => {
              await save();
              await load(n, version.current);
            });
          }}
        >
          {files.map((f) => (
            <option key={f.name}>{f.name}</option>
          ))}
        </select>
        {isMan && (
          <button title={t("新建工程文件")} onClick={() => setPanel("new")}>
            <Plus size={16} />
          </button>
        )}
        <select aria-label={t("编辑模式")} value={tab} onChange={(e) => setTab(e.target.value)}>
          <option value="source">{t("源码")}</option>
          <option value="preview">{t("数学预览")}</option>
          {isMan && <option value="build">{t("构建与 PDF")}</option>}
        </select>
        <span className="spacer" />
        <small title={buildStatus || status}>{buildStatus || status}</small>
        <Button onClick={() => act(save)} disabled={!dirty}>
          <Save size={14} />
          {t("保存")}
        </Button>
        {isMan && (
          <Button
            primary
            onClick={() =>
              act(async () => {
                await save();
                await api("builds", "POST", { owner: mid });
                setBuilds(await api("builds?owner=" + mid));
                setTab("build");
              })
            }
          >
            <Play size={14} />
            {t("编译")}
          </Button>
        )}
        <button
          className="editor-more"
          title={t("更多工具")}
          aria-label={t("更多工具")}
          aria-expanded={!!more}
          onClick={(e) => setMore(more ? null : atButton(e.currentTarget))}
        >
          <MoreHorizontal size={16} />
        </button>
      </div>
      {more && (
        <Nearby anchor={more} label={t("更多工具")} close={() => setMore(null)}
          className="editor-file-actions">
          <small>{buildStatus || status}</small>
          <div onClick={(e) => {
            if ((e.target as HTMLElement).closest("button")) setMore(null);
          }}>
            <label className="inline">
              <input
                type="checkbox"
                checked={auto}
                onChange={(e) => autoSave(e.target.checked)}
              />
              {t("自动保存")}
            </label>
            <Button onClick={() => act(history)}>
              <History size={14} />
              {t("修订记录")}
            </Button>
            <Button onClick={() => ask(sel(), [])}>{t("选区问助手")}</Button>
            {isMan && (
              <>
                <Button
                  onClick={() =>
                    act(async () => {
                      await save();
                      setData(await api("manuscripts/" + mid + "/citations"));
                      AS(await api("anchors"));
                      setPanel("citations");
                    })
                  }
                >
                  {t("核对引用")}
                </Button>
                <Button
                  onClick={() =>
                    act(async () => {
                      setWorks(await api("works"));
                      setPanel("insert");
                    })
                  }
                >
                  {t("插入引用")}
                </Button>
                <Button
                  onClick={() => {
                    setData(sel());
                    setPanel("need");
                  }}
                >
                  {t("标记待补来源")}
                </Button>
              </>
            )}
          </div>
        </Nearby>
      )}
      <ErrorLine text={err} />
      {tab === "source" && (
        <CodeMirror
          theme={mode === "dark" ? "dark" : "light"}
          value={text}
          height="400px"
          extensions={name.endsWith(".md") ? [markdown(),menu] : [menu]}
          onCreateEditor={(v) => (view.current = v)}
          onChange={(s) => {
            draft.current = s;
            setText(s);
          }}
          basicSetup={{ foldGutter: false, highlightActiveLine: false }}
        />
      )}
      {tab === "preview" && <MathPreview body={text} />}
      {tab === "build" && (
        <div className="builds">
          {latest && <CompiledPdfPreview build={latest.id} />}
          {builds.length ? (
            builds.map((b) => (
              <details key={b.id}>
                <summary>
                  {t("构建")}
                  {b.seq} · {L(b.status)} · {b.engine} · {stamp(b.created)}
                </summary>
                <pre>{b.log || t("等待日志…")}</pre>
                {[
                  ...String(b.log).matchAll(
                    /(?:^|\n)(?:\.\/)?([\w./-]+\.tex):(\d+):/g,
                  ),
                ]
                  .slice(0, 10)
                  .map((m, i) => (
                    <Button
                      key={i}
                      onClick={() =>
                        act(async () => {
                          await save();
                          await load(
                            m[1].replace(/^\.\//, ""),
                            version.current,
                          );
                          setTab("source");
                          setTimeout(() => {
                            const v = view.current;
                            if (v) {
                              const line = v.state.doc.line(
                                Math.min(Number(m[2]), v.state.doc.lines),
                              );
                              v.dispatch({
                                selection: { anchor: line.from },
                                scrollIntoView: true,
                              });
                            }
                          }, 80);
                        })
                      }
                    >
                      {m[1]}:{m[2]}
                    </Button>
                  ))}
              </details>
            ))
          ) : (
            <Empty title={t("尚无构建记录")}>
              {t("编译会保存源码快照、构建日志和 PDF。")}
            </Empty>
          )}
        </div>
      )}
      {panel && (
        <Modal
          wide={["citations", "conflict", "history"].includes(panel)}
          title={
            (
              {
                conflict: "并发修订",
                history: "修改与修订",
                citations: "引用核对",
                insert: "插入引用",
                new: "新建文件",
                need: "待补来源",
              } as any
            )[panel]
          }
          close={() => setPanel("")}
        >
          {panel === "conflict" && (
            <>
              <p>{t("你的输入已保留在修改集。可对照当前文件后继续编辑。")}</p>
              <pre>{data?.diff}</pre>
              <Button
                onClick={() =>
                  act(async () => {
                    const fresh = await api(
                      "documents/" +
                        mid +
                        "/file?name=" +
                        encodeURIComponent(name),
                    );
                    head.current = { name, rev: fresh.rev, body: fresh.body };
                    draft.current = fresh.body + "\n\n" + text;
                    setBase(fresh.rev);
                    setBaseline(fresh.body);
                    setText(fresh.body + "\n\n" + text);
                    setPanel("");
                  })
                }
              >
                {t("将两个版本放入编辑器")}
              </Button>
            </>
          )}
          {panel === "history" && (
            <>
              {data?.length ? (
                data.map((x: Row) => (
                  <details key={x.id}>
                    <summary>
                      {L(x.kind)} · {x.actor} · {x.status} · {stamp(x.created)}
                    </summary>
                    <pre>{x.diff || JSON.stringify(x.after, null, 2)}</pre>
                    {x.status === "applied" && (
                      <Button
                        onClick={() =>
                          act(async () => {
                            await api("change-sets/" + x.id + "/undo", "POST");
                            await history();
                            await load(name, version.current);
                          })
                        }
                      >
                        <Undo2 size={14} />
                        {t("撤销此修改")}
                      </Button>
                    )}
                  </details>
                ))
              ) : (
                <p>{t("尚无修改集。")}</p>
              )}
              <Button
                onClick={() =>
                  act(async () => {
                    const rs = await api(
                      "documents/" +
                        mid +
                        "/revisions?name=" +
                        encodeURIComponent(name),
                    );
                    setPanel("history");
                    setData(
                      rs.map((r: Row) => ({
                        id: r.rev,
                        kind: "r" + r.rev,
                        created: r.created,
                        actor: r.actor,
                        status: "历史版本",
                        after: r.sha,
                      })),
                    );
                  })
                }
              >
                {t("文件全部版本")}
              </Button>
            </>
          )}
          {panel === "citations" &&
            [
              "occurrences",
              "bibliography",
              "unused_bib",
              "diagnostics",
              "needs",
            ].map((k, i) => (
              <div key={k}>
                <h3>
                  {
                    [
                      "正文引用",
                      "参考表与 nocite",
                      "未使用的 bib 条目",
                      "诊断",
                      "待补来源",
                    ][i]
                  }{" "}
                  · {data[k]?.length || 0}
                </h3>
                {data[k]?.map((v: any, j: number) => (
                  <div key={j} className="citation-line">
                    <p>
                      {typeof v === "string"
                        ? v
                        : [
                            v.file,
                            v.line,
                            v.key,
                            v.message || v.context || v.title,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                    </p>
                    {k === "occurrences" && (
                      <>
                        <small>
                          {v.check?.status === "support_checked"
                            ? t("已核对支持")
                            : t("待核对支持")}
                        </small>
                        {v.work_id && (
                          <a
                            className="link"
                            href={"/api/v1/bibliography?ids=" + v.work_id}
                            target="_blank"
                            rel="noreferrer"
                          >
                            {t("引用书目")}
                          </a>
                        )}
                        <Button
                          onClick={() => {
                            CI(v.id);
                            AI("");
                            PU(v.check?.purpose || "");
                          }}
                        >
                          {t("核对来源")}
                        </Button>
                      </>
                    )}
                  </div>
                ))}
              </div>
            ))}
          {panel === "citations" && checkId && (
            <div className="card padded">
              <Field name={t("来源锚点")}>
                <select value={anchorId} onChange={(e) => AI(e.target.value)}>
                  <option value="">{t("选择已保全的原文")}</option>
                  {anchors.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.title}
                    </option>
                  ))}
                </select>
              </Field>
              <Field name={t("支持范围与引用用途")}>
                <input value={purpose} onChange={(e) => PU(e.target.value)} />
              </Field>
              <Button
                disabled={!anchorId || !purpose}
                onClick={() =>
                  act(async () => {
                    setData(
                      await api(
                        "manuscripts/" + mid + "/citation-check",
                        "POST",
                        { id: checkId, anchor_ids: [anchorId], purpose },
                      ),
                    );
                    CI("");
                  })
                }
              >
                {t("保存核对")}
              </Button>
            </div>
          )}
          {panel === "insert" && (
            <>
              <Field name={t("引用文献")}>
                <select value={wid} onChange={(e) => setWid(e.target.value)}>
                  <option value="">{t("选择馆藏作品")}</option>
                  {works.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.title}
                    </option>
                  ))}
                </select>
              </Field>
              <Button
                primary
                disabled={!wid}
                onClick={() =>
                  act(async () => {
                    const pos =
                      view.current?.state.selection.main.head ?? text.length;
                    const s = await save();
                    await api("manuscripts/" + mid + "/citations", "POST", {
                      work_id: wid,
                      name,
                      base_revision: s?.files[0].rev || base,
                      offset: [...text.slice(0, pos)].length,
                    });
                    await load(name, version.current);
                    setPanel("");
                  })
                }
              >
                {t("插入并更新 BibTeX")}
              </Button>
            </>
          )}
          {panel === "need" && (
            <>
              <Field name={t("需要支持的论断")}>
                <textarea
                  value={data || ""}
                  onChange={(e) => setData(e.target.value)}
                />
              </Field>
              <Button
                primary
                disabled={!data}
                onClick={() =>
                  act(async () => {
                    await api("objects", "POST", {
                      kind: "citation_need",
                      title: data.slice(0, 70),
                      data: {
                        body: data,
                        file: name,
                        revision: base,
                        status: "candidate",
                      },
                      targets: [mid],
                    });
                    setPanel("");
                    refresh();
                  })
                }
              >
                {t("保存引用需求")}
              </Button>
            </>
          )}
          {panel === "new" && (
            <>
              <Field name={t("工程内相对路径")}>
                <input
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="sections/methods.tex"
                />
              </Field>
              <Button
                primary
                onClick={() =>
                  act(async () => {
                    await save();
                    await api("documents/" + mid + "/changes", "POST", {
                      edits: [{ name: newName, base_revision: 0, body: "\n" }],
                    });
                    setFiles(await api("documents/" + mid + "/files"));
                    await load(newName, version.current);
                    setPanel("");
                  })
                }
              >
                {t("创建")}
              </Button>
            </>
          )}
        </Modal>
      )}
    </section>
  );
}
