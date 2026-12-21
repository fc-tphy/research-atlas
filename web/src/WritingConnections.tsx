import { ConfirmAction } from "./WritingActions";
import React, { useState, useEffect } from "react";
import { api } from "./shared";
import { tr, download, base, time, outputPdfName } from "./writingUtils";
import { Copy, RefreshCw } from "lucide-react";

const services = {
  git: ["Git", "", "https://…"],
  github: ["GitHub", "ATLAS_GITHUB_TOKEN", "owner/repository"],
  dropbox: ["Dropbox", "ATLAS_DROPBOX_TOKEN", "/Manuscript.zip"],
  url: ["URL", "", "https://…"],
  drive: ["Google Drive", "ATLAS_DRIVE_TOKEN", "File ID"],
  manuscript: [tr("Manuscript", "其他稿件"), "", ""],
  zotero: ["Zotero", "ATLAS_ZOTERO_KEY", "users/12345"],
  mendeley: ["Mendeley", "ATLAS_MENDELEY_TOKEN", "Folder ID"],
  readcube: ["ReadCube Papers", "", "BibTeX URL"],
  language: ["LanguageTool", "ATLAS_LANGUAGETOOL_URL", ""],
};
export function Connections({
  raw,
  mid,
  s,
  name,
  source,
  selection,
  errorOut,
  flush,
  open,
  run,
}) {
  const [service, S] = useState("git"),
    [values, V] = useState<any>({}),
    [result, R] = useState<any>(),
    [items, D] = useState([]),
    [busy, B] = useState(false);
  const v = values[service] || {},
    [label, key, hint] = services[service],
    isSync = ["github", "dropbox", "git"].includes(service),
    bib = ["zotero", "mendeley", "readcube"].includes(service);
  const patch = (x) =>
    V((prev) => ({ ...prev, [service]: { ...prev[service], ...x } }));
  useEffect(() => {
    api("writing")
      .then((d) => D(d.items.filter((i) => i.id !== mid)))
      .catch(errorOut);
    raw({ op: "connect", action: "list" }).then(V).catch(errorOut);
  }, []);
  function input(k, title, ph = "") {
    return (
      <label>
        {title}
        <input
          placeholder={ph}
          value={v[k] || ""}
          onChange={(e) => patch({ [k]: e.target.value })}
        />
      </label>
    );
  }
  async function action(a) {
    B(true);
    R(null);
    try {
      await flush();
      const r = await raw({
        op: "connect",
        service,
        ...v,
        action: a,
        ...(service === "language" && {
          text: source.slice(selection.start, selection.end) || source,
        }),
      });
      R(r);
      patch({ updated: Date.now() / 1000 });
      if (r.changed) await run({ op: "label", text: label + " · " + a });
    } catch (e) {
      errorOut(e);
    } finally {
      B(false);
    }
  }
  return (
    <>
      <select
        value={service}
        onChange={(e) => {
          S(e.target.value);
          R(null);
        }}
      >
        {Object.keys(services).map((k) => (
          <option key={k} value={k}>
            {services[k][0]}
          </option>
        ))}
      </select>
      {key && (
        <small>
          {key} ·{" "}
          {v.ready
            ? tr("Configured", "已配置")
            : tr("Not configured", "未配置")}
        </small>
      )}
      {service === "manuscript" ? (
        <>
          <select
            value={v.location || ""}
            onChange={(e) => patch({ location: e.target.value })}
          >
            <option value="">{tr("Select manuscript", "选择稿件")}</option>
            {items.map((i) => (
              <option key={i.id} value={i.id}>
                {i.title}
              </option>
            ))}
          </select>
          {input("source", tr("File path", "文件路径"), "main.tex")}
        </>
      ) : (
        service !== "language" &&
        input(
          "location",
          service === "git"
            ? tr("Remote URL · optional", "远程地址 · 可选")
            : label,
          hint,
        )
      )}
      {["github", "git"].includes(service) &&
        input("branch", tr("Branch", "分支"), "main")}
      {service === "git" && input("message", tr("Commit message", "提交说明"))}
      {!isSync &&
        service !== "language" &&
        input(
          "dest",
          tr("Save as", "保存为"),
          bib ? service + ".bib" : "figures/plot.pdf",
        )}
      {v.updated && (
        <small>
          {tr("Last operation", "上次操作")} · {time(v.updated)}
        </small>
      )}
      {service === "readcube" && (
        <small>
          {tr(
            "Requires an accessible BibTeX export feed. Local .bib files can also be uploaded.",
            "需要可访问的 BibTeX 导出地址。也可通过上传导入本地 .bib 文件。",
          )}
        </small>
      )}
      <div className="wa-row">
        {(isSync
          ? service === "git"
            ? ["init", "status", "commit", "pull", "push"]
            : ["pull", "push"]
          : service === "language"
            ? ["language"]
            : ["refresh"]
        ).map((a) => (
          <ConfirmAction
            key={a}
            disabled={busy}
            action={() => action(a)}
            question={
              a === "language"
                ? tr(
                    "Send selected text or the current file to your configured spelling server?",
                    "将选区或当前文件发送给所配置的语言服务？",
                  )
                : ["push", "commit", "pull"].includes(a)
                  ? tr(
                      "Proceed with this repository operation? Review the files before publishing.",
                      "继续操作此仓库？发布前请核对文件。",
                    )
                  : undefined
            }
          >
            {
              {
                init: tr("Initialize", "初始化"),
                status: tr("Status & diff", "状态与差异"),
                commit: tr("Commit", "提交"),
                pull: tr("Pull", "拉取"),
                push: tr("Push", "推送"),
                refresh: tr("Import / refresh", "导入或刷新"),
                language: tr("Check text", "检查文字"),
              }[a]
            }
          </ConfirmAction>
        ))}
      </div>
      {busy && <small>…</small>}
      {result?.report && <pre>{result.report}</pre>}
      {result?.matches?.map((m, i) => (
        <button
          key={i}
          className="wa-card"
          onClick={() => open(name, m.start, m.end)}
        >
          {m.message}
          <small>{m.replacements.map((r) => r.value).join(", ")}</small>
        </button>
      ))}
    </>
  );
}

export function Sharing({
  raw,
  inspect,
  shared,
  Share,
  syncShare,
  flush,
  errorOut,
  s,
}) {
  const [url, U] = useState(shared.url || "http://127.0.0.1:8788"),
    [name, N] = useState(shared.name || ""),
    [key, K] = useState(""),
    [invite, I] = useState(""),
    [role, R] = useState("editor"),
    [members, D] = useState([]),
    [vs, V] = useState([]);
  const roles = {
    owner: tr("Owner", "所有者"),
    editor: tr("Editor", "编辑者"),
    reviewer: tr("Reviewer", "审阅者"),
    viewer: tr("Viewer", "查看者"),
  };
  async function command(action, extra = {}) {
    try {
      await flush();
      const result = await raw({
        op: "share",
        action,
        url,
        name,
        role,
        key,
        ...extra,
      });
      K("");
      if (result.invite) I(result.invite);
      if (result.zip)
        download(
          s.title +
            "-v" +
            (extra["gen"] ?? shared.published?.generation) +
            ".zip",
          result.zip,
        );
      if (result.pdf)
        download(
          outputPdfName(
            result.report?.entry || s.builds.pdf?.entry || result.id,
          ),
          result.pdf,
        );
      if (result.members) D(result.members);
      if (result.versions) V(result.versions);
      Share(await inspect("share"));
    } catch (e) {
      errorOut(e);
    }
  }
  useEffect(() => {
    if (shared.room) command("members");
  }, [shared.room]);
  if (!shared.room)
    return (
      <>
        <p>
          {tr(
            "Share the manuscript files and discussions through an independent relay. Each collaborator builds locally.",
            "通过独立同步服务共享稿件文件与讨论。每人在自己的电脑编译。",
          )}
        </p>
        <label>
          {tr("Relay URL", "同步服务地址")}
          <input value={url} onChange={(e) => U(e.target.value)} />
        </label>
        <label>
          {tr("Your display name", "你的显示名称")}
          <input value={name} onChange={(e) => N(e.target.value)} />
        </label>
        <label>
          {tr("Relay creation key", "服务创建密钥")}
          <input
            type="password"
            value={key}
            onChange={(e) => K(e.target.value)}
          />
        </label>
        <ConfirmAction
          className="wa-primary"
          disabled={!key || !name.trim()}
          action={() => command("create")}
          question={tr(
            "Share all manuscript source files and discussions with this relay?",
            "将全部稿件源文件和讨论共享给此同步服务？",
          )}
        >
          {tr("Start sharing", "开始共享")}
        </ConfirmAction>
        <small>
          {tr(
            "To join someone else, use Join on the manuscripts page.",
            "加入他人的工程，请从稿件列表选择「加入」。",
          )}
        </small>
      </>
    );
  return (
    <>
      <strong>
        {shared.name} · {roles[shared.role]}
      </strong>
      <small>
        {shared.url} · v{shared.generation}
      </small>
      {shared.error && <p role="alert">{shared.error}</p>}
      <button onClick={() => syncShare()}>
        <RefreshCw />
        {tr("Sync now", "立即同步")}
      </button>
      {shared.role === "owner" && (
        <>
          <select value={role} onChange={(e) => R(e.target.value)}>
            {Object.keys(roles)
              .slice(1)
              .map((k) => (
                <option key={k} value={k}>
                  {roles[k]}
                </option>
              ))}
          </select>
          <button className="wa-primary" onClick={() => command("invite")}>
            {tr("Create single-use invite", "生成一次性邀请")}
          </button>
          {invite && (
            <>
              <input readOnly value={invite} />
              <button onClick={() => navigator.clipboard.writeText(invite)}>
                <Copy />
                {tr("Copy invite", "复制邀请")}
              </button>
            </>
          )}
        </>
      )}
      <h3>{tr("People", "成员")}</h3>
      {members.map((m) => (
        <div key={m.id} className="wa-card">
          <strong>
            {m.name || tr("Invitation", "待接受邀请")} · {roles[m.role]}
          </strong>
          {shared.role === "owner" && m.role !== "owner" && (
            <div className="wa-row">
              <button
                onClick={() => command("role", { id: m.id, value: role })}
              >
                {tr("Set to ", "设为 ") + roles[role]}
              </button>
              {m.name && (
                <ConfirmAction
                  action={() => command("role", { id: m.id, value: "owner" })}
                  question={tr("Transfer ownership?", "转移所有权？")}
                >
                  {tr("Transfer", "转移")}
                </ConfirmAction>
              )}
              <button
                onClick={() => command("role", { id: m.id, value: "revoke" })}
              >
                {tr("Revoke", "撤销")}
              </button>
            </div>
          )}
        </div>
      ))}
      {s.builds.pdf && ["owner", "editor"].includes(shared.role) && (
        <button onClick={() => command("publish", { build: s.builds.pdf.id })}>
          {tr("Publish build", "共享此构建")} #{s.builds.pdf.seq}
        </button>
      )}
      {shared.published && (
        <>
          <small>
            {shared.published.author} · v{shared.published.generation} ·{" "}
            {shared.published.version.slice(-8)}
          </small>
          {shared.published.bundle && (
            <button
              onClick={() => command("bundle", { build: shared.published.id })}
            >
              {tr("Source, PDF & build report", "源码、PDF 与编译报告")}
              {shared.published.has_map ? " · SyncTeX" : ""}
            </button>
          )}
          <button onClick={() => command("download")}>
            {tr("Download shared PDF", "下载共享 PDF")} ·{" "}
            {shared.published.id.slice(-8)}
          </button>
        </>
      )}
      <button onClick={() => command("versions")}>
        {tr("Shared history", "共享历史")}
      </button>
      {vs.map((v) => (
        <button
          key={v.gen}
          onClick={() => command("version", { gen: v.gen }).catch(errorOut)}
        >
          v{v.gen} · {time(v.time)} · {v.name}
        </button>
      ))}
      <ConfirmAction
        action={() => command("disconnect")}
        question={tr(
          "Disconnect and keep local files?",
          "断开同步并保留本地文件？",
        )}
      >
        {tr("Disconnect", "断开同步")}
      </ConfirmAction>
    </>
  );
}
