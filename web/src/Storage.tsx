import React, { useEffect, useState, useRef } from "react";
import {
  Archive,
  ArrowRight,
  BookOpen,
  Boxes,
  Brush,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Database,
  Download,
  FileArchive,
  Files,
  FlaskConical,
  FolderOpen,
  HardDrive,
  History,
  Library,
  Link2Off,
  MessageSquare,
  MoreHorizontal,
  NotebookPen,
  Palette,
  Plus,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Sparkles,
  Trash2,
  PenLine,
} from "lucide-react";
import { api, Button, ErrorLine, Row, useLoad } from "./shared";
import { tr } from "./writingUtils";
import { localeTag } from "./locale";
import { remember, stored } from "./workspaceUI";
import { PreferenceNotice } from "./PreferenceNotice";
import "./storage.css";

function size(value: number) {
  const power = Math.max(
    0,
    Math.min(4, Math.floor(Math.log2(value || 1) / 10)),
  );
  return (
    (value / 1024 ** power).toLocaleString(localeTag(), {
      maximumFractionDigits: 1,
    }) +
    " " +
    ["B", "KiB", "MiB", "GiB", "TiB"][power]
  );
}

function Originals({ open }: { open: (id: string) => void }) {
  const [query, setQuery] = useState("");
  const [q, search] = useState(""),
    [offset, skip] = useState(0);
  useEffect(() => {
    const timer = setTimeout(() => {
      search(query.trim());
      skip(0);
    }, 180);
    return () => clearTimeout(timer);
  }, [query]);
  const [data, err] = useLoad(
    () =>
      api("storage/originals?q=" + encodeURIComponent(q) + "&offset=" + offset),
    [q, offset],
  );
  const placeholder = tr(
    "Title, filename or SHA-256",
    "题名、文件名或 SHA-256",
  );
  const reveal = tr("Show original in Finder", "在 Finder 中显示原件");
  return (
    <div className="storage-files">
      <input
        type="search"
        value={query}
        aria-label={placeholder}
        placeholder={placeholder}
        onChange={(e) => setQuery(e.target.value)}
      />
      <ErrorLine text={err} />
      {data?.items.map((row: Row) => (
        <button
          key={row.id}
          title={row.title + "\n" + row.rel + "\n" + reveal}
          onClick={() => open(row.id)}
        >
          <span>
            {row.title}
            <small>
              {row.filename} · {row.sha.slice(0, 12)}
            </small>
          </span>
          <small>{size(row.size)}</small>
          <FolderOpen size={14} />
        </button>
      ))}
      {data && !data.items.length && (
        <p>{tr("No matching originals.", "没有匹配的原件。")}</p>
      )}
      {(offset > 0 || data?.more) && (
        <div className="preference-actions">
          <Button disabled={!offset} onClick={() => skip(offset - 25)}>
            ‹
          </Button>
          {offset + 1}–{offset + data.items.length}
          <Button disabled={!data.more} onClick={() => skip(offset + 25)}>
            ›
          </Button>
        </div>
      )}
    </div>
  );
}

const date = (seconds: number) =>
  new Date(seconds * 1000).toLocaleString(localeTag(), {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
function moduleNames(): Record<string, string> {
  return {
    literature: tr("Literature", "文献"),
    research: tr("Research", "研究"),
    writing: tr("Writing", "写作"),
    learning: tr("Explore", "探索"),
  };
}
type Props = {
  app: Row;
  rev: number;
  children: React.ReactNode;
  openProject: (row: Row) => void;
  refresh: () => void;
  appearance: () => void;
};
type Cmd = (
  path: string,
  body?: Row,
  after?: (result: Row) => void,
) => Promise<void>;
type Section = {
  run: Cmd;
  busy: string;
  stamp: number;
  desktop: boolean;
  plan: ReturnType<typeof useStorageState>;
};
function Toggle({
  text,
  active,
  change,
  disabled,
}: {
  text: string;
  active: boolean;
  change: (next: boolean) => void;
  disabled: boolean;
}) {
  return (
    <label className="preference-row">
      <div>{text}</div>
      <input
        type="checkbox"
        role="switch"
        checked={!!active}
        onChange={(e) => change(e.currentTarget.checked)}
        disabled={disabled}
      />
    </label>
  );
}
function ShowFolder({
  run,
  target,
  title,
}: {
  run: Cmd;
  target: string;
  title?: string;
}) {
  return (
    <Button
      title={tr("Show in Finder", "在 Finder 中显示")}
      onClick={() => run("open", { target })}
    >
      <FolderOpen size={15} />
      {title}
    </Button>
  );
}
function Warning({
  text,
  confirm,
  cancel,
  action,
}: {
  text: string;
  confirm: () => void;
  cancel: () => void;
  action: string;
}) {
  return (
    <div className="st-confirm" role="group">
      <span>{text}</span>
      <div className="st-actions">
        <Button onClick={cancel}>{tr("Cancel", "取消")}</Button>
        <Button primary onClick={confirm}>
          {action}
        </Button>
      </div>
    </div>
  );
}

// Keep the last acknowledged values while edits are in flight. Saving an
// option never needs a fresh disk scan. A subsequent backup must see the
// last choice, even when the user clicks faster than the service replies.
function useStorageState(onError: (message: string) => void) {
  const pages = useRef<Record<string, Row>>({});
  const revision = useRef(0);
  const [edits, show] = useState<Row>({});
  const confirmed = useRef<Row>({});
  const waiting = useRef<Row>({});
  const saving = useRef<Promise<boolean> | null>(null);

  async function flush() {
    let ok = true;
    try {
      while (Object.keys(waiting.current).length) {
        const values = waiting.current;
        waiting.current = {};
        try {
          await api("storage/plan", "POST", values);
          Object.assign(confirmed.current, values);
        } catch (e) {
          // An older failed request must never roll back newer choices.
          show({ ...confirmed.current, ...waiting.current });
          if (Object.keys(values).some((k) => !(k in waiting.current))) {
            ok = false;
            onError(e.message);
          }
        }
      }
      return ok;
    } finally {
      saving.current = null;
    }
  }

  function change(values: Row) {
    revision.current++;
    onError("");
    show((prev) => ({ ...prev, ...values }));
    Object.assign(waiting.current, values);
    if (!saving.current) saving.current = flush();
  }
  // A fresh read also picks up changes made from another window. Never
  // let a response begun before the last click overwrite that choice.
  function reconcile(plan: Row) {
    const changed = Object.keys(confirmed.current).filter(
      (key) => key in plan && confirmed.current[key] !== plan[key],
    );
    if (!changed.length) return;
    for (const key of changed) confirmed.current[key] = plan[key];
    show({ ...confirmed.current });
  }
  return { edits, change, saving, pages, revision, reconcile };
}

// Reuse the last successful view during tab changes. Only the selected tab
// fetches data, and only the current request can commit a new snapshot.
function useStoragePage(
  path: string,
  state: Section["plan"],
  stamp: number,
  poll = 0,
) {
  const [result, error] = useLoad(async () => {
    const revision = state.saving.current ? null : state.revision.current;
    return { revision, data: await api(path) };
  }, [path, stamp, poll]);
  React.useLayoutEffect(() => {
    if (!result) return;
    state.pages.current[path] = result.data;
    if (result.revision === state.revision.current && result.data.plan)
      state.reconcile(result.data.plan);
  }, [path, result]);
  return [result?.data ?? state.pages.current[path], error] as const;
}

export function Storage(props: Props) {
  const [tab, select] = useState("library"),
    [stamp, refresh] = useState(0);
  const [busy, pending] = useState(""),
    [notice, report] = useState(""),
    [error, fail] = useState("");
  const [issues, setIssues] = useState<Row[]>([]);
  const guard = useRef(false);
  const plan = useStorageState(fail);
  const update = () => refresh((n) => n + 1);
  const desktop = navigator.userAgent.includes("AtlasDesktop/");
  const run: Cmd = async (path, body = {}, after) => {
    if (guard.current) return;
    if (path === "plan" && !body.folder) {
      report("");
      plan.change(body);
      return;
    }
    guard.current = true;
    pending(body.op || path);
    report("");
    fail("");
    try {
      if (plan.saving.current && !(await plan.saving.current)) return;
      const result =
        path === "rename"
          ? await api("settings", "PATCH", body)
          : await api(
              path === "exports" ? "exports" : "storage/" + path,
              "POST",
              body,
            );
      if (result.cancelled) return;
      if (path === "compact")
        report(
          tr("Reclaimed ", "已回收 ") +
            size(result.released) +
            " · " +
            result.checked +
            tr(" merged", " 个已整理") +
            " · " +
            result.skipped +
            tr(" skipped", " 个已跳过"),
        );
      else if (path === "originals")
        report(
          tr("Copied ", "新增 ") +
            result.copied +
            " · " +
            tr("Verified and reused ", "已校验并复用 ") +
            result.reused +
            " · " +
            size(result.bytes) +
            "\n" +
            result.catalog,
        );
      else if (
        (path === "backup" && result.files != null) ||
        path === "exports"
      ) {
        const missing = result.missing ?? result.missing_assets?.length ?? 0;
        const msg =
          result.files +
          tr(" files verified", " 项已核验") +
          (missing ? " · " + missing + tr(" missing", " 项缺失") : "");
        if (missing) fail(msg);
        else report(msg + (result.saved ? "\n" + result.saved : ""));
      } else if (body.op === "clear")
        report(tr("Reclaimed ", "已回收 ") + size(result.released));
      else if (body.op === "check") {
        report(
          tr(
            "Database checked · Originals checked ",
            "数据库已核验 · 已检查原件 ",
          ) +
            result.checked +
            " · " +
            tr("Issues ", "异常 ") +
            result.issues.length,
        );
        setIssues(result.issues);
      } else if (result.indexed != null)
        report(tr("Indexed passages ", "已重建索引的片段数 ") + result.indexed);
      else if (result.saved)
        report(tr("Saved to ", "已保存到 ") + result.saved);
      else if (result.repaired)
        report(tr("Restored ", "已修复 ") + result.repaired);
      else if (result.imported)
        report(tr("Imported ", "已导入 ") + result.imported);
      else if (result.restarting)
        report(
          tr(
            "Preparing the library. Atlas will reopen automatically.",
            "正在准备资料库，完成后 Atlas 会自动重新打开。",
          ),
        );
      if (
        ["rename", "import", "add-folder"].includes(path) ||
        (path === "project" && ["detach", "locate"].includes(body.op))
      )
        props.refresh();
      if (
        !["open", "measure", "export", "library"].includes(path) &&
        !["show", "reveal", "export", "check"].includes(body.op)
      )
        update();
      after?.(result);
    } catch (e) {
      if (path === "backup" && body.op === "verify") update();
      fail(e.message);
    } finally {
      pending("");
      guard.current = false;
    }
  };
  const section = { run, busy, stamp, desktop, plan };
  const tabs = [
    ["library", tr("My library", "个人资料库")],
    ["projects", tr("Projects & folders", "项目与文件夹")],
    ["backups", tr("Backup & restore", "备份与恢复")],
  ];
  return (
    <div className="storage-summary">
      <div className="st-tabs">
        {tabs.map(([id, label]) => (
          <button
            key={id}
            aria-pressed={tab === id}
            onClick={() => {
              select(id);
              report("");
              fail("");
            }}
          >
            {label}
          </button>
        ))}
        <Button
          title={tr("Refresh", "刷新")}
          onClick={update}
          disabled={!!busy}
        >
          <RefreshCw size={14} className={busy ? "st-spin" : ""} />
        </Button>
      </div>
      {tab === "library" && (
        <LibraryView
          {...section}
          appearance={props.appearance}
          jump={select}
          issues={issues}
          repaired={(id) => setIssues((x) => x.filter((v) => v.id !== id))}
        />
      )}
      {tab === "projects" && (
        <Projects
          {...section}
          libraryId={props.app.library_id}
          openProject={props.openProject}
        />
      )}
      {tab === "backups" && (
        <Backups {...section} app={props.app}>
          {props.children}
        </Backups>
      )}
      <PreferenceNotice
        busy={
          busy &&
          (busy === "move"
            ? tr("Preparing migration…", "准备迁移…")
            : tr("Working…", "正在处理…"))
        }
        notice={notice}
        error={error}
        dismiss={() => {
          report("");
          fail("");
        }}
      />
    </div>
  );
}

function LibraryActions({ data, run, desktop, busy }: Section & { data: Row }) {
  const [mode, choose] = useState(""),
    [name, edit] = useState("");
  const [host, err] = useLoad(
    () =>
      desktop
        ? api("storage/library", "POST", { op: "list" })
        : Promise.resolve(null),
    [desktop],
  );
  const title = data.name || tr("My Library", "我的馆藏");
  function form(op: string) {
    choose(op);
    edit(
      op === "rename"
        ? title
        : op === "move"
          ? data.name || "Atlas Library"
          : "",
    );
  }
  return (
    <>
      <div className="st-head">
        <button
          className="st-name"
          title={tr("Manage libraries", "管理资料库")}
          onClick={() => choose(mode ? "" : "menu")}
          aria-expanded={!!mode}
        >
          <Library size={19} />
          <strong>{title}</strong>
          <ChevronDown size={15} />
        </button>
        <div className="st-actions">
          <ShowFolder run={run} target="library" />
          {desktop && (
            <Button onClick={() => form("move")}>
              {tr("Move library…", "迁移资料库…")}
            </Button>
          )}
        </div>
      </div>
      <code className="st-path" title={data.root} translate="no">
        {data.root}
      </code>
      <ErrorLine text={err} />
      {mode === "menu" && (
        <div className="st-tools">
          <div className="st-actions">
            <Button onClick={() => form("rename")}>
              {tr("Rename", "重命名")}
            </Button>
            {desktop && (
              <>
                <Button onClick={() => form("create")}>
                  <Plus size={14} />
                  {tr("New library…", "新建资料库…")}
                </Button>
                <Button onClick={() => run("library", { op: "open" })}>
                  {tr("Open existing…", "打开已有资料库…")}
                </Button>
                {host && !host.standard && (
                  <Button onClick={() => run("library", { op: "default" })}>
                    {tr("Open default", "打开默认资料库")}
                  </Button>
                )}
              </>
            )}
          </div>
          {!!host?.recent?.length && (
            <>
              <small>{tr("Recent libraries", "最近使用")}</small>
              {host.recent.map((r: Row) => (
                <button
                  key={r.key}
                  className="st-recent"
                  title={r.path}
                  onClick={() => run("library", { op: "recent", key: r.key })}
                >
                  <History size={14} />
                  <span>{r.path}</span>
                  <ArrowRight size={14} />
                </button>
              ))}
            </>
          )}
        </div>
      )}
      {mode && mode !== "menu" && (
        <form
          className="st-tools"
          onSubmit={(e) => {
            e.preventDefault();
            void run(
              mode === "rename" ? "rename" : "library",
              mode === "rename" ? { library_name: name } : { op: mode, name },
              () => choose(""),
            );
          }}
        >
          <label>
            {mode === "rename"
              ? tr("Library display name", "资料库显示名称")
              : mode === "move"
                ? tr("Destination folder name", "目标文件夹名称")
                : tr("New library folder name", "新资料库文件夹名称")}
            <input
              autoFocus
              value={name}
              required
              maxLength={160}
              onKeyDown={(e) => {
                if (e.key === "Escape") choose("");
              }}
              onChange={(e) => edit(e.target.value)}
            />
          </label>
          {mode !== "rename" && (
            <small>
              {mode === "move"
                ? tr(
                    "Select a parent folder. Atlas verifies the copy before switching and keeps the original. External projects stay in place.",
                    "选择上级文件夹。核验副本后自动切换，保留原资料库。外部项目留在原位。",
                  )
                : tr(
                    "Atlas will create a separate library in the folder you choose.",
                    "在所选位置创建独立资料库。",
                  )}
            </small>
          )}
          <div className="st-actions">
            <Button onClick={() => choose("")}>{tr("Cancel", "取消")}</Button>
            <Button type="submit" primary disabled={!!busy || !name.trim()}>
              {mode === "rename"
                ? tr("Save", "保存")
                : tr("Choose location…", "选择位置…")}
            </Button>
          </div>
        </form>
      )}
    </>
  );
}

function LibraryView(
  props: Section & {
    appearance: () => void;
    jump: (tab: string) => void;
    issues: Row[];
    repaired: (id: string) => void;
  },
) {
  const { stamp, run, busy, desktop } = props;
  const [data, err] = useStoragePage("storage", props.plan, stamp);
  const [more, showMore] = useState(false);
  const [expanded, expand] = useState<Record<string, boolean>>({}),
    [confirm, ask] = useState("");
  const [cache] = useLoad(
    () => (expanded.cache ? api("storage/cache") : Promise.resolve(null)),
    [expanded.cache, stamp],
  );
  if (!data)
    return err ? (
      <ErrorLine text={err} />
    ) : (
      <p>{tr("Measuring library…", "正在统计资料库…")}</p>
    );
  const s = data.sizes;
  const count = (...keys: string[]) =>
    keys.reduce((a, k) => a + (s[k] || 0), 0);
  const groups: [string, string, any, number, string][] = [
    [
      "originals",
      tr("Papers & originals", "文献与原件"),
      BookOpen,
      count("originals"),
      "#5287ba",
    ],
    [
      "notes",
      tr("Notes & Explore", "笔记与探索"),
      NotebookPen,
      count("notes"),
      "#b79257",
    ],
    [
      "projects",
      tr("Library projects & builds", "库内项目与编译文件"),
      Boxes,
      count("projects"),
      "#8185c4",
    ],
    [
      "artwork",
      tr("Themes & appearance", "主题与外观"),
      Palette,
      count("artwork"),
      "#c07891",
    ],
    [
      "history",
      tr("AI chats & history", "AI 对话与历史"),
      MessageSquare,
      count("history"),
      "#439388",
    ],
    [
      "cli",
      tr("AI runtime data", "AI 运行数据"),
      Sparkles,
      count("cli", "cli_wal"),
      "var(--green)",
    ],
    [
      "database",
      tr("Database & indexes", "数据库与索引"),
      Database,
      count("database"),
      "#8293a1",
    ],
    [
      "settings",
      tr("Preferences & configuration", "偏好设置与配置"),
      Settings2,
      count("settings"),
      "#b4866e",
    ],
    [
      "cache",
      tr("Cache & temporary files", "缓存与临时文件"),
      Brush,
      count("cache"),
      "#a2ab7a",
    ],
    [
      "backups",
      tr("In-library backups", "库内备份"),
      Archive,
      count("backups"),
      "#8e77a4",
    ],
    [
      "runtime",
      tr("Other library files", "其他库内文件"),
      HardDrive,
      count("runtime", "other"),
      "#999998",
    ],
  ];
  const extra = new Set(["database", "settings", "backups", "runtime"]);
  const check = (
    <Button disabled={!!busy} onClick={() => run("maintain", { op: "check" })}>
      <ShieldCheck size={14} />
      {tr("Check database & originals", "核验数据库与原件")}
    </Button>
  );
  const exp = (kind: string, label: string, id?: string) => (
    <Button disabled={!!busy} onClick={() => run("export", { kind, id })}>
      <Download size={14} />
      {label}
    </Button>
  );
  const imp = (kind: string, label: string) =>
    desktop && (
      <Button disabled={!!busy} onClick={() => run("import", { kind })}>
        {label}
      </Button>
    );
  const toggle = (k: string, label: string) => (
    <Toggle
      text={label}
      disabled={!!busy}
      active={props.plan.edits[k] ?? data.plan[k]}
      change={(next) => run("plan", { [k]: next })}
    />
  );
  function body(key: string) {
    switch (key) {
      case "originals":
        return (
          <>
            <p>
              {data.links} {tr("attachments", "个附件")} · {data.originals}{" "}
              {tr("unique files", "个独立文件")} ·{" "}
              {tr("Saved by sharing identical files ", "去重节省 ")}
              {size(data.shared)}
            </p>
            <div className="st-actions">
              {check}
              <a className="btn" download href="/api/v1/storage/inventory.csv">
                {tr("Inventory CSV", "原件清单 CSV")}
              </a>
            </div>
            <Originals open={(id) => run("open", { target: "original", id })} />
          </>
        );
      case "notes":
        return (
          <>
            <p>
              {tr(
                "Notes saved inside this library. External notebooks are listed under Projects & folders.",
                "仅含库内笔记。外部笔记请在项目与文件夹中查看。",
              )}
            </p>
            <div className="st-actions">
              <ShowFolder
                run={run}
                target="notes"
                title={tr("Open notes", "打开笔记目录")}
              />
              {exp("notes", tr("Export notes", "导出笔记"))}
            </div>
          </>
        );
      case "projects":
        return (
          <>
            <p>
              {tr(
                "Managed project files and local builds. Linked folders are counted separately.",
                "包括库内项目、共享文件及编译产物。外部目录单独统计。",
              )}
            </p>
            <Button onClick={() => props.jump("projects")}>
              {tr("Manage projects", "管理项目")}
              <ArrowRight size={14} />
            </Button>
          </>
        );
      case "artwork":
        return (
          <>
            <p>
              {tr(
                "Saved theme images travel with the library. Theme definitions are counted in settings.",
                "已保存的主题素材随资料库迁移，主题配置计入偏好设置。",
              )}
            </p>
            {data.themes.map((t: Row) => (
              <div className="st-inline" key={t.id}>
                <span>
                  {t.name}
                  <small>
                    {t.images} {tr("images", "张图片")}
                  </small>
                </span>
                {exp("theme", tr("Export", "导出"), t.id)}
              </div>
            ))}
            <div className="st-actions">
              {imp("theme", tr("Import theme…", "导入主题…"))}
              <Button onClick={props.appearance}>
                {tr("Manage appearance", "管理外观")}
                <ArrowRight size={14} />
              </Button>
            </div>
          </>
        );
      case "history":
        return (
          <>
            <p>
              {data.chats
                .map(
                  (c: Row) =>
                    (moduleNames()[c.workspace] || c.workspace) + " " + c.n,
                )
                .join("  ·  ") || tr("No conversations yet", "暂无对话")}
            </p>
            <div className="st-actions">
              {exp(
                "chats",
                tr("Export chats as Markdown", "导出 Markdown 对话"),
              )}
            </div>
            <small>
              {tr(
                "Text only. Use a full backup for drafts, attachments and conversation state.",
                "仅导出文字。保留草稿、库内附件和会话状态请使用完整备份。",
              )}
            </small>
          </>
        );
      case "cli":
        return (
          <>
            <p>
              {tr("Local sessions ", "本地会话 ")}
              {size(s.cli || 0)} · {tr("Database journals ", "写入日志 ")}
              {size(s.cli_wal || 0)}
            </p>
            <small>
              {tr(
                "Merges idle journals without deleting conversations. Actual savings may be smaller.",
                "只合并闲置日志，跳过活跃会话，保留对话。实际回收量可能小于日志大小。",
              )}
            </small>
            {toggle(
              "compact",
              tr("Merge journals when the CLI exits", "CLI 退出后自动整理"),
            )}
            <Button
              disabled={!!busy || !s.cli_wal}
              onClick={() => run("compact")}
            >
              {tr("Merge idle journals", "整理闲置日志")}
            </Button>
          </>
        );
      case "database":
        return (
          <>
            <p>
              {tr(
                "Library records, full-text indexes, unused pages and database overhead.",
                "包括条目、全文索引、空闲页和数据库开销。",
              )}
            </p>
            <div className="st-actions">
              {check}
              <Button disabled={!!busy} onClick={() => ask("reindex")}>
                {tr("Rebuild search index", "重建全文索引")}
              </Button>
            </div>
            {confirm === "reindex" && (
              <Warning
                text={tr(
                  "Editing will pause while the index is rebuilt. No model calls.",
                  "重建期间会暂时阻塞写入，不调用模型。",
                )}
                confirm={() => {
                  ask("");
                  run("maintain", { op: "reindex" });
                }}
                cancel={() => ask("")}
                action={tr("Rebuild", "重建")}
              />
            )}
          </>
        );
      case "settings":
        return (
          <>
            <p>
              {tr(
                "Transfer language, theme mode, PDF paper, icon size and task preferences. Connection credentials and file permissions stay private.",
                "可迁移语言、主题模式、PDF 纸色、图标大小和任务偏好。连接凭据与文件权限不导出。",
              )}
            </p>
            <div className="st-actions">
              {exp("preferences", tr("Export preferences", "导出偏好设置"))}
              {desktop && (
                <Button onClick={() => ask("prefs")}>
                  {tr("Import preferences…", "导入偏好设置…")}
                </Button>
              )}
            </div>
            {confirm === "prefs" && (
              <Warning
                text={tr(
                  "Replace matching preferences from a JSON file?",
                  "用所选 JSON 文件覆盖对应设置？",
                )}
                action={tr("Choose file…", "选择文件…")}
                cancel={() => ask("")}
                confirm={() => {
                  ask("");
                  run("import", { kind: "preferences" });
                }}
              />
            )}
          </>
        );
      case "cache":
        return (
          <>
            <p>
              {tr(
                "Rebuildable search and model caches ",
                "可清理的检索与模型缓存 ",
              )}
              {cache ? size(cache.bytes) : "…"}
            </p>
            {toggle(
              "clean",
              tr(
                "Remove cache files older than 30 days when idle",
                "空闲时清理超过 30 天的缓存",
              ),
            )}
            {confirm === "clear" ? (
              <Warning
                text={tr(
                  "Future searches may need to fetch data again.",
                  "后续检索可能需要重新获取数据。",
                )}
                action={tr("Clear", "清理")}
                cancel={() => ask("")}
                confirm={() => {
                  ask("");
                  run("maintain", { op: "clear" });
                }}
              />
            ) : (
              <Button
                disabled={!!busy || !cache?.bytes}
                onClick={() => ask("clear")}
              >
                {tr("Clear cache", "清理缓存")}
              </Button>
            )}
          </>
        );
      case "backups":
        return (
          <Button onClick={() => props.jump("backups")}>
            {tr("Manage backups", "管理备份")}
            <ArrowRight size={14} />
          </Button>
        );
      default:
        return (
          <small>
            {tr(
              "Local service state, task records and helper files. Managed by Atlas.",
              "本地服务状态、任务记录与辅助文件，由 Atlas 管理。",
            )}
          </small>
        );
    }
  }
  function renderGroups(details: boolean) {
    return groups
      .filter(
        ([key, , , n]) =>
          extra.has(key) === details && (n || key !== "runtime"),
      )
      .map(([key, label, Icon, n, color]) => (
        <div className="st-group" key={key}>
          <button
            className="st-row"
            onClick={() => {
              ask("");
              expand((open) => ({ ...open, [key]: !open[key] }));
            }}
            aria-expanded={!!expanded[key]}
          >
            <Icon color={color} size={16} />
            <span>{label}</span>
            <small>
              {data.combined && ["history", "artwork", "settings"].includes(key)
                ? "—"
                : size(n)}
            </small>
            <ChevronRight size={14} />
          </button>
          {!!expanded[key] && <div className="st-body">{body(key)}</div>}
        </div>
      ));
  }
  return (
    <>
      <LibraryActions {...props} data={data} />
      <ErrorLine text={err} />
      <div className="st-total">
        <strong>{size(data.total)}</strong>
        <small>
          {data.works} {tr("papers", "篇文献")} · {data.originals}{" "}
          {tr("originals", "份原件")} · {data.themes.length}{" "}
          {tr("theme sets", "套主题")}
        </small>
      </div>
      <div className="st-meter" aria-hidden="true">
        {groups
          .filter((g) => g[3])
          .map(([id, label, , n, color]) => (
            <span
              key={id}
              title={label + " · " + size(n)}
              style={{ flex: n, background: color }}
            />
          ))}
      </div>
      <small>
        {tr(
          "Excludes external folders and remote servers.",
          "不含外部项目文件夹与远程服务器。",
        )}
        {data.combined &&
          tr(
            " Embedded content is included in database size.",
            " 内嵌内容已计入数据库。",
          )}
      </small>
      {props.issues.map((i: Row) => (
        <div key={i.id} className="st-inline">
          <span>
            {i.title}
            <small>{i.filename}</small>
          </span>
          {desktop && (
            <Button
              disabled={!!busy}
              onClick={() =>
                run("replace-original", { id: i.id }, () =>
                  props.repaired(i.id),
                )
              }
            >
              {tr("Locate original…", "重新定位原件…")}
            </Button>
          )}
        </div>
      ))}
      <div className="st-groups">
        {renderGroups(false)}
        <button
          className="st-row"
          onClick={() => {
            showMore(!more);
            ask("");
          }}
          aria-expanded={more}
        >
          <MoreHorizontal size={16} />
          <span>
            {more
              ? tr("Hide details", "收起明细")
              : tr(
                  "Database, settings & other files",
                  "数据库、配置及其他文件",
                )}
          </span>
          <small>
            {!more &&
              size(
                groups
                  .filter(([k]) => extra.has(k))
                  .reduce((a, g) => a + g[3], 0),
              )}
          </small>
          <ChevronRight size={14} />
        </button>
        {more && renderGroups(true)}
      </div>
    </>
  );
}

function Projects({
  stamp,
  run,
  busy,
  openProject,
  plan,
  libraryId,
}: Section & Pick<Props, "openProject"> & { libraryId: string }) {
  const [data, err] = useStoragePage("storage/projects", plan, stamp);
  const [filter, choose] = useState(""),
    [q, search] = useState("");
  const [expanded, more] = useState<Record<string, boolean>>({}),
    [warning, ask] = useState(""),
    [stats, measure] = useState<Row>();
  const [add, adding] = useState(false);
  const groupKey = "atlas-storage-groups:" + libraryId;
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() =>
    stored(groupKey, {}),
  );
  const [filteredFolds, setFilteredFolds] = useState<Record<string, boolean>>(
    {},
  );
  const groupId = React.useId();
  useEffect(() => measure(undefined), [stamp]);
  const names = moduleNames();
  const items: Row[] = data?.items || [];
  const modules = [
    ["research", "project", FlaskConical],
    ["writing", "manuscript", PenLine],
    ["learning", "course", NotebookPen],
  ] as const;
  const matches = items.filter(
    (i) =>
      (!filter || i.module === filter) &&
      (i.title + " " + i.path)
        .toLocaleLowerCase()
        .includes(q.trim().toLocaleLowerCase()),
  );
  const detached = matches.filter((r) => r.detached);
  const groups = modules
    .map(([id, kind, Icon]) => ({
      id,
      Icon,
      rows: matches.filter((r) => r.kind === kind && !r.detached),
    }))
    .filter((group) => group.rows.length);
  // Filtering reveals hits without changing the user's normal layout.
  const filtering = !!(filter || q.trim());
  const folds = filtering ? filteredFolds : collapsed;
  const canCollapse = groups.some(({ id }) => !folds[id]);
  function fold(ids: string[], next: boolean) {
    const updated = { ...folds };
    for (const id of ids) updated[id] = next;
    if (filtering) setFilteredFolds(updated);
    else {
      setCollapsed(updated);
      remember(groupKey, updated);
    }
    if (next) {
      const closed = groups
        .filter((group) => ids.includes(group.id))
        .flatMap((group) => group.rows.map((r) => r.id));
      more((prev) => {
        const result = { ...prev };
        for (const id of closed) delete result[id];
        return result;
      });
      if (closed.includes(warning)) ask("");
    }
  }
  function toggleFolder(id: string, value = !expanded[id]) {
    more((prev) => ({ ...prev, [id]: value }));
    ask("");
  }
  function resetFilter() {
    setFilteredFolds({});
    more({});
    ask("");
  }
  const action = (r: Row, op: string) =>
    run("project", { id: r.id, op }, () => {
      toggleFolder(r.id, false);
    });
  return (
    <>
      <div className="st-filter">
        <input
          type="search"
          aria-label={tr("Search projects", "搜索项目")}
          placeholder={tr("Project name or path", "项目名称或路径")}
          value={q}
          onChange={(e) => {
            resetFilter();
            search(e.target.value);
          }}
        />
        <select
          aria-label={tr("Module", "模块")}
          value={filter}
          onChange={(e) => {
            resetFilter();
            choose(e.target.value);
          }}
        >
          <option value="">{tr("All modules", "全部模块")}</option>
          {modules.map(([id]) => (
            <option key={id} value={id}>
              {names[id]}
            </option>
          ))}
        </select>
        <Button disabled={!!busy} onClick={() => adding(!add)}>
          <Plus size={14} />
          {tr("Open folder…", "打开文件夹…")}
        </Button>
      </div>
      {add && (
        <div className="st-tools">
          <small>
            {tr(
              "Choose the module for this folder.",
              "选择打开此文件夹的模块。",
            )}
          </small>
          <div className="st-actions">
            {modules.map(([id, kind, Icon]) => (
              <Button
                key={id}
                disabled={!!busy}
                onClick={() =>
                  run("add-folder", { kind }, (r) => {
                    adding(false);
                    openProject(r);
                  })
                }
              >
                <Icon size={14} />
                {names[id]}
              </Button>
            ))}
          </div>
        </div>
      )}
      <p>
        {tr(
          "Only projects opened in this library appear here. Unlinking keeps your files on disk.",
          "只列出当前资料库中打开过的项目。解除关联会保留磁盘文件。",
        )}
      </p>
      <ErrorLine text={err} />
      {!filter && !q && (
        <button
          type="button"
          className="st-recent"
          onClick={() => openProject({ kind: "library" })}
        >
          <Library size={16} />
          <span>{tr("Open literature library", "打开文献管理")}</span>
          <ArrowRight size={14} />
        </button>
      )}
      <div className="st-inline st-measure">
        <small>
          {stats
            ? tr("External folders, counted once ", "外部文件夹去重后 ") +
              size(stats.external) +
              (stats.errors.length ? tr(" · Partial", " · 统计不完整") : "")
            : tr(
                "Folder sizes are calculated on demand.",
                "需要时再统计项目大小。",
              )}
        </small>
        <div className="st-actions">
          {groups.length > 1 && (
            <Button
              className="st-fold-all"
              title={
                canCollapse
                  ? tr("Collapse all", "全部折叠")
                  : tr("Expand all", "全部展开")
              }
              onClick={() =>
                fold(
                  groups.map((g) => g.id),
                  canCollapse,
                )
              }
            >
              {canCollapse ? (
                <ChevronsDownUp size={15} />
              ) : (
                <ChevronsUpDown size={15} />
              )}
            </Button>
          )}
          <Button
            disabled={!!busy || !items.length}
            onClick={() => run("measure", {}, measure)}
          >
            {busy === "measure"
              ? tr("Measuring…", "统计中…")
              : tr("Calculate sizes", "统计大小")}
          </Button>
        </div>
      </div>
      {groups.map(({ id, Icon, rows }) => {
        const open = !folds[id];
        const target = groupId + id;
        return (
          <section key={id} className="st-projects">
            <h2>
              <button
                type="button"
                className="st-project-group"
                aria-expanded={open}
                aria-controls={target}
                onClick={() => fold([id], open)}
              >
                <ChevronRight size={14} aria-hidden="true" />
                <Icon size={15} aria-hidden="true" />
                <span>{names[id]}</span>
                <small>{rows.length}</small>
              </button>
            </h2>
            <div id={target} hidden={!open}>
              {open &&
                rows.map((r) => (
                  <div className="st-project" key={r.id}>
                    <div className="st-inline">
                      <button
                        type="button"
                        className="st-link"
                        title={r.path}
                        onClick={() =>
                          r.online ? openProject(r) : toggleFolder(r.id, true)
                        }
                      >
                        <strong>{r.title}</strong>
                        <small translate="no" dir="rtl">
                          <bdi>{r.path}</bdi>
                        </small>
                      </button>
                      <div className="st-label">
                        {stats?.sizes[r.id] != null && (
                          <small>{size(stats.sizes[r.id])}</small>
                        )}
                        <small className={!r.online ? "archive-warning" : ""}>
                          {!r.online
                            ? tr("Offline", "离线")
                            : r.external
                              ? tr("External", "外部")
                              : tr("In library", "库内")}
                        </small>
                      </div>
                      <button
                        type="button"
                        className="btn"
                        title={tr("Folder actions", "文件夹操作")}
                        aria-expanded={!!expanded[r.id]}
                        onClick={() => toggleFolder(r.id)}
                      >
                        <MoreHorizontal size={16} />
                      </button>
                    </div>
                    {expanded[r.id] && (
                      <div className="st-tools">
                        <code translate="no">{r.path}</code>
                        <div className="st-actions">
                          {r.online && (
                            <>
                              <Button
                                disabled={!!busy}
                                onClick={() => action(r, "show")}
                              >
                                <FolderOpen size={14} />
                                {tr("Show in Finder", "在 Finder 中显示")}
                              </Button>
                              <Button
                                disabled={!!busy}
                                onClick={() => action(r, "export")}
                              >
                                <Download size={14} />
                                {tr("Export files…", "导出文件…")}
                              </Button>
                            </>
                          )}
                          {r.external && (
                            <>
                              <Button
                                disabled={!!busy}
                                onClick={() => action(r, "locate")}
                              >
                                {tr("Locate folder…", "重新定位…")}
                              </Button>
                              <Button
                                disabled={!!busy}
                                onClick={() => ask(r.id)}
                              >
                                <Link2Off size={14} />
                                {tr("Unlink", "解除关联")}
                              </Button>
                            </>
                          )}
                        </div>
                        {warning === r.id ? (
                          <Warning
                            text={tr(
                              "Remove this link from Atlas? Reopen the same folder to recover the project. No files will be deleted.",
                              "从 Atlas 中解除关联？重新打开同一文件夹即可找回项目。不会删除文件。",
                            )}
                            confirm={() => action(r, "detach")}
                            cancel={() => ask("")}
                            action={tr("Unlink", "解除关联")}
                          />
                        ) : (
                          r.online && (
                            <small>
                              {tr(
                                "File exports omit hidden items, symbolic links, node_modules and Python bytecode caches.",
                                "文件导出跳过隐藏项、符号链接、node_modules 与 Python 字节码缓存。",
                              )}
                            </small>
                          )
                        )}
                      </div>
                    )}
                  </div>
                ))}
            </div>
          </section>
        );
      })}
      {data && !groups.length && (
        <p>{tr("No linked projects found.", "没有匹配的关联项目。")}</p>
      )}
      {!!detached.length && (
        <details
          key={q + filter}
          className="preference-details"
          open={filtering}
        >
          <summary>
            {tr("Unlinked", "已解除关联")} · {detached.length}
          </summary>
          {detached.map((r) => (
            <div key={r.id} className="st-unlinked">
              <div className="st-inline">
                <span>
                  {r.title}
                  <small>
                    {names[r.module]} · {r.path}
                  </small>
                </span>
                <Button disabled={!!busy} onClick={() => action(r, "locate")}>
                  {tr("Reconnect…", "重新关联…")}
                </Button>
                <button
                  type="button"
                  className="btn st-forget"
                  disabled={!!busy}
                  aria-label={
                    tr("Delete record", "删除记录") +
                    " · " +
                    names[r.module] +
                    " · " +
                    r.title
                  }
                  title={tr("Delete record", "删除记录")}
                  aria-expanded={warning === r.id}
                  onClick={() => ask(warning === r.id ? "" : r.id)}
                >
                  <Trash2 size={15} />
                </button>
              </div>
              {warning === r.id && (
                <Warning
                  text={tr(
                    "Delete this record? Your files will stay on disk. Opening this folder again will create a new project.",
                    "删除这条记录？本地文件会保留，再次打开此文件夹时会创建新项目。",
                  )}
                  action={tr("Delete record", "删除记录")}
                  cancel={() => ask("")}
                  confirm={() => action(r, "forget")}
                />
              )}
            </div>
          ))}
        </details>
      )}
    </>
  );
}

function Backups({
  stamp,
  run,
  busy,
  desktop,
  app,
  children,
  plan: settings,
}: Section & Pick<Props, "app" | "children">) {
  const [poll, tick] = useState(0);
  const [data, err] = useStoragePage("storage/backups", settings, stamp, poll);
  const [mode, choose] = useState("metadata"),
    [pid, select] = useState("");
  const [assets, setAssets] = useState(true),
    [privateNotes, include] = useState(false);
  const [more, expand] = useState(false);
  const [projects, projectError] = useLoad(
    () => (mode === "project" ? api("projects") : Promise.resolve([])),
    [mode, stamp],
    [],
  );
  useEffect(() => {
    if (!data?.busy) return;
    const timer = setTimeout(() => tick((n) => n + 1), 3000);
    return () => clearTimeout(timer);
  }, [poll, data?.busy]);
  if (!data)
    return err ? (
      <ErrorLine text={err} />
    ) : (
      <p>{tr("Reading backup history…", "正在读取备份…")}</p>
    );
  const p = { ...data.plan, ...settings.edits };
  const last = data.items.find((i: Row) => i.mode === "full" && !i.missing);
  const disabled = !!busy || data.busy;
  const kinds: Row = {
    full: tr("Full backup", "完整备份"),
    metadata: tr("Bibliography", "书目元数据"),
    project: tr("Project package", "便携课题包"),
    damaged: tr("Unreadable archive", "无法读取的归档"),
  };
  const plan = (body: Row) => run("plan", body);
  return (
    <>
      <ErrorLine text={err} />
      <div className="st-head">
        <div className="st-last">
          <small>
            {tr("Last complete library backup", "上次完整资料库备份")}
          </small>
          <strong>
            {last
              ? date(last.created)
              : tr("No complete backup found", "未找到完整备份")}
          </strong>
          {last && data.originals > 0 && (
            <small
              className={last.covered < data.originals ? "archive-warning" : ""}
            >
              {tr("Current originals in backup ", "已覆盖当前原件 ")}
              {last.covered} / {data.originals}
              {last.covered < data.originals &&
                tr(" · Back up new files", " · 建议重新备份")}
            </small>
          )}
          {last && (
            <small>
              {last.verified
                ? tr("Verified ", "已核验 ") + date(last.verified)
                : tr(
                    "Verify this archive before relying on it.",
                    "建议核验该备份。",
                  )}
            </small>
          )}
        </div>
        <div className="st-actions">
          {desktop && (
            <Button
              disabled={disabled}
              title={tr(
                "Restore to a separate new library",
                "恢复到独立的新资料库",
              )}
              onClick={() => run("library", { op: "restore" })}
            >
              <History size={15} />
              {tr("Restore…", "恢复…")}
            </Button>
          )}
          <Button
            primary
            disabled={disabled || data.offline}
            onClick={() => run("backup", { op: "now" })}
          >
            <Archive size={15} />
            {data.busy || busy === "now"
              ? tr("Backing up…", "备份中…")
              : tr("Back up now", "立即备份")}
          </Button>
        </div>
      </div>
      {data.offline ? (
        <p className="archive-warning">
          {tr(
            "Backup folder offline. Reconnect it or select a different location.",
            "备份位置离线，请重新连接磁盘或选择其他位置。",
          )}
        </p>
      ) : (
        p.error && (
          <p className="archive-warning">
            {p.error === "incomplete"
              ? tr(
                  "Some files were missing from the last backup.",
                  "上次备份有文件缺失。",
                )
              : tr(
                  "Automatic backup failed. Check the destination and available space.",
                  "自动备份未成功，请检查备份位置和可用空间。",
                )}
          </p>
        )
      )}
      <p>
        {tr(
          "Includes originals, notes, manuscripts, themes, chats and library settings. Restore creates a separate library.",
          "包含原件、笔记、稿件、主题、对话和资料库设置。恢复时会新建资料库。",
        )}
      </p>
      <div className="preference-row">
        <div>
          {tr("Backup location", "备份位置")}
          <small
            className="st-folder-path"
            title={data.location}
            dir="rtl"
            translate="no"
          >
            <bdi>{data.location}</bdi>
          </small>
          {!p.destination && (
            <small>
              {tr(
                "On the same disk. Choose another disk for added protection.",
                "当前与资料库同盘，建议另选一块磁盘。",
              )}
            </small>
          )}
        </div>
        <div className="st-actions">
          <Button
            title={tr("Open folder", "打开文件夹")}
            disabled={disabled || data.offline}
            onClick={() => run("backup", { op: "show" })}
          >
            <FolderOpen size={14} />
          </Button>
          <Button
            disabled={disabled}
            onClick={() => plan({ folder: "choose" })}
          >
            {tr("Choose…", "选择…")}
          </Button>
          {p.destination && (
            <Button
              disabled={disabled}
              onClick={() => plan({ folder: "reset" })}
            >
              {tr("Use library", "改用库内位置")}
            </Button>
          )}
        </div>
      </div>
      <div className="preference-row">
        <div>
          {tr("Automatic backup", "自动备份")}
          <small>
            {tr(
              "Runs when Atlas is open and idle. Missed backups catch up on next launch.",
              "Atlas 运行且空闲时执行，错过的备份下次打开时补做。",
            )}
          </small>
        </div>
        <select
          aria-label={tr("Automatic backup", "自动备份")}
          value={p.frequency}
          disabled={disabled}
          onChange={(e) => plan({ frequency: e.target.value })}
        >
          <option value="off">{tr("Off", "关闭")}</option>
          <option value="daily">{tr("Daily", "每天")}</option>
          <option value="weekly">{tr("Weekly", "每周")}</option>
        </select>
      </div>
      {p.frequency !== "off" && (
        <div className="preference-row">
          <div>
            {tr("Keep automatic backups", "保留自动备份")}
            <small>
              {tr(
                "Only older verified automatic backups are rotated. Manual copies are kept.",
                "只轮换已核验的自动备份。手动备份始终保留。",
              )}
            </small>
          </div>
          <select
            aria-label={tr("Retention", "保留份数")}
            disabled={disabled}
            value={p.keep}
            onChange={(e) => plan({ keep: Number(e.target.value) })}
          >
            {[3, 5, 10, 20, 0].map((n) => (
              <option key={n} value={n}>
                {n || tr("Keep all", "全部保留")}
              </option>
            ))}
          </select>
        </div>
      )}
      <Toggle
        text={tr(
          "Include linked project folders",
          "同时备份关联的外部项目文件夹",
        )}
        active={p.external}
        change={(external) => plan({ external })}
        disabled={disabled}
      />
      <p className="preference-messages">
        <span aria-hidden={!p.external}>
          {tr(
            "Includes regular project files. Excludes hidden items, links, node_modules, Python caches and SSH files.",
            "包含项目中的普通文件，跳过隐藏项、符号链接、node_modules、Python 缓存和 SSH 远程文件。",
          )}
        </span>
        <span aria-hidden={!!p.external}>
          {tr(
            "Only registered manuscripts and notes from external folders are included. Research folders and remote files stay at their source.",
            "外部文件夹只包含已登记的稿件与笔记，不打包外部研究目录和远程文件。",
          )}
        </span>
      </p>
      <div className="st-head">
        <h2>{tr("Backup history", "备份记录")}</h2>
        <small>
          {data.items.length} {tr("archives", "份归档")}
        </small>
      </div>
      {data.items.slice(0, more ? undefined : 5).map((r: Row) => (
        <div key={r.source + r.id} className="st-inline st-backup">
          <FileArchive size={16} />
          <span title={r.id + ".zip"}>
            {kinds[r.mode]} · {date(r.created)}
            <small>
              {[
                size(r.size),
                r.source === "local"
                  ? tr("In library", "库内")
                  : tr("External", "外部"),
                r.scheduled && tr("Automatic", "自动"),
                r.external && tr("Projects included", "含项目文件"),
                r.verified
                  ? tr("Verified", "已核验")
                  : r.mode !== "damaged" && tr("Not verified", "待核验"),
              ]
                .filter(Boolean)
                .join(" · ")}
            </small>
            {!!r.missing && (
              <small className="archive-warning">
                {r.missing} {tr("missing files", "项缺失")}
              </small>
            )}
          </span>
          <div className="st-actions">
            <Button
              disabled={disabled}
              title={tr("Check every file", "逐个校验文件")}
              onClick={() =>
                run("backup", { op: "verify", id: r.id, source: r.source })
              }
            >
              <ShieldCheck size={14} />
              {tr("Verify", "核验")}
            </Button>
            <Button
              title={tr("Reveal backup", "显示备份文件")}
              onClick={() =>
                run("backup", { op: "reveal", id: r.id, source: r.source })
              }
            >
              <FolderOpen size={14} />
            </Button>
            <a
              className="btn"
              title={tr("Download", "下载")}
              href={"/api/v1/storage/backups/" + r.source + "/" + r.id}
              download
            >
              <Download size={14} />
            </a>
          </div>
        </div>
      ))}
      {data.items.length > 5 && (
        <Button onClick={() => expand(!more)}>
          {more ? tr("Show fewer", "收起") : tr("Show all", "显示全部")}
        </Button>
      )}
      <details className="preference-details">
        <summary>{tr("Incremental originals backup", "原件增量备份")}</summary>
        <p>
          {tr(
            "Copies only new originals after verifying previous copies. Each run includes a fresh CSV inventory. Select the same parent folder next time.",
            "每次核验已有原件，只复制新增文件并生成 CSV 清单。再次备份请选择相同的上级文件夹。",
          )}
        </p>
        <div className="st-actions">
          <a className="btn" download href="/api/v1/storage/inventory.csv">
            {tr("Inventory CSV", "原件清单 CSV")}
          </a>
          <Button disabled={disabled} onClick={() => run("originals")}>
            <Files size={15} />
            {tr("Choose destination…", "选择备份位置…")}
          </Button>
        </div>
      </details>
      <details className="preference-details">
        <summary>
          {tr(
            "Export bibliographies & project packages",
            "导出书目与便携课题包",
          )}
        </summary>
        <div className="st-actions">
          <select
            aria-label={tr("Export type", "导出范围")}
            value={mode}
            onChange={(e) => choose(e.target.value)}
          >
            <option value="metadata">{kinds.metadata}</option>
            <option value="project">{kinds.project}</option>
          </select>
          {mode === "project" && (
            <select
              aria-label={tr("Research project", "选择课题")}
              value={pid}
              onChange={(e) => select(e.target.value)}
            >
              <option value="">{tr("Choose a project", "选择课题")}</option>
              {projects.map((r: Row) => (
                <option key={r.id} value={r.id}>
                  {r.title}
                </option>
              ))}
            </select>
          )}
        </div>
        <ErrorLine text={projectError} />
        <div className="archive-options">
          <label>
            <input
              type="checkbox"
              checked={privateNotes}
              onChange={(e) => include(e.target.checked)}
            />
            {tr("Include private notes & scores", "包含私有笔记与评分")}
          </label>
          {mode === "project" && (
            <label>
              <input
                type="checkbox"
                checked={assets}
                onChange={(e) => setAssets(e.target.checked)}
              />
              {tr("Include attachments", "包含附件")}
            </label>
          )}
        </div>
        <Button
          disabled={disabled || (mode === "project" && !pid)}
          onClick={() =>
            run("exports", {
              mode,
              scope: mode === "project" ? pid : "",
              private: privateNotes,
              attachments: mode === "project" && assets,
            })
          }
        >
          {tr("Export & verify", "生成并核验")}
        </Button>
      </details>
      {!desktop && (
        <details className="preference-details">
          <summary>{tr("Restore to a new folder", "恢复到新目录")}</summary>
          <p>
            {tr(
              "Run from the installation folder with a full backup ZIP. Use a new or empty destination.",
              "在安装目录执行，提供完整备份 ZIP 与新目录或空目录。",
            )}
          </p>
          <pre>
            ./atlasctl restore '
            {(app.data + "/backups/").replaceAll("'", "'\\''")}archive.zip'
            restored{"\n"}./atlasctl start --data restored
          </pre>
        </details>
      )}
      {children}
    </>
  );
}
