import { WorkTitle } from "./ChatText";
import { ResourceCollection, useResourceList } from "./workspaceUI";
import { t, workCount } from "./locale";
import { useEffect, useState } from "react";
import { FileText, LibraryBig, Plus, Search, Tags } from "lucide-react";
import {
  api,
  Button,
  Chip,
  Empty,
  ErrorLine,
  Field,
  L,
  Modal,
  Row,
  Rows,
  stamp,
  Tabs,
  useLoad,
} from "./shared";
import { Recommendations } from "./Knowledge";
export function Discover({ scope, act, refresh, open }: any) {
  const [candidate, Preview] = useState<Row | null>(null);
  const [q, Q] = useState(""),
    [sources, S] = useState(["inspire", "crossref"]),
    [ids, I] = useState<string[]>([]),
    [local, F] = useState<Row[]>([]),
    [results, R] = useState<any>(null),
    [error, E] = useState(""),
    [searched, B] = useState(false),
    [busy, U] = useState(false);
  useEffect(() => {
    if (!ids.length) return;
    let active = true,
      t: any;
    async function load() {
      try {
        const x = await api("discovery/results", "POST", { jobs: ids, scope });
        if (!active) return;
        R(x);
        if (
          x.coverage.some((a: Row) => ["running", "queued"].includes(a.status))
        )
          t = setTimeout(load, 1300);
      } catch (e) {
        if (active) E(e.message);
      }
    }
    load();
    return () => {
      active = false;
      clearTimeout(t);
    };
  }, [ids, scope]);
  async function search() {
    E("");
    U(true);
    try {
      const x = await api("discovery", "POST", {
        query: q,
        providers: sources,
        scope,
      });
      F(x.local);
      I(x.jobs);
      R(null);
      B(true);
    } catch (e) {
      E(e.message);
    } finally {
      U(false);
    }
  }
  const remote = results?.items || [],
    matched = new Set(remote.map((x: Row) => x.work_id));
  return (
    <section className="card padded">
      <h2>{t("问题检索")}</h2>
      <form
        className="search-form"
        onSubmit={(e) => {
          e.preventDefault();
          search();
        }}
      >
        <Search size={17} />
        <input
          value={q}
          onChange={(e) => Q(e.target.value)}
          placeholder={t("研究问题、作者或 DOI")}
          required
        />
        <Button primary type="submit" disabled={busy}>
          {t("检索")}
        </Button>
      </form>
      <div className="checks">
        {["inspire", "crossref", "arxiv", "ads", "openalex", "unpaywall"].map(
          (s) => (
            <label key={s}>
              <input
                type="checkbox"
                checked={sources.includes(s)}
                onChange={(e) =>
                  S(
                    e.target.checked
                      ? [...sources, s]
                      : sources.filter((x) => x !== s),
                  )
                }
              />
              {s}
            </label>
          ),
        )}
      </div>
      <ErrorLine text={error} />
      {results?.coverage.map((r: Row) => (
        <span className="provider" key={r.provider}>
          {r.provider} · {L(r.status)} · {r.count}
          {r.error ? " · " + r.error : ""}
        </span>
      ))}
      <ResourceCollection
        scope="discover-local"
        rows={local.filter((x) => !matched.has(x.id))}
        open={open}
        render={(x) => (
          <div className="hit">
            <strong><WorkTitle text={x.title} /></strong>
            <small>
              {t("已入库 ·")} {x.data.authors?.join(", ")}
            </small>
          </div>
        )}
      />
      <ResourceCollection
        scope="discover-candidates"
        rows={remote.map((x) => ({
          ...x,
          id: x.job_id + ":" + x.index,
          kind: "candidate",
          title: x.record.title,
          description: x.record.abstract,
        }))}
        open={(x) =>
          x.work_id ? open({ id: x.work_id, kind: "work" }) : Preview(x)
        }
        render={(x) => (
          <div className="candidate">
            <div>
              <Chip>{x.in_library ? t("已入库") : t("候选")}</Chip>{" "}
              <small>
                {x.hit_sources.join(" / ")} · {x.fulltext}
              </small>
            </div>
            <h3><WorkTitle text={x.record.title} /></h3>
            <p>
              {x.record.authors?.slice(0, 5).join(", ")} · {x.record.year}
            </p>
            <small>
              {x.reason} · {L(x.reading)} · {x.versions} {t("个已存版本")}
              {x.role ? " · " + x.role : ""}
            </small>
            <Button
              onClick={() =>
                act(async () => {
                  if (x.work_id) {
                    open(await api("objects/" + x.work_id));
                    return;
                  }
                  await api("discovery/import", "POST", {
                    job_id: x.job_id,
                    indexes: [x.index],
                    scope,
                  });
                  R(
                    await api("discovery/results", "POST", {
                      jobs: ids,
                      scope,
                    }),
                  );
                  refresh();
                })
              }
            >
              {x.work_id ? t("打开作品") : t("加入馆藏")}
            </Button>
          </div>
        )}
      />
      {candidate && (
        <Modal title={candidate.title} close={() => Preview(null)}>
          <p>{candidate.record.authors?.join(" · ")}</p>
          <p>{candidate.record.abstract || candidate.reason}</p>
          {candidate.record.url &&
            /^https?:\/\//i.test(candidate.record.url) && (
              <a href={candidate.record.url} target="_blank" rel="noreferrer">
                {t("打开来源")}
              </a>
            )}
        </Modal>
      )}
      {searched && !local.length && !remote.length && (
        <p className="muted">
          {t("本地无命中。各外部来源的进度和返回数量显示在上方。")}
        </p>
      )}
    </section>
  );
}
export function Library({
  open,
  create,
  section = "discovery",
  initialIds = [],
  closeTool,
  act,
  refresh,
  rev,
  askBatch,
}: any) {
  const [discoveryTab, T] = useState("discovery"),
    [q, Q] = useState(""),
    [org, O] = useState(false),
    [tags, G] = useState(""),
    [groups, H] = useState(""),
    [reason, R] = useState(""),
    [score, V] = useState(""),
    [scope, P] = useState(""),
    [filter, B] = useState("all"),
    [changes, C] = useState<Row[]>([]),
    [modal, M] = useState(""),
    [sourceId, Source] = useState(""),
    [targetId, Target] = useState(""),
    [preview, Preview] = useState<Row | null>(null);
  const tab = section === "discovery" ? discoveryTab : section;
  const workList =
    tab === "queue"
      ? "works?queue_scope=" + encodeURIComponent(scope)
      : tab === "merge"
        ? "works?choices=true"
        : "";
  const [workResponse, err] = useLoad(
    async () => ({ key: workList, rows: workList ? await api(workList) : [] }),
    [workList, rev],
  );
  const works = workResponse?.key === workList ? workResponse.rows : [];
  const kind = {
    authors: "person",
    notes: "note",
    groups: "collection",
    merge: "suggestion",
  }[tab];
  const authorTerm = tab === "authors" ? q.trim() : "";
  const sourceKey = kind + ":" + authorTerm;
  const [otherResult, otherError] = useLoad(async () => {
    if (!kind) return null;
    const rows = authorTerm
      ? await api("search?kind=person&q=" + encodeURIComponent(authorTerm))
      : await api("objects?kind=" + kind);
    return {
      key: sourceKey,
      rows: authorTerm
        ? Array.from(
            new Map(
              rows.map((r) => [r.object, { ...r, id: r.object }]),
            ).values(),
          )
        : rows,
    };
  }, [sourceKey, rev]);
  const other = otherResult?.key === sourceKey ? otherResult.rows : [];
  const [projects] = useLoad(
    () =>
      ["queue", "organize"].includes(tab)
        ? api("projects")
        : Promise.resolve([]),
    [tab, rev],
    [],
  );
  const searchable = (w: Row) =>
    [
      w.title,
      w.data.authors?.join(" "),
      w.data.citekey,
      w.data.tags?.join(" "),
      ...Object.values(w.data.organization || {}).map((r: any) =>
        [r.groups, r.auto_tags].flat().join(" "),
      ),
    ]
      .join(" ")
      .toLowerCase()
      .includes(q.toLowerCase());
  const rows = (tab === "queue" ? works : [])
    .filter(
      (w) =>
        searchable(w) &&
        (filter === "all" || w.data.reading === filter) &&
        w.data.organization?.[scope],
    )
    .sort(
      (a, b) =>
        a.data.organization[scope].position -
        b.data.organization[scope].position,
    );
  const selection = useResourceList({
    scope: "collections:" + tab + ":" + scope,
    rows,
    open,
  });
  const selected = tab === "organize" ? initialIds : selection.state.ids,
    S = (ids: string[]) => selection.commit(ids, ids[0] || "", ids[0] || "");
  return (
    <>
      {section === "discovery" && (
        <Tabs
          value={tab}
          onChange={T}
          items={[
            ["discovery", "发现"],
            ["recommend", "推荐"],
            ["authors", "作者"],
          ]}
        />
      )}
      {tab === "recommend" ? (
        <Recommendations rev={rev} act={act} refresh={refresh} open={open} />
      ) : tab === "discovery" ? (
        <Discover act={act} refresh={refresh} open={open} />
      ) : tab === "organize" ? null : tab === "queue" ? (
        <section className="card">
          <div className="list-tools">
            <label className="input-icon">
              <Search size={15} />
              <input
                placeholder={t("搜索题名、作者、标签…")}
                value={q}
                onChange={(e) => Q(e.target.value)}
              />
            </label>
            <select
              aria-label={t("阅读筛选")}
              value={filter}
              onChange={(e) => B(e.target.value)}
            >
              <option value="all">{t("全部状态")}</option>
              {["unknown", "reading", "completed", "paused"].map((x) => (
                <option value={x} key={x}>
                  {L(x)}
                </option>
              ))}
            </select>
            <select value={scope} onChange={(e) => P(e.target.value)}>
              <option value="">{t("全局队列")}</option>
              {projects.map((p) => (
                <option value={p.id} key={p.id}>
                  {p.title}
                </option>
              ))}
            </select>
          </div>
          {!!selected.length && (
            <button
              onClick={(e) =>
                selection.showMenu(
                  selection.items([selection.state.focus || selected[0]])[0],
                  e.currentTarget,
                )
              }
            >
              {t("条目操作")} …
            </button>
          )}
          {rows.length ? (
            <div
              {...selection.listProps}
              role="listbox"
              className="resource-collection"
            >
              {rows.map((w) => (
                <div
                  {...selection.props(w)}
                  key={w.id}
                  draggable
                  className="resource-entry"
                >
                  <FileText size={15} />
                  <span className="grow">
                    <WorkTitle text={w.title} />
                    <small>{w.data.authors?.join(" · ")}</small>
                  </span>
                  <small>{w.data.year || "—"}</small>
                </div>
              ))}
            </div>
          ) : (
            <Empty
              icon={LibraryBig}
              title={q ? t("没有匹配的文献") : t("阅读队列为空")}
            >
              {q
                ? t("调整搜索词或阅读状态。")
                : t("在馆藏中选择条目并使用批量整理安排阅读顺序。")}
            </Empty>
          )}
          <div className="table-foot">
            <small>
              {workCount(rows.length)}
              {selected.length ? t(" · 已选 ") + selected.length : ""}
            </small>
            <Button
              disabled={!selected.length}
              onClick={() => askBatch(selected)}
            >
              {t("交给助手")}
            </Button>
            <Button disabled={!selected.length} onClick={() => O(true)}>
              <Tags size={14} />
              {t("批量整理")}
            </Button>
            <button
              className="link"
              onClick={() =>
                act(async () => {
                  C(
                    (await api("change-sets")).filter(
                      (x) => x.kind === "organize",
                    ),
                  );
                  M("changes");
                })
              }
            >
              {t("整理记录")}
            </button>
          </div>
        </section>
      ) : (
        <section className="card padded">
          <div className="section-head">
            <h2>
              {t(
                (
                  {
                    authors: "作者索引",
                    notes: "笔记",
                    groups: "馆藏分组",
                    merge: "相近作品与建议",
                  } as any
                )[tab],
              )}
            </h2>
            {["notes", "groups"].includes(tab) && (
              <Button
                onClick={() => create(tab === "notes" ? "note" : "collection")}
              >
                <Plus size={14} />
                {t("新建")}
              </Button>
            )}
          </div>
          {tab === "authors" && (
            <Field name={t("搜索作者")}>
              <input
                type="search"
                value={q}
                onChange={(e) => Q(e.target.value)}
              />
            </Field>
          )}
          {tab === "merge" && (
            <details>
              <summary>{t("比较并合并作品")}</summary>
              <Field name={t("待合并的作品")}>
                <select
                  value={sourceId}
                  onChange={(e) => {
                    Source(e.target.value);
                    Preview(null);
                  }}
                >
                  <option value="">{t("请选择")}</option>
                  {works.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.title}
                    </option>
                  ))}
                </select>
              </Field>
              <Field name={t("保留的作品")}>
                <select
                  value={targetId}
                  onChange={(e) => {
                    Target(e.target.value);
                    Preview(null);
                  }}
                >
                  <option value="">{t("请选择")}</option>
                  {works
                    .filter((w) => w.id !== sourceId)
                    .map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.title}
                      </option>
                    ))}
                </select>
              </Field>
              <Button
                disabled={!sourceId || !targetId || sourceId === targetId}
                onClick={() =>
                  act(async () => {
                    const p = {
                      source: sourceId,
                      target: targetId,
                      revisions: [sourceId, targetId].map(
                        (id) => works.find((w) => w.id === id).rev,
                      ),
                    };
                    Preview({ p, view: await api("works/merge", "POST", p) });
                  })
                }
              >
                {t("合并预览")}
              </Button>
              {preview && (
                <>
                  <p>
                    {preview.view.source} → {preview.view.target}
                  </p>
                  <p>
                    {preview.view.versions.map((v) => v.label).join(" · ")} ·{" "}
                    {preview.view.relationships} {t("关系")}
                  </p>
                  <Button
                    onClick={() =>
                      act(async () => {
                        await api("works/merge", "POST", {
                          ...preview.p,
                          preview: false,
                        });
                        Preview(null);
                        Source("");
                        Target("");
                        refresh();
                      })
                    }
                  >
                    {t("确认合并")}
                  </Button>
                </>
              )}
            </details>
          )}
          {other.length ? (
            <Rows rows={other} open={open} />
          ) : (
            <Empty title={t("暂无记录")} />
          )}
        </section>
      )}
      {(org || tab === "organize") && (
        <section>
          <Field name={t("作用范围")}>
            <select value={scope} onChange={(e) => P(e.target.value)}>
              <option value="">{t("全局馆藏")}</option>
              {projects.map((p) => (
                <option value={p.id} key={p.id}>
                  {p.title}
                </option>
              ))}
            </select>
          </Field>
          <div className="pair">
            <Field name={t("标签（逗号分隔）")}>
              <input value={tags} onChange={(e) => G(e.target.value)} />
            </Field>
            <Field name={t("分组")}>
              <input value={groups} onChange={(e) => H(e.target.value)} />
            </Field>
          </div>
          <Field name={t("目标相关性")}>
            <select value={score} onChange={(e) => V(e.target.value)}>
              <option value="">{t("未知")}</option>
              {[1, 2, 3, 4, 5].map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </Field>
          <Field name={t("评分与顺序的理由")}>
            <textarea value={reason} onChange={(e) => R(e.target.value)} />
          </Field>
          <Button
            primary
            onClick={() =>
              act(async () => {
                await api("works/organize", "POST", {
                  scope,
                  items: selected.map((id, i) => ({
                    id,
                    tags: tags.split(/[,，]/).filter(Boolean),
                    groups: groups.split(/[,，]/).filter(Boolean),
                    scores: { relevance: score ? Number(score) : null },
                    reason,
                    position: i + 1,
                  })),
                });
                O(false);
                if (tab === "organize") closeTool();
                else S([]);
                refresh();
              })
            }
          >
            {t("整理 {n} 篇", { n: selected.length })}
          </Button>
          {org && <Button onClick={() => O(false)}>{t("取消")}</Button>}
        </section>
      )}
      {modal === "changes" && (
        <Modal title={t("批次整理记录")} close={() => M("")}>
          {changes.map((x) => (
            <div className="item-line" key={x.id}>
              {stamp(x.created)} · {workCount(x.after.length)} · {L(x.status)}{" "}
              <Button
                disabled={x.status !== "applied"}
                onClick={() =>
                  act(async () => {
                    await api("change-sets/" + x.id + "/undo", "POST");
                    M("");
                    refresh();
                  })
                }
              >
                {t("撤销")}
              </Button>
            </div>
          ))}
          {!changes.length && <p>{t("暂无整理记录。")}</p>}
        </Modal>
      )}
      <ErrorLine text={err || otherError} />
    </>
  );
}
