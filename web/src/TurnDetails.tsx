import React, { useId, useState } from "react";
import { BookOpen, ChevronRight, FileText, LoaderCircle, Terminal } from "lucide-react";
import { currentLanguage, t } from "./locale";
import { api, Row } from "./shared";
import { actionLabel } from "./ActionPermissions";

const named: Record<string, string> = {
  read_web_page: "读取网页",
  search_web: "搜索网页",
  workspace_job: "查看任务状态",
  find_workspace_records: "查找模块记录",
  create_workspace_record: "新建记录",
  update_workspace_record: "更新记录",
  read_workspace_record: "读取记录",
  preview_theme: "主题预览",
  list_workspace_files: "查看工作文件",
  read_workspace_file: "读取工作文件",
  read_library_source: "读取馆藏原件",
  resolve_work: "核对文献与原件",
  literature_workflow: "阅读与文献分析",
  workspace_document: "处理文档",
  manage_writing_files: "管理稿件文件",
  run_workspace_command: "运行命令",
  use_local_path: "访问本地位置",
  request_file_download: "下载文件",
  open_workspace_item: "打开资料",
  workspace_directory: "整理目录",
  list_catalog: "查询馆藏",
  get_reader_context: "读取当前页",
  list_directories: "查看目录",
  organize_directory: "整理目录",
  search_library: "查找来源",
  get_source_passages: "读取原文",
  apply_document_patch: "修改文件",
  compile_manuscript: "编译稿件",
  import_workspace_file: "导入文献",
};

const phases: Record<string, string> = {
  compacting: "正在压缩上下文",
  preparing: "正在准备消息",
  chat_capacity: "等待其他对话完成",
  connecting: "连接 Codex",
  waiting: "等待模型回复",
  recovering: "正在补收回复",
  correcting_tools: "正在重新获取工具参数",
  question: "等待你的回答",
  thinking: "思考中",
  tool: "正在使用工具",
  tool_input: "正在接收工具参数",
  blank_stream: "仅收到空白内容",
  approval: "等待你的确认",
  replying: "正在回复",
  reconnecting: "正在重新连接",
};

function LiveStatus({run}: {run: Row}) {
  const [now, tick] = useState(() => Date.now() / 1000);
  const observe = !!run.signal_at && run.status === "running"
    && ["waiting", "thinking", "replying", "tool_input", "blank_stream"].includes(run.phase);
  React.useEffect(() => {
    if (!observe) return;
    const id = window.setInterval(() => tick(Date.now() / 1000), 2000);
    return () => window.clearInterval(id);
  }, [observe]);
  if (run.phase === "tool" && run.active_tool) {
    const label = operationName(run.active_tool);
    if (label) return <>{label}…</>;
  }
  const label = t(phases[run.phase] || (run.status === "queued" ? "正在准备消息" : "正在处理"));
  if (!observe) return <>{label}</>;
  const idle = now - run.signal_at;
  const elapsed = Math.floor(idle >= 20 ? idle : now - run.phase_since);
  if (elapsed < 20) return <>{label}</>;
  const clock = Math.floor(elapsed / 60) + ":" + String(elapsed % 60).padStart(2, "0");
  return <span title={t("可停止后从已保存的进度继续。")}>
    {label} · {idle >= 20 ? t("无新数据") + " " : ""}{clock}
  </span>;
}

function DetailGroup({
  title,
  count,
  children,
}: {
  title: string;
  count?: number;
  children: () => React.ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <details
      className="cx-detail-group"
      onToggle={(e) => setExpanded(e.currentTarget.open)}
    >
      <summary>
        <ChevronRight size={12} aria-hidden="true" />
        <span>{t(title)}</span>
        {count !== undefined && (
          <span className="cx-detail-count">{count}</span>
        )}
      </summary>
      {expanded && <div className="cx-detail-items">{children()}</div>}
    </details>
  );
}

const groups = [
  ["Used Git", "操作 Git", ["git_workspace"]],
  ["Managed repositories", "操作托管平台", ["forge_request"]],
  ["Called websites", "访问网站", ["online_request", "site_browser"]],
  ["Used Atlas controls", "操作 Atlas 界面", ["atlas_ui"]],
  ["Read files", "读取文件", ["list_workspace_files", "read_workspace_file", "read_writing_source", "open_workspace_item", "list_project_files", "read_project_file", "read_manuscript", "list_directories"]],
  ["Ran commands", "运行命令", ["run_workspace_command", "commandExecution"]],
  ["Searched the web", "搜索网页", ["search_web", "webSearch"]],
  ["Read web pages", "读取网页", ["read_web_page"]],
  ["Checked sources", "查阅资料", ["read_library_source", "get_reader_context", "get_source_passages", "resolve_work", "search_library", "list_catalog", "literature_workflow", "read_analysis_sections", "read_review_original", "read_review_reference", "search_review_references", "search_external"]],
  ["Checked records", "查阅记录", ["read_workspace_record", "find_workspace_records", "get_project_context", "get_project_workspace", "get_learning_context", "get_author_profile"]],
  ["Worked with linked projects", "访问关联项目", ["linked_project_files"]],
  ["Edited files", "修改文件", ["apply_document_patch", "manage_writing_files", "edit_project_file", "save_project_file", "fileChange"]],
  ["Compiled manuscript", "编译稿件", ["compile_manuscript"]],
  ["Checked build logs", "查看编译日志", ["read_build_diagnostics"]],
  ["Checked citations", "核对引用", ["check_citations"]],
  ["Suggested edits", "提出修改建议", ["suggest_writing_edit"]],
  ["Ran code", "运行代码", ["run_project_file"]],
  ["Checked results", "查看运行结果", ["get_project_run"]],
  ["Created folders", "新建文件夹", ["create_project_folder"]],
  ["Organized references", "整理文献", ["organize_collection", "include_project_reference", "import_candidates", "insert_manuscript_citation", "link_evidence"]],
  ["Updated records", "更新记录", ["annotate_understanding", "create_exercise", "create_reading_group", "create_research_task", "link_learning_resource", "link_workspace_records", "record_research_result", "trash_workspace_record", "undo_workspace_change"]],
  ["Used MCP tools", "使用 MCP 工具", ["mcpToolCall"]],
] as const;
const summaries = new Map<string, readonly [string, string]>();
for (const [en, zh, tools] of groups)
  for (const name of tools) summaries.set(name, [en, zh]);

function operationName(name: string) {
  if (Object.hasOwn(named, name)) return t(named[name]);
  return summaries.get(name)?.[currentLanguage() === "en" ? 0 : 1];
}

function resultLabel(status: string, count?: number) {
  const en = currentLanguage() === "en";
  const labels:Record<string,[string,string]> = {
    failed:["failed", "操作失败"], check:["checks unsuccessful","检查未通过"],
    not_repository:["no repository here","未找到 Git 仓库"], authentication:["sign-in required","需要身份验证"],
    recovered:["recovered","已恢复"], declined:["declined","已拒绝"], empty:["no matches","未匹配"],
    not_executed:["skipped","未执行"],
  };
  if (!labels[status]) return "";
  const label = labels[status][en?0:1];
  if (!count) return label;
  if (!en) return count+" 项"+label;
  return count+" "+(count===1?label.replace("checks","check"):label);
}

export function authenticationHint(kind: string) {
  const labels: Record<string, [string, string]> = {
    login: ["Sign in again under AI permissions → Accounts & websites.", "请前往「AI 权限 → 账号与网站」重新登录。"],
    missing: ["HTTP 401 · No credentials were sent. Use the website session or connect its API.", "HTTP 401 · 请求未携带凭据。请使用已登录的网页会话，或连接该网站的 API。"],
    rejected: ["HTTP 401 · The service rejected the credentials. Check the connection.", "HTTP 401 · 网站未接受此凭据，请检查账号连接。"],
    unknown: ["HTTP 401 · The website requires authentication.", "HTTP 401 · 网站要求验证身份。"],
  };
  return (labels[kind] || labels.unknown)[currentLanguage() === "en" ? 0 : 1];
}

function outcome(e: Row) {
  return e.outcome || (e.kind==="tool_error" || e.error ? "failed" : "");
}

export function OperationSummary(props: React.ComponentProps<typeof Operations>) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const en = currentLanguage() === "en";
  const labels = new Set<string>();
  const counts = new Map<string,number>();
  for (const item of props.items) {
    const status = outcome(item);
    if (status) counts.set(status, (counts.get(status)||0)+1);
    const pair = summaries.get(item.name);
    labels.add(pair ? pair[en ? 0 : 1] : Object.hasOwn(named, item.name)
      ? t(named[item.name]) : en ? "Used tools" : "使用工具");
  }
  const statuses = ["failed","authentication","check","declined","not_executed","recovered","not_repository","empty"].filter(k=>counts.has(k));
  const summary = statuses.map(k=>resultLabel(k,counts.get(k))).join(" · ");
  if (!labels.size) return null;
  const title = Array.from(labels, (label, i) => en && i && !/^[A-Z]{2}/.test(label) ? label[0].toLowerCase() + label.slice(1) : label).join(en ? ", " : "、");
  return <div className="cx-operations">
    <button type="button" className="cx-operation-summary" aria-expanded={expanded} aria-controls={id}
      onClick={() => setExpanded(v => !v)} title={[title,summary].filter(Boolean).join(" · ")}>
      <BookOpen size={14} aria-hidden="true" />
      <span>{title}</span>
      {summary && <small data-outcome={statuses[0]}>{summary}</small>}
      <ChevronRight size={13} aria-hidden="true" />
    </button>
    <div id={id} hidden={!expanded}>{expanded && <Operations {...props} />}</div>
  </div>;
}

function interpreterLabel(path: string) {
  const name = path.split(/[\\/]/).pop() || path;
  return name.replace(/^python(?=\d)/i, "Python ");
}

function OperationReceipt({data}: {data: Row}) {
  const output = data.receipt?.output;
  const interpreter = data.receipt?.interpreter;
  const exit = data.receipt?.exit_code;
  const raw = <pre dir="auto">{JSON.stringify(data, null, 2)}</pre>;
  if (!data.command && !data.receipt?.target && typeof output !== "string" && !interpreter && !Number.isInteger(exit)) return raw;
  return <div className="cx-receipt">
    {Number.isInteger(exit) && <small>{currentLanguage()==="en"?"Exit code":"退出码"} {exit}</small>}
    {interpreter && <code className="cx-runtime-path" dir="ltr" translate="no">{interpreter}</code>}
    {(data.command || data.receipt?.target) && <pre dir="ltr">{data.command || data.receipt.target}</pre>}
    {typeof output === "string" && output && <pre dir="auto">{output}</pre>}
    <details><summary>{currentLanguage()==="en"?"Full record":"完整记录"}</summary>{raw}</details>
  </div>;
}

function Operations({
  items,
  url,
  open,
  fail,
}: {
  items: Row[];
  url: string;
  open: (item: Row, location?: Row) => void;
  fail: (message: string) => void;
}) {
  const [selected, select] = useState<number | null>(null);
  const [receipt, setReceipt] = useState<{ cursor: number; data: Row } | null>(
    null,
  );
  const request = React.useRef(0);

  async function show(cursor: number) {
    const sequence = ++request.current;
    if (selected === cursor) {
      select(null);
      return;
    }
    select(cursor);
    try {
      const data = await api(url + "/activity/" + cursor);
      if (sequence === request.current) setReceipt({ cursor, data });
    } catch (error) {
      if (sequence === request.current) {
        select(null);
        fail(error.message);
      }
    }
  }
  return (
    <div className="cx-activity">
      {items.map((e) => (
        <div key={e.cursor}>
          <button
            type="button"
            className="cx-step"
            aria-expanded={selected === e.cursor}
            onClick={() => show(e.cursor)}
          >
            <Terminal size={12} aria-hidden="true" />
            <span>
              {e.service && e.action ? actionLabel(e.service,e.action) : e.method==="agent_action" && e.request ?
                actionLabel(e.request.kind,e.request.action) : operationName(e.name) || <span translate="no">{e.name}</span>}
              {e.count > 1 && ` × ${e.count}`}
              {outcome(e) && <strong data-outcome={outcome(e)}> · {resultLabel(outcome(e))}</strong>}
              {e.missing_module && <small>{currentLanguage()==="en"?"Missing module":"找不到模块"} · {e.missing_module}</small>}
              {e.interpreter && <small className="cx-runtime" title={e.interpreter} dir="ltr" translate="no"> · {interpreterLabel(e.interpreter)}</small>}
              {e.auth_hint && <small>{authenticationHint(e.auth_hint)}</small>}
              {e.error && <small>{t(e.error)}</small>}
            </span>
          </button>
          {selected === e.cursor &&
            (receipt?.cursor === e.cursor ? (
              <OperationReceipt data={receipt.data} />
            ) : (
              <small role="status">{t("正在读取…")}</small>
            ))}
          {e.open && (
            <button className="cx-text" onClick={() => open(e.open, e.open.location)}>
              {e.open.title}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

function Change({
  change,
  refresh,
  fail,
}: {
  change: Row;
  refresh: () => void;
  fail: (message: string) => void;
}) {
  const [undoing, setUndoing] = useState(false);
  const kind =
    change.kind === "files"
      ? "文件变更"
      : change.kind === "directory"
        ? "目录变更"
        : "记录变更";
  const filename =
    change.kind === "files" && change.diff?.match(/^\+\+\+ ([^\r\n]+)/m)?.[1];
  return (
    <details className="cx-change">
      <summary>
        <FileText size={12} aria-hidden="true" />
        {filename || t(kind)}
        {change.status === "undone" && <small>{t("已撤销")}</small>}
      </summary>
      {change.diff && <pre>{change.diff}</pre>}
      {change.status === "applied" && (
        <button
          className="cx-text"
          disabled={undoing}
          onClick={async () => {
            setUndoing(true);
            try {
              await api("change-sets/" + change.id + "/undo", "POST");
              refresh();
            } catch (error) {
              fail(error.message);
            } finally {
              setUndoing(false);
            }
          }}
        >
          {t("撤销此变更")}
        </button>
      )}
    </details>
  );
}

export function TurnDetails({
  run,
  url,
  running,
  open,
  refresh,
  fail,
  children,
}: {
  run: Row;
  url: string;
  running: boolean;
  open: (item: Row, location?: Row) => void;
  refresh: () => void;
  fail: (message: string) => void;
  children?: React.ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const { changes = [], files = [] } = run;
  const activity: Row[] = (run.activity || []).filter((e: Row) =>
    !run.timeline || (e.kind !== "tool" && e.kind !== "tool_error"));
  const hasDetails = !!(
    run.progress ||
    activity.length ||
    changes.length ||
    files.length
  );
  const status = <LiveStatus run={run} />;
  if (!hasDetails && !running && !run.answer) return null;

  return (
    <>
      <div className="cx-turn-footer">
        {hasDetails ? (
          <button
            className="cx-run-toggle"
            type="button"
            aria-expanded={expanded}
            aria-controls={id}
            onClick={() => setExpanded(!expanded)}
          >
            {running && (
              <LoaderCircle size={12} className="cx-spin" aria-hidden="true" />
            )}
            {running ? status : t("执行详情")}
            <ChevronRight size={12} aria-hidden="true" />
          </button>
        ) : (
          running && (
            <span className="cx-working" role="status">
              <LoaderCircle size={12} aria-hidden="true" />
              {status}
            </span>
          )
        )}
        {!running && run.answer && run.single_reply && (
          <small className="cx-muted" title={t("本次未收到可逐段显示的正文。")}>{t("整段返回")}</small>
        )}
        {children}
      </div>
      {hasDetails && (
        <div className="cx-run-details" id={id} hidden={!expanded}>
          {expanded && (
            <>
              {run.progress && (
                <DetailGroup title={t("运行进度")}>
                  {() => <small>{t(run.progress)}</small>}
                </DetailGroup>
              )}
              {activity.length > 0 && (
                <DetailGroup title={t("操作记录")} count={activity.reduce((n, e) => n + (e.count || 1), 0)}>
                  {() => (
                    <Operations
                      items={activity}
                      url={url}
                      open={open}
                      fail={fail}
                    />
                  )}
                </DetailGroup>
              )}
              {changes.length > 0 && (
                <DetailGroup title={t("变更记录")} count={changes.length}>
                  {() =>
                    changes.map((change: Row) => (
                      <Change
                        key={change.id}
                        change={change}
                        refresh={refresh}
                        fail={fail}
                      />
                    ))
                  }
                </DetailGroup>
              )}
              {files.length > 0 && (
                <DetailGroup title={t("工作文件")} count={files.length}>
                  {() => (
                    <div className="cx-file-links">
                      {files.map((path: string) => (
                        <a
                          key={path}
                          href={
                            "/api/v1/" +
                            url.split("/conversations/")[0] +
                            "/files?path=" +
                            encodeURIComponent(path)
                          }
                          download
                        >
                          <FileText size={12} aria-hidden="true" />
                          {path}
                        </a>
                      ))}
                    </div>
                  )}
                </DetailGroup>
              )}
            </>
          )}
        </div>
      )}
    </>
  );
}
