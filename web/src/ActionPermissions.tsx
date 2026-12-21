import React, {useEffect, useState} from "react";
import {ArrowLeft, FolderOpen, GitBranch, Globe, KeyRound, Pencil, Plus, Trash2} from "lucide-react";
import {api, type Row} from "./shared";
import {currentLanguage, t} from "./locale";

const l = (en:string, zh:string) => currentLanguage() === "en" ? en : zh;
const git: Record<string, [string,string]> = {
  read:["View repository","查看仓库"], write:["Edit local repository","修改本地仓库"],
  status:["View changes","查看修改"], branches:["List branches","查看分支"], log:["Read history","查看历史"],
  diff:["Compare changes","查看差异"], conflicts:["List conflicts","查看冲突"], init:["Create local repository","创建本地仓库"],
  stage:["Stage files","暂存文件"], unstage:["Unstage files","取消暂存"], commit:["Commit staged changes","提交已暂存的修改"],
  merge:["Merge branch","合并分支"], resolve:["Resolve conflicts","解决冲突"], abort_merge:["Abort merge","中止合并"],
  create_branch:["Create branch","创建分支"], switch:["Switch branch","切换分支"], delete_branch:["Delete branch","删除分支"],
  rename_branch:["Rename branch","重命名分支"], remotes:["List remotes","查看远程仓库"], add_remote:["Add remote","添加远程仓库"],
  push:["Push commits","推送提交"], pull:["Pull changes","拉取并合并"], fetch:["Fetch changes","获取远程更新"],
};
const forge:Record<string, [string,string]> = {
  read:["View issues and requests","查看议题和合并请求"], list:["List","列出"], get:["View","查看"],
  create:["Create","创建"], update:["Edit","编辑"], close:["Close","关闭"], reopen:["Reopen","重新打开"],
  merge:["Merge","合并"], comment:["Comment on","评论"], comments:["Read comments on","查看评论"],
  create_repo:["Create repository","创建远程仓库"],
};
export function actionLabel(kind:string, op:string) {
  const [what, verb] = (op || "").split(".");
  const pair = (kind === "git" ? git : forge)[verb || what];
  const label = pair ? l(...pair) : op;
  const service = {git:"Git", github:"GitHub", gitlab:"GitLab", web:"HTTPS"}[kind] || kind;
  return service + " · " + label + (verb ? " " + (what === "issue" ? "Issue" : kind === "gitlab" ? "MR" : "PR") : "");
}

const credentials:Record<string,string> = {"git-token":"HTTPS · Personal access token",bearer:"Bearer","private-token":"PRIVATE-TOKEN","x-api-key":"X-API-Key"};
export function ActionRequest({request:r, id, done, fail}: {request:Row; id:string; done:()=>void; fail:(message:string)=>void}) {
  const [busy, setBusy] = useState(false);
  const [scope, setScope] = useState("once");
  const [auth, setAuth] = useState("none");
  const [token, setToken] = useState("");
  const p = r.preview;
  const {url,method,commands,index,...details} = p;
  async function decide(allowed:boolean) {
    if (busy) return;
    setBusy(true);
    try {
      await api("approvals/"+id+"/action","PUT",allowed? {scope,auth,token:auth==="none"?"":token}:{scope:"decline"});
      setToken("");
      window.dispatchEvent(new Event("atlas:approval-change"));
      done();
    } catch (e) {fail(e.message);}
    finally { setBusy(false); }
  }
  return <section className="rs-request action-request">
    <strong role="status">{r.kind==="git"?<GitBranch size={15}/>:<Globe size={15}/>}{actionLabel(r.kind,r.action)}</strong>
    <code dir="ltr">{url ? method+" "+url : r.target}</code>
    <span>{r.reason}</span>
    {commands && <pre dir="ltr">{commands.join("\n")}</pre>}
    {Object.keys(details).length>0 && <details open={!!url}>
      <summary>{url?l("Request data","请求内容"):l("Repository details","仓库详情")}</summary>
      <pre dir="ltr">{JSON.stringify(details,null,2)}</pre>
    </details>}
    {r.auth.length>1 && <>
      <label><KeyRound size={14}/>{l("Authentication","身份验证")}
        <select value={auth} disabled={busy} onChange={e=>{setAuth(e.target.value);setToken("");}}>
          {r.auth.map((k:string)=><option key={k} value={k}>{credentials[k] || l("No token","不使用令牌")}</option>)}
        </select>
      </label>
      {auth!=="none" && <>
        <input type="password" value={token} onChange={e=>setToken(e.target.value)} disabled={busy}
          aria-label={l("Access token","访问令牌")} placeholder={l("Access token","访问令牌")} autoComplete="off" spellCheck={false}/>
        <small>{l("Not saved in chat. Reusable tokens expire when Atlas quits.","令牌不写入对话。重复授权用的令牌在退出 Atlas 后清除。")}</small>
      </>}
    </>}
    {!r.onceOnly && <select aria-label={l("Permission duration","授权期限")} value={scope} disabled={busy} onChange={e=>setScope(e.target.value)}>
      <option value="once">{t("仅这一次")}</option>
      <option value="project">{l("Remember for this workspace","在当前工作区记住")}</option>
      <option value="permanent">{l("Remember across modules","在所有模块记住")}</option>
    </select>}
    {scope!=="once" && <small>{l("Allow future requests without asking","后续免确认范围")} · {actionLabel(r.kind,r.access)}<code>{r.target}</code></small>}
    <div><button type="button" className="rs-request-allow" onClick={()=>decide(true)}
        disabled={busy || (auth!=="none" && !token.trim())}>{scope==="once"?l("Allow once","允许一次"):l("Allow and remember","允许并记住")}</button>
      <button type="button" onClick={()=>decide(false)} disabled={busy}>{t("拒绝")}</button></div>
  </section>;
}

const ruleModes = () => ({
  allow: l("Allow", "允许"),
  ask: l("Ask each time", "每次询问"),
  block: l("Block", "禁止"),
});
const scopeName = (scope: string) =>
  scope === "project" ? l("This workspace", "当前工作区") : l("All modules", "所有模块");
const grantErrors: Record<string, string> = {
  "This rule already exists. Edit it instead.": "已有相同的规则，请直接编辑该规则。",
  "Choose a local repository folder": "请选择本机的仓库文件夹。",
  "Use a standalone repository": "请选择独立仓库的根目录。",
  "Invalid branch or remote": "请填写有效的分支名。",
  "Invalid HTTPS URL": "请输入有效的 HTTPS 地址。",
  "Use a site origin or an endpoint without query parameters":
    "整站授权请只填写域名和端口，指定地址请去掉查询参数。",
  "Use a public HTTPS URL without credentials or fragments":
    "请填写不含账号、密码或锚点的公网 HTTPS 地址。",
  "Use a credential-free HTTPS or git@host SSH URL": "请填写不含令牌的 HTTPS 或 git@host 远程地址。",
  "Specify the server origin only": "服务器请只填写 HTTPS 域名和端口。",
  "Use owner/repository or group/project": "请填写所有者/仓库名，或群组/项目名。",
};
function ruleError(message: string) {
  return currentLanguage() === "zh" ? grantErrors[message] || message : t(message);
}
function ruleFields(g: Row) {
  const kind: string = g.kind;
  const target: string = g.target || "";
  const [path, sync = ""] = target.split("\n");
  const [remote, branch = ""] = sync.split(" · ");
  const repo = target.match(/^(https:\/\/[^/]+)(?:\/api\/v[34])?\/(?:repos|projects)\/(.+)$/);
  return {
    kind,
    scope: g.scope || "project",
    policy: g.policy || "allow",
    auth: g.auth || "none",
    token: "",
    access: g.access || (kind === "web" ? "GET" : "read"),
    path: kind === "git" ? path : "",
    remote,
    branch,
    url: kind === "web" ? target : "",
    site: !!g.site,
    repo: repo ? decodeURIComponent(repo[2]) : "",
    server: repo?.[1] || "",
  };
}
function ruleMethods(kind: string) {
  if (kind === "git") return ["read", "write", "fetch", "pull", "push"];
  if (kind === "web") return ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
  return [
    "read",
    ...["issue", "pr"].flatMap((r) =>
      ["create", "update", "comment", "close", "reopen"].map((op) => r + "." + op),
    ),
  ];
}
function ruleLabel(kind: string, access: string) {
  if (kind === "git" && access === "read")
    return l("View changes, history and branches", "查看修改、历史与分支");
  if (kind === "git" && access === "write")
    return l("Stage, commit and manage branches", "暂存、提交与管理分支");
  return actionLabel(kind, access).split(" · ").slice(1).join(" · ");
}
function GrantForm({ owner, original, close }: { owner: string; original: Row; close: () => void }) {
  const [form, set] = useState(() => ruleFields(original));
  const [busy, setBusy] = useState(false);
  const [err, error] = useState("");
  const { kind, access, policy, scope, auth } = form;
  const local = kind === "git",
    web = kind === "web";
  const sync = local && ["fetch", "pull", "push"].includes(access);
  const methods = local
    ? sync && form.remote.trim().startsWith("https://")
      ? ["git-token"]
      : []
    : kind === "github"
      ? ["bearer"]
      : ["bearer", "private-token", ...(web ? ["x-api-key"] : [])];
  const initial = ruleFields(original);
  const canKeep =
    original.id &&
    !original.needsToken &&
    !original.inactive &&
    auth !== "none" &&
    Object.keys(initial).every((key) => key === "token" || initial[key] === form[key]);
  useEffect(() => {
    if (original.id || original.kind !== "git") return;
    let live = true;
    api("action-grants/folder?owner=" + encodeURIComponent(owner))
      .then((r) => {
        if (live && r.path) set((f) => (f.path ? f : { ...f, path: r.path }));
      })
      .catch((e) => {
        if (live) error(e.message);
      });
    return () => {
      live = false;
    };
  }, [original, owner]);
  function update(patch: Partial<typeof form>) {
    error("");
    set((f) => ({ ...f, token: "", ...patch }));
  }
  async function browse() {
    setBusy(true);
    try {
      const r = await api("research-space/environments/choose-folder", "POST", {});
      if (!r.cancelled) update({ path: r.path, remote: "", branch: "", auth: "none" });
    } catch (e) {
      error(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    error("");
    setBusy(true);
    try {
      const payload: Row = { owner, id: original.id, kind, access, policy, scope, auth };
      if (auth !== "none" && policy === "allow") payload.token = form.token;
      if (local) Object.assign(payload, { path: form.path, remote: form.remote, branch: form.branch });
      else if (web) Object.assign(payload, { url: form.url, site: form.site });
      else Object.assign(payload, { repo: form.repo, server: form.server });
      await api("action-grants", "PUT", payload);
      window.dispatchEvent(new Event("atlas:approval-change"));
      close();
    } catch (e) {
      error(e.message);
    } finally {
      setBusy(false);
    }
  }
  const tokenLabel = l("Access token", "访问令牌");
  return (
    <form onSubmit={save} className="grant-edit">
      <div className="grant-heading">
        <button type="button" aria-label={l("Back", "返回")} onClick={close} disabled={busy}>
          <ArrowLeft size={16} />
        </button>
        <h3>
          {original.id
            ? l("Edit rule", "编辑规则")
            : local
              ? l("Add repository", "添加仓库")
              : l("Add website", "添加网站")}
        </h3>
      </div>
      <fieldset disabled={busy}>
        {local ? (
          <>
            <div className="grant-input">
              <label>
                {l("Repository folder", "仓库文件夹")}
                <input
                  required
                  value={form.path}
                  placeholder={l("Repository folder", "仓库文件夹")}
                  spellCheck={false}
                  onChange={(e) => update({ path: e.target.value, remote: "", branch: "", auth: "none" })}
                />
              </label>
              <button type="button" className="grant-secondary" onClick={browse}>
                <FolderOpen size={15} />
                {l("Browse…", "浏览…")}
              </button>
            </div>
            <small>
              {l(
                "Choose the repository root. AI also needs file access to this folder.",
                "请选择仓库根目录。AI 还需要相应的文件权限。",
              )}
            </small>
          </>
        ) : (
          <label>
            {l("Service", "服务")}
            <select
              value={kind}
              onChange={(e) => {
                error("");
                set(ruleFields({ kind: e.target.value, scope, policy }));
              }}
            >
              <option value="web">{l("HTTPS website", "HTTPS 网站")}</option>
              <option value="github">GitHub</option>
              <option value="gitlab">GitLab</option>
            </select>
          </label>
        )}
        {web && (
          <>
            <label>
              {l("HTTPS address", "HTTPS 地址")}
              <input
                required
                type="url"
                spellCheck={false}
                placeholder={form.site ? "https://example.org" : "https://example.org/api/items"}
                value={form.url}
                onChange={(e) => update({ url: e.target.value })}
              />
            </label>
            <label className="grant-site">
              <input
                type="checkbox"
                checked={form.site}
                onChange={(e) => update({ site: e.target.checked })}
              />
              {l("All paths on this host and port", "包含该主机和端口下的所有路径")}
            </label>
          </>
        )}
        {!local && !web && (
          <div className="grant-pair">
            <label>
              {l("Repository", "仓库")}
              <input
                required
                value={form.repo}
                placeholder={kind === "github" ? "owner/repository" : "group/project"}
                spellCheck={false}
                onChange={(e) => update({ repo: e.target.value })}
              />
            </label>
            <label>
              {l("Server (optional)", "服务器（可选）")}
              <input
                type="url"
                value={form.server}
                placeholder={kind === "github" ? "https://api.github.com" : "https://gitlab.com"}
                onChange={(e) => update({ server: e.target.value })}
              />
            </label>
          </div>
        )}
        <div className="grant-pair">
          <label>
            {web ? l("HTTP method", "请求方式") : l("Operation", "操作")}
            <select value={access} onChange={(e) => update({ access: e.target.value, auth: "none" })}>
              {ruleMethods(kind).map((a) => (
                <option key={a} value={a}>
                  {ruleLabel(kind, a)}
                </option>
              ))}
            </select>
          </label>
          <label>
            {l("Applies to", "生效范围")}
            <select value={scope} onChange={(e) => update({ scope: e.target.value })}>
              {["project", "permanent"].map((s) => (
                <option key={s} value={s}>
                  {scopeName(s)}
                </option>
              ))}
            </select>
          </label>
        </div>
        {sync && (
          <div className="grant-pair grant-sync">
            <label>
              {l("Remote URL", "远程地址")}
              <input
                required
                value={form.remote}
                spellCheck={false}
                placeholder="https://github.com/owner/repo.git"
                onChange={(e) => update({ remote: e.target.value, auth: "none" })}
              />
            </label>
            <label>
              {l("Branch", "分支")}
              <input
                value={form.branch}
                required={access !== "fetch"}
                spellCheck={false}
                placeholder={access === "fetch" ? l("All branches", "全部分支") : "main"}
                onChange={(e) => update({ branch: e.target.value })}
              />
            </label>
          </div>
        )}
        <div className="grant-policies">
          {Object.entries(ruleModes()).map(([id, text]) => (
            <label key={id} data-mode={id}>
              <input
                name="policy"
                type="radio"
                checked={id === policy}
                value={id}
                onChange={() => update({ policy: id, auth: "none" })}
              />
              {text}
            </label>
          ))}
        </div>
        {policy === "allow" && methods.length > 0 && (
          <>
            <div className="grant-pair">
              <label>
                {l("Authentication", "身份验证")}
                <select value={auth} onChange={(e) => update({ auth: e.target.value })}>
                  <option value="none">{l("No token", "不使用令牌")}</option>
                  {methods.map((m) => (
                    <option value={m} key={m}>
                      {credentials[m]}
                    </option>
                  ))}
                </select>
              </label>
              {auth !== "none" && (
                <label>
                  {tokenLabel}
                  <input
                    type="password"
                    required={!canKeep}
                    value={form.token}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={canKeep ? l("Leave blank to keep", "留空保留当前令牌") : tokenLabel}
                    onChange={(e) => update({ token: e.target.value })}
                  />
                </label>
              )}
            </div>
            {auth !== "none" && (
              <small>
                {l(
                  "Tokens are cleared when Atlas quits. They never appear in chat.",
                  "令牌仅保留到退出 Atlas，不会写进对话。",
                )}
              </small>
            )}
          </>
        )}
        {local && (
          <small>
            {l(
              "Creating a repository, adding remotes, deleting branches and aborting merges require separate approval.",
              "初始化仓库、添加远程仓库、删除分支和中止合并仍需单次确认。",
            )}
          </small>
        )}
        {!web && !local && (
          <small>
            {l(
              "Creating a repository and merging a request require separate approval.",
              "创建仓库和合并请求仍需单次确认。",
            )}
          </small>
        )}
        {err && <p role="alert">{ruleError(err)}</p>}
        <div className="grant-footer">
          <button type="button" className="grant-secondary" onClick={close}>
            {l("Cancel", "取消")}
          </button>
          <button className="grant-save" type="submit">
            {l("Save rule", "保存规则")}
          </button>
        </div>
      </fieldset>
    </form>
  );
}
export function ActionGrants({ owner }: { owner: string }) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [editing, edit] = useState<Row | null>(null);
  const [err, setErr] = useState("");
  const [removing, remove] = useState("");
  useEffect(() => {
    let serial = 0;
    const load = () => {
      const id = ++serial;
      api("action-grants?owner=" + encodeURIComponent(owner))
        .then((r) => {
          if (id === serial) {
            setRows(r);
            setErr("");
          }
        })
        .catch((e) => {
          if (id === serial) setErr(e.message);
        });
    };
    load();
    window.addEventListener("atlas:approval-change", load);
    return () => {
      serial++;
      window.removeEventListener("atlas:approval-change", load);
    };
  }, [owner]);
  async function revoke(id: string) {
    remove(id);
    try {
      await api("action-grants/" + id, "DELETE");
      setRows((r) => r?.filter((item) => item.id !== id) || []);
      window.dispatchEvent(new Event("atlas:approval-change"));
    } catch (e) {
      setErr(e.message);
    } finally {
      remove("");
    }
  }
  return (
    <div className="action-grants">
      {editing ? (
        <GrantForm original={editing} owner={owner} close={() => edit(null)} />
      ) : (
        <>
          {err && <p role="alert">{ruleError(err)}</p>}
          {[true, false].map((local) => {
            const list = rows?.filter((x) => (x.kind === "git") === local);
            return (
              <section key={String(local)}>
                <div className="grant-heading">
                  <h3>
                    {local ? <GitBranch size={16} /> : <Globe size={16} />}
                    {local
                      ? l("Git repositories", "Git 仓库")
                      : l("Hosting & websites", "托管平台与网站")}
                  </h3>
                  <button
                    type="button"
                    className="grant-secondary"
                    onClick={() => edit({ kind: local ? "git" : "web" })}
                  >
                    <Plus size={14} />
                    {local ? l("Add repository", "添加仓库") : l("Add website", "添加网站")}
                  </button>
                </div>
                {list?.length === 0 && (
                  <p className="permission-note">
                    {local
                      ? l(
                          "Set access to a local repository, including pull and push.",
                          "可分别设置本地仓库的查看、修改、拉取与推送权限。",
                        )
                      : l(
                          "Manage GitHub, GitLab and other HTTPS sites.",
                          "支持 GitHub、GitLab 及其他 HTTPS 网站。",
                        )}
                  </p>
                )}
                {list?.map((g) => (
                  <div className="grant-item" key={g.id}>
                    <div>
                      <strong>
                        {actionLabel(g.kind, g.access)}
                        {g.site && l(" · Whole site", " · 整站")}
                      </strong>
                      <code dir="ltr" title={g.target}>
                        {g.target}
                      </code>
                      <small>
                        {scopeName(g.scope)}
                        {g.auth !== "none" && " · " + credentials[g.auth]}
                        {g.needsToken && l(" · Token required", " · 需重新填写令牌")}
                        {g.inactive && l(" · Previous folder", " · 旧目录，未生效")}
                        {g.pending &&
                          l(
                            " · Initialize in chat or edit after initialization",
                            " · 等待在对话中初始化，外部初始化后请重新保存",
                          )}
                      </small>
                    </div>
                    <span className="grant-state" data-mode={g.policy || "allow"}>
                      {ruleModes()[g.policy || "allow"]}
                    </span>
                    <button
                      type="button"
                      title={l("Edit rule", "编辑规则")}
                      aria-label={l("Edit rule", "编辑规则")}
                      disabled={removing === g.id}
                      onClick={() => edit(g)}
                    >
                      <Pencil size={15} />
                    </button>
                    <button
                      type="button"
                      title={l("Delete rule", "删除规则")}
                      aria-label={l("Revoke", "删除规则")}
                      disabled={!!removing}
                      onClick={() => revoke(g.id)}
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                ))}
              </section>
            );
          })}
          <p className="permission-note grant-default">
            {l(
              "Other actions ask in chat. Workspace rules take priority. File permissions apply separately.",
              "未设置的操作会在对话中询问。当前工作区规则优先，文件权限单独生效。",
            )}
          </p>
        </>
      )}
    </div>
  );
}
