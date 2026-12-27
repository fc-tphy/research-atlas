import { ApprovalScope } from "./ApprovalScope";
import { TokenHelp, TokenOptions, tokenLabel } from "./TokenHelp";
import React, { useState } from "react";
import { GitBranch, Globe, KeyRound, MousePointer2 } from "lucide-react";
import { api, fileSize, type Row } from "./shared";
import { currentLanguage, t } from "./locale";

const l = (en: string, zh: string) => (currentLanguage() === "en" ? en : zh);
const git: Record<string, [string, string]> = {
  read: ["View repository", "查看仓库"],
  write: ["Edit local repository", "修改本地仓库"],
  status: ["View changes", "查看修改"],
  branches: ["List branches", "查看分支"],
  log: ["Read history", "查看历史"],
  diff: ["Compare changes", "查看差异"],
  conflicts: ["List conflicts", "查看冲突"],
  init: ["Create local repository", "创建本地仓库"],
  stage: ["Stage files", "暂存文件"],
  unstage: ["Unstage files", "取消暂存"],
  commit: ["Commit staged changes", "提交已暂存的修改"],
  merge: ["Merge branch", "合并分支"],
  resolve: ["Resolve conflicts", "解决冲突"],
  abort_merge: ["Abort merge", "中止合并"],
  create_branch: ["Create branch", "创建分支"],
  switch: ["Switch branch", "切换分支"],
  delete_branch: ["Delete branch", "删除分支"],
  rename_branch: ["Rename branch", "重命名分支"],
  remotes: ["List remotes", "查看远程仓库"],
  add_remote: ["Add remote", "添加远程仓库"],
  push: ["Push commits", "推送提交"],
  pull: ["Pull changes", "拉取并合并"],
  fetch: ["Fetch changes", "获取远程更新"],
};
const forge: Record<string, [string, string]> = {
  read: ["View issues and requests", "查看议题和合并请求"],
  list: ["List", "列出"],
  get: ["View", "查看"],
  create: ["Create", "创建"],
  update: ["Edit", "编辑"],
  close: ["Close", "关闭"],
  reopen: ["Reopen", "重新打开"],
  merge: ["Merge", "合并"],
  comment: ["Comment on", "评论"],
  comments: ["Read comments on", "查看评论"],
  create_repo: ["Create repository", "创建远程仓库"],
};
export function actionLabel(kind: string, op: string) {
  if (kind === "interface") {
    return ({
      read: l("Read visible controls", "查看可见控件"),
      navigate: l("Operate workspace controls", "操作工作区控件"),
      connect_ssh: l("Connect to SSH and open folder", "连接 SSH 并打开文件夹"),
      click: l("Left-click", "左键单击"),
      double_click: l("Double-click", "双击"),
      right_click: l("Right-click", "右键单击"),
      hover: l("Hover", "悬停"),
      fill: l("Fill in", "填写内容"),
      select: l("Select an option", "选择选项"),
      scroll: l("Scroll", "滚动"),
      drag: l("Drag", "拖动"),
    } as Record<string, string>)[op] || op;
  }
  if (kind === "browser") {
    const verb = {
      open: l("Open and read page", "打开并读取网页"),
      close: l("Close website window", "关闭网站窗口"),
      read: l("Read page", "阅读网页"),
      click: l("Click", "点击控件"),
      fill: l("Fill in", "填写文字"),
      append: l("Append text to editor", "在编辑器末尾追加文字"),
      select: l("Choose an option", "选择下拉选项"),
      hover: l("Hover over a control", "悬停在控件上"),
      press: l("Press a key in a control", "在控件内按键"),
      scroll: l("Scroll", "滚动页面或区域"),
      drag: l("Drag to a target", "拖放到指定位置"),
      canvas: l("Interact with canvas", "在画布中点击或拖动"),
      upload: l("Upload files", "上传文件"),
      import_zip: l(
        "Import as a new Overleaf project",
        "导入为 Overleaf 新项目",
      ),
      download: l("Download files", "下载文件"),
    }[op];
    return l("Browser", "浏览器") + " · " + (verb || op);
  }
  const [what, verb] = (op || "").split(".");
  const pair = (kind === "git" ? git : forge)[verb || what];
  const label = pair ? l(...pair) : op;
  const service =
    { git: "Git", github: "GitHub", gitlab: "GitLab", web: "HTTPS" }[kind] ||
    kind;
  return (
    service +
    " · " +
    label +
    (verb
      ? " " + (what === "issue" ? "Issue" : kind === "gitlab" ? "MR" : "PR")
      : "")
  );
}

export function ActionRequest({
  request: r,
  id,
  done,
  fail,
}: {
  request: Row;
  id: string;
  done: () => void;
  fail: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [scope, setScope] = useState("once");
  const [auth, setAuth] = useState("none");
  const [token, setToken] = useState("");
  const [options, setOptions] = useState<Record<string,string>>({});
  const p = r.preview;
  const {
    url,
    method,
    commands,
    index,
    file,
    files,
    folder,
    urls,
    payload,
    ...details
  } = p;
  const projectImport = r.kind === "browser" && r.action === "import_zip";
  const upload =
    r.kind === "browser" &&
    r.account &&
    (r.action === "upload" || projectImport);
  const download = r.kind === "browser" && r.account && r.action === "download";
  const rememberRead =
    r.kind === "browser" &&
    r.account?.policy === "ask" &&
    ["open", "read"].includes(r.action);
  async function decide(allowed: boolean) {
    if (busy) return;
    setBusy(true);
    try {
      await api(
        "approvals/" + id + "/action",
        "PUT",
        allowed
          ? {
              scope,
              auth,
              ...options,
              token: auth === "none" ? "" : token,
            }
          : { scope: "decline" },
      );
      setToken("");
      window.dispatchEvent(new Event("atlas:approval-change"));
      done();
    } catch (e) {
      fail(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="rs-request action-request">
      <strong role="status">
        {r.kind === "interface" ? <MousePointer2 size={15} /> : r.kind === "git" ? <GitBranch size={15} /> : <Globe size={15} />}
        {actionLabel(r.kind, r.action)}
      </strong>
      <code dir="ltr">
        {url ? (r.kind === "browser" ? url : method + " " + url) : r.target}
      </code>
      <span>{t(r.reason)}</span>
      {r.kind === "interface" && <>
        {p.label && <strong>{p.label}</strong>}
        {p.targetLabel && <span>→ {p.targetLabel}</span>}
        {(p.deltaX || p.deltaY) && <span>{(p.deltaX || 0) + " px ↔ · " + (p.deltaY || 0) + " px ↕"}</span>}
        {p.text !== undefined && <code>{p.text || l("Clear field", "清空输入框")}</code>}
        {p.option && <code>{p.option}</code>}
        {p.filter && <code>{p.filter}</code>}
        {r.connection ? <>
          <code dir="ltr">{l("Port", "端口")} · {r.connection.port || l("SSH settings", "沿用 SSH 设置")}{"\n"}
            {l("Folder", "目录")} · {r.connection.folder}{"\n"}
            {r.connection.system} · Python · {r.connection.python || l("Auto", "自动")}</code>
          <span>{r.connection.ai_read ? l("AI can read this folder.", "允许 AI 读取此远程文件夹。") :
            l("Folder not shared with AI.", "未向 AI 共享此远程文件夹。")}</span>
          <small>{l("Only these connection settings. Verify the host and sign in yourself if prompted.",
            "仅限以上连接设置。首次连接请自行核对主机指纹，并在系统窗口登录。")}</small>
        </> : <small>{r.action === "read"
          ? l("Includes visible controls, file names and open connection settings.", "包括可见控件、文件名和已打开的连接设置。")
          : l("Navigation, search, layout and form fields. Connecting to SSH requires separate permission.",
              "允许导航、搜索、调整布局和填写表单。连接 SSH 需独立授权。")}</small>}
      </>}
      {commands && <pre dir="ltr">{commands.join("\n")}</pre>}
      {file && (
        <>
          <strong>
            <bdi>{file.name}</bdi> · {fileSize(file.bytes)}
          </strong>
          {file.path !== file.name && <code dir="ltr">{file.path}</code>}
          {p.label && (
            <span>
              {l("File input", "上传控件")} · {p.label}
            </span>
          )}
          <small>
            {projectImport
              ? l(
                  "Send this ZIP to Overleaf and create a separate project. Existing projects stay unchanged.",
                  "将此 ZIP 上传到 Overleaf 并新建独立项目，不修改已有项目。",
                )
              : l(
                  "This sends the file to the site and may start the upload immediately.",
                  "允许后网站将获得此文件，可能立即开始上传。",
                )}
          </small>
        </>
      )}
      {files && (
        <>
          <strong>
            {files.length} {l("files", "个文件")} ·{" "}
            {fileSize(files.reduce((s: number, f: Row) => s + f.bytes, 0))}
          </strong>
          {folder && <code dir="ltr">{folder}/</code>}
          <details>
            <summary>{l("Files to upload", "待上传文件")}</summary>
            {files.map((f: Row) => (
              <code key={f.path} dir="ltr">
                {f.path} · {fileSize(f.bytes)}
              </code>
            ))}
          </details>
          <small>
            {l(
              "The site can receive these files immediately.",
              "网站可能立即接收这批文件。",
            )}
          </small>
        </>
      )}
      {download && (
        <>
          {urls && (
            <details>
              <summary>
                {urls.length} {l("download links", "个下载链接")}
              </summary>
              {urls.map((u: string) => (
                <code key={u} dir="ltr">
                  {u}
                </code>
              ))}
            </details>
          )}
          <small>
            {l(
              "Choose a folder for this download or remember it for this account on this site. Existing files are kept.",
              "为本次下载选择文件夹，或让此账号记住本站的下载位置。同名文件会保留。",
            )}
          </small>
        </>
      )}
      {upload && (
        <small>
          {projectImport
            ? l(
                "Remembering lets future imports from this file path create new Overleaf projects.",
                "记住后，允许以后用此路径的 ZIP 新建 Overleaf 项目。",
              )
            : folder
              ? l(
                  "Remembering includes future visible files in this project folder on this site. Hidden files and symlinks are skipped.",
                  "记住后，本站可接收此文件夹以后新增的文件。跳过隐藏文件和符号链接。",
                )
              : l(
                  "Remembering allows this site to receive future versions of the selected project files.",
                  "记住后，本站可接收本项目所选路径的后续版本。",
                )}
        </small>
      )}
      {payload && (
        <>
          <strong>
            {l("Request body", "请求正文")} · {payload.format} ·{" "}
            {fileSize(payload.bytes)}
          </strong>
          <small>
            {l(
              "Partial preview. Approval sends the entire request.",
              "仅预览部分内容，允许后将发送完整请求。",
            )}
          </small>
          <pre dir="ltr">{payload.excerpt}</pre>
        </>
      )}
      {r.kind !== "interface" && (Object.keys(details).length > 0 || file || payload) && (
        <details open={!!url && !file && !files && !payload && !download}>
          <summary>
            {url
              ? l("Request data", "请求内容")
              : l("Repository details", "仓库详情")}
          </summary>
          <pre dir="ltr">
            {JSON.stringify(
              { ...details, file, sha256: payload?.sha256 },
              null,
              2,
            )}
          </pre>
        </details>
      )}
      {r.account && (
        <small>
          {l("Account", "使用账号")} · {r.account.label || r.account.origin}{" "}
          {r.account.login && "@" + r.account.login}
        </small>
      )}
      {rememberRead && (
        <small>
          {l(
            "Remember only page reads on this site for this account.",
            "仅记住此账号在本站的网页读取权限。",
          )}
        </small>
      )}
      {!r.account && r.auth.length > 1 && (
        <>
          <label>
            <KeyRound size={14} />
            {l("Authentication", "身份验证")}
            <select
              value={auth}
              disabled={busy}
              onChange={(e) => {
                setAuth(e.target.value);
                setOptions({});
                setToken("");
              }}
            >
              {r.auth.map((k: string) => (
                <option key={k} value={k}>
                  {tokenLabel(k)}
                </option>
              ))}
            </select>
          </label>
          <TokenHelp auth={auth} accounts />
          <TokenOptions auth={auth} options={options} onChange={setOptions} />
          {auth !== "none" && (
            <>
              <input
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                disabled={busy}
                aria-label={l("Access token", "访问令牌")}
                placeholder={l("Access token", "访问令牌")}
                autoComplete="off"
                spellCheck={false}
              />
              <small>
                {l(
                  "Not saved in chat. Reusable tokens expire when Atlas quits.",
                  "令牌不写入对话。重复授权用的令牌在退出 Atlas 后清除。",
                )}
              </small>
            </>
          )}
        </>
      )}
      <ApprovalScope
        value={scope} onChange={setScope} disabled={busy}
        siteControl={r.account?.method === "browser" && r.kind === "browser" &&
          ["click", "fill", "append", "select", "hover", "press", "scroll", "drag", "canvas"].includes(r.action)}
      />
      {scope !== "once" && (
        <small>
          {l("Allow future requests without asking", "后续免确认范围")} ·{" "}
          {actionLabel(r.kind, r.kind === "interface" ? r.access : r.action)}
          <code>{r.target}</code>
          {scope === "site_action" && (r.action === "click"
            ? l("Includes all buttons for this account on this site, including submit and delete.", "此账号在本站的所有点击都将免确认，包括提交和删除按钮。")
            : l("Applies to all controls for this action on this site with this account.", "此账号在本站所有控件上的这类操作都将免确认。"))}
        </small>
      )}
      <div>
        <button
          type="button"
          className="rs-request-allow"
          onClick={() => decide(true)}
          disabled={busy || (auth !== "none" && !token.trim()) || (["header","query"].includes(auth) && !options.field?.trim())}
        >
          {scope !== "once"
            ? download
              ? l("Choose and remember folder…", "选择并记住文件夹…")
              : l("Allow and remember", "允许并记住")
            : download
              ? l("Choose folder once…", "仅本次选择文件夹…")
              : projectImport
                ? l("Import once", "允许本次导入")
                : file || files
                  ? l("Allow upload once", "允许本次上传")
                  : l("Allow once", "允许一次")}
        </button>
        <button type="button" onClick={() => decide(false)} disabled={busy}>
          {t("拒绝")}
        </button>
      </div>
    </section>
  );
}

export function TransferStatus({
  transfer,
  fail,
}: {
  transfer: Row;
  fail: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const { phase, done, total, index, count, id, cancelled } = transfer;
  async function cancel() {
    setBusy(true);
    try {
      await api("site-transfers/" + id + "/cancel", "PUT", {});
    } catch (e) {
      fail(e.message);
      setBusy(false);
    }
  }
  return (
    <section className="rs-request action-request">
      <strong>
        {phase === "download"
          ? l("Downloading", "正在下载")
          : phase === "upload"
            ? l("Uploading", "正在上传")
            : l("Preparing files", "正在准备文件")}
        {count > 1 && " · " + index + " / " + count}
      </strong>
      <progress
        style={{ width: "100%", accentColor: "var(--accent)" }}
        aria-label={l("File transfer", "文件传输")}
        value={total > 0 ? done : undefined}
        max={total || 1}
      />
      <div>
        <small>
          {fileSize(done)}
          {total > 0 && " / " + fileSize(total)}
        </small>
        <button type="button" disabled={busy || cancelled} onClick={cancel}>
          {cancelled || busy
            ? l("Cancelling…", "正在取消…")
            : l("Cancel transfer", "取消传输")}
        </button>
      </div>
    </section>
  );
}
