import { WorkTitle } from "./ChatText";
import { ConfirmAction, InlineName } from "./WritingActions";
import React, { useState, useEffect } from "react";
import {
  tr,
  base,
  outputPdfName,
  toPoint,
  toUnit,
  outline,
  time,
  pathFor,
  tableTeX,
  figureTeX,
} from "./writingUtils";
import { figureTypes, isFigure } from "./writingFigures";
import { Formula } from "./WritingEditor";
import { Connections, Sharing } from "./WritingConnections";
import {
  Check,
  ChevronRight,
  Download,
  Plus,
  RefreshCw,
  Search,
  X,
} from "lucide-react";

export const panelTitles = () => ({
  tree: tr("Files", "文件"),
  commands: tr("Commands", "命令"),
  search: tr("Search project", "搜索项目"),
  build: tr("Build settings", "编译设置"),
  log: tr("Build log", "编译日志"),
  formula: tr("Equation", "公式"),
  figures: tr("Figures & tables", "图片与表格"),
  cite: tr("Cite a paper", "引用文献"),
  refs: tr("Cross-references", "交叉引用"),
  prefs: tr("Editor preferences", "编辑偏好"),
  annotate: tr("Add comment or suggest edit", "批注或提出修改意见"),
  review: tr("Comments & changes", "评论与修订"),
  history: tr("Version history", "版本历史"),
  team: tr("Team chat", "协作者聊天"),
  share: tr("Share manuscript", "共享稿件"),
  export: tr("Export & submit", "导出与投稿"),
  connect: tr("Connections", "连接"),
  help: tr("Writing guide", "写作指南"),
});
function field(label, value, change, opts?) {
  return (
    <label>
      {label}
      {opts ? (
        <select value={value} onChange={(e) => change(e.target.value)}>
          {opts.map((o) => (
            <option key={o[0]} value={o[0]}>
              {o[1]}
            </option>
          ))}
        </select>
      ) : (
        <input value={value} onChange={(e) => change(e.target.value)} />
      )}
    </label>
  );
}
function Mark({ children, checked, onChange }) {
  return (
    <label className="wa-check">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      {children}
    </label>
  );
}

function Build({
  closePanel,
  s,
  raw,
  run,
  prefs,
  configure,
  build,
  prepareTarget,
  latest,
  errorOut,
}) {
  const active = s.targets.find((t) => t.id === s.active);
  const files = Object.keys(s.files);
  const roots = files.filter((name) => /\.(tex|ltx|latex|rnw|md|markdown)$/i.test(name));
  const scripts = files.filter((name) =>
    /(^|\/)\.?latexmkrc$|\.rnw$/i.test(name),
  );
  const [adding, setAdding] = useState(false);
  const [changes, setChanges] = useState<Record<string, any>>({});
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);
  const [tools, setTools] = useState([]);
  const target = adding ? undefined : active;
  const root = target
    ? pathFor(s, target.resource)
    : roots.find(
        (name) => !s.targets.some((t) => t.resource === s.files[name].id),
      ) || roots[0];
  const initial = {
    root: root || "",
    label: target?.label || "",
    cwd: target?.cwd || "",
    engine: target?.engine || "pdflatex",
    recipe:
      target?.recipe ||
      (/\.rnw$/i.test(changes.root || root) ? "knitr" : "latexmk"),
    bin: target ? s.device.bin || "" : "",
    trust:
      !!target &&
      scripts.length > 0 &&
      scripts.every(
        (name) =>
          s.device.trusted?.[name] &&
          s.device.trusted[name] === s.files[name].sha,
      ),
  };
  const form = { ...initial, ...changes };
  const dirty =
    !target || Object.keys(changes).some((k) => changes[k] !== initial[k]);
  const ready =
    roots.includes(form.root) && (!form.cwd || s.folders.includes(form.cwd));
  const otherNames = new Set(
    s.targets.filter((t) => t.id !== target?.id).map((t) => t.label),
  );
  let fallback = form.root;
  for (let i = 2; !target && otherNames.has(fallback); i++)
    fallback = form.root + " (" + i + ")";
  const label = form.label.trim() || fallback;
  const pending = ["running", "queued"].includes(latest?.status);
  const controls = React.useId();
  const targetName = React.useRef<HTMLInputElement>(null);
  React.useLayoutEffect(() => {
    if (adding) targetName.current?.focus();
  }, [adding]);

  function change(key, value) {
    const next: typeof changes = { ...changes, [key]: value };
    if (key === "root" && form.label === form.root) next.label = value;
    setChanges(next);
    if (key === "bin") setTools([]);
  }
  function reset(create = false) {
    setAdding(create);
    setChanges({});
    setTools([]);
  }
  async function commit(payload) {
    setSaving(true);
    const result = await run({ op: "target", ...payload });
    setSaving(false);
    if (result && !payload.select) {
      reset();
      closePanel?.();
    }
    return result;
  }
  function saveTarget() {
    if (!ready || saving || checking) return;
    return commit({ ...form, id: target?.id, label, bin: form.bin.trim() });
  }
  // The floating settings panel leaves the toolbar and shortcut accessible.
  // A manual compile must use the visible draft, never an older engine.
  React.useLayoutEffect(() => {
    prepareTarget.current = dirty ? saveTarget : null;
    return () => { prepareTarget.current = null; };
  });
  async function detect() {
    setChecking(true);
    try {
      setTools(await raw({ op: "tools", bin: form.bin.trim() }));
    } catch (error) {
      errorOut(error);
    } finally {
      setChecking(false);
    }
  }
  function choice(key, title, values, hint) {
    return (
      <label className="wa-compile-line" title={hint}>
        <span>{title}</span>
        <select
          aria-label={title}
          value={form[key]}
          onChange={(e) => change(key, e.target.value)}
          title={form[key] ? form[key] + " · " + hint : hint}
        >
          {!values.some(([value]) => value === form[key]) && (
            <option value={form[key]} disabled>
              {tr("Choose…", "请选择…")}
            </option>
          )}
          {values.map(([value, text]) => (
            <option key={value} value={value}>
              {text}
            </option>
          ))}
        </select>
      </label>
    );
  }
  const nameField = (
    <label
      className="wa-compile-line"
      title={tr(
        "The target name is a label. The main file determines the PDF name.",
        "目标名称用于区分配置，PDF 名称由主文件决定。",
      )}
    >
      <span>{tr("Target name", "目标名称")}</span>
      <input
        ref={targetName}
        value={form.label}
        placeholder={fallback}
        onChange={(e) => change("label", e.target.value)}
      />
    </label>
  );
  const add = tr("Add target", "新建目标");
  const activeTitle = tr("Active target", "当前编译目标");
  const follow = tr("Follow the current TeX file", "跟随当前 TeX 文件");
  return (
    <div className="wa-compile">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (dirty) saveTarget();
        }}
      >
        <fieldset disabled={saving || checking}>
          {target ? (
            <>
              <label className="wa-compile-heading" htmlFor={controls}>
                {activeTitle}
              </label>
              <div className="wa-compile-picker">
                <select
                  id={controls}
                  value={s.pinned_target || ""}
                  disabled={dirty}
                  translate="no"
                  title={
                    dirty
                      ? tr(
                          "Save or cancel edits to switch targets",
                          "请先保存或取消修改，再切换目标",
                        )
                      : s.pinned_target ? target.label : follow
                  }
                  onChange={(e) => commit({
                    select: e.target.value || target.id,
                    follow_editor: !e.target.value,
                  })}
                >
                  <option value="">{follow}</option>
                  {s.targets.map((item, i) => (
                    <option key={item.id} value={item.id}>
                      {tr("Fixed", "固定")} ·{" "}
                      {item.label}
                      {s.targets.some(
                        (t) => t.id !== item.id && t.label === item.label,
                      )
                        ? " · " + item.engine + " #" + (i + 1)
                        : ""}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  aria-label={add}
                  title={add}
                  disabled={dirty}
                  onClick={() => reset(true)}
                >
                  <Plus />
                </button>
              </div>
            </>
          ) : (
            <>
              <h3>{tr("New build target", "新建编译目标")}</h3>
              {nameField}
            </>
          )}
          <div className="wa-compile-main">
            {choice(
              "root",
              tr("Main file", "主文件"),
              roots.map((n) => [n, n]),
              tr(
                "Start compilation from this file",
                "从这个文件开始编译整个文稿",
              ),
            )}
            {choice(
              "engine",
              tr("Engine", "编译器"),
              ["pdflatex", "xelatex", "lualatex", "latex"].map((n) => [n, n]),
              tr(
                "The TeX engine that typesets the document",
                "负责文稿排版的 TeX 程序",
              ),
            )}
            <details className="wa-compile-advanced" key={target?.id || "new"}>
              <summary>
                <ChevronRight />
                {tr("Advanced settings", "高级设置")}
              </summary>
              <div className="wa-compile-fields">
                {target && nameField}
                {choice(
                  "cwd",
                  tr("Working directory", "工作目录"),
                  [
                    ["", tr("Project root (/)", "项目根目录 (/)")],
                    ...s.folders.map((d) => [d, d]),
                  ],
                  tr(
                    "Resolve relative paths and save output here",
                    "相对路径从这里起算，编译结果也保存在这里",
                  ),
                )}
                {choice(
                  "recipe",
                  tr("Build recipe", "编译流程"),
                  [
                    ["latexmk", "latexmk"],
                    ["direct", tr("Direct · multi-pass", "直接调用 · 多遍")],
                    ["knitr", "R · knitr"],
                  ],
                  tr(
                    "How to run the engine and bibliography tools",
                    "控制编译次数和参考文献等工具的调用方式",
                  ),
                )}
                <label
                  className="wa-compile-line"
                  title={tr(
                    "Use system tools or enter an absolute path to the TeX bin folder",
                    "留空使用系统配置，也可填写 TeX 程序所在目录的绝对路径",
                  )}
                >
                  <span>{tr("TeX bin folder", "TeX 程序目录")}</span>
                  <input
                    value={form.bin}
                    placeholder={tr("Automatic", "自动检测")}
                    title={form.bin || undefined}
                    onChange={(e) => change("bin", e.target.value)}
                  />
                </label>
                {scripts.length > 0 && (
                  <Mark
                    checked={form.trust}
                    onChange={(trust) => change("trust", trust)}
                  >
                    {tr(
                      "I reviewed and trust this version of the local latexmk / R scripts",
                      "已检查并信任当前版本的 latexmk 或 R 脚本",
                    )}
                  </Mark>
                )}
                <button
                  type="button"
                  className="wa-compile-action"
                  onClick={detect}
                >
                  <Search />
                  {checking
                    ? tr("Checking…", "检测中…")
                    : tr("Detect local tools", "检测本机工具")}
                </button>
                {tools.length > 0 && (
                  <ul className="wa-compile-tools" aria-live="polite">
                    {tools.map((tool) => (
                      <li key={tool.name} title={tool.path}>
                        <span translate="no">{tool.name}</span>
                        <span title={tool.version}>
                          {tool.available
                            ? tool.version || tr("Detected", "已检测到")
                            : tr("Not detected", "未检测到")}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </details>
          </div>
          {dirty && (
            <small className="wa-compile-hint">
              {tr(
                "Saving or compiling pins this target, even when editing another file.",
                "保存或编译后将固定此目标，切换文件时保持不变。",
              )}
            </small>
          )}
          {dirty && (
            <div className="wa-compile-buttons">
              <button
                type="button"
                onClick={() => (active ? reset() : closePanel?.())}
              >
                {tr("Cancel", "取消")}
              </button>
              <button className="wa-primary" type="submit" disabled={!ready}>
                {target
                  ? tr("Save target settings", "保存目标设置")
                  : tr("Create and select", "创建并选用")}
              </button>
            </div>
          )}
        </fieldset>
      </form>
      <section className="wa-compile-options">
        <h3>{tr("Build options", "编译选项")}</h3>
        <label
          className="wa-check"
          title={tr(
            "Applies to all targets in this project",
            "适用于当前项目的所有编译目标",
          )}
        >
          <input
            type="checkbox"
            checked={prefs.auto}
            onChange={(e) => configure({ auto: e.target.checked })}
          />
          {tr("Compile after saving", "保存后自动编译")}
        </label>
        <button
          type="button"
          className="wa-compile-action"
          disabled={!ready || dirty || saving || pending || checking}
          title={
            dirty
              ? tr("Save the target first", "请先保存目标设置")
              : tr(
                  "Rebuild the active target without previous auxiliary files",
                  "重新编译当前目标，不沿用上一次的辅助文件",
                )
          }
          onClick={() => {
            build(true);
            closePanel?.();
          }}
        >
          <RefreshCw />
          {tr("Clean build", "清理后重新编译")}
        </button>
      </section>
    </div>
  );
}

function Log({ s, latest, inspect, open, askAI, errorOut }) {
  const [info, D] = useState<any>();
  useEffect(() => {
    if (latest) inspect("log", latest.id).then(D).catch(errorOut);
  }, [latest?.id, latest?.status]);
  if (!latest) return <p>{tr("Compile first.", "请先编译。")}</p>;
  return (
    <>
      <h3>
        #{latest.seq} · {latest.entry} · {latest.engine}
      </h3>
      <small>
        {latest.status} {latest.stage}
      </small>
      {latest.error && <p role="alert">{latest.error}</p>}
      <button
        onClick={() =>
          askAI(
            tr(
              "Diagnose the latest build and propose minimal fixes with file and line numbers.",
              "解释最近一次编译的问题，给出文件、行号和最小修改建议。",
            ),
          )
        }
      >
        {tr("Ask AI to diagnose", "让 AI 诊断")}
      </button>
      {info?.diagnostics.map((d, i) => (
        <button
          key={i}
          className={"wa-card " + (d.severity === "error" ? "wa-warn" : "")}
          onClick={() => {
            const n = d.file || latest.entry,
              src = s.texts[n] || "";
            open(
              n,
              src
                .split("\n")
                .slice(0, (d.line || 1) - 1)
                .reduce((a, v) => a + v.length + 1, 0),
            );
          }}
        >
          <small>
            {d.file || latest.entry} {d.line}
          </small>
          {d.message}
        </button>
      ))}
      <details open={!info?.diagnostics.length}>
        <summary>{tr("Full log", "完整日志")}</summary>
        <pre>{info?.log}</pre>
      </details>
    </>
  );
}

function Cite({ inspect, insert, run, s, errorOut }) {
  const [q, Q] = useState(""),
    [items, D] = useState([]),
    [directory, setDirectory] = useState(""),
    [cmd, C] = useState("cite"),
    [bib, B] = useState(
      Object.keys(s.files).find((n) => n.endsWith(".bib")) || "references.bib",
    );
  const folders = s.literature_folders || [];
  const folder = folders.some((r) => r.id === directory) ? directory : "";
  useEffect(() => {
    let live = true;
    const id = setTimeout(
      () =>
        inspect("references", q, folder)
          .then((r) => live && D(r))
          .catch(errorOut),
      160,
    );
    return () => {
      clearTimeout(id);
      live = false;
    };
  }, [q, s.head, folder, s.literature_folders]);
  function cite(item) {
    const put = (k) => insert("\\" + cmd + "{" + k + "}");
    if (item.work)
      run({ op: "bind", work: item.work, filename: bib }, (x) =>
        put(x.result.key),
      );
    else put(item.key);
  }
  return (
    <>
      <input
        type="search"
        autoFocus
        value={q}
        placeholder={tr(
          "Title, author, year, citekey",
          "标题、作者、年份、引用键",
        )}
        onChange={(e) => Q(e.target.value)}
      />
      {folders.length > 0 && (
        <select
          aria-label={tr("Library folders", "文献目录")}
          title={tr("Filter by linked folder", "按关联目录筛选")}
          value={folder}
          onChange={(e) => setDirectory(e.target.value)}
        >
          <option value="">{tr("All references", "全部参考文献")}</option>
          {folders.map((n) => (
            <option key={n.id} value={n.id}>
              {n.scheme} / {n.title}
            </option>
          ))}
        </select>
      )}
      {!!s.unresolved_keys?.length && (
        <small title={s.unresolved_keys.join(", ")}>
          {tr("Unmatched keys", "未匹配的引用键")} ·{" "}
          {s.unresolved_keys.slice(0, 4).join(", ")}
          {s.unresolved_keys.length > 4 ? "…" : ""}
        </small>
      )}
      <div className="wa-row">
        <select
          title={tr("Citation command", "引用命令")}
          value={cmd}
          onChange={(e) => C(e.target.value)}
        >
          {[
            "cite",
            "citep",
            "citet",
            "parencite",
            "textcite",
            "autocite",
            "footcite",
          ].map((k) => (
            <option key={k}>{k}</option>
          ))}
        </select>
        <input
          aria-label={tr("Bibliography file", "参考文献文件")}
          value={bib}
          onChange={(e) => B(e.target.value)}
        />
      </div>
      {Object.values<any>(s.bindings).length > 0 && (
        <details>
          <summary>
            {tr("Refresh linked metadata", "更新已绑定文献的元数据")}
          </summary>
          {Object.values<any>(s.bindings).map((m) => (
            <ConfirmAction
              key={m.work}
              action={() => run({ op: "bib-refresh", work: m.work })}
              question={tr(
                "Refresh literal fields from the library? The citekey is preserved.",
                "使用馆藏元数据更新条目字段？将保留引用键。",
              )}
            >
              <RefreshCw />
              {m.key}
            </ConfirmAction>
          ))}
        </details>
      )}
      {items.map((i, j) => (
        <button key={j} className="wa-card" onClick={() => cite(i)}>
          <strong><WorkTitle text={i.title || i.key} /></strong>
          <small>
            {i.author} {i.year}
          </small>
          <small>
            {i.name ||
              (i.filed
                ? tr("Linked folder", "关联目录")
                : tr("Library", "馆藏"))}{" "}
            · {i.key}
          </small>
        </button>
      ))}
    </>
  );
}

function Review({
  s,
  kind,
  selection,
  name,
  source,
  run,
  open,
  shared,
  closePanel,
}) {
  const quick = kind === "annotate";
  const [text, T] = useState(""),
    [reply, R] = useState(""),
    [proposal, P] = useState(""),
    [mode, M] = useState("comment");
  const team = kind === "team",
    edits = mode === "changes",
    can = !["reviewer", "viewer"].includes(shared.role);
  const range = {
    name,
    start: toPoint(source, selection.start),
    end: toPoint(source, selection.end),
  };
  function send() {
    const op = team
      ? "message"
      : reply
        ? "reply"
        : edits
          ? "propose"
          : "comment";
    run({ op, ...range, text, id: reply, replacement: proposal }, () => {
      T("");
      P("");
      R("");
      if (quick) closePanel?.();
    });
  }
  function locate(a) {
    const n = pathFor(s, a.resource);
    if (!n || a.detached) return;
    open(n, toUnit(s.texts[n], a.start), toUnit(s.texts[n], a.end));
  }
  const pending = s.changes.filter((i) => i.state === "pending");
  const rows = team ? s.messages : edits ? pending : s.comments;
  const bulk = pending.filter(
    (x) =>
      x.resource === s.files[name]?.id &&
      (range.start === range.end ||
        (x.anchor.start >= range.start && x.anchor.end <= range.end)),
  );
  const actions = (items) => (
    <div className="wa-row">
      {["accept", "reject"].map((op) => (
        <button
          key={op}
          disabled={!can}
          onClick={() => run({ op, ids: items.map((x) => x.id) })}
        >
          {op === "accept" ? tr("Accept", "接受") : tr("Reject", "拒绝")}
        </button>
      ))}
    </div>
  );
  return (
    <>
      {!team && (
        <>
          <div className="wa-row">
            <button
              aria-pressed={!edits}
              onClick={() => {
                M("comment");
                R("");
              }}
            >
              {tr("Comments", "评论")} {s.comments.length}
            </button>
            <button
              aria-pressed={edits}
              onClick={() => {
                M("changes");
                R("");
              }}
            >
              {tr("Changes", "修订")} {pending.length}
            </button>
          </div>
          {can && !quick && (
            <Mark
              checked={s.track}
              onChange={(track) => run({ op: "track", track })}
            >
              {tr("Track changes", "记录修改")}
            </Mark>
          )}
          <small>
            {reply
              ? tr("Reply to thread", "回复评论")
              : source.slice(selection.start, selection.end).slice(0, 200) ||
                name}
          </small>
        </>
      )}
      {team && !shared.room && (
        <small>
          {tr(
            "Local only. Connect in Share to sync with collaborators.",
            "尚未共享。在「共享」中连接后可与协作者同步。",
          )}
        </small>
      )}
      {edits && (
        <textarea
          value={proposal}
          onChange={(e) => P(e.target.value)}
          placeholder={tr(
            "Replacement · blank to delete",
            "替换内容 · 留空表示删除",
          )}
        />
      )}
      <textarea
        data-initial-focus={quick || undefined}
        value={text}
        placeholder={
          team
            ? tr("Message your team", "发送给协作者")
            : tr("Add a comment", "添加评论")
        }
        onChange={(e) => T(e.target.value)}
      />
      <div className="wa-row">
        {reply && (
          <button onClick={() => R("")}>
            {tr("Cancel reply", "取消回复")}
          </button>
        )}
        <button
          className="wa-primary"
          disabled={
            !text.trim() ||
            shared.role === "viewer" ||
            (!team && !name && !reply)
          }
          onClick={send}
        >
          {edits ? tr("Suggest edit", "提出修订") : tr("Send", "发送")}
        </button>
      </div>
      {!quick && edits && bulk.length > 0 && (
        <div className="wa-row">
          <small>
            {range.start === range.end
              ? tr("File", "本文件")
              : tr("Selection", "选区")}{" "}
            · {bulk.length}
          </small>
          {actions(bulk)}
        </div>
      )}
      {!quick &&
        [...rows].reverse().map((o) => (
          <article key={o.id} className="wa-card">
            <small>
              {o.author} · {time(o.time)} {o.origin}
            </small>
            {o.anchor && (
              <button
                className="wa-quote"
                disabled={o.anchor.detached}
                onClick={() => locate(o.anchor)}
              >
                {o.anchor.detached
                  ? tr("Detached", "已脱离原文")
                  : pathFor(s, o.anchor.resource)}{" "}
                · {o.anchor.quote.slice(0, 120)}
              </button>
            )}
            {edits && (
              <>
                <del>{o.old}</del>
                <ins>{o.new}</ins>
              </>
            )}
            <p>{o.text}</p>
            {o.replies?.map((r, i) => (
              <p key={i}>
                <small>
                  {r.author} · {time(r.time)}
                </small>
                {r.text}
              </p>
            ))}
            {edits
              ? actions([o])
              : !team && (
                  <div className="wa-row">
                    <button onClick={() => R(o.id)}>
                      {tr("Reply", "回复")}
                    </button>
                    <button
                      onClick={() =>
                        run({ op: "resolve", id: o.id, resolved: !o.resolved })
                      }
                    >
                      {o.resolved
                        ? tr("Reopen", "重开")
                        : tr("Resolve", "解决")}
                    </button>
                  </div>
                )}
          </article>
        ))}
    </>
  );
}

function History({ s, inspect, run, errorOut, exportFile }) {
  const [vs, D] = useState([]),
    [v, V] = useState(""),
    [other, O] = useState(""),
    [diff, F] = useState<any>();
  useEffect(() => {
    inspect("history").then(D).catch(errorOut);
  }, [s.head]);
  useEffect(() => {
    if (v) inspect("diff", v, other).then(F).catch(errorOut);
  }, [v, other, s.head]);
  function restore(name?) {
    run({ op: "restore", version: v, name }, () => V(""));
  }
  if (v)
    return (
      <>
        <button onClick={() => V("")}>← {tr("History", "历史")}</button>
        <strong>
          {v.slice(8, 16)} · {vs.find((i) => i.id === v)?.message}
        </strong>
        {field(tr("Compare with", "比较版本"), other, O, [
          ["", tr("Current", "当前版本")],
          ...vs.map((row) => [
            row.id,
            time(row.time) + " · " + (row.message || row.actor),
          ]),
        ])}
        <button onClick={() => exportFile("zip", false, v)}>
          <Download />
          {tr("Download version", "下载版本")}
        </button>
        <ConfirmAction
          action={() => restore()}
          question={tr("Restore as a new revision?", "恢复为新版本？")}
        >
          {tr("Restore project", "恢复整个稿件")}
        </ConfirmAction>
        {diff?.diff.map((r) => (
          <div key={r.name} className="wa-card">
            <strong>{r.name}</strong>
            <small>{r.kind}</small>
            <pre>{r.diff}</pre>
            {diff.files.includes(r.name) && (
              <ConfirmAction
                action={() => restore(r.name)}
                question={tr("Restore as a new revision?", "恢复为新版本？")}
              >
                {tr("Restore file", "恢复此文件")}
              </ConfirmAction>
            )}
          </div>
        ))}
        {!diff?.diff.length && (
          <small>{tr("No file differences", "文件无差异")}</small>
        )}
      </>
    );
  return (
    <>
      {s.external && (
        <small>
          <code translate="no" title={s.folder + "/.atlas/history/"}>
            .atlas/history/
          </code>
        </small>
      )}
      <InlineName
        label={tr("Version label", "版本名称")}
        save={(text) => run({ op: "label", text })}
      >
        <Plus />
        {tr("Name current version", "命名当前版本")}
      </InlineName>
      {vs.map((r) => (
        <button className="wa-card" key={r.id} onClick={() => V(r.id)}>
          {r.message || r.id.slice(8, 16)}
          <small>
            {time(r.time)} · {r.actor}
          </small>
        </button>
      ))}
    </>
  );
}

function Quick(p) {
  const {
    s,
    kind,
    source,
    name,
    selection,
    prefs,
    configure,
    run,
    open,
    insert,
    insertFigures,
    exportFile,
    askAI,
    toggle,
    errorOut,
  } = p;
  const [q, Q] = useState(() => {
      const selected = source.slice(selection.start, selection.end);
      return kind === "formula" ||
        (kind === "search" &&
          selected.length <= 150 &&
          !selected.includes("\n"))
        ? selected
        : "";
    }),
    [r, R] = useState(""),
    [table, G] = useState("A\tB\n1\t2");
  if (kind === "search") {
    const matches = [];
    if (q)
      for (const [n, v] of Object.entries<string>(s.texts)) {
        let i = 0;
        while ((i = v.indexOf(q, i)) >= 0) {
          matches.push({ n, i, text: v.slice(Math.max(i - 30, 0), i + 50) });
          i += q.length;
        }
      }
    const replace = (all = false, item?) => {
      const edits = Object.entries<string>(s.texts)
        .filter(([n, v]) => (all ? v.includes(q) : n === item.n))
        .map(([name, text]) => ({
          name,
          ...s.files[name],
          text: all
            ? text.split(q).join(r)
            : text.slice(0, item.i) + r + text.slice(item.i + q.length),
        }));
      if (edits.length) run({ op: "save", edits, origin: "replace" });
    };
    return (
      <>
        <input
          autoFocus
          placeholder={tr("Find in project", "搜索整个稿件")}
          onFocus={(e) => e.currentTarget.select()}
          value={q}
          onChange={(e) => Q(e.target.value)}
        />
        <input
          placeholder={tr("Replace with", "替换为")}
          value={r}
          onChange={(e) => R(e.target.value)}
        />
        <ConfirmAction
          disabled={!matches.length}
          question={tr("Replace all matches?", "替换全部匹配项？")}
          action={() => replace(true)}
        >
          {tr("Replace all", "全部替换")} · {matches.length}
        </ConfirmAction>
        {matches.slice(0, 250).map((m) => (
          <div className="wa-row" key={m.n + m.i}>
            <button
              className="wa-card wa-grow"
              onClick={() => open(m.n, m.i, m.i + q.length)}
            >
              <small>{m.n}</small>
              {m.text}
            </button>
            <button onClick={() => replace(false, m)}>
              {tr("Replace", "替换")}
            </button>
          </div>
        ))}
      </>
    );
  }
  if (kind === "prefs")
    return (
      <>
        {field(
          tr("Source size", "源码字号"),
          prefs.size,
          (v) => configure({ size: +v }),
          [12, 13, 14, 15, 16, 17, 18, 20, 22].map((i) => [i, i + " px"]),
        )}
        {field(
          tr("Theme", "主题"),
          prefs.theme,
          (theme) => configure({ theme }),
          [
            ["atlas", "Atlas"],
            ["light", tr("Light", "浅色")],
            ["dark", tr("Dark", "深色")],
          ],
        )}
        {field(
          tr("Keymap", "快捷键"),
          prefs.keys,
          (keys) => configure({ keys }),
          [
            ["default", tr("Default", "默认")],
            ["vim", "Vim"],
            ["emacs", "Emacs"],
          ],
        )}
        <Mark checked={prefs.spell} onChange={(spell) => configure({ spell })}>
          {tr("Browser spell check", "浏览器拼写检查")}
        </Mark>
        {field(
          tr("Spelling language", "拼写语言"),
          prefs.lang,
          (lang) => configure({ lang }),
          [
            ["en", "English"],
            ["zh", "中文"],
            ["fr", "Français"],
            ["de", "Deutsch"],
          ],
        )}
        <button onClick={() => toggle("connect")}>
          {tr("LanguageTool connection", "连接 LanguageTool")}
        </button>
      </>
    );
  if (kind === "formula")
    return (
      <>
        <textarea
          rows={4}
          autoFocus
          placeholder="E = mc^2"
          value={q}
          onChange={(e) => Q(e.target.value)}
        />
        <Formula value={q} source={Object.values(s.texts).join("\n")} display />
        <div className="wa-wrap">
          {[
            "α",
            "β",
            "γ",
            "θ",
            "π",
            "φ",
            "ω",
            "∑",
            "∫",
            "∞",
            "±",
            "∂",
            "√",
            "≈",
            "→",
            "≤",
            "≥",
            "a/b",
          ].map((x, i) => (
            <button
              key={x}
              onClick={() =>
                Q(
                  q +
                    "\\" +
                    [
                      "alpha",
                      "beta",
                      "gamma",
                      "theta",
                      "pi",
                      "phi",
                      "omega",
                      "sum",
                      "int",
                      "infty",
                      "pm",
                      "partial",
                      "sqrt{}",
                      "approx",
                      "to",
                      "leq",
                      "geq",
                      "frac{}{}",
                    ][i] +
                    " ",
                )
              }
            >
              {x}
            </button>
          ))}
        </div>
        <div className="wa-row">
          {[
            ["$", "$", tr("Inline", "行内")],
            ["\\[\n", "\n\\]", tr("Display", "行间")],
            [
              "\\begin{equation}\n",
              "\n\\label{eq:result}\n\\end{equation}",
              tr("Numbered", "编号"),
            ],
          ].map(([a, b, l]) => (
            <button key={l} onClick={() => insert(a, b, q)}>
              {l}
            </button>
          ))}
        </div>
        <button
          onClick={() =>
            askAI(
              tr(
                "Generate editable LaTeX for this expression or attached image. Mark uncertain symbols. ",
                "把下列表达式或所附图片转成可编辑的 LaTeX，标明不确定的符号。",
              ) + q,
            )
          }
        >
          {tr("Describe or attach an image in AI", "在 AI 中描述或附加图片")}
        </button>
      </>
    );
  if (kind === "figures")
    return (
      <>
        <h3>{tr("Insert figure", "插入图片")}</h3>
        <input
          type="file"
          multiple
          accept={figureTypes}
          onChange={(e) => {
            insertFigures(Array.from(e.target.files));
            e.target.value = "";
          }}
        />
        {Object.keys(s.files)
          .filter(isFigure)
          .map((n) => (
            <button key={n} onClick={() => insertFigures([n])}>
              {n}
            </button>
          ))}
        <h3>{tr("Paste a table", "粘贴表格")}</h3>
        <textarea rows={6} value={table} onChange={(e) => G(e.target.value)} />
        <small>{tr("Separate columns with tabs.", "用制表符分列。")}</small>
        <button
          onClick={() =>
            insert(
              tableTeX(
                table
                  .trim()
                  .split(/\r?\n/)
                  .map((row) => row.split("\t")),
              ),
            )
          }
        >
          {tr("Insert table", "插入表格")}
        </button>
      </>
    );
  if (kind === "refs")
    return (
      <>
        <InlineName
          label={tr("Label", "标签")}
          initial="sec:"
          save={(l) => insert("\\label{" + l + "}")}
        >
          <Plus />
          {tr("Label", "标签")}
        </InlineName>
        {outline(s.texts)
          .filter((i) => i.label)
          .map((o) => (
            <div className="wa-row" key={o.name + o.from}>
              <span className="wa-grow wa-break">{o.text}</span>
              {["ref", "eqref"].map((cmd) => (
                <button
                  key={cmd}
                  onClick={() => insert("\\" + cmd + "{" + o.text + "}")}
                >
                  {cmd}
                </button>
              ))}
            </div>
          ))}
      </>
    );
  if (kind === "export")
    return (
      <>
        {s.builds.pdf && (
          <a
            href={"/api/v1/builds/" + s.builds.pdf.id + "/pdf"}
            download={outputPdfName(s.builds.pdf.entry)}
          >
            {outputPdfName(s.builds.pdf.entry)} · #{s.builds.pdf.seq}
          </a>
        )}
        <button onClick={() => exportFile("zip")}>
          {tr("Download source ZIP", "下载源码 ZIP")}
        </button>
        <button onClick={() => exportFile("zip", true)}>
          {tr("Build & verify submission ZIP", "编译并验证投稿包")}
        </button>
        <hr />
        {["docx", "md", "html"].map((k) => (
          <button key={k} onClick={() => exportFile(k)}>
            {tr("Convert to ", "转换为 ") + k.toUpperCase()}
          </button>
        ))}
        <small>
          {tr(
            "Conversions are independent copies. Verify complex equations and styles.",
            "转换后生成独立副本，请检查复杂公式与排版。",
          )}
        </small>
        {s.import_report && <pre>{s.import_report}</pre>}
      </>
    );
  if (kind === "help")
    return (
      <>
        <p>
          {tr(
            "Click to select. Double-click or press Enter to open. Drop files on a folder to upload.",
            "单击选中，双击或回车打开。将文件拖到目录上传。",
          )}
        </p>
        <p>
          {tr(
            "Click a visual paragraph to edit its source range. Unknown commands remain editable as LaTeX.",
            "点击可视段落编辑对应源码范围。复杂命令保留为可编辑的 LaTeX。",
          )}
        </p>
        <p>
          ⌘/Ctrl + Enter · {tr("Compile", "编译")}
          <br />
          ⌘/Ctrl + P · {tr("Commands", "命令")}
          <br />
          ⌘/Ctrl + F · {tr("Find in file", "在文件中查找")}
          <br />
          ⌘/Ctrl + Shift + F · {tr("Project search", "项目搜索")}
          <br />
          ⌘/Ctrl + S · {tr("Save", "保存")}
        </p>
        <p>
          {tr(
            "Double-click the PDF or TeX to highlight the corresponding position in the other pane. Recompile after editing.",
            "双击 PDF 或 TeX 可在另一栏高亮对应位置。修改后请重新编译。",
          )}
        </p>
        <small>
          {s.template} {s.template_version?.slice(0, 12)}
        </small>
        <small>{s.folder}</small>
      </>
    );
  return (
    <>
      <input
        autoFocus
        type="search"
        placeholder={tr("Find command", "查找命令")}
        value={q}
        onChange={(e) => Q(e.target.value)}
      />
      {Object.entries(panelTitles())
        .filter(
          ([id, t]) =>
            id !== "commands" && t.toLowerCase().includes(q.toLowerCase()),
        )
        .map(([id, t]) => (
          <button key={id} onClick={() => toggle(id)}>
            {t}
          </button>
        ))}
    </>
  );
}
export function Panel(props) {
  const C =
    {
      build: Build,
      log: Log,
      cite: Cite,
      history: History,
      annotate: Review,
      review: Review,
      team: Review,
      connect: Connections,
      share: Sharing,
    }[props.kind] || Quick;
  return (
    <div className="wa-panel-content wa-scroll">
      <C
        key={props.kind === "build" ? props.s.active : props.kind}
        {...props}
      />
    </div>
  );
}
