import { useFloatingWindow } from "./FloatingWindow";
import { createPortal } from "react-dom";
import { ResourceCollection } from "./workspaceUI";
import { localeTag, t } from "./locale";
import React, { useEffect, useState } from "react";
import {
  ArrowRight,
  BookOpen,
  Check,
  ChevronRight,
  FileText,
  Folder,
  Library,
  LoaderCircle,
  Plus,
  ScrollText,
  Search,
  X,
} from "lucide-react";

export type Row = Record<string, any>;
export let token = "";
const viewParams = new URLSearchParams(typeof location === "undefined" ? "" : location.search);
export const taskView = viewParams.get("atlasView") || "";
export const taskProject = taskView && viewParams.get("atlasProject");
export function auth(t: string) {
  token = t;
}
export async function api(path: string, method = "GET", body?: any, signal?: AbortSignal, onHeaders?: (headers: Headers) => void) {
  // Automation has its own tabs and active document, even if the user changes
  // projects during a tool call. Domain writes still go to the same library.
  if (taskView) {
    if (path === "literature/reader") path += "?private_view=" + encodeURIComponent(taskView);
    if (method === "PATCH" && path.startsWith("workspaces/")) return {};
  }
  const r = await fetch("/api/v1/" + path, {
    method,
    signal,
    headers: {
      "Content-Type": "application/json",
      "X-Atlas-Token": token,
      ...(method === "GET" ? {} : { "Idempotency-Key": crypto.randomUUID() }),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return apiJson(r, onHeaders);
}
export async function apiJson(r: Response, onHeaders?: (headers: Headers) => void) {
  const data = await r.json().catch((error) => {
    // A truncated response must not acknowledge a save or advance a sync cursor.
    if (r.ok && r.status !== 204 && r.headers.get("content-type")?.includes("application/json"))
      throw error;
    return {};
  });
  if (!r.ok) {
    const err: any = new Error(
      t(data.detail) ||
        (data.status === "conflict"
          ? t("存在并发修改，两个版本已保存")
          : t("请求失败 {status}", { status: r.status })),
    );
    err.data = data;
    err.status = r.status;
    throw err;
  }
  onHeaders?.(r.headers);
  return data;
}
export const label: Row = {
  work: "文献",
  person: "作者",
  project: "课题",
  question: "研究问题",
  intent: "研究意图",
  result: "研究结果",
  task: "待办",
  decision: "决策",
  contribution: "本人贡献",
  note: "笔记",
  concept: "概念",
  equation: "公式",
  hypothesis: "假设",
  comparison: "证据比较",
  manuscript: "稿件",
  citation_need: "引用需求",
  course: "课程",
  "exploration-note": "探索笔记",
  unit: "单元",
  outcome: "学习目标",
  exercise: "练习",
  understanding: "我的理解",
  feedback: "评语",
  learning_evidence: "掌握证据",
  collection: "分组",
  topic: "兴趣方向",
  suggestion: "建议",
  annotation: "批注",
  anchor: "来源锚点",
  handoff: "交接",
  convention: "符号约定",
  discovery: "发现",
  rule: "自动规则",
  research: "研究",
  writing: "写作",
  learning: "探索",
  literature: "文献",
  queued: "排队中",
  running: "执行中",
  failed: "失败",
  succeeded: "已完成",
  cancelled: "已取消",
  needs_review: "待复核",
  unknown: "未知",
  not_started: "未开始",
  reading: "阅读中",
  paused: "已暂停",
  completed: "已读",
  inbox: "收件箱",
  kept: "已收藏",
  archived: "归档",
  deferred: "稍后",
  verified: "已保全",
  indexed: "已索引",
  metadata: "元数据",
  fulltext: "全文",
  document: "文件",
  selection: "选区",
  local: "仅本地",
  full: "允许全文",
  parse: "全文索引",
  agent: "助手任务",
  build: "稿件编译",
  discover: "外部检索",
  download: "全文获取",
  reindex: "重建索引",
  belongs_to: "隶属",
  derived_from: "来源",
  reused_in: "用于",
  uses_resource: "资料",
  reading_assignment: "阅读任务",
  addresses: "回答",
  supports: "支持",
  limits: "限制",
  challenges: "质疑",
  assesses: "评估",
  teaches: "讲授",
  requires_for_learning: "教学前置",
  historically_influenced_by: "历史影响",
  references: "参考文献",
  cites_at: "正文引用",
  authored: "署名",
  comments_on: "评语",
  proposed: "待核对",
  active: "进行中",
  answered: "已回答",
  partially_answered: "部分回答",
  negative_result: "负结果",
  local_source: "本机资料",
  applied: "已应用",
  undone: "已撤销",
  waiting: "等待处理",
  delivered: "已送达",
};
export function L(x: string) {
  return t(label[x] || x);
}
export function stamp(t: number) {
  return new Date(t * 1000).toLocaleString(localeTag(), {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}
export function Button({
  children,
  onClick,
  primary = false,
  disabled = false,
  type = "button",
  className = "",
  title = "",
}: any) {
  return (
    <button
      type={type}
      title={title}
      disabled={disabled}
      className={(primary ? "btn primary " : "btn ") + className}
      onClick={onClick}
    >
      {children}
    </button>
  );
}
export function Empty({ icon: Icon = BookOpen, title, children, action }: any) {
  return (
    <div className="empty">
      <div className="empty-icon">
        <Icon size={27} strokeWidth={1.45} />
      </div>
      <h3>{t(title)}</h3>
      {children && <p>{t(children)}</p>}
      {action}
    </div>
  );
}
export function Chip({ children, tone = "" }: any) {
  return <span className={"chip " + tone}>{children}</span>;
}
export function Modal({
  title,
  children,
  close,
  wide = false,
  className = "",
  style,
}: any) {
  const panel = React.useRef<HTMLElement>(null);
  const floating = useFloatingWindow(panel, t(title), close);
  return createPortal(
      <section
        {...floating.frame}
        className={["modal", wide && "wide", className]
          .filter(Boolean)
          .join(" ")}
        style={style}
        role="dialog"
        aria-label={t(title)}
      >
        <div className="modal-head" {...floating.handle}>
          <h2>{t(title)}</h2>
          {floating.button}
          <button type="button" aria-label={t("关闭")} onClick={close}>
            <X size={19} />
          </button>
        </div>
        {children}
      </section>,
      document.body,
  );
}
export function Field({ name, children }: any) {
  return (
    <label className="field">
      <span>{t(name)}</span>
      {children}
    </label>
  );
}
export function Tabs({ items, value, onChange }: any) {
  return (
    <nav className="tabs">
      {items.map((i: any) => (
        <button
          key={i[0]}
          className={value === i[0] ? "active" : ""}
          onClick={() => onChange(i[0])}
        >
          {t(i[1])}
        </button>
      ))}
    </nav>
  );
}
export function Rows({ rows, open, scope }: any) {
  return (
    <ResourceCollection
      rows={rows}
      open={open}
      className="rows"
      scope={scope}
      render={(r) => (
        <>
          <span className="row-icon">
            <FileText size={16} />
          </span>
          <span className="grow">
            <strong>{r.title}</strong>
            <small>
              {L(r.kind)}
              {r.data?.year ? " · " + r.data.year : ""}
            </small>
          </span>
        </>
      )}
    />
  );
}
export function Title({ title, sub, action }: any) {
  return (
    <header className="page-title">
      <div>
        <h1>{title}</h1>
        {sub && <p>{t(sub)}</p>}
      </div>
      {action}
    </header>
  );
}
export const fileSize = (bytes: number) =>
  bytes < 1024
    ? bytes + " B"
    : bytes < 1048576
      ? (bytes / 1024).toFixed(1) + " KiB"
      : (bytes / 1048576).toFixed(1) + " MiB";

export function asBase64(f: File) {
  return new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1]);
    r.onerror = reject;
    r.readAsDataURL(f);
  });
}
export function useLoad(
  fn: () => Promise<any>,
  deps: any[],
  initial: any = null,
) {
  const [value, set] = useState(initial),
    [error, fail] = useState("");
  useEffect(() => {
    let active = true;
    fail("");
    fn()
      .then((x) => {
        if (active) set(x);
      })
      .catch((e) => {
        if (active) fail(e.message);
      });
    return () => {
      active = false;
    };
  }, deps);
  return [value, error, set] as const;
}
export function ErrorLine({ text }: any) {
  return text ? (
    <div role="alert" className="error">
      {t(text)}
    </div>
  ) : null;
}
export function Busy() {
  return (
    <div className="loading">
      <LoaderCircle size={18} />
      {t("正在读取…")}
    </div>
  );
}
export const types: Row = {
  literature: "work",
  research: "project",
  writing: "manuscript",
  learning: "course",
};
