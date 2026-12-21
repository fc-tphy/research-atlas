import { consentLabel } from "./ApprovalScope";
import React, { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  BookOpen,
  Check,
  ExternalLink,
  Github,
  Gitlab,
  Globe,
  KeyRound,
  LoaderCircle,
  LogIn,
  Pencil,
  Unplug,
  UserRound,
} from "lucide-react";
import { api, type Row } from "./shared";
import { actionLabel } from "./ActionPermissions";
import { currentLanguage } from "./locale";

const l = (en: string, zh: string) => (currentLanguage() === "en" ? en : zh);
const services = {
  github: { title: "GitHub", icon: Github },
  gitlab: { title: "GitLab", icon: Gitlab },
  overleaf: { title: "Overleaf", icon: BookOpen },
  site: { title: "", icon: Globe },
};
const name = (key: string) =>
  services[key]?.title || l("Other website", "其他网站");
const scopes = () => ({
  project: l("This workspace", "当前工作区"),
  permanent: l("All modules", "所有模块"),
});
const permissions = () => ({
  ask: l("Ask each time", "每次询问"),
  auto_read: l("Always allow reading", "始终允许读取"),
  read: l("Read only", "只读"),
  write: l("Read & write", "读写"),
  full: l("Full access", "完全访问"),
  block: l("Disabled", "禁止使用"),
});
const methodLabel = (method: string) =>
  ({
    browser: l("Website sign-in", "网页登录"),
    device: l("Device sign-in", "设备授权登录"),
    token: l("Access token", "访问令牌"),
  })[method];

const errors = {
  "This site is already connected in this scope. Edit or disconnect it first.":
    "这个范围内已有同类连接，请编辑或断开原连接。",
  "The site rejected the credentials or does not allow profile access.":
    "网站拒绝了令牌，或令牌没有读取账号信息的权限。",
  "Could not reach the sign-in service. Check your network and try again.":
    "暂时无法连接登录服务，请检查网络后重试。",
  "Device authorization unavailable. Check the OAuth client ID or use a token.":
    "未能开启设备授权，请检查应用的 Client ID 和设备授权设置，或使用访问令牌。",
  "Sign-in expired. Please try again.": "登录已过期，请重新登录。",
  "Sign-in declined or expired. Please try again.":
    "已拒绝授权或登录已过期，请重新登录。",
  "Enter a public HTTPS domain": "请输入公开的 HTTPS 网站域名。",
  "Use a public HTTPS URL without credentials or fragments":
    "请输入不含账号信息和片段的公开 HTTPS 地址。",
  "Enter the website address without a path, query or fragment":
    "只需填写域名，不要包含路径、参数或片段。",
  "Use the GitHub or GitLab connection": "请使用 GitHub 或 GitLab 的专用连接。",
  "Different account. Disconnect the previous account first.":
    "登录的账号已更换，请先断开原账号。",
  "Account changed. Reopen account settings.":
    "账号设置已变更，请重新打开设置。",
  "Workspace changed. Reconnect this account.":
    "工作区已变化，请重新连接账号。",
  "Could not verify the signed-in account": "无法验证账号，请检查令牌权限。",
  "Invalid sign-in response": "登录服务返回的数据不完整，请重新登录。",
  "Invalid account name": "请将账号备注控制在 100 字以内。",
  "Sign-in cancelled or expired.": "登录已取消或过期。",
  "Finish disconnecting this account first.": "请先完成断开连接。",
  "Could not complete the desktop action":
    "登录窗口已关闭或不可用，请重新打开。",
  "Configure a public OAuth client ID with device authorization enabled.":
    "请填写启用了设备授权的 OAuth 应用 Client ID。",
};
const errorText = (e: Error) =>
  currentLanguage() === "zh" && Object.hasOwn(errors, e.message)
    ? errors[e.message]
    : e.message;
const send = (payload: Row) => api("site-accounts", "PUT", payload);

function Form({
  owner,
  initial,
  info,
  close,
}: {
  owner: string;
  initial: Row;
  info: Row;
  close: () => void;
}) {
  const { provider, id, op } = initial;
  const existing = !!id,
    forge = provider === "github" || provider === "gitlab";
  const [method, choose] = useState(
    initial.method ||
      (info.device[provider] ? "device" : info.desktop ? "browser" : "token"),
  );
  const [label, setLabel] = useState(initial.label || "");
  const [forgetUpload, setForgetUpload] = useState(false);
  const [forgetDownload, setForgetDownload] = useState(false);
  const [scope, setScope] = useState(initial.scope || "project");
  const [policy, setPolicy] = useState(
    initial.remember_read && initial.policy === "ask"
      ? "auto_read"
      : initial.policy || "ask",
  );
  const [origin, setOrigin] = useState(initial.origin || "");
  const [auth, setAuth] = useState(initial.auth || "bearer");
  const [token, setToken] = useState("");
  const [client, setClient] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [challenge, setChallenge] = useState<Row | null>(null);
  const waiting = useRef("");
  const active = useRef(true);
  const connecting = !existing || op === "reconnect";
  const methods = [
    ...(info.desktop ? ["browser"] : []),
    ...(forge ? ["device"] : []),
    ...(provider !== "overleaf" ? ["token"] : []),
  ];

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      if (waiting.current)
        send({ owner, op: "cancel", ticket: waiting.current }).catch(() => {});
      waiting.current = "";
    };
  }, [owner]);
  useEffect(() => {
    if (!challenge) return;
    const timer = window.setTimeout(async () => {
      const ticket = challenge.ticket;
      try {
        const result = await send({ owner, op: "poll", ticket });
        if (waiting.current !== ticket) return;
        if (result.after) setChallenge({ ...challenge, after: result.after });
        else {
          waiting.current = "";
          close();
        }
      } catch (e) {
        if (waiting.current !== ticket) return;
        send({ owner, op: "cancel", ticket }).catch(() => {});
        waiting.current = "";
        setChallenge(null);
        setError(errorText(e));
      }
    }, challenge.after * 1000);
    return () => clearTimeout(timer);
  }, [challenge]);
  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (busy || challenge) return;
    setBusy(true);
    setError("");
    try {
      const response = await send({
        owner,
        op,
        id,
        revision: initial.revision,
        forget_upload: forgetUpload,
        forget_download: forgetDownload,
        provider,
        method,
        scope,
        policy,
        origin,
        label,
        auth,
        ...(connecting && method === "token" ? { token } : {}),
        ...(connecting && method === "device" ? { client: client.trim() } : {}),
      });
      if (response.ticket) {
        if (!active.current) {
          send({ owner, op: "cancel", ticket: response.ticket }).catch(
            () => {},
          );
          return;
        }
        waiting.current = response.ticket;
        setChallenge(response);
      } else close();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setToken("");
      setBusy(false);
    }
  }
  const back = (
    <button
      type="button"
      title={l("Back", "返回")}
      aria-label={l("Back", "返回")}
      onClick={close}
      disabled={busy}
    >
      <ArrowLeft size={16} />
    </button>
  );
  return (
    <form className="grant-edit account-form" onSubmit={save}>
      <div className="grant-heading">
        {back}
        <h3>{name(provider)}</h3>
        {existing && <small>{initial.login || initial.origin}</small>}
      </div>
      {challenge ? (
        <div className="account-device">
          <strong>
            {l(
              "Enter this code on the official sign-in page",
              "在官网授权页输入此代码",
            )}
          </strong>
          <code>{challenge.code}</code>
          <a href={challenge.url} target="_blank" rel="noreferrer">
            {l("Open", "打开")} {name(provider)} <ExternalLink size={13} />
          </a>
          <small role="status">
            {l(
              "Waiting for authorization. This panel will update automatically.",
              "正在等待授权，完成后此处会自动更新。",
            )}
          </small>
          <button type="button" onClick={close}>
            {l("Cancel sign-in", "取消登录")}
          </button>
        </div>
      ) : (
        <fieldset disabled={busy}>
          {!existing && provider === "site" && (
            <label>
              {l("Website address", "网站地址")}
              <input
                placeholder="https://example.org"
                required
                dir="ltr"
                autoComplete="off"
                spellCheck={false}
                value={origin}
                onChange={(e) => {
                  setOrigin(e.target.value);
                  setToken("");
                }}
              />
            </label>
          )}
          {!existing && methods.length > 1 && (
            <div
              className="account-methods"
              role="group"
              aria-label={l("Sign-in method", "登录方式")}
            >
              {methods.map((k) => (
                <button
                  key={k}
                  type="button"
                  aria-pressed={k === method}
                  onClick={() => {
                    choose(k);
                    if (k !== "browser" && policy === "auto_read")
                      setPolicy("ask");
                    setToken("");
                    setError("");
                  }}
                >
                  {methodLabel(k)}
                </button>
              ))}
            </div>
          )}
          {connecting && method === "browser" && (
            <small>
              {l(
                "Sign in on the official site in an isolated Atlas window, then confirm here. AI can read and interact with this site.",
                "在 Atlas 独立窗口内登录官网，完成后回到这里确认。AI 可读取网页并操作页面控件。",
              )}
              {forge &&
                l(
                  " For Git and API access, use device sign-in or an access token.",
                  " 如需 Git 推送或调用 API，请选择设备授权登录或访问令牌。",
                )}
            </small>
          )}
          {connecting && method === "device" && (
            <>
              {!info.device[provider] && (
                <label>
                  OAuth Client ID
                  <input
                    dir="ltr"
                    value={client}
                    required
                    autoComplete="off"
                    onChange={(e) => setClient(e.target.value)}
                    placeholder={l(
                      "App ID with device sign-in enabled",
                      "开启设备授权的应用 ID",
                    )}
                  />
                </label>
              )}
              <small>
                {l(
                  "Authorize on the provider’s website for API and Git over HTTPS. Only the provider receives your password.",
                  "在官网授权，用于 API 和 HTTPS Git 操作。密码只在官网填写。",
                )}
                {!info.device[provider] &&
                  l(
                    " If you don’t have an app ID, use a personal access token.",
                    " 如果没有应用 ID，可以改用个人访问令牌。",
                  )}
                {provider === "github" &&
                  policy === "read" &&
                  l(
                    " For private repositories, use a token scoped to the selected repositories.",
                    " 如需只读访问私有仓库，请用限定仓库范围的令牌。",
                  )}
              </small>
            </>
          )}
          {connecting && method === "token" && (
            <>
              {!forge && !existing && (
                <label>
                  {l("Authentication", "认证方式")}
                  <select
                    value={auth}
                    onChange={(e) => setAuth(e.target.value)}
                  >
                    <option value="bearer">Bearer</option>
                    <option value="x-api-key">X-API-Key</option>
                    <option value="private-token">PRIVATE-TOKEN</option>
                  </select>
                </label>
              )}
              <label>
                {forge
                  ? l("Personal access token", "个人访问令牌")
                  : l("API token", "API 令牌")}
                <input
                  type="password"
                  required
                  value={token}
                  autoComplete="new-password"
                  spellCheck={false}
                  dir="ltr"
                  onChange={(e) => setToken(e.target.value)}
                  placeholder={l("Do not enter a password", "请勿填写登录密码")}
                />
              </label>
              <small>
                {forge
                  ? l(
                      "Checks your profile, then uses the token for API and HTTPS Git. ",
                      "验证账号后用于 API 和 HTTPS Git 操作。",
                    )
                  : l(
                      "Sent only to this origin. The first API request will check access. ",
                      "仅发送到此站点，首次调用 API 时验证权限。",
                    )}
                {info.desktop
                  ? l(
                      "Encrypted on this Mac with Keychain protection.",
                      "在本机加密保存，由 Mac 钥匙串保护。",
                    )
                  : l(
                      "Kept in memory until the service stops.",
                      "仅在本次服务运行期间保留。",
                    )}
              </small>
            </>
          )}
          {op !== "reconnect" && (
            <>
              <label>
                {l("Account label (optional)", "账号备注（选填）")}
                <input
                  maxLength={100}
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder={
                    initial.login || l("e.g. Work", "例如，工作账号")
                  }
                />
              </label>
              <div className="grant-pair">
                <label>
                  {l("Use in", "生效范围")}
                  <select
                    value={scope}
                    onChange={(e) => setScope(e.target.value)}
                  >
                    {Object.entries(scopes()).map(([v, label]) => (
                      <option key={v} value={v}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {l("AI access", "AI 权限")}
                  <select
                    value={policy}
                    onChange={(e) => setPolicy(e.target.value)}
                  >
                    {Object.entries(permissions())
                      .filter(
                        ([v]) => v !== "auto_read" || method === "browser",
                      )
                      .map(([v, label]) => (
                        <option key={v} value={v}>
                          {label}
                        </option>
                      ))}
                  </select>
                </label>
              </div>
              <small>
                {
                  {
                    ask: l(
                      "Review each request in chat before anything happens.",
                      "执行前在对话中逐次确认。",
                    ),
                    auto_read: l(
                      "Open and read pages on this site without asking. Confirm clicks and form entries in chat. Transfers have separate permissions.",
                      "打开和读取此网站的页面无需确认。点击和填表仍会在对话中询问。上传、下载单独授权。",
                    ),
                    block: l(
                      "Keep this connection and prevent AI from using it.",
                      "保留连接，暂停 AI 使用此账号。",
                    ),
                    read: l(
                      "Allow viewing only. Changes are blocked.",
                      "只允许查看，禁止修改。",
                    ),
                    write:
                      method === "browser"
                        ? l(
                            "Read and fill in text. Confirm clicks in chat.",
                            "允许阅读和填写文字，点击前在对话中确认。",
                          )
                        : l(
                            "Allow reading and editing. Confirm pushes and sensitive actions.",
                            "允许读写，推送和敏感操作需确认。",
                          ),
                    full: l(
                      "Include clicks and pushes. Sensitive actions may still require approval.",
                      "包括点击和推送。敏感操作仍可能需要确认。",
                    ),
                  }[policy]
                }
              </small>
              {op === "edit" && initial.remember_upload && (
                <>
                  <small>
                    {l("Approved uploads", "已授权上传")} ·{" "}
                    {[
                      ...initial.remember_upload.files,
                      ...(initial.remember_upload.imports || []).map(
                        (f: string) =>
                          l("New Overleaf project", "新建 Overleaf 项目") +
                          " · " +
                          f,
                      ),
                      ...initial.remember_upload.folders.map(
                        (f: string) => f + "/",
                      ),
                    ].join(", ")}
                  </small>
                  <label>
                    <input
                      type="checkbox"
                      checked={forgetUpload}
                      onChange={(e) => setForgetUpload(e.target.checked)}
                    />
                    {l(
                      "Revoke saved upload permissions",
                      "撤销已记住的上传授权",
                    )}
                  </label>
                </>
              )}
              {op === "edit" && initial.remember_download && (
                <>
                  <small>
                    {l("Download folder", "下载文件夹")} ·{" "}
                    {initial.remember_download.path}
                  </small>
                  <label>
                    <input
                      type="checkbox"
                      checked={forgetDownload}
                      onChange={(e) => setForgetDownload(e.target.checked)}
                    />
                    {l("Ask for a folder next time", "下次下载时重新询问位置")}
                  </label>
                </>
              )}
              {existing && method !== "browser" && (
                <small>
                  {l(
                    "Changing access here cannot grant extra rights on the website. Reconnect if you need additional permissions.",
                    "此处只能调整 Atlas 的权限。如果网站授权不足，请重新连接。",
                  )}
                </small>
              )}
            </>
          )}
          {error && <p role="alert">{error}</p>}
          <div className="grant-footer">
            <button type="button" onClick={close}>
              {l("Cancel", "取消")}
            </button>
            <button type="submit" className="grant-save">
              {busy ? (
                <LoaderCircle size={15} className="account-spin" />
              ) : connecting ? (
                <LogIn size={15} />
              ) : (
                <Check size={15} />
              )}
              {busy
                ? l("Connecting…", "正在连接…")
                : !connecting
                  ? l("Save", "保存")
                  : method === "browser"
                    ? l("Open sign-in window", "打开登录窗口")
                    : method === "device"
                      ? l("Get code", "获取授权码")
                      : forge
                        ? l("Verify & connect", "验证并连接")
                        : l("Connect", "连接")}
            </button>
          </div>
        </fieldset>
      )}
    </form>
  );
}

export default function ConnectedAccounts({ owner }: { owner: string }) {
  const [info, setInfo] = useState<Row | null>(null);
  const [editing, edit] = useState<Row | null>(null);
  const [removing, remove] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const seq = useRef(0);
  function refresh() {
    const n = ++seq.current;
    api("site-accounts?owner=" + encodeURIComponent(owner))
      .then((data) => {
        if (seq.current === n) setInfo(data);
      })
      .catch((e) => {
        if (seq.current === n) setError(errorText(e));
      });
  }
  useEffect(() => {
    refresh();
    window.addEventListener("atlas:approval-change", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      seq.current++;
      window.removeEventListener("atlas:approval-change", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [owner]);
  function open(row: Row | null) {
    setError("");
    remove("");
    edit(row);
  }
  async function change(row: Row, op: string) {
    setBusy(row.id);
    setError("");
    try {
      if (op === "forget") {
        await api("action-grants/" + row.id, "DELETE");
      } else {
        await send({ owner, op, id: row.id, revision: row.revision });
      }
      remove("");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy("");
      refresh();
    }
  }
  if (!info)
    return (
      <p role="status">
        {error || l("Loading accounts…", "正在读取账号…")}
        {error && (
          <button
            type="button"
            onClick={() => {
              setError("");
              refresh();
            }}
          >
            {l("Retry", "重试")}
          </button>
        )}
      </p>
    );
  if (editing)
    return (
      <Form
        owner={owner}
        info={info}
        initial={editing}
        close={() => {
          open(null);
          refresh();
        }}
      />
    );
  return (
    <div className="site-accounts">
      <div className="grant-heading">
        <h3>
          <UserRound size={16} />
          {l("Connect an account", "连接账号")}
        </h3>
      </div>
      <div className="account-services">
        {Object.entries(services).map(([key, { icon: Icon }]) => {
          const desktopOnly = key === "overleaf" && !info.desktop;
          return (
            <button
              key={key}
              type="button"
              onClick={() => open({ provider: key, op: "add" })}
              disabled={desktopOnly || !!busy}
              title={
                desktopOnly
                  ? l("Sign in with Atlas for Mac", "请在 Mac 应用中登录")
                  : l("Connect", "连接") + " " + name(key)
              }
            >
              <Icon size={16} />
              {name(key)}
            </button>
          );
        })}
      </div>
      <p className="permission-note">
        {info.desktop
          ? l(
              "Sign in once, then choose where AI can use each account. Passwords and verification codes stay on the site.",
              "登录后可为每个账号设置使用范围和操作权限。密码、验证码只在官网填写。",
            )
          : l(
              "Open Atlas for Mac for website sessions and Keychain storage. API tokens here last until the service stops.",
              "网页登录和钥匙串保存需使用 Mac 应用。当前服务停止后，需重新连接 API。",
            )}
      </p>
      {error && <p role="alert">{error}</p>}
      {!!info.accounts.length && (
        <h3 className="account-title">
          {l("Your connections", "已添加的账号")}{" "}
          <small>{info.accounts.length}</small>
        </h3>
      )}
      {info.accounts.map((row: Row) => {
        const { id, provider, policy, scope, origin, method, state, login } =
          row;
        const Icon = services[provider].icon;
        const connecting = state === "login",
          web = method === "browser",
          offline = state === "desktop" || row.inactive;
        const title =
          row.label ||
          login ||
          (provider === "site" ? origin.slice(8) : name(provider));
        const status = row.inactive
          ? l("Workspace changed", "工作区已变更")
          : {
              disabled: l("Disconnect incomplete", "断开未完成"),
              desktop: l("Open on Mac", "请在 Mac 应用中使用"),
              login: l("Waiting for you", "等待登录确认"),
              expired: l("Sign in again", "需要重新登录"),
              connected: web
                ? l("Browser ready", "网页会话就绪")
                : login
                  ? l("Verified", "已验证")
                  : l("Token saved", "已保存令牌"),
            }[state];
        return (
          <div className="account-row" key={id}>
            <Icon size={18} />
            <div className="account-info">
              <div>
                <strong>{title}</strong>
                <small
                  data-ok={
                    !offline && state === "connected" && policy !== "block"
                  }
                >
                  {status}
                </small>
              </div>
              <small>
                {origin.slice(8)}
                {login && title !== login ? " · @" + login : ""} ·{" "}
                {methodLabel(method)} · {scopes()[scope]} ·{" "}
                {
                  permissions()[
                    row.remember_read && policy === "ask" ? "auto_read" : policy
                  ]
                }
              </small>
            </div>
            <div className="account-buttons">
              {!offline && state !== "disabled" && (
                <>
                  {connecting && (
                    <button
                      className="grant-save"
                      type="button"
                      disabled={!!busy}
                      onClick={() => change(row, "confirm")}
                    >
                      <Check size={14} />
                      {l("I’ve signed in", "已完成登录")}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={!!busy}
                    title={
                      web
                        ? l("Open sign-in window", "打开登录窗口")
                        : l("Reconnect", "重新连接")
                    }
                    aria-label={
                      web
                        ? l("Open sign-in window", "打开登录窗口")
                        : l("Reconnect", "重新连接")
                    }
                    onClick={() =>
                      web
                        ? change(row, "reconnect")
                        : open({ ...row, op: "reconnect" })
                    }
                  >
                    {web ? <ExternalLink size={15} /> : <KeyRound size={15} />}
                  </button>
                  <button
                    type="button"
                    title={l("Edit permissions", "管理权限")}
                    aria-label={l("Edit permissions", "管理权限")}
                    disabled={!!busy}
                    onClick={() => open({ ...row, op: "edit" })}
                  >
                    <Pencil size={15} />
                  </button>
                </>
              )}
              <button
                type="button"
                title={l("Disconnect", "断开连接")}
                aria-label={l("Disconnect", "断开连接")}
                disabled={!!busy}
                onClick={() => remove(removing === id ? "" : id)}
              >
                <Unplug size={15} />
              </button>
            </div>
            {connecting && removing !== id && (
              <small className="account-extra">
                {l(
                  "Sign in in the separate window. Return here and confirm to allow AI access.",
                  "请在独立窗口登录官网，回到这里确认后，AI 才能操作网页。",
                )}
              </small>
            )}
            {removing === id && (
              <div className="account-extra">
                <span>
                  {web
                    ? l(
                        "Disconnect and clear this website session on this Mac?",
                        "断开连接并清除本机的此网站会话？",
                      )
                    : l(
                        "Remove this connection and its local token? Revoke the token on the provider’s site separately.",
                        "移除连接并清除本地令牌？如需撤销令牌，请另行前往官网。",
                      )}
                </span>
                <button
                  type="button"
                  disabled={!!busy}
                  onClick={() => remove("")}
                >
                  {l("Cancel", "取消")}
                </button>
                <button
                  type="button"
                  className="account-remove"
                  disabled={!!busy}
                  onClick={() => change(row, "remove")}
                >
                  {l("Disconnect", "断开连接")}
                </button>
              </div>
            )}
          </div>
        );
      })}
      {info.remembered?.map((row: Row) => (
        <div className="account-row" key={row.id}>
          <KeyRound size={15} />
          <div className="account-info">
            <strong>{row.kind === "cli"
              ? row.access === "command" ? l("Run command", "运行命令") : l("Change files", "修改文件")
              : row.kind === "download" ? l("Download file", "下载文件")
              : row.kind === "website_access" ? l("Read page with token", "令牌读取网页")
              : actionLabel(row.kind, row.operation || row.access)}</strong>
            <small>
              {row.target}{row.detail && " · " + row.detail} · {consentLabel(row.scope) || scopes()[row.scope]}{row.title && " · " + row.title} ·{" "}
              {row.policy === "allow" || !row.policy
                ? l("Allowed", "已授权")
                : permissions()[row.policy]}
            </small>
          </div>
          <button
            type="button"
            disabled={!!busy}
            onClick={() => change(row, "forget")}
          >
            {l("Forget", "清除授权")}
          </button>
        </div>
      ))}
    </div>
  );
}
