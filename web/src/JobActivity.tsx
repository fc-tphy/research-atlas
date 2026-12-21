import React, { useEffect, useState } from "react";
import {
  Activity, BookOpenText, CheckCheck, ChevronLeft, ChevronRight, Database,
  Download, FileSearch, FileText, Languages, ListChecks, MessagesSquare,
  ScanText, Search, RotateCw, Settings2, Archive, ChevronDown, History, Trash2, type LucideIcon,
} from "lucide-react";
import { api, Button, ErrorLine, L, Modal, stamp, useLoad } from "./shared";
import { localeTag, t } from "./locale";
import "./job-activity.css";

import { TaskSettings, TaskConfirmation, type Group, type Bucket, type Retention, type CleanupTarget } from "./TaskCleanup";
type AnalysisWait = {reason: string; until?: number; probing?: boolean};
type AnalysisQueue = {concurrency: number; recoverable: number; wait?: AnalysisWait | null};
type Counts = Partial<Record<"inputTokens" | "cachedInputTokens" | "cacheWriteInputTokens" |
  "outputTokens" | "reasoningOutputTokens" | "totalTokens", number>>;
type TokenUsage = {counts: Counts; calls?: Counts[]; complete_calls?: boolean; local_cache?: boolean; partial?: boolean};
type Job = {
  id: string; kind: string; operation: string; status: string; stage: string; current_step: string | null;
  subject: string | null; filename: string | null; provider: string | null; outcome: string | null;
  model_label?: string; connection_label?: string; waiting_for_model?: boolean;
  model: string | null; model_reported: boolean; backend: string | null; attempt: number; error: string | null;
  created: number; updated: number; available: number; progress: number;
  passages_read: number | null; passages_total: number | null;
  token_usage?: TokenUsage | null;
  analysis_wait?: AnalysisWait;
  entry?: string; archived_at?: number; repeat_count?: number;
};
type Overview = {
  analysis?: AnalysisQueue;
  counts: Record<Exclude<Bucket, "history"> | "running" | "total", number>;
  history_count: number; list_count: number; retention: Retention;
  running: Job[]; rows: Job[]; bucket: Bucket; offset: number; limit: number; selected: Job | null;
};

const buckets: [Bucket, string][] = [
  ["queued", "排队中"], ["attention", "需处理"], ["succeeded", "已完成"], ["cancelled", "已取消"], ["history", "历史记录"],
];
const operations: Record<string, [string, LucideIcon]> = {
  paper_review: ["自动文献分析", BookOpenText], translation: ["翻译文献解读", Languages],
  literature: ["整理文献资料", ListChecks], chat: ["AI 对话", MessagesSquare],
  parse: ["解析全文", FileText], ocr: ["识别扫描文字", ScanText],
  pdf_navigation: ["补全 PDF 导航", FileText],
  download: ["获取原文 PDF", Download], enrich: ["补全书目信息", FileSearch],
  discover: ["检索文献", Search], build: ["稿件编译", FileText],
  reindex: ["重建索引", Database], embedding: ["生成语义索引", Database],
};
const stepLabels: Record<string, string> = {
  awaiting_approval: "等待你的授权",
  locate_pdf: "正在查找公开 PDF", retrieve_pdf: "正在获取原文 PDF",
  download_pdf: "正在下载原文 PDF", save_pdf: "正在保存原文 PDF",
  lookup_metadata: "正在查询书目信息", extract_metadata: "正在提取原文书目信息",
  prepare_record: "正在整理书目并准备分析", extract_text: "正在提取原文文字",
  recognize_text: "正在识别扫描页文字（OCR）", index_text: "正在建立全文索引",
  index_pdf_navigation: "正在建立文字索引、文内引用与大纲",
  prepare_review: "正在准备 AI 文献分析", read_original: "正在通读原文",
  read_and_check_navigation: "正在通读原文，核对文内引用与大纲",
  verify_original: "正在核对原文证据", find_comparison_sources: "正在检索对照文献",
  read_comparison_source: "正在阅读对照文献", compose_abstract: "正在根据摘要生成简读",
  compose_review: "正在综合证据，准备简读与评分", write_brief: "正在生成 AI 简读",
  score_paper: "正在为论文评分", identify_pdf_navigation: "正在识别文内引用与大纲的跳转位置",
  verify_pdf_navigation: "正在核验并补全 PDF 文内引用与大纲",
  organize_evidence: "正在整理引文证据与标签", save_review: "正在核验并保存分析结果",
  translate_review: "正在翻译简读与评分说明",
};
const formatCount = (n: number) => n.toLocaleString(localeTag());
const taskName = (j: Job) => t(operations[j.operation]?.[0] || L(j.kind));
const engine = (j: Job) => j.model_label || j.model || j.connection_label || j.backend || j.provider;
const pageSize = 12;

function waitLabel(wait: AnalysisWait) {
  if (wait.probing) return t("正在用一篇文献确认连接");
  const reason = {model: "等待选择后台模型", network: "网络已断开", quota: "模型额度已用完",
    budget: "已达到此连接的用量限制", service: "模型服务暂不可用", throttle: "模型请求受限"}[wait.reason];
  if (wait.until == null) return t(reason);
  if (wait.until <= Date.now() / 1000) return t("正在等待重新连接");
  return t(reason) + " · " + t("将于 {time} 自动重试", {time: stamp(wait.until)});
}

function AnalysisControls({queue, changed}: {queue: AnalysisQueue; changed: (recover?: boolean) => void}) {
  const [busy, setBusy] = useState(false), [error, fail] = useState("");
  if (!queue.recoverable && !queue.wait && !error) return null;
  async function update(action: "recover" | "retry-now") {
    if (busy) return;
    setBusy(true);
    fail("");
    try {
      await api("jobs/analysis/" + action, "POST");
      changed(action === "recover");
    } catch (e) { fail((e as Error).message); }
    finally { setBusy(false); }
  }
  return <section className="analysis-controls" aria-label={t("自动文献分析")}>
    {queue.recoverable > 0 && <Button disabled={busy} onClick={() => update("recover")}
      title={t("仅恢复因额度、网络或进程中断而停止的分析，使用当前后台模型。")}>
      <RotateCw size={14} />{t("恢复 {n} 项中断任务", {n: formatCount(queue.recoverable)})}
    </Button>}
    {queue.wait && <div role="status" className="analysis-wait">
      <span>{waitLabel(queue.wait)}</span>
      {!queue.wait.probing && queue.wait.until > Date.now() / 1000 &&
        <Button onClick={() => update("retry-now")} disabled={busy}>{t("立即重试")}</Button>}
    </div>}
    {error && <ErrorLine text={error} />}
  </section>;
}

function usageLabel(usage?: TokenUsage | null) {
  const total = usage?.counts.totalTokens;
  return total == null ? "" : (usage.partial ? "≥ " : "") + formatCount(total) + " tokens";
}

function useActivity(group: Group, filter: string, offset: number, selected: string, revision: number) {
  const key = [group, filter, offset].join("/");
  const [snapshot, publish] = useState<{group: Group; key: string; data: Overview} | null>(null);
  const [failure, fail] = useState<{key: string; message: string} | null>(null);
  useEffect(() => {
    let live = true, busy = false, timer: number;
    const params = new URLSearchParams({group, bucket: filter, offset: String(offset), limit: String(pageSize)});
    if (selected) params.set("selected", selected);
    async function load() {
      if (busy || !live || document.hidden) return;
      busy = true;
      let delay = 3500;
      try {
        const data: Overview = await api("jobs/overview?" + params);
        if (live) {
          publish({group, key, data});
          fail(null);
        }
        if (!data.counts.running && !data.counts.queued) delay = 8000;
      } catch (error) {
        if (live) fail({key, message: (error as Error).message});
      } finally {
        busy = false;
        if (live && !document.hidden) timer = window.setTimeout(load, delay);
      }
    }
    function visibility() {
      clearTimeout(timer);
      if (!document.hidden) void load();
    }
    void load();
    document.addEventListener("visibilitychange", visibility);
    return () => {
      live = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [group, key, filter, offset, selected, revision]);
  return {
    overview: snapshot?.group === group ? snapshot.data : null,
    page: snapshot?.key === key || (snapshot?.group === group && snapshot.data.bucket === filter &&
      snapshot.data.offset === offset) ? snapshot.data : null,
    error: failure?.key === key ? failure.message : "",
  };
}

function TaskProgress({ job, details = false }: {job: Job; details?: boolean}) {
  const total = job.passages_total, read = job.passages_read;
  if (job.status !== "running") return null;
  const reading = ["read_original", "read_and_check_navigation", "verify_original", "identify_pdf_navigation"];
  const hasReading = total > 0 && read != null && (details || reading.includes(job.current_step));
  if (!hasReading && !(job.progress > 0 && job.progress < 100)) return null;
  return <span className="job-reading-progress">
    <span>{hasReading ? t("原文已读 {read} / {total} 个片段", {read: formatCount(read), total: formatCount(total)})
      : t("任务进度 {n}%", {n: job.progress})}</span>
    <progress aria-label={t(hasReading ? "原文阅读进度" : "运行进度")} max={hasReading ? total : 100} value={hasReading ? read : job.progress} />
  </span>;
}

function JobRow({job, open}: {job: Job; open: (job: Job) => void}) {
  const Icon = operations[job.operation]?.[1] || Activity;
  const running = job.status === "running", name = taskName(job);
  const step = running && stepLabels[job.current_step];
  const context = [job.subject ? name : "", job.entry, job.waiting_for_model ? t("等待选择后台模型") : job.status === "queued" && job.model
    ? t("待用模型 {model}", {model: engine(job)}) : running ? engine(job) : job.provider].filter(Boolean).join(" · ");
  return <button type="button" className={"activity-row" + (running ? " is-running" : "")}
    data-job={job.id} onClick={() => open(job)}>
    <span className="activity-icon"><Icon size={17} aria-hidden="true" /></span>
    <span className="activity-subject">
      <strong title={job.subject || name}>{job.subject || name}</strong>
      {step ? <small className="activity-current-step">
        <span>{t(step)}</span>{engine(job) && <span className="activity-engine" translate="no">{engine(job)}</span>}
      </small> : context && <small translate="no">{context}</small>}
    </span>
    <span className="activity-row-stats">
      {job.token_usage?.counts.totalTokens != null &&
        <span className="activity-tokens">{usageLabel(job.token_usage)}</span>}
      {running ? <TaskProgress job={job} /> : <span className="activity-meta">
        {!!job.archived_at && !["failed","needs_review"].includes(job.status) && <span>{L(job.status)}</span>}
        {["failed", "needs_review"].includes(job.status) && <span className="activity-issue">{L(job.status)}</span>}
        {job.analysis_wait ? <span>{t("等待恢复")}</span> : job.stage === "resuming" ?
          <span>{t("等待续跑")}</span> : job.stage === "backoff" && <span>{t("等待重试")}</span>}
        <time dateTime={new Date((job.status === "queued" ? job.created : job.updated) * 1000).toISOString()}>
          {stamp(job.archived_at ?? (job.status === "queued" ? job.created : job.updated))}
        </time>
      </span>}
    </span>
    <ChevronRight className="activity-chevron" size={15} aria-hidden="true" />
  </button>;
}

function JobTokens({job}: {job: Job}) {
  if (job.kind !== "agent") return null;
  const usage = job.token_usage, calls = usage?.calls || [], counts = usage?.counts || {};
  const waiting = ["queued", "running"].includes(job.status);
  const fields: [keyof Counts, string][] = [
    ["inputTokens", "输入"], ["cachedInputTokens", "其中缓存读取"], ["cacheWriteInputTokens", "其中缓存写入"],
    ["outputTokens", "输出"], ["reasoningOutputTokens", "其中推理"],
  ];
  const cached = calls.some(call => call.cachedInputTokens != null);
  const columns: [keyof Counts, string][] = [["inputTokens", "输入"]];
  if (cached) columns.push(["cachedInputTokens", "缓存读取"]);
  columns.push(["outputTokens", "输出"], ["totalTokens", "合计"]);
  return <section className="job-token-detail" aria-label={t("任务用量")}>
    <div className="job-token-heading">
      <h4>{t("任务用量")}</h4><strong>{usageLabel(usage)}</strong>
    </div>
    {usage?.local_cache ? <p>{t("已使用本地保存的回答")}</p> : <>
      {counts.totalTokens == null && <p>{t(waiting ? "等待模型回报用量" : "未记录本次任务的总用量")}</p>}
      {usage?.partial && counts.totalTokens != null && <p>{t("部分调用缺少用量，合计为已记录的部分。")}</p>}
      {fields.some(([key]) => counts[key] != null) && <dl>
        {fields.filter(([key]) => counts[key] != null).map(([key, label]) => <React.Fragment key={key}>
          <dt>{t(label)}</dt><dd>{formatCount(counts[key])}</dd>
        </React.Fragment>)}
      </dl>}
      {calls.length > 0 && <details className="job-token-calls">
        <summary>{t("模型调用明细（{n}）", {n: formatCount(calls.length)})}</summary>
        <div className="job-token-table" tabIndex={0} role="region" aria-label={t("各次调用的 token 用量")}>
          <table><thead><tr>{usage.complete_calls && <th scope="col">#</th>}
            {columns.map(([key,label]) => <th key={key} scope="col">{t(label)}</th>)}
          </tr></thead><tbody>{calls.map((call,i) => <tr key={i}>
            {usage.complete_calls && <th scope="row">{formatCount(i+1)}</th>}{columns.map(([key]) =>
              <td key={key}>{call[key] == null ? "—" : formatCount(call[key])}</td>)}
          </tr>)}</tbody></table>
        </div>
      </details>}
      {usage?.complete_calls === false && !usage.partial && <p>{t("仅能显示已保存的调用明细。")}</p>}
    </>}
  </section>;
}

function JobDetails({job, close, changed}: {job: Job; close: () => void; changed: () => void}) {
  const [technical, setTechnical] = useState(false), [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [record, recordError] = useLoad(() => technical ? api("jobs/" + job.id) : Promise.resolve(null),
    [job.id, job.status, technical]);
  const canCancel = ["running", "queued"].includes(job.status);
  const canRetry = ["failed", "needs_review", "cancelled"].includes(job.status);
  const name = taskName(job);
  const downloadOutcomes = {downloaded: "原文已下载", ready: "原件可读", unavailable: "未找到公开 PDF", ambiguous: "需要核对原文版本"};
  const fields = [
    ["任务类型", name], ["状态", L(job.status)], ["归档时间", job.archived_at && stamp(job.archived_at)],
    ["主文件", job.entry], ["文件", job.filename !== job.subject && job.filename],
    ["当前步骤", stepLabels[job.current_step] && t(stepLabels[job.current_step])],
    [job.model_reported ? "实际模型" : job.status === "queued" ? "待用模型" : "配置模型", job.waiting_for_model ? t("等待选择后台模型") : job.model_label || job.model],
    ["服务", job.connection_label || job.provider || job.backend],
    ["创建时间", stamp(job.created)], ["最近更新", stamp(job.updated)],
    ["执行次数", formatCount(job.attempt)],
    ["等待原因", job.analysis_wait && waitLabel(job.analysis_wait)],
    ["获取结果", downloadOutcomes[job.outcome]],
    ["下次重试", job.status === "queued" && job.stage === "backoff" && stamp(job.available)],
  ];
  async function perform() {
    setBusy(true);
    setActionError("");
    try {
      await api("jobs/" + job.id + "/" + (canCancel ? "cancel" : "retry"), "POST");
      changed();
    } catch (error) {
      setActionError((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return <Modal title={t("任务详情")} close={close} className="job-details">
    {job.subject && <h3>{job.subject}</h3>}
    <dl>{fields.filter(([,value]) => value !== false && value != null && value !== "").map(([label, value]) =>
      <React.Fragment key={String(label)}><dt>{t(label)}</dt><dd translate={label==="服务" || label==="配置模型" || label==="待用模型" || label==="实际模型" ? "no" : undefined}>{value}</dd></React.Fragment>)}</dl>
    <TaskProgress job={job} details />
    <JobTokens job={job} />
    {job.error && !job.analysis_wait && <p className="job-problem">{t(job.error)}</p>}
    <details onToggle={e => setTechnical(e.currentTarget.open)}>
      <summary>{t("技术记录")}</summary>
      {technical && (recordError ? <ErrorLine text={recordError} /> : record ?
        <pre>{JSON.stringify(record, (key, value) => key === "token" ? undefined : value, 2)}</pre> :
        <small>{t("加载中…")}</small>)}
    </details>
    <ErrorLine text={actionError} />
    {(canCancel || canRetry) && <div className="job-detail-actions">
      <Button disabled={busy} onClick={perform}>{t(canCancel ? "取消任务" : "重试")}</Button>
    </div>}
  </Modal>;
}

function Pages({page, move}: {page: Overview; move: (n: number) => void}) {
  if (page.list_count <= page.limit) return null;
  const end = page.offset + page.rows.length;
  return <nav className="activity-pagination" aria-label={t("任务分页")}>
    <span>{formatCount(page.offset + 1)}–{formatCount(end)} / {formatCount(page.list_count)}</span>
    <button type="button" aria-label={t("上一页")} disabled={!page.offset}
      onClick={() => move(Math.max(0, page.offset - page.limit))}><ChevronLeft size={16}/></button>
    <button type="button" aria-label={t("下一页")} disabled={end >= page.list_count}
      onClick={() => move(page.offset + page.limit)}><ChevronRight size={16}/></button>
  </nav>;
}

function EarlierFailures({group, head, render, revision}: {
  group: Group; head: Job; render: (job: Job) => React.ReactNode; revision: number;
}) {
  const [offset, move] = useState(0);
  const [page, error] = useLoad(() => api("jobs/overview?" + new URLSearchParams({
    group, bucket:"attention", repeated:head.id, offset:String(offset), limit:String(pageSize),
  })), [group, head.id, head.repeat_count, offset, revision]);
  return <div className="activity-repeated">
    {error ? <ErrorLine text={error}/> : !page ? <small>{t("加载中…")}</small> : <>
      {page.rows.map(render)}<Pages page={page} move={move}/>
    </>}
  </div>;
}

const empty = {
  queued:"没有排队任务。", attention:"没有需要处理的任务。", succeeded:"暂无已完成任务。",
  cancelled:"暂无已取消任务。", history:"暂无历史记录。",
};

export function Jobs() {
  const [group, setGroup] = useState<Group>("background");
  const [filter, setFilter] = useState<Bucket | "auto">("auto"), [offset, setOffset] = useState(0);
  const [selected, select] = useState<Job | null>(null), [revision, refresh] = useState(0);
  const [anchor, settings] = useState<DOMRect | null>(null);
  const [expanded, expand] = useState("");
  const [picking, pick] = useState(false), [checked, check] = useState<string[]>([]);
  const [confirmation, confirm] = useState<CleanupTarget | null>(null);
  const [notice, notify] = useState(""), [issues, report] = useState<string[]>([]);
  const {overview, page, error} = useActivity(group, filter, offset, selected?.id || "", revision);
  const counts = overview?.counts;
  const bucket = filter === "auto" ? overview?.bucket || "queued" : filter;
  const detail = selected && (overview?.selected?.id === selected.id ? overview.selected :
    [...(overview?.running || []), ...(overview?.rows || [])].find(j => j.id === selected.id) || selected);
  useEffect(() => {
    if (page && page.offset !== offset) setOffset(page.offset);
  }, [page?.offset, offset, !!page]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => notify(""), 5200);
    return () => clearTimeout(timer);
  }, [notice]);
  function resetSelection() {
    check([]); pick(false); expand(""); notify(""); report([]);
  }
  function change(next: Bucket | "auto") {
    resetSelection(); setOffset(0); setFilter(next);
  }
  function scope(next: Group) {
    setGroup(next); change("auto"); select(null); settings(null); confirm(null);
  }
  function updated() {
    resetSelection(); select(null); refresh(n => n + 1);
  }
  function choose(ids: string[], active: boolean) {
    check(old => active ? [...new Set([...old, ...ids])] : old.filter(id => !ids.includes(id)));
  }
  const eligible = (job: Job) => ["failed", "cancelled", "succeeded"].includes(job.status);
  const visible = page?.rows.filter(eligible).map(j => j.id) || [];
  const all = visible.length > 0 && visible.every(id => checked.includes(id));
  function render(job: Job) {
    return <div className="activity-item" key={job.id}>
      <div className="activity-line">
        {picking && <input type="checkbox" checked={checked.includes(job.id)} disabled={!eligible(job)}
          aria-label={t("选择任务 {name}", {name:job.subject || taskName(job)})}
          onChange={e => choose([job.id], e.target.checked)}/>}
        <JobRow job={job} open={select}/>
        {job.repeat_count > 1 && <button type="button" className="activity-repeat"
          title={t("查看之前的失败记录")} aria-expanded={expanded === job.id}
          onClick={() => expand(expanded === job.id ? "" : job.id)}>
          ×{formatCount(job.repeat_count)}<ChevronDown size={13}/>
        </button>}
      </div>
      {job.repeat_count > 1 && expanded === job.id &&
        <EarlierFailures group={group} head={job} render={render} revision={revision}/>}
    </div>;
  }
  return <section className="job-activity" data-opening={!overview && !error}>
    <header className="activity-heading">
      <h1>{t("任务概览")}</h1>
      <div className="activity-actions">
        <nav className="activity-scopes" aria-label={t("任务范围")}>
          {([["background", "后台任务"], ["chat", "对话任务"]] as const).map(([id,label]) =>
            <button key={id} type="button" aria-pressed={group === id}
              onClick={() => { if (group !== id) scope(id); }}>{t(label)}</button>)}
        </nav>
        <button type="button" className="activity-settings" aria-label={t("任务设置")} title={t("任务设置")}
          disabled={!overview} aria-expanded={!!anchor}
          onClick={e => settings(anchor ? null : e.currentTarget.getBoundingClientRect())}><Settings2 size={17}/></button>
      </div>
    </header>
    {error && <div className="activity-error"><ErrorLine text={error} />
      <Button onClick={() => refresh(n => n+1)}>{t("重试")}</Button></div>}
    {!counts || !overview ? (!error && <p className="activity-empty" role="status">{t("正在加载任务…")}</p>) : <>
      <div className="activity-totals">
        <div><Activity size={15}/><span>{t("正在运行")}</span><strong>{formatCount(counts.running)}</strong></div>
        <div><span>{t("排队中")}</span><strong>{formatCount(counts.queued)}</strong></div>
        <div data-attention={!!counts.attention}><span>{t("需处理")}</span><strong>{formatCount(counts.attention)}</strong></div>
        <button className="activity-preview" type="button" onClick={() => confirm({group,bucket:"due"})}>
          <Archive size={14}/>{t("清理预览")}
        </button>
      </div>
      {group === "background" && overview.analysis && <AnalysisControls queue={overview.analysis}
        changed={recover => { if (recover) change("queued"); refresh(n => n+1); }} />}
      {overview.running.length > 0 && <section className="activity-running" aria-label={t("正在运行")}>
        <div className="active-job-list">
          {overview.running.map(j => <JobRow key={j.id} job={j} open={select} />)}
        </div>
      </section>}
      <section className="activity-backlog" aria-label={t("任务列表")}>
        <nav className="activity-filters" aria-label={t("按状态查看任务")}>
          {buckets.map(([id,label]) => <button key={id} type="button" aria-pressed={bucket === id}
            onClick={() => {if (id !== bucket) change(id);}}>
            {id === "history" && <History size={13}/>}{t(label)}
            <span className="activity-count">{formatCount(id === "history" ? overview.history_count : counts[id])}</span>
          </button>)}
          {bucket !== "queued" && (picking || !!page?.list_count) && <button type="button" className="activity-manage"
            onClick={() => {check([]); pick(!picking); setFilter(bucket);}}>
            {t(picking ? "完成" : "批量管理")}
          </button>}
        </nav>
        {picking && <div className="activity-bulk">
          <label><input type="checkbox" checked={all} disabled={!visible.length}
            onChange={e => choose(visible, e.target.checked)}/>{t("全选本页")}</label>
          <span>{t("已选 {n} 项", {n:formatCount(checked.length)})}</span>
          {(bucket === "attention" || bucket === "cancelled") &&
            <Button disabled={!checked.length} onClick={() => confirm({group,bucket,ids:checked,retry:true})}>
              <RotateCw size={13}/>{t("重试所选")}
            </Button>}
          <Button disabled={!checked.length} onClick={() => confirm({group,bucket,ids:checked})}>
            {bucket === "history" ? <Trash2 size={13}/> : <Archive size={13}/>}
            {t(bucket === "history" ? "清理所选" : "归档所选")}
          </Button>
          <Button disabled={!!checked.length || !page?.list_count} onClick={() => confirm({group,bucket})}>
            {t(bucket === "history" ? "清理全部历史记录" : "归档此分类全部")}
          </Button>
        </div>}
        {!!notice && <p className="activity-notice" role="status">{notice}</p>}
        {!!issues.length && <details className="activity-issue">
          <summary>{t("{n} 项未能重试", {n:formatCount(issues.length)})}</summary>
          {[...new Set(issues)].map(problem => <p key={problem}>{problem}</p>)}
        </details>}
        <div className="activity-list" aria-busy={!page}>
          {!page ? <p className="activity-empty">{t("正在加载任务…")}</p>
            : page.rows.length ? page.rows.map(render)
              : <p className="activity-empty"><CheckCheck size={16} aria-hidden="true" />{t(empty[bucket])}</p>}
        </div>
        {page && <Pages page={page} move={setOffset}/>}
      </section>
      {anchor && <TaskSettings group={group} initial={overview.retention} concurrency={overview.analysis?.concurrency}
        anchor={anchor} close={() => settings(null)} saved={() => {settings(null); updated(); notify(t("任务设置已保存"));}}
        preview={() => {settings(null); confirm({group,bucket:"due"});}}/>}
    </>}
    {confirmation && <TaskConfirmation key={JSON.stringify(confirmation)} target={confirmation} close={() => confirm(null)}
      finished={(message, errors) => {confirm(null); updated(); notify(message); report(errors);}}/>}
    {detail && <JobDetails key={detail.id} job={detail} close={() => select(null)}
      changed={updated} />}
  </section>;
}
