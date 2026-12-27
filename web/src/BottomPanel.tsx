import { canStartDrag } from "./primaryDrag";
import { WorkTitle } from "./ChatText";
import { IdleCache } from "./idleCache";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CitationButton } from "./CitationPopover";
import {
  Network,
  Paperclip,
} from "lucide-react";
import { api, Button, ErrorLine, Field, L, Row } from "./shared";
import { currentLanguage, englishLabel, t, versionLabel } from "./locale";
import { LinkForm } from "./Forms";
import { Graph } from "./Graph";
import { LiteratureInfo, LiteratureScores } from "./LiteratureReview";
import { PaperAnnotations, PaperNotes } from "./ReadingNotes";
import {
  contentLanguage,
  PanelTab,
  DetailsToggle,
  panelTabs,
  ResourceCollection,
  stored,
  remember,
  useDesk,
} from "./workspaceUI";

type DataRevision = number | string;
type CacheEntry = {
  rev: DataRevision;
  promise: Promise<any>;
  value?: any;
  settled: boolean;
  error?: string;
};
const cache = new IdleCache<CacheEntry>(24, (entry) => entry.settled);
function useData(path: string, rev: DataRevision) {
  const { key } = useDesk();
  const id = key + "/" + path;
  const [, draw] = useState(0);
  useEffect(() => {
    if (!path) return;
    let live = true;
    const release = cache.retain(id);
    let entry = cache.get(id);
    if (!entry || entry.rev !== rev || entry.error) {
      const issued: CacheEntry = {
        rev,
        value: entry?.value,
        settled: false,
        promise: api(path),
      };
      cache.set(id, issued);
      issued.promise.then(
        (value) => {
          issued.value = value;
          issued.settled = true;
        },
        (error) => {
          issued.error = error.message || String(error);
          issued.settled = true;
        },
      );
      entry = issued;
    }
    const changed = () => {
      if (live) draw((n) => n + 1);
      cache.trim();
    };
    entry.promise.then(changed, changed);
    return () => {
      live = false;
      release();
    };
  }, [id, rev]);
  const entry = path ? cache.get(id) : undefined;
  return [
    entry?.value,
    entry?.rev === rev ? entry.error : "",
    entry?.rev === rev && entry.settled,
  ] as const;
}
function useDraft(name: string) {
  const ui = useDesk(),
    key = ui.key + ":draft:" + name;
  const [, render] = useState(0);
  function change(v: any) {
    if (v === null) localStorage.removeItem(key);
    else remember(key, v);
    render((n) => n + 1);
  }
  function finish(sent: any) {
    if (JSON.stringify(stored(key, null)) === JSON.stringify(sent))
      change(null);
  }
  return [stored<any>(key, null), change, finish] as const;
}
function RevisionChoice({ draft, current, saved, change, close }: any) {
  if (!draft || JSON.stringify(draft.base) === JSON.stringify(current))
    return null;
  return (
    <div className="dock-conflict" role="status">
      <p>{t("此草稿所基于的版本已更新。")}</p>
      <details>
        <summary>{t("保留草稿并比较")}</summary>
        <pre>{saved}</pre>
      </details>
      <Button onClick={() => change({ ...draft, base: current })}>
        {t("保留我的修改")}
      </Button>
      <Button
        onClick={() => {
          change(null);
          close(false);
        }}
      >
        {t("采用当前版本")}
      </Button>
    </div>
  );
}
async function saveCurrent(request: Promise<any>, refresh: () => void) {
  try {
    return await request;
  } catch (err) {
    if (err.status === 409) refresh();
    throw err;
  }
}
const dims = {
  relevance: "目标相关性",
  reliability: "论据可靠性",
  reuse: "可复用性",
  learning_fit: "学习适配度",
};
const researchFields = {
  question: "问题",
  assumptions: "假设",
  methods: "方法",
  results: "结果",
  contribution: "贡献",
  limits: "局限",
  reading: "阅读建议",
  related: "相关资料",
};
const studyFields = [
  "概念",
  "先修知识",
  "推导路径",
  "易错点",
  "理解笔记",
  "学习进度",
];
function related(w: Row) {
  return (w.edges || []).map((e) => ({
    id: e.source === w.id ? e.target : e.source,
    title: e.source === w.id ? e.target_title : e.source_title,
    kind: e.source === w.id ? e.target_kind : e.source_kind,
    edge: e,
  }));
}
function Related({ w, open, act, refresh }: any) {
  const [graph, G] = useState<any>(null),
    [link, Link] = useState(false),
    rows = related(w);
  return (
    <>
      <div className="dock-actions">
        <Button onClick={() => Link(true)}>{t("关联")}</Button>
        <Button
          onClick={() =>
            act(async () => G(await api("graph?id=" + w.id + "&depth=2")))
          }
        >
          <Network size={14} />
          {t("局部图谱")}
        </Button>
      </div>
      {rows.length ? (
        <ResourceCollection
          local
          scope={"relations:" + w.id}
          rows={rows.map((r) => ({ ...r, keyId: r.id, id: r.edge.id }))}
          open={(r) => open({ ...r, id: r.keyId })}
          actions={(r) => [
            {
              label: t("解除关联"),
              run: () =>
                act(async () => {
                  await api("relations/" + r.edge.id, "DELETE");
                  refresh();
                }),
            },
          ]}
          render={(r) => (
            <>
              <span>{r.kind === "work" ? <WorkTitle text={r.title} /> : r.title}</span>
              <small>{L(r.edge.kind)}</small>
            </>
          )}
        />
      ) : (
        <p>{t("尚未关联其他资料。")}</p>
      )}
      {link && (
        <LinkForm
          obj={w}
          close={() => Link(false)}
          act={act}
          refresh={refresh}
        />
      )}
      {graph && (
        <Graph id={w.id} initial={graph} close={() => G(null)} open={open} />
      )}
    </>
  );
}
function Study({ w, version, rev, refresh, act, open }: any) {
  const path = "objects/" + w.id + "/study-card",
    [res, err] = useData(path + "?version=" + encodeURIComponent(version), rev);
  const note = res?.card,
    [files, fe] = useData(note ? "documents/" + note.id + "/files" : "", rev);
  const name = files?.find((f) => f.name.startsWith("note."))?.name;
  const [file, re] = useData(
    name
      ? "documents/" + note.id + "/file?name=" + encodeURIComponent(name)
      : "",
    rev,
  );
  const [draft, D, finish] = useDraft(
    w.id + ":" + version + ":" + (note?.id || "") + ":study",
  );
  const [editing, E] = useState(false),
    [saving, S] = useState(false);
  if (err || fe || re) return <ErrorLine text={err || fe || re} />;
  if (!res) return <p>{t("正在读取…")}</p>;
  if (!note)
    return (
      <>
        <p>{t("尚无学习卡。")}</p>
        <Button
          onClick={() =>
            act(async () => {
              await api(path, "POST", {
                version,
                title: "Study card · " + w.title,
                body: studyFields.map((s) => "## " + englishLabel(s)).join("\n\n"),
              });
              refresh();
            })
          }
        >
          {t("创建学习卡")}
        </Button>
      </>
    );
  if (!file) return <p>{t("正在读取…")}</p>;
  const prefix = file.body.match(/^---\n[\s\S]*?\n---\n*/)?.[0] || "",
    body = file.body.slice(prefix.length);
  return (
    <>
      {editing || draft ? (
        <>
          <textarea
            aria-label={t("学习卡正文")}
            value={draft?.body ?? body}
            onChange={(e) =>
              D({
                ...draft,
                body: e.target.value,
                base: draft?.base ?? file.rev,
                prefix: draft?.prefix ?? prefix,
              })
            }
          />
          {draft && (
            <>
              <small>{t("未保存")}</small>
              <RevisionChoice
                draft={draft}
                current={file.rev}
                saved={body}
                change={D}
                close={E}
              />
              <Button
                disabled={saving || draft.base !== file.rev}
                onClick={() =>
                  act(async () => {
                    S(true);
                    try {
                      await saveCurrent(
                        api("documents/" + note.id + "/changes", "POST", {
                          edits: [
                            {
                              name,
                              base_revision: draft.base,
                              body: draft.prefix + draft.body,
                            },
                          ],
                        }),
                        refresh,
                      );
                      finish(draft);
                      E(false);
                      refresh();
                    } finally {
                      S(false);
                    }
                  })
                }
              >
                {t("保存")}
              </Button>
            </>
          )}
        </>
      ) : (
        <div className="dock-prose" lang={contentLanguage(body)}>
          {body
            .split(/^## /m)
            .filter(Boolean)
            .map((section, i) => {
              const [head, ...rest] = section.split("\n");
              return (
                <section key={i}>
                  <h4>{head}</h4>
                  <p>{rest.join("\n").trim() || "—"}</p>
                </section>
              );
            })}
        </div>
      )}
      <div className="dock-actions">
        {version && !note.data?.study_version && (
          <>
            <small>{t("跨版本")}</small>
            <Button
              disabled={!!draft}
              onClick={() =>
                act(async () => {
                  await api(path, "POST", {
                    version,
                    separate_version: true,
                    title: "Study card · " + w.title,
                    body,
                  });
                  refresh();
                })
              }
            >
              {t("为此版本创建学习卡")}
            </Button>
          </>
        )}
        <Button onClick={() => E(!editing)}>{t("编辑学习卡")}</Button>
        <Button onClick={() => open(note)}>{t("打开笔记")}</Button>
      </div>
    </>
  );
}
function Rating({
  w,
  card,
  scope,
  version,
  refresh,
  act,
  legacy = false,
}: any) {
  const original = legacy
      ? {
          scores: w.data.user_scores[scope],
          reason: w.data.user_score_reasons?.[scope] || "",
        }
      : w.cards.find((c) => c.actor === "human")?.data,
    record = original || card || {},
    [draft, D, finish] = useDraft(
      w.id +
        ":" +
        version +
        ":" +
        scope +
        (legacy ? ":personal-scores" : ":rating"),
    );
  const [editing, E] = useState(false);
  return (
    <>
      <p>
        {record.reason || t("尚无评价")} {record.role}
      </p>
      <dl className="dock-fields">
        {Object.entries(dims).map(([k, label]) => (
          <React.Fragment key={k}>
            <dt>{t(label)}</dt>
            <dd>
              {record.scores?.[k] ?? t("未评分")} {record.score_reasons?.[k]}
            </dd>
          </React.Fragment>
        ))}
        <dt>{t("评价来源")}</dt>
        <dd>
          {original
            ? t("手工评价")
            : w.cards.some((c) => c.actor === "model")
              ? t("模型")
              : w.cards.some((c) => c.actor === "local")
                ? t("仅本地整理")
                : t("未知")}
        </dd>
        <dt>{t("版本")}</dt>
        <dd>
          {legacy
            ? t("跨版本")
            : versionLabel(
                w.versions.find((v) => v.id === version)?.label || "—",
              )}
        </dd>
        {record.confidence != null && (
          <>
            <dt>{t("置信度")}</dt>
            <dd>{String(record.confidence)}</dd>
          </>
        )}
      </dl>
      <Button onClick={() => E(!editing)}>{t("手工评价")}</Button>
      {(editing || draft) && (
        <div className="dock-edit">
          {Object.entries(dims).map(([k, label]) => (
            <Field key={k} name={t(label)}>
              <select
                aria-label={t(label)}
                value={(draft?.scores ?? original?.scores)?.[k] ?? ""}
                onChange={(e) =>
                  D({
                    ...original,
                    base: original || {},
                    ...draft,
                    scores: {
                      ...(draft?.scores ?? original?.scores),
                      [k]: e.target.value ? Number(e.target.value) : null,
                    },
                  })
                }
              >
                <option value="">{t("未评分")}</option>
                {[1, 2, 3, 4, 5].map((v) => (
                  <option key={v}>{v}</option>
                ))}
              </select>
            </Field>
          ))}
          <Field name={t("理由和适用范围")}>
            <textarea
              value={draft?.reason ?? original?.reason ?? ""}
              onChange={(e) =>
                D({
                  ...original,
                  base: original || {},
                  ...draft,
                  reason: e.target.value,
                })
              }
            />
          </Field>
          {draft && (
            <>
              <small>{t("未保存")}</small>
              <RevisionChoice
                draft={draft}
                current={original || {}}
                saved={JSON.stringify(original || {}, null, 2)}
                change={D}
                close={E}
              />
              <Button
                disabled={
                  JSON.stringify(draft.base) !== JSON.stringify(original || {})
                }
                onClick={() =>
                  act(async () => {
                    await saveCurrent(
                      api(
                        legacy
                          ? "works/" + w.id + "/scores"
                          : "literature/works/" + w.id + "/rating",
                        "POST",
                        {
                          ...(legacy ? { rev: w.rev } : {}),
                          ...draft,
                          version,
                          scope,
                        },
                      ),
                      refresh,
                    );
                    finish(draft);
                    E(false);
                    refresh();
                  })
                }
              >
                {t("保存个人评价")}
              </Button>
            </>
          )}
        </div>
      )}
    </>
  );
}
function Research({ w, version, scope, card, open, act, refresh }: any) {
  const lane = w.analysis[0],
    job = lane?.data,
    status = lane?.display_status || job?.status || "";
  const ui = useDesk();
  const active = [
    "queued",
    "running",
    "waiting_parse",
    "waiting_original",
    "analyzing",
  ].includes(status);
  const retry = [
    "failed",
    "waiting_model",
    "needs_review",
    "stale",
    "cancelled",
  ].includes(status);
  const labels = {
    queued: "排队中",
    running: "进行中",
    analyzing: "分析中",
    waiting_parse: "等待提取",
    waiting_original: "等待下载原文",
  awaiting_fulltext: "仅摘要 · 待补全文",
    completed: "已生成研究卡",
    local_only: "已本地整理",
    needs_content: "待补资料",
    paused: "已暂停",
    waiting_model: "模型待恢复",
    failed: "处理失败",
    withdrawn: "已撤销",
    stale: "目标已更新",
    needs_review: "待核对",
    cancelled: "已取消",
  };
  const control = (op: string) =>
    act(async () => {
      const result = await api(
        "literature/works/" + w.id + "/analysis",
        "POST",
        { op, version, scope },
      );
      refresh();
      if (result.conflicts?.length) throw Error(result.conflicts.join(" · "));
    });
  return (
    <>
      {card ? (
        <div className="dock-prose" lang={contentLanguage(card.summary)}>
          <small>{t(card.actor === "local" ? "仅本地整理" : "模型分析")}</small>
          <p>{card.summary}</p>
          {Object.entries(researchFields).map(
            ([k, label]) =>
              card[k] && (
                <section key={k}>
                  <h4>{t(label)}</h4>
                  <p>{card[k]}</p>
                </section>
              ),
          )}
          {card.chapter_notes?.map((n, i) => (
            <p key={i}>
              {t("第 {n} 节", { n: n.section + 1 })} · {n.summary}
            </p>
          ))}
          {card.evidence?.map((ev, i) => (
            <Button
              key={i}
              onClick={() =>
                ev.asset_id
                  ? open(w, {
                      asset_id: ev.asset_id,
                      section: ev.section,
                      page: ev.section,
                      quote: ev.quote,
                    })
                  : ui.tab("info")
              }
            >
              ↗ {ev.quote}
            </Button>
          ))}
        </div>
      ) : (
        <p>{t("尚无研究卡。")}</p>
      )}
      <div className="dock-actions">
        {status && <small role="status">{t(labels[status] || status)}</small>}
        {active ? (
          <Button onClick={() => control("pause")}>{t("暂停")}</Button>
        ) : (
          <Button
            primary={!card}
            onClick={() =>
              control(status === "paused" || retry ? "retry" : "analyze")
            }
          >
            {t(
              status === "paused"
                ? "继续分析"
                : retry
                  ? "重试"
                  : card
                    ? "更新分析"
                    : "生成研究卡",
            )}
          </Button>
        )}
      </div>
      {(lane?.task_error || job?.error) && (
        <ErrorLine text={lane.task_error || job.error} />
      )}
      <details className="research-policy">
        <summary>{t("分析记录")}</summary>
        {w.cards?.map((c) => (
          <p key={c.actor}>
            {t(
              c.actor === "local"
                ? "仅本地整理"
                : c.actor === "human"
                  ? "手工评价"
                  : "模型分析",
            )}{" "}
            ·{" "}
            {versionLabel(
              w.versions.find((v) => v.id === c.version)?.label || c.version,
            )}
          </p>
        ))}
        {lane?.can_withdraw && (
          <Button onClick={() => control("withdraw")}>{t("撤销分析")}</Button>
        )}
      </details>
    </>
  );
}
function Notes({ w, open, act, refresh, rev }: any) {
  const [anchors, err] = useData(
    w.kind === "work" ? "literature/works/" + w.id + "/evidence" : "",
    rev,
  );
  const notes = related(w).filter((r) =>
    ["note", "annotation", "understanding"].includes(r.kind),
  );
  const rows = Array.from(
    new Map(
      [
        ...notes,
        ...(anchors || []).flatMap((a) => [
          { ...a, kind: "anchor" },
          ...a.notes,
        ]),
      ].map((n) => [n.id, n]),
    ).values(),
  );
  return (
    <>
      <ErrorLine text={err} />
      <Button
        onClick={() =>
          act(async () => {
            const n = await api("notes", "POST", {
              title: "Note · " + w.title,
              body: "",
              targets: [w.id],
            });
            refresh();
            open(n);
          })
        }
      >
        {t("新建笔记")}
      </Button>
      {rows.length ? (
        <ResourceCollection
          local
          scope={"notes:" + w.id}
          rows={rows}
          open={open}
          render={(r) => (
            <>
              <span>{r.title}</span>
              {r.kind === "anchor" ? (
                <button onClick={() => open(r)}>{t("定位原文")}</button>
              ) : (
                <small>{L(r.kind)}</small>
              )}
            </>
          )}
        />
      ) : (
        <p>{t("暂无笔记或批注。")}</p>
      )}
    </>
  );
}
function Info({ w, target, open, act, refresh, acquire, card, version }: any) {
  const d = w.data || {},
    work = w.kind === "work",
    [draft, D, finish] = useDraft(
      w.id + ":" + (target.version || "") + ":info",
    ),
    [editing, E] = useState(false);
  const [trash, Trash] = useState(false);
  const [fileInfo, FileInfo] = useState("");
  const ui = useDesk();
  const asset = target.asset
    ? w.assets?.find((a) => a.id === target.asset)
    : null;
  const meta = {
    title: w.title,
    year: d.year || "",
    journal: d.journal || "",
    abstract: d.abstract || "",
    tags: (d.tags || []).join(", "),
  };
  const value = draft || meta;
  const set = (k: string, v: string) =>
    D({ ...meta, base: w.rev, ...draft, [k]: v });
  const editor = (editing || draft) && (
    <div className="dock-edit">
      {Object.entries({
        title: "题名",
        year: "年份",
        journal: "刊物",
        abstract: "摘要",
        tags: "标签",
      }).map(([k, n]) => (
        <Field key={k} name={t(n)}>
          {k === "abstract" ? (
            <textarea
              value={value[k]}
              onChange={(e) => set(k, e.target.value)}
            />
          ) : (
            <input value={value[k]} onChange={(e) => set(k, e.target.value)} />
          )}
        </Field>
      ))}
      {draft && (
        <>
          <small>{t("未保存")}</small>
          <RevisionChoice
            draft={draft}
            current={w.rev}
            saved={Object.values(meta).join("\n")}
            change={D}
            close={E}
          />
          <Button
            disabled={draft.base !== w.rev}
            onClick={() =>
              act(async () => {
                await saveCurrent(
                  api("objects/" + w.id, "PATCH", {
                    rev: draft.base,
                    title: draft.title,
                    data: {
                      year: draft.year,
                      journal: draft.journal,
                      abstract: draft.abstract,
                      tags: draft.tags
                        .split(/[,，]/)
                        .map((s) => s.trim())
                        .filter(Boolean),
                    },
                  }),
                  refresh,
                );
                finish(draft);
                E(false);
                refresh();
              })
            }
          >
            {t("保存")}
          </Button>
        </>
      )}
    </div>
  );
  if (ui.page === "literature" && work)
    return (
      <LiteratureInfo
        {...{ w, target, card, open, act, refresh, acquire, version, editor }}
        onEdit={() => E(!editing)}
      />
    );
  return (
    <>
      <header className="info-heading">
        {" "}
        <h3
          className="dock-title"
          lang={contentLanguage(target.title || w.title)}
        >
          {target.kind === "asset" ? asset?.filename || target.title : <WorkTitle text={w.title} />}
        </h3>
        {work && (
          <div className="dock-actions">
            <Button onClick={() => E(!editing)}>{t("编辑书目信息")}</Button>
            <Button onClick={() => acquire(w)}>{t("获取或附加全文")}</Button>
            <CitationButton work={w.id}/>
          </div>
        )}
      </header>
      {work ? (
        <>
          {editor}
          <div className="info-columns">
            <section>
              {" "}
              <dl className="dock-fields">
                {[
                  [t("作者"), (d.authors || []).join(" · ")],
                  [t("年份"), d.year],
                  [
                    t("刊物"),
                    d.journal ||
                      w.sources
                        ?.map(
                          (s) => s.raw?.journal || s.raw?.["container-title"],
                        )
                        .find(Boolean),
                  ],
                  ["DOI / arXiv", Object.values(d.ids || {}).join(" · ")],
                  [t("引用键"), d.citekey],
                  [
                    t("标签"),
                    [...(d.tags || []), ...(d.external_tags || [])].join(" · "),
                  ],
                ].map(([k, v]) => (
                  <React.Fragment key={String(k)}>
                    <dt>{k}</dt>
                    <dd>{v || "—"}</dd>
                  </React.Fragment>
                ))}
              </dl>
              <Field name={t("阅读状态")}>
                <select
                  value={d.reading || "unknown"}
                  onChange={(e) => {
                    const reading = e.target.value;
                    act(async () => {
                      await api("objects/" + w.id, "PATCH", {
                        rev: w.rev,
                        data: { reading },
                      });
                      refresh();
                    });
                  }}
                >
                  {[
                    "unknown",
                    "not_started",
                    "reading",
                    "paused",
                    "completed",
                  ].map((k) => (
                    <option key={k} value={k}>
                      {L(k)}
                    </option>
                  ))}
                </select>
              </Field>
              {asset && (
                <dl className="dock-fields">
                  {target.kind === "asset" && (
                    <>
                      <dt>{t("所属文献")}</dt>
                      <dd><WorkTitle text={w.title} /></dd>
                    </>
                  )}
                  <dt>{t("版本")}</dt>
                  <dd>{versionLabel(asset.label)}</dd>
                  <dt>{t("文件")}</dt>
                  <dd>
                    {asset.filename} · {asset.size} B
                  </dd>
                </dl>
              )}
            </section>
            <section className="info-sources">
              {d.abstract && (
                <p
                  className="dock-prose"
                  aria-label={t("摘要")}
                  lang={contentLanguage(d.abstract)}
                >
                  {d.abstract}
                </p>
              )}
              {!!w.assets?.length && (
                <ResourceCollection
                  local
                  scope={"files:" + w.id}
                  rows={w.assets.map((a) => ({
                    ...a,
                    kind: "asset",
                    asset: a.id,
                    work: w.id,
                    title: a.filename,
                  }))}
                  open={(r) => open(w, { asset_id: r.id })}
                  actions={(r) => [
                    {
                      label: t("文件信息"),
                      run: () => {
                        FileInfo(r.id);
                      },
                    },
                  ]}
                  render={(r) => (
                    <>
                      <Paperclip size={14} />
                      <span>{r.filename}</span>
                      <small>{versionLabel(r.label)}</small>
                    </>
                  )}
                />
              )}
              {fileInfo && (
                <small>
                  {w.assets
                    ?.filter((a) => a.id === fileInfo)
                    .map(
                      (a) =>
                        a.filename +
                        " · " +
                        versionLabel(a.label) +
                        " · " +
                        a.size +
                        " B",
                    )}
                </small>
              )}
            </section>
          </div>
          <details>
            <summary>{t("分类与标签")}</summary>
            <p>{w.memberships?.map((m) => m.title).join(" · ") || "—"}</p>
            {w.classifications?.map((c, i) => (
              <p key={i}>
                {c.code} · {c.data.reason || c.data.provider}
              </p>
            ))}
            {(w.cards?.find((c) => c.actor === "model")?.data?.tags || []).map(
              (tag) => (
                <Button
                  key={tag.name}
                  onClick={() =>
                    act(async () => {
                      await api(
                        "literature/works/" + w.id + "/feedback",
                        "POST",
                        {
                          field: "rejected_tags",
                          value: [...(d.rejected_tags || []), tag.name],
                          rev: w.rev,
                        },
                      );
                      refresh();
                    })
                  }
                >
                  {tag.name} ×
                </Button>
              ),
            )}
            <Button
              onClick={() =>
                act(async () => {
                  const lock = d.locked || [];
                  await api("literature/works/" + w.id + "/feedback", "POST", {
                    field: "locked",
                    value: lock.includes("tags")
                      ? lock.filter((x) => x !== "tags")
                      : [...lock, "tags"],
                    rev: w.rev,
                  });
                  refresh();
                })
              }
            >
              {t(d.locked?.includes("tags") ? "解锁标签" : "固定标签")}
            </Button>
          </details>
          <details>
            <summary>{t("版本与来源")}</summary>
            {w.versions?.map((v) => (
              <p key={v.id}>{versionLabel(v.label)}</p>
            ))}
            {w.sources?.map((s) => (
              <details key={s.provider + s.external_id}>
                <summary>
                  {s.provider} · {s.external_id}
                </summary>
                <pre>{JSON.stringify(s.raw, null, 2)}</pre>
              </details>
            ))}
          </details>
          <details>
            <summary>{t("更多条目操作")}</summary>{" "}
            <button onClick={() => Trash(!trash)}>{t("移入馆藏回收站")}</button>
            {trash && (
              <Button
                onClick={() =>
                  act(async () => {
                    await api("objects/" + w.id + "?rev=" + w.rev, "DELETE");
                    ui.target([]);
                    refresh();
                  })
                }
              >
                {t("确认移入")}
              </Button>
            )}
          </details>
        </>
      ) : (
        <>
          <p>{L(w.kind)}</p>
          {Object.entries(d)
            .filter(
              ([k, v]) =>
                typeof v === "string" &&
                [
                  "goal",
                  "body",
                  "description",
                  "status",
                  "entry",
                  "mastery",
                  "question",
                ].includes(k),
            )
            .map(([k, v]) => (
              <p
                key={k}
                className="dock-prose"
                lang={contentLanguage(String(v))}
              >
                {String(v)}
              </p>
            ))}
          <Button onClick={() => open(w)}>{t("打开")}</Button>
        </>
      )}
    </>
  );
}
function PanelContent({ target, tab, rev, open, act, refresh, acquire }: any) {
  const work = target.kind === "asset" ? target.work : target.id,
    isWork = target.kind === "work" || target.kind === "asset";
  const ui = useDesk(),
    version = target.version || "",
    initial = ui.page === "literature" ? "" : target.scope || "";
  const scoped =
    ui.page !== "literature" && isWork && ["scores", "research"].includes(tab);
  const pref =
    ui.key + ":assessment-scope:" + work + ":" + version + ":" + initial;
  const [choice, choose] = useState(() => stored(pref, initial));
  const scope = scoped ? choice : initial;
  const [projects] = useData(scoped ? "objects?kind=project" : "", rev);
  const [courses] = useData(scoped ? "objects?kind=course" : "", rev);
  const [manuscripts] = useData(scoped ? "objects?kind=manuscript" : "", rev);
  const options = [
    ...(projects || []),
    ...(courses || []),
    ...(manuscripts || []),
  ];
  const [reviewRevision, pollReview] = useState(0);
  const [w, err, settled] = useData(
    target.kind === "candidate" || target.kind === "file"
      ? ""
      : isWork
        ? "literature/works/" +
          work +
          "?version=" +
          encodeURIComponent(version) +
          "&scope=" +
          encodeURIComponent(scope) + "&language=" + currentLanguage()
        : "objects/" + work,
    isWork ? rev + ":" + reviewRevision : rev,
  );
  const pending =
    w?.review_translation?.status === "translating" ||
    ["queued", "running"].includes(w?.download?.status) ||
    w?.analysis?.some((job) =>
      [
        "running",
        "queued",
        "pending",
        "analyzing",
        "waiting_parse",
        "waiting_original",
      ].includes(job.display_status || job.data?.status),
    );
  useEffect(() => {
    if (!pending || !settled) return;
    const timer = window.setTimeout(() => pollReview(n => n + 1), 2500);
    return () => window.clearTimeout(timer);
  }, [pending, settled, rev, reviewRevision, work, version, scope]);
  if (target.kind === "candidate" || target.kind === "file")
    return (
      <>
        <h3>{target.kind === "candidate" ? <WorkTitle text={target.title} /> : target.title}</h3>
        <p>{target.description}</p>
      </>
    );
  if (!w) return err ? <ErrorLine text={err} /> : <p role="status">{t("正在读取…")}</p>;
  const props = {
    w,
    target,
    rev,
    refresh,
    act,
    open,
    scope,
    version: version || w.selected_version || "",
    card:
      w.cards?.find((c) => c.actor === "model")?.data ||
      w.cards?.find((c) => c.actor === "local")?.data,
  };
  return (
    <>
      {target.kind === "asset" && tab !== "info" && (
        <small>
          {t("所属文献")} · <WorkTitle text={w.title} />
        </small>
      )}
      {tab === "info" ? (
        <Info {...props} acquire={acquire} />
      ) : tab === "research" ? (
        <Research {...props} />
      ) : tab === "scores" && ui.page === "literature" ? (
        <LiteratureScores {...props} />
      ) : tab === "scores" ? (
        <>
          <Rating key={scope} {...props} />
          {w.data.user_scores?.[scope] && (
            <details>
              <summary>{t("旧版个人评分")}</summary>
              <Rating key={"legacy:" + scope} legacy {...props} />
            </details>
          )}
        </>
      ) : tab === "study" ? (
        <Study {...props} />
      ) : tab === "related" ? (
        <Related {...props} />
      ) : ui.page === "literature" && isWork && tab === "annotations" ? (
        <PaperAnnotations key={w.id} {...{ w, open, rev }} />
      ) : ui.page === "literature" && isWork && tab === "notes" ? (
        <PaperNotes key={w.id} {...{ w, open, rev }} />
      ) : (
        <Notes {...props} />
      )}
      <ErrorLine text={err} />
      {scoped && (
        <details>
          <summary>
            {t("作用范围")} ·{" "}
            {options.find((o) => o.id === scope)?.title || t("全局馆藏")}
          </summary>
          <label className="dock-scope">
            {t("作用范围")}{" "}
            <select
              aria-label={t("作用范围")}
              value={scope}
              onChange={(e) => {
                remember(pref, e.target.value);
                choose(e.target.value);
              }}
            >
              <option value="">{t("全局")}</option>
              {scope && !options.some((o) => o.id === scope) && (
                <option value={scope}>{scope}</option>
              )}
              {options.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.title}
                </option>
              ))}
            </select>
          </label>
        </details>
      )}
    </>
  );
}

export function BottomPanel({ open, act, refresh, rev, acquire }: any) {
  const ui = useDesk(),
    { height, tabs } = ui.settings,
    cur = ui.current,
    one = cur.length === 1 ? cur[0] : null;
  const kind = one?.kind,
    work = kind === "work" || kind === "asset",
    opened = ui.detailsOpen,
    preferred = tabs[ui.page] || "info";
  const available = (Object.keys(panelTabs) as PanelTab[])
    .filter(
      (k) =>
        ui.page === "literature" ? ["info", "scores", "annotations", "notes"].includes(k) : k !== "annotations",
    )
    .filter(
      (k) =>
        !one ||
        k === "info" ||
        work ||
        ((k === "notes" || k === "related") &&
          !["candidate", "file"].includes(kind)) ||
        (k === "study" &&
          ["course", "unit", "concept", "outcome", "understanding"].includes(
            kind,
          )),
    );
  const tab = available.includes(preferred) ? preferred : "info";
  useEffect(() => {
    if (
      ui.page === "literature" &&
      !["info", "scores", "annotations", "notes"].includes(preferred)
    )
      ui.change({ tabs: { ...tabs, literature: "info" } });
  }, [ui.page, preferred]);
  const [drag, H] = useState<number | null>(null),
    panel = useRef<HTMLElement>(null),
    body = useRef<HTMLDivElement>(null),
    tabsRef = useRef<HTMLDivElement>(null);
  const context =
    ui.key +
    ":" +
    ui.page +
    ":" +
    cur.map((o) => o.id + "@" + (o.version || "")).join(",") +
    ":" +
    tab;
  const scroll = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = scroll.current.get(context) || 0;
  }, [context, opened]);
  useEffect(() => {
    const active = tabsRef.current?.querySelector<HTMLElement>(
      "[aria-selected=true]",
    );
    if (active && tabsRef.current) {
      const p = tabsRef.current;
      if (
        active.offsetLeft < p.scrollLeft ||
        active.offsetLeft + active.offsetWidth > p.scrollLeft + p.clientWidth
      )
        p.scrollLeft = active.offsetLeft;
    }
  }, [tab, opened]);
  const [maxHeight, setMaxHeight] = useState(Math.floor(innerHeight * 0.55));
  useLayoutEffect(() => {
    const shell = panel.current?.parentElement;
    if (!shell) return;
    function measure() {
      const header =
        shell.querySelector(".topbar")?.getBoundingClientRect().height || 0;
      const available = shell.clientHeight - header;
      setMaxHeight(
        Math.max(32, Math.floor(Math.min(available * 0.62, available - 120))),
      );
    }
    const ro = new ResizeObserver(measure);
    ro.observe(shell);
    const top = shell.querySelector(".topbar");
    if (top) ro.observe(top);
    measure();
    return () => ro.disconnect();
  }, []);
  const minHeight = Math.min(145, maxHeight);
  const resize = (value: number) =>
    Math.max(minHeight, Math.min(maxHeight, Math.round(value)));
  const visibleHeight = resize(
    drag ?? (height || (ui.page === "literature" ? 368 : 256)),
  );
  return (
    <section
      ref={panel}
      id="workspace-details"
      className={
        "dock-panel" +
        (opened ? " is-open" : " is-collapsed") +
        (ui.page === "literature" ? " literature-dock" : "")
      }
      data-page={ui.page}
      data-testid="bottom-panel"
      data-target={one?.work || one?.id}
      data-version={one?.version}
      data-asset={one?.asset}
      style={{ "--dock-height": visibleHeight + "px" } as React.CSSProperties}
      aria-label={t("底部面板")}
    >
      {opened && (
        <div
          className="dock-handle"
          role="separator"
          aria-label={t("调整底部面板高度")}
          aria-orientation="horizontal"
          aria-valuenow={visibleHeight}
          aria-valuemin={minHeight}
          aria-valuemax={maxHeight}
          tabIndex={0}
          onKeyDown={(e) => {
            if (["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) {
              e.preventDefault();
              ui.change({
                height:
                  e.key === "Home"
                    ? minHeight
                    : e.key === "End"
                      ? maxHeight
                      : resize(
                          visibleHeight + (e.key === "ArrowUp" ? 24 : -24),
                        ),
              });
            }
          }}
          onPointerDown={(e) => {
            if (!canStartDrag(e)) return;
            const el = e.currentTarget,
              y = e.clientY,
              h = panel.current!.offsetHeight;
            let next = h;
            if (e.nativeEvent.isTrusted) el.setPointerCapture(e.pointerId);
            const move = (v) => {
              next = resize(h + y - v.clientY);
              H(next);
            };
            const finish = (v) => {
              el.removeEventListener("pointermove", move);
              el.removeEventListener("pointerup", finish);
              el.removeEventListener("pointercancel", finish);
              if (v.type === "pointerup" && v.clientY !== y)
                ui.change({ height: next });
              H(null);
            };
            el.addEventListener("pointermove", move);
            el.addEventListener("pointerup", finish);
            el.addEventListener("pointercancel", finish);
          }}
        />
      )}
      <div className="dock-strip" hidden={!opened}>
        <div
          className="dock-tabs"
          role="tablist"
          ref={tabsRef}
          aria-label={t("条目详情")}
        >
          {available.map((k, i) => (
            <button
              key={k}
              role="tab"
              id={"dock-" + k}
              aria-selected={opened && tab === k}
              aria-controls="dock-content"
              tabIndex={k === tab ? 0 : -1}
              onClick={() => ui.tab(k)}
              onKeyDown={(e) => {
                if (
                  ["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)
                ) {
                  e.preventDefault();
                  const v =
                    available[
                      e.key === "Home"
                        ? 0
                        : e.key === "End"
                          ? available.length - 1
                          : (i +
                              (e.key === "ArrowRight" ? 1 : -1) +
                              available.length) %
                            available.length
                    ];
                  ui.tab(v);
                  document.getElementById("dock-" + v)?.focus();
                }
              }}
            >
              {t(k === "notes" && ui.page !== "literature" ? "笔记与批注" : panelTabs[k])}
            </button>
          ))}
        </div>
        {opened && tab === "notes" && ui.page === "literature" && <div id="dock-note-actions" />}
        {one && (!opened || tab !== "info") && !(ui.page === "literature" && tab === "notes") && (
          <span className="dock-target" title={one.title}>
            {one.kind === "work" ? <WorkTitle text={one.title} /> : one.title}
          </span>
        )}
        <DetailsToggle collapse />
      </div>
      {opened && (
        <div
          id="dock-content"
          role="tabpanel"
          aria-labelledby={"dock-" + tab}
          ref={body}
          onScroll={(e) =>
            scroll.current.set(context, e.currentTarget.scrollTop)
          }
          className="dock-content"
        >
          {!cur.length ? (
            <p className="dock-empty">{t("选择条目以查看详情")}</p>
          ) : !one ? (
            <>
              <h3>{t("已选 {n} 项", { n: cur.length })}</h3>
              {tab === "info" ? (
                <p>
                  {cur
                    .slice(0, 8)
                    .map((r) => r.title || r.id)
                    .join(" · ")}
                  {cur.length > 8 ? " …" : ""}
                </p>
              ) : (
                <p>{t("选择单个条目以查看此内容。")}</p>
              )}
            </>
          ) : (
            <PanelContent
              key={context}
              target={one}
              tab={tab}
              {...{ rev, open, act, refresh, acquire }}
            />
          )}
        </div>
      )}
    </section>
  );
}
