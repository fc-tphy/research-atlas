import { CitationButton } from "./CitationPopover";
import { DisclosureMenu } from "./DisclosureMenu";
import React, { useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, Ellipsis, Sparkles } from "lucide-react";
import Answer from "./Answer";
import { api, Button, ErrorLine, L, Row } from "./shared";
import { currentLanguage, t, versionLabel } from "./locale";
import { contentLanguage, ResourceCollection } from "./workspaceUI";
import "./literature-review.css";

type Finding = {
  text?: string;
  reason?: string;
  evidence?: string[];
  dimensions?: string[];
};
type ScoreTable = {
  score: number | null;
  coverage: number;
  provisional?: boolean;
  status?: string;
  grade?: string | null;
  core_status?: string;
  core_summary?: string;
};
type ScientificReview = {
  schema_version: string;
  T0?: string;
  T1?: string;
  summary?: {
    question?: string;
    method?: string;
    finding?: string;
    reading_tip?: string;
  };
  quality_pub: ScoreTable;
  quality_now: ScoreTable;
  credibility: ScoreTable;
  strengths?: Finding[];
  limitations?: Finding[];
  deductions?: Finding[];
  core_status?: string;
  core_summary?: string;
  sources?: {
    id: string;
    title?: string;
    url?: string;
    page?: number;
    asset?: string;
  }[];
};
export function scientificReview(w: Row): ScientificReview | null {
  const review = w.scientific_review;
  return review?.schema_version === "physics-review-1" ? review : null;
}
function asText(value: any): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value))
    return value.map(asText).filter(Boolean).join("\n\n");
  return "";
}
function sourceSnapshot(w: Row, card?: Row) {
  const passages: Row[] = [
    ...(card?.evidence || []),
    ...(scientificReview(w)?.sources || []),
  ]
    .filter((e) => e.id && (e.asset_id || e.asset))
    .map((e) => ({
      id: e.id,
      asset: e.asset_id || e.asset,
      page: e.section ?? e.page,
    }));
  return {
    resources: { [w.id]: { title: w.title, kind: "work" } },
    passages: { [w.id]: passages },
  };
}
export function LiteratureProse({ text, w, card, open, inline = false }: any) {
  const Wrapper = inline ? "span" : "div";
  return (
    <Wrapper
      className={inline ? "literature-inline" : "literature-prose"}
      lang={contentLanguage(asText(text))}
    >
      <Answer
        inline={inline}
        run={{
          id: w.id,
          answer: asText(text),
          snapshot: sourceSnapshot(w, card),
        }}
        open={open}
      />
    </Wrapper>
  );
}
const activeStates = new Set([
  "queued",
  "running",
  "waiting_parse",
  "waiting_original",
  "analyzing",
]);
const stateLabels = {
  queued: "排队中",
  running: "进行中",
  analyzing: "分析中",
  waiting_parse: "等待提取",
  waiting_original: "等待下载原文",
  awaiting_fulltext: "仅摘要 · 待补全文",
  paused: "已暂停",
  waiting_model: "模型待恢复",
  failed: "处理失败",
  needs_review: "待核对",
  stale: "目标已更新",
  cancelled: "已取消",
};

// One explicit action uses the existing permission and job pipeline. Looking at a
// document or switching a panel never starts an analysis.
export function ReviewAction({
  w,
  version,
  scope = "",
  act,
  refresh,
  hasContent = false,
  acquire,
}: any) {
  const lane = w.analysis?.[0],
    status = lane?.display_status || lane?.data?.status || "";
  const [pending, busy] = useState(false);
  const policy = w.data?.analysis_policy || "local";
  const run = (op = "analyze") =>
    act(async () => {
      busy(true);
      try {
        await api("literature/works/" + w.id + "/analysis", "POST", {
          op,
          version,
          scope,
        });
        refresh();
      } finally {
        busy(false);
      }
    });
  const coverage = lane?.data?.coverage;
  const gaps: number[] = coverage?.unreadable_pages || [];
  const info = coverage?.total > 0 && coverage.read != null
    ? t("正文已送读 {read}/{total} 段", { read: coverage.read, total: coverage.total }) : "";
  const missing = gaps.length ? t("缺少清晰文字的页码：{pages}", { pages: gaps.join(", ") }) : "";
  if (activeStates.has(status))
    return (
      <div className="literature-review-action is-running" role="status">
        <span>{info && status === "analyzing" ? info : t(stateLabels[status] || "分析中")}</span>
        <button
          type="button"
          className="literature-text-action"
          disabled={pending}
          onClick={() => run("pause")}
        >
          {t("暂停")}
        </button>
      </div>
    );
  return (
    <div className="literature-review-action">
      {w.review_translation?.status === "translating" ? <small role="status">{t("正在补译")}</small> :
        w.review_translation?.can_translate && w.review_translation.target === currentLanguage() &&
        <button type="button" className="literature-text-action" disabled={pending}
          onClick={() => run("translate")}>{t("补译已有解读")}</button>}
      {w.review_translation?.status === "failed" && <ErrorLine text={t(w.review_translation.error)}/>}
      {info && <small>{info}</small>}
      {missing && <small title={missing}>{t("有 {n} 页文字待核实", { n: gaps.length })}</small>}
      {(status === "awaiting_fulltext" || status === "needs_content" && coverage?.awaiting_original) &&
        <small>{t(status === "awaiting_fulltext" ? "仅摘要 · 待补全文" : "待补资料")}{acquire && <> · <button type="button" className="literature-text-action" onClick={() => acquire({ ...w, selected_version: version })}>{t("获取或附加全文")}</button></>}</small>}
      {policy === "local" ? (
        !hasContent && <small>{t("在馆藏的「AI 权限」中可为这篇文献启用分析。")}</small>
      ) : (
        <Button disabled={pending || !version} onClick={() => run()}>
          <Sparkles size={14} aria-hidden />
          {t(hasContent ? "更新解读与评分" : "解读与评分")}
        </Button>
      )}
      {!version && <small>{t("补齐文献版本后可分析")}</small>}
      {(lane?.task_error || lane?.data?.error) && (
        <ErrorLine text={lane.task_error || lane.data.error} />
      )}
    </div>
  );
}

const workKinds = new Set([
  "project",
  "question",
  "intent",
  "result",
  "hypothesis",
  "comparison",
  "equation",
  "decision",
  "contribution",
  "manuscript",
  "citation_need",
  "course",
  "unit",
  "concept",
  "outcome",
  "understanding",
  "learning_evidence",
]);
function WorkConnections({ w, open }: any) {
  const related = new Map<string, Row>();
  for (const e of w.edges || []) {
    const outgoing = e.source === w.id;
    const item = outgoing
      ? { id: e.target, kind: e.target_kind, title: e.target_title }
      : { id: e.source, kind: e.source_kind, title: e.source_title };
    if (workKinds.has(item.kind)) related.set(item.id, item);
  }
  if (!related.size) return null;
  return (
    <details className="literature-connections">
      <summary>
        {t("用于哪些工作")}{" "}
        <span className="literature-count">{related.size}</span>
      </summary>
      <ResourceCollection
        local
        scope={"literature-work-links:" + w.id}
        rows={[...related.values()]}
        open={open}
        render={(r) => (
          <>
            <span className="literature-connection-title">
              <LiteratureProse text={r.title} {...{ w, open }} inline />
            </span>
            <small>{L(r.kind)}</small>
          </>
        )}
      />
    </details>
  );
}

function OriginalAbstract({ w, card, open }: any) {
  const [expanded, expand] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const inner = useRef<HTMLDivElement>(null);
  const text = asText(w.data?.abstract);
  useLayoutEffect(() => {
    const el = inner.current;
    if (!el) return;
    const measure = () => {
      const css = getComputedStyle(el);
      const limit =
        Number(css.getPropertyValue("--abstract-lines")) *
        parseFloat(css.lineHeight);
      setOverflows(limit > 0 && el.offsetHeight > limit + 1);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();
    return () => observer.disconnect();
  }, [text]);
  return (
    <section className="literature-abstract" aria-label={t("原文摘要")}>
      <h4>{t("原文摘要")}</h4>
      {text ? (
        <>
          <div
            className={
              "abstract-preview" + (overflows && !expanded ? " clipped" : "")
            }
            id={"abstract-" + w.id}
          >
            <div ref={inner}>
              <LiteratureProse {...{ text, w, card, open }} />
            </div>
          </div>
          {overflows && (
            <button
              className="literature-text-action abstract-toggle"
              aria-controls={"abstract-" + w.id}
              aria-expanded={expanded}
              onClick={() => expand(!expanded)}
            >
              {t(expanded ? "收起摘要" : "展开完整摘要")}
            </button>
          )}
        </>
      ) : (
        <p className="literature-muted">{t("暂无原文摘要。")}</p>
      )}
    </section>
  );
}

export function LiteratureInfo({
  w,
  target,
  card,
  open,
  act,
  refresh,
  acquire,
  version,
  editor,
  onEdit,
}: any) {
  const d = w.data || {},
    review = scientificReview(w);
  const summary = review?.summary;
  // Local cataloguing stores the original abstract in card.summary. It is not
  // an AI interpretation and remains in the explicitly labelled abstract.
  const interpretation = card?.actor === "local" ? null : card;
  const fields: [string, string][] = [
    ["研究问题", asText(summary?.question || interpretation?.question)],
    ["主要方法", asText(summary?.method || interpretation?.methods)],
    ["主要结果", asText(summary?.finding || interpretation?.results)],
    ["阅读提示", asText(summary?.reading_tip || interpretation?.reading)],
  ].filter(([, value]) => !!value) as [string, string][];
  const simple = asText(interpretation?.summary);
  const hasSummary = fields.length > 0 || !!simple;
  const categories = [
    ...new Set((w.classifications || []).map((c) => c.code).filter(Boolean)),
  ] as string[];
  const tags = [
    ...new Set(
      [
        ...(d.tags || []),
        ...(d.external_tags || []),
        ...(card?.tags || []).map((tag) =>
          typeof tag === "string" ? tag : tag.name,
        ),
      ].filter((tag) => tag && !(d.rejected_tags || []).includes(tag)),
    ),
  ];
  const memberships = [
    ...new Set((w.memberships || []).map((m) => m.title).filter(Boolean)),
  ];
  const authors: string[] = d.authors || [];
  const byline =
    authors.length > 3
      ? authors.slice(0, 2).join(" · ") +
        (currentLanguage() === "zh" ? " 等" : " et al.")
      : authors.join(" · ");
  const journal =
    d.journal ||
    w.sources
      ?.map((s) => s.raw?.journal || s.raw?.["container-title"])
      .find(Boolean);
  const identifiers = Object.entries(d.ids || {}).filter(
    ([k, v]) => v && ["doi", "arxiv"].includes(k.toLowerCase()),
  );
  const meta = [
    byline,
    d.year,
    Array.isArray(journal) ? journal.join(" · ") : journal,
  ]
    .filter(Boolean)
    .join("  ·  ");
  const publication = [
    [t("出版机构"), d.publisher], [t("卷号"), d.volume], [t("期号"), d.issue],
    [t("起止页"), d.pages], [t("期刊引文"), d.journal_reference],
  ].filter(([, value]) => value);
  const prose = { w, card, open };
  return (
    <article className="literature-info" data-testid="literature-info">
      <header className="literature-info-heading">
        <div className="literature-identity">
          <h3 className="dock-title">
            <LiteratureProse text={w.title} {...prose} inline />
          </h3>
          {meta && (
            <div className="literature-byline" title={authors.join(" · ")}>
              <LiteratureProse text={meta} {...prose} inline />
            </div>
          )}
        </div>
        <DisclosureMenu key={w.id} className="literature-item-menu">
          <summary aria-label={t("条目操作")} title={t("条目操作")}>
            <span>{t("条目操作")}</span>{" "}
            <ChevronDown className="menu-chevron" size={13} aria-hidden />
            <Ellipsis className="menu-compact" size={18} aria-hidden />
          </summary>
          <div>
            <button
              type="button"
              onClick={(e) => {
                onEdit();
                e.currentTarget.closest("details")?.removeAttribute("open");
              }}
            >
              {t("编辑书目信息")}
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.currentTarget.closest("details")?.removeAttribute("open");
                acquire({ ...w, selected_version: version });
              }}
            >
              {t("原文与附件")}
            </button>
            <CitationButton work={w.id}/>
          </div>
        </DisclosureMenu>
      </header>
      {editor}
      <div className="literature-info-grid">
        <OriginalAbstract key={w.id} {...prose} />
        <section className="literature-summary" aria-label={t("AI 简读")}>
          <header>
            <h4>{t("AI 简读")}</h4>
            <ReviewAction
              w={w}
              acquire={acquire}
              version={version}
              act={act}
              refresh={refresh}
              hasContent={hasSummary || !!review}
            />
          </header>
          {fields.length ? (
            fields.slice(0, 4).map(([label, text]) => (
              <div className="literature-summary-part" key={label}>
                <h5>{t(label)}</h5>
                <LiteratureProse {...{ text, w, card, open }} />
              </div>
            ))
          ) : simple ? (
            <LiteratureProse text={simple} {...{ w, card, open }} />
          ) : (
            <p className="literature-muted">{t("尚无 AI 简读。")}</p>
          )}
        </section>
      </div>
      <div className="literature-secondary">
        {(identifiers.length > 0 ||
          publication.length > 0 ||
          categories.length > 0 ||
          tags.length > 0 ||
          memberships.length > 0 ||
          authors.length > 3) && (
          <details className="literature-bibliography">
            <summary>{t("书目信息与分类")}</summary>
            <dl>
              {[
                ...publication,
                ...(authors.length > 3
                  ? [[t("作者"), authors.join(" · ")]]
                  : []),
                ...identifiers.map(([key, value]) => [
                  key.toLowerCase() === "doi" ? "DOI" : "arXiv",
                  String(value),
                ]),
                [t("分类"), categories.join(" · ")],
                [t("目录"), memberships.join(" · ")],
                [t("标签"), tags.join(" · ")],
              ]
                .filter(([, value]) => value)
                .map(([label, value]) => (
                  <React.Fragment key={label}>
                    <dt>{label}</dt>
                    <dd>
                      <LiteratureProse text={value} {...prose} inline />
                    </dd>
                  </React.Fragment>
                ))}
            </dl>
          </details>
        )}
        <WorkConnections {...{ w, open }} />
      </div>
    </article>
  );
}

const gradeLabels = {
  excellent: "非常出色",
  good: "良好",
  solid: "较好",
  adequate: "基本合格",
  insufficient: "不及格",
  seriously_insufficient: "不及格 · 严重不足",
  very_low: "不及格 · 极低",
};
function ScoreRow({
  kind,
  label,
  table,
}: {
  kind: string;
  label: string;
  table?: ScoreTable;
}) {
  const score = table?.score;
  const valid =
    typeof score === "number" &&
    Number.isFinite(score) &&
    score >= 0 &&
    score <= 100;
  return (
    <div
      className={"literature-score-row " + (!valid ? "is-pending" : "")}
      data-score-kind={kind}
      aria-label={
        t(label) + ": " + (valid ? score.toFixed(1) + " / 100" : t("待评价"))
      }
    >
      <div className="literature-score-label">
        <span>{t(label)}</span>
        {valid && (
          <small>
            {[
              table?.grade ? t(gradeLabels[table.grade] || table.grade) : "",
              table?.provisional
                ? t("暂定") +
                  " · " +
                  t("覆盖 {n}%", { n: Math.round(table.coverage * 100) })
                : "",
            ]
              .filter(Boolean)
              .join(" · ")}
          </small>
        )}
      </div>
      <svg
        className="literature-score-track"
        viewBox="0 0 100 8"
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        <rect
          x="0"
          y="1.5"
          width="100"
          height="5"
          rx="2.5"
          className="score-track"
        />
        {valid && (
          <rect
            x="0"
            y="1.5"
            width={score}
            height="5"
            rx="2.5"
            className={"score-fill score-" + kind}
          />
        )}
      </svg>
      <strong>{valid ? score.toFixed(1) : "—"}</strong>
    </div>
  );
}
function Findings({ title, findings, w, card, open }: any) {
  if (!findings?.length) return null;
  return (
    <section className="literature-findings">
      <h4>{t(title)}</h4>
      <ul>
        {findings.slice(0, 2).map((finding: Finding, i: number) => (
          <li key={i}>
            <LiteratureProse
              text={[
                finding.text,
                finding.reason && finding.reason !== finding.text
                  ? finding.reason
                  : "",
              ]
                .filter(Boolean)
                .join("\n\n")}
              {...{ w, card, open }}
            />
            <EvidenceLinks
              ids={finding.evidence || []}
              {...{ w, card, open }}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}
function EvidenceLinks({ ids, w, card, open }: any) {
  const known = [
    ...(scientificReview(w)?.sources || []),
    ...(card?.evidence || []),
  ];
  const sources = ids
    .map((id) => known.find((source) => source.id === id))
    .filter(Boolean);
  if (!sources.length) return null;
  return (
    <div className="literature-evidence-links">
      {sources.slice(0, 3).map((source, i) => {
        const asset = source.asset || source.asset_id,
          page = source.page ?? source.section;
        return asset ? (
          <button
            key={source.id + i}
            type="button"
            onClick={() =>
              open(w, { asset_id: asset, pdf_page_index: page, section: page })
            }
          >
            {page == null
              ? t("原文")
              : t("原文 · 第 {page} 页", { page: page + 1 })}
          </button>
        ) : /^https?:\/\//i.test(source.url || "") ? (
          <a
            key={source.id + i}
            href={source.url}
            target="_blank"
            rel="noopener noreferrer"
          >
            {source.title || t("对照文献")}
          </a>
        ) : null;
      })}
    </div>
  );
}
const coreLabels = {
  pass: "通过",
  conditional: "条件成立",
  not_established: "尚未确立",
  fails: "不通过",
  undetermined: "待核实",
  conjecture: "猜想",
};
export function LiteratureScores({
  w,
  version,
  card,
  open,
  act,
  refresh,
}: any) {
  const review = scientificReview(w);
  const tables = [
    review?.quality_pub,
    review?.quality_now,
    review?.credibility,
  ];
  const core = review?.core_summary || review?.credibility?.core_summary;
  const coreStatus = review?.core_status || review?.credibility?.core_status;
  const versionName = w.versions?.find((v) => v.id === version)?.label;
  return (
    <article className="literature-scores" data-testid="literature-scores">
      <header className="literature-score-heading">
        <h3>{t("学术评价")}</h3>
        <ReviewAction {...{ w, version, act, refresh }} hasContent={!!review} />
      </header>
      <div className="literature-score-layout">
        <figure
          className="literature-score-figure"
          aria-label={t("学术评价图，百分制")}
        >
          <ScoreRow
            kind="quality_pub"
            label="发表时学术质量"
            table={review?.quality_pub}
          />
          <ScoreRow
            kind="quality_now"
            label="当前学术质量"
            table={review?.quality_now}
          />
          <ScoreRow
            kind="credibility"
            label="论文自身可信度"
            table={review?.credibility}
          />
          <div className="literature-score-axis" aria-hidden="true">
            <span>0</span>
            <span>50</span>
            <span>100</span>
          </div>
          {!review && (
            <p className="literature-muted">{t("尚未按这套标准评价。")}</p>
          )}
          {review && tables.some((table) => table?.score == null) && (
            <p className="literature-muted">
              {t(
                tables.some((table) => table?.status === "abstract_only")
                  ? "摘要级解读，不显示完整评分。"
                  : "材料不足的项目保留待评。",
              )}
            </p>
          )}
          {review && (
            <div className="literature-review-meta">
              {versionName && (
                <span>
                  {t("版本")} {versionLabel(versionName)}
                </span>
              )}
              {review.T0 && (
                <span>
                  {t("发表基准")} {review.T0}
                </span>
              )}
              {review.T1 && (
                <span>
                  {t("评价日期")} {review.T1}
                </span>
              )}
            </div>
          )}
        </figure>
        {review && (
          <div className="literature-score-commentary">
            {(core || coreStatus) && (
              <div className="literature-core-summary">
                {coreStatus && (
                  <h4>
                    {t("核心结论")} · {t(coreLabels[coreStatus] || coreStatus)}
                  </h4>
                )}
                {core && <LiteratureProse text={core} {...{ w, card, open }} />}
              </div>
            )}
            <Findings
              title="主要优点"
              findings={review.strengths}
              {...{ w, card, open }}
            />
            <Findings
              title="主要局限"
              findings={review.limitations}
              {...{ w, card, open }}
            />
            <Findings
              title="扣分依据"
              findings={review.deductions}
              {...{ w, card, open }}
            />
          </div>
        )}
      </div>
    </article>
  );
}
