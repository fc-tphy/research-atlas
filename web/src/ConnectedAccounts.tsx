import { consentLabel } from "./ApprovalScope";
import { TokenHelp, TokenOptions, tokenLabel, tokenMethods } from "./TokenHelp";
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  BookOpen,
  Check,
  ChevronRight,
  ExternalLink,
  Github,
  Gitlab,
  Globe,
  KeyRound,
  Laptop,
  LoaderCircle,
  LogIn,
  Pencil,
  Unplug,
  Plus,
  Database,
  Cloud,
  Mail,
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
function customService(category?: string) {
  if (category === "research") return l("Other research service", "其他科研服务");
  if (category === "cloud") return l("Other mail or cloud service", "其他邮件或云服务");
}
function accountIcon(row?: Row) {
  if (row?.category === "cloud" || row?.preset === "graph") return Cloud;
  if (row?.preset === "gmail") return Mail;
  if (row?.category === "research" || row?.preset) return Database;
  return services[row?.provider]?.icon || Globe;
}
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
    oauth: "OAuth 2.0",
    device: l("Device sign-in", "设备授权登录"),
    token: l("Access token", "访问令牌"),
  })[method];

function websiteOrigin(value: string) {
  const input = value.trim();
  try {
    const url = new URL(/^[a-z][\w+.-]*:\/\//i.test(input) ? input : "https://" + input);
    if (url.protocol === "https:" && url.hostname.includes(".") && !url.username && !url.password)
      return url.origin;
  } catch {
    // The address may still be incomplete while typing.
  }
  return "";
}

const errors = {
  "Some permissions were declined. Select only the permissions you want to grant and try again.": "部分权限未获同意。请只勾选你愿意授予的权限后重试。",
  "A Basic username cannot contain a colon": "作为 Basic 用户名的令牌不能包含冒号。",
  "Invalid Basic username": "用户名不能包含冒号或控制字符。",
  "Enter a valid header or query name": "请填写有效的请求头或参数名。",
  "Use an API authentication header": "仅支持 API 认证请求头，不能使用 Cookie 等保留字段。",
  "Invalid authorization scheme": "请只填写认证前缀，无需空格。",
  "Enter a desktop OAuth client ID.": "请填写桌面应用的 OAuth Client ID。",
  "Invalid desktop client secret": "请检查桌面应用的 Client Secret。",
  "Choose at least one supported permission": "请至少选择一项服务权限。",
  "Could not start the local sign-in callback.": "无法启动本机登录回调，请检查本机网络权限。",
  "Authorization declined. Please try again.": "未同意授权，可重新连接。",
  "Authorization failed. Check the OAuth app, redirect URI and permissions.": "授权失败，请检查应用类型、回调地址和服务权限。",
  "No refresh token. Grant offline access and try again.": "未收到刷新令牌，请允许离线访问后重试。",
  "Permissions changed. Review the current list.": "权限有变化，请核对最新列表后再操作。",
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
  "Invalid HTTPS URL": "请输入有效的 HTTPS 网站地址。",
  "Do not enter passwords or access tokens in the website address":
    "请勿在网站地址中填写密码或访问令牌。",
  "Use a public HTTPS URL without credentials or fragments":
    "请输入不含账号信息和片段的公开 HTTPS 地址。",
  "Enter the website address without a path, query or fragment":
    "使用访问令牌时请只填写域名，不含路径、参数或片段。",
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
  backToPicker,
  close,
}: {
  owner: string;
  initial: Row;
  info: Row;
  backToPicker?: () => void;
  close: () => void;
}) {
  const { provider, id, op } = initial;
  const preset = info.presets?.[initial.preset];
  const custom = customService(initial.category);
  const title = preset?.name || custom || name(provider);
  const existing = !!id,
    forge = provider === "github" || provider === "gitlab";
  const [method, choose] = useState(
    initial.method ||
      (info.device[provider] ? "device" : info.desktop ? "browser" : "token"),
  );
  const [label, setLabel] = useState(initial.label || "");
  const [forgetUpload, setForgetUpload] = useState(false);
  const [forgetDownload, setForgetDownload] = useState(false);
  const [scope, setScope] = useState(initial.scope || "permanent");
  const [policy, setPolicy] = useState(
    initial.remember_read && initial.policy === "ask"
      ? "auto_read"
      : initial.policy || "ask",
  );
  const [origin, setOrigin] = useState(initial.origin || "");
  const siteOrigin = provider === "site" && websiteOrigin(origin);
  const [auth, setAuth] = useState(initial.auth || "bearer");
  const [token, setToken] = useState("");
  const [client, setClient] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [options, setOptions] = useState<Record<string,string>>({});
  const [selected, setSelected] = useState<string[]>(initial.scopes || preset?.scopes?.slice(0, 1) || []);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [challenge, setChallenge] = useState<Row | null>(null);
  const waiting = useRef("");
  const active = useRef(true);
  const connecting = !existing || op === "reconnect";
  const methods = preset ? [method] : [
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
        preset: initial.preset,
        category: initial.category,
        ...(connecting && method === "token" ? { token, ...options } : {}),
        ...(connecting && method === "oauth" ? {
          client: client.trim(), client_secret: clientSecret.trim(), scopes: selected,
        } : {}),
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
      setClientSecret("");
      setBusy(false);
    }
  }
  const back = (
    <button
      type="button"
      title={l("Back", "返回")}
      aria-label={l("Back", "返回")}
      onClick={backToPicker || close}
      disabled={busy}
    >
      <ArrowLeft size={16} />
    </button>
  );
  return (
    <form className="grant-edit account-form" onSubmit={save}
      data-account-provider={provider} data-account-method={method}
      data-account-preset={initial.preset}
      data-account-methods={methods.join(" ")}
      data-account-auth={!forge && method === "token" ? auth : undefined}>
      <div className="grant-heading">
        {back}
        <h3>{title}</h3>
        {existing && <small>{initial.login || initial.origin}</small>}
      </div>
      {challenge ? (
        <div className="account-device">
          {challenge.code ? <><strong>
            {l(
              "Enter this code on the official sign-in page",
              "在官网授权页输入此代码",
            )}
          </strong>
          <code>{challenge.code}</code></> :
            <strong>{l("Continue in your default browser", "在默认浏览器中完成授权")}</strong>}
          <a href={challenge.url} target="_blank" rel="noreferrer">
            {l("Open", "打开")} {title} <ExternalLink size={13} />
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
          {preset && <div className="account-endpoint">
            <small dir="ltr">{preset.origin} · {method === "oauth" ? "OAuth 2.0" : tokenLabel(auth)}{preset.field && " · " + preset.field}</small>
            {connecting && <a href={preset.help} target="_blank" rel="noreferrer">
              {method === "oauth" ? l("Register an app","注册应用") : l("Get a token","获取令牌")} <ExternalLink size={13} />
            </a>}
          </div>}
          {!existing && !preset && provider === "site" && (
            <label>
              {method === "browser" ? l("Website address", "网站地址") : l("API domain", "API 域名")}
              <input
                placeholder={method === "browser" ? "https://example.org/login" : "https://api.example.org"}
                required
                dir="ltr"
                autoComplete="off"
                spellCheck={false}
                value={origin}
                onChange={(e) => {
                  setOrigin(e.target.value);
                  setToken("");
                  setError("");
                }}
              />
              {method === "token" && <small>{l(
                "Enter the HTTPS domain used for API requests. Leave out paths, parameters and credentials.",
                "填写接收 API 请求的 HTTPS 域名，省略路径和参数。请在下方单独填写令牌。",
              )}</small>}
              {siteOrigin && (
                <small>{l("Permissions apply to", "授权适用于")} <bdi dir="ltr">{siteOrigin}</bdi></small>
              )}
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
                    if (k === method) return;
                    choose(k);
                    setOptions({});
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
          {custom && connecting && method === "token" && (
            <small>{l(
              "For OAuth sign-in and automatic renewal, choose a supported provider such as Google or Microsoft.",
              "如需 OAuth 登录和自动续期，请返回选择 Google、Microsoft 等已有授权流程的服务。",
            )}</small>
          )}
          {connecting && method === "browser" && (
            <small>
              {provider === "site" && !existing ? l(
                "Paste a domain or full HTTPS link. Sign in on the page that opens, then return here to confirm.",
                "可填写域名或完整的 HTTPS 网址。在打开的页面登录后，回到这里确认。",
              ) : l(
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
          {method === "oauth" && preset && (connecting ? <>
            {!info.oauth?.[preset.issuer] && <>
              <small>{preset.issuer === "google"
                ? l("Enable Gmail API in Google Cloud and create a Desktop app client. Import its JSON, or enter the credentials below.",
                  "在 Google Cloud 启用 Gmail API，创建桌面应用凭据。可导入下载的 JSON，也可在下方填写。")
                : l("Register a Microsoft desktop app with the redirect URI http://localhost and delegated Graph permissions.",
                  "在 Microsoft 注册桌面应用，回调地址填 http://localhost，添加所需的 Graph 委托权限。")}</small>
              {preset.issuer === "google" && <label className="account-client-file">
                {l("Import desktop client JSON","导入桌面应用 JSON")}
                <input type="file" accept=".json,application/json" onChange={async e => {
                  const file = e.currentTarget.files?.[0];
                  e.currentTarget.value = "";
                  if (!file) return;
                  try {
                    if (file.size > 65536) throw new Error();
                    const config = JSON.parse(await file.text()).installed;
                    if (typeof config?.client_id !== "string" || typeof config.client_secret !== "string") throw new Error();
                    setClient(config.client_id);
                    setClientSecret(config.client_secret);
                    setError("");
                  } catch {
                    setClient(""); setClientSecret("");
                    setError(l("Choose the Desktop app JSON downloaded from Google Cloud.", "请选择从 Google Cloud 下载的桌面应用 JSON 文件。"));
                  }
                }} />
              </label>}
              <div className={preset.issuer === "google" ? "grant-pair" : ""}>
                <label>Client ID
                  <input value={client} required autoComplete="off" spellCheck={false} dir="ltr"
                    onChange={e => {setClient(e.target.value); setClientSecret("");}}/>
                </label>
                {preset.issuer === "google" && <label>Client secret
                  <input value={clientSecret} type="password" autoComplete="new-password" dir="ltr"
                    onChange={e => setClientSecret(e.target.value)} />
                </label>}
              </div>
            </>}
            <div role="group" className="account-scope-list" aria-label={l("Service permissions","服务权限")}>
              {preset.scopes.map((s:string) => <label key={s} title={s}>
                <input type="checkbox" checked={selected.includes(s)} onChange={e =>
                  setSelected(e.target.checked ? [...selected,s] : selected.filter(v=>v!==s))} />
                {s.split("/").pop()}
              </label>)}
            </div>
            <small>{l("Select only the permissions you need. Complete sign-in in your browser. Atlas renews access automatically until it is revoked or expires.",
              "只勾选需要的服务权限，在浏览器中授权。Atlas 会自动刷新访问令牌，授权失效后需重新登录。")}</small>
          </> : <small>{l("Service permissions", "服务权限")} · {selected.map(s=>s.split("/").pop()).join(", ")}</small>)}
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
              {!forge && !existing && !preset && (
                <label>
                  {l("Authentication", "认证方式")}
                  <select
                    value={auth}
                    onChange={(e) => {setAuth(e.target.value); setOptions({}); setToken(""); setError("");}}
                  >
                    {tokenMethods.map(k=><option key={k} value={k}>{tokenLabel(k)}</option>)}
                  </select>
                </label>
              )}
              <TokenHelp auth={forge ? "git-token" : auth} />
              {!forge && <TokenOptions auth={auth} options={options} onChange={setOptions} field={preset?.field} />}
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
                {custom ? l("Service name (optional)", "服务名称（选填）") : l("Account label (optional)", "账号备注（选填）")}
                <input
                  maxLength={100}
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder={
                    custom ? l("Defaults to the domain name", "留空则显示域名") : initial.login || l("e.g. Work", "例如，工作账号")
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
                      "Ask in chat for actions you haven't already allowed.",
                      "尚未授权的操作会在对话中询问。",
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
              {op === "edit" && (scope !== initial.scope || policy !== (initial.remember_read && initial.policy === "ask" ? "auto_read" : initial.policy)) && (
                <small>{l("Changing access or scope clears saved chat approvals for this account.", "更改范围或权限会清除对话中记住的此账号授权。")}</small>
              )}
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
            <button type="submit" className="grant-save" disabled={connecting && method === "oauth" && !selected.length}>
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
                    : method === "oauth"
                      ? l("Start authorization", "开始授权")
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

type PermissionGroup = {
  key: string;
  site?: string;
  title: string;
  accounts: Row[];
  grants: Row[];
};

function permissionGroups(info: Row) {
  const groups = new Map<string, PermissionGroup>();
  function group(site: string | undefined, row: Row) {
    const key = site || JSON.stringify([row.kind, row.target]);
    if (!groups.has(key)) {
      groups.set(key, {
        key, site, title: site ? site.replace(/^https?:\/\//, "") : row.target,
        accounts: [], grants: [],
      });
    }
    return groups.get(key)!;
  }
  for (const row of info.accounts) group(row.origin, row).accounts.push(row);
  for (const row of info.remembered || []) group(row.site, row).grants.push(row);
  return Array.from(groups.values()).sort((a, b) => a.title.localeCompare(b.title));
}

function permissionLabel(row: Row) {
  if (row.kind === "cli")
    return row.access === "command" ? l("Run command", "运行命令") : l("Change files", "修改文件");
  if (row.kind === "download") return l("Download file", "下载文件");
  if (row.kind === "website_access") return l("Read page with token", "令牌读取网页");
  const label = actionLabel(row.kind, row.operation || row.access);
  return row.kind === "browser" ? label.split(" · ").pop()! : label;
}

function accountPolicy(row: Row) {
  return row.remember_read && row.policy === "ask" ? "auto_read" : row.policy;
}

function GroupLink({ group, onOpen }: { group: PermissionGroup; onOpen: () => void }) {
  const { site, title, accounts, grants } = group;
  const Icon = site ? accountIcon(accounts[0]) : Laptop;
  const service = accounts.length === 1 && accounts[0].category && accounts[0].label;
  const labels = new Set<string>();
  for (const a of accounts) {
    if (a.inactive) labels.add(l("Workspace changed", "工作区已变更"));
    else if (a.state === "login") labels.add(l("Confirm sign-in", "待确认登录"));
    else if (a.state !== "connected") labels.add(l("Check connection", "检查连接"));
    else if (a.policy !== "ask" || a.remember_read || !grants.length)
      labels.add(permissions()[accountPolicy(a)]);
  }
  for (const g of grants) labels.add(g.policy && g.policy !== "allow" ? permissions()[g.policy] : permissionLabel(g));
  const summary = Array.from(labels).join(" · ");
  return (
    <button type="button" className="permission-group-link" onClick={onOpen}>
      <Icon size={17} />
      <strong title={title} dir="auto">{service ? <>{service} · <bdi>{title}</bdi></> : title}</strong>
      <small title={summary}>{summary}</small>
      <ChevronRight size={15} />
    </button>
  );
}

function SavedPermissions({ group, busy, forget }: {
  group: PermissionGroup;
  busy: boolean;
  forget: (rows: Row[]) => void;
}) {
  const [confirming, confirm] = useState<string[]>([]);
  const { accounts, grants } = group;
  if (!grants.length) return null;
  const buckets = new Map<string, Row[]>();
  const allowed = grants.filter((g) => !g.policy || g.policy === "allow");
  for (const g of grants) {
    const key = JSON.stringify([g.account, g.kind, g.operation || g.access, g.scope, g.policy, g.siteWide]);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key)!.push(g);
  }
  function detail(g: Row) {
    const target = g.target !== group.site && g.target !== group.title ? g.target : "";
    return g.siteWide ? l("All controls on this site", "本站所有控件") :
      [target, g.detail].filter(Boolean).join(" · ");
  }
  function revoke(rows: Row[]) {
    return (
      <button type="button" className="permission-revoke" disabled={busy}
        onClick={() => forget(rows)}>
        {rows.length > 1 ? l("Revoke group", "撤销该类") :
          rows[0].policy && rows[0].policy !== "allow" ? l("Remove rule", "移除规则") : l("Revoke", "撤销")}
      </button>
    );
  }
  return (
    <section className="saved-permissions">
      <div className="grant-heading">
        <h3>{l("Saved permissions", "已记住的授权")}</h3>
        {!!allowed.length && !confirming.length && (
          <button type="button" disabled={busy} onClick={() => confirm(allowed.map((g) => g.id))}>
            {l("Clear permissions", "清除授权")}
          </button>
        )}
      </div>
      {!!confirming.length && (
        <div className="account-extra">
          <span>{l("Clear saved approvals? Account settings and sign-in will stay in place.",
            "清除已记住的授权？保留账号设置和登录状态。")}</span>
          <button type="button" onClick={() => confirm([])}>{l("Cancel", "取消")}</button>
          <button type="button" className="account-remove" disabled={busy} onClick={() => {
            const ids = new Set(confirming);
            confirm([]);
            forget(allowed.filter((g) => ids.has(g.id)));
          }}>{l("Clear", "确认清除")}</button>
        </div>
      )}
      {Array.from(buckets, ([key, rows]) => {
        const g = rows[0];
        const account = accounts.find((a) => a.id === g.account);
        const summary = [
          accounts.length > 1 && account && (account.label || account.login || methodLabel(account.method)),
          g.scope === "all_chats" ? l("All chats", "所有对话") : consentLabel(g.scope) || scopes()[g.scope],
          g.policy && g.policy !== "allow" && permissions()[g.policy],
          rows.length === 1 && detail(g),
        ].filter(Boolean).join(" · ");
        const label = <><strong>{permissionLabel(g)}</strong><small>{summary}</small></>;
        return rows.length === 1 ? (
          <div key={key} className="saved-permission">
            <div className="account-info">{label}</div>{revoke(rows)}
          </div>
        ) : (
          <details key={key}>
            <summary>
              <ChevronRight size={14} />
              <div className="account-info">{label}</div>
              <small>{rows.length}</small>
            </summary>
            {(!g.policy || g.policy === "allow") && <div className="grant-footer">{revoke(rows)}</div>}
            {rows.map((item) => (
              <div key={item.id} className="saved-permission">
                <span>{detail(item) || item.target}</span>{revoke([item])}
              </div>
            ))}
          </details>
        );
      })}
    </section>
  );
}

export default function ConnectedAccounts({ owner }: { owner: string }) {
  const [info, setInfo] = useState<Row | null>(null);
  const [editing, edit] = useState<Row | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [selected, select] = useState("");
  const [removing, remove] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const seq = useRef(0);
  const view = useRef<HTMLDivElement>(null);
  const listScroll = useRef(0);
  const groups = useMemo(() => info ? permissionGroups(info) : [], [info]);
  const current = groups.find((g) => g.key === selected);
  useLayoutEffect(() => {
    const panel = view.current?.closest('[role="tabpanel"]');
    if (panel) panel.scrollTop = current || choosing ? 0 : listScroll.current;
  }, [editing, current?.key, choosing]);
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
    const panel = view.current?.closest('[role="tabpanel"]');
    if (panel) {
      if (!current && !choosing) listScroll.current = panel.scrollTop;
      panel.scrollTop = 0;
    }
    setError("");
    remove("");
    edit(row);
  }
  async function change(row: Row, op: string) {
    setBusy(row.id);
    setError("");
    try {
      if (op === "forget") {
        await send({ owner, op, ids: row.ids });
      } else if (op === "rule") {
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
        backToPicker={choosing ? () => open(null) : undefined}
        close={() => {
          setChoosing(false);
          open(null);
          refresh();
        }}
      />
    );
  function navigate(key: string) {
    open(null);
    select(key);
  }
  if (choosing) {
    const presets = Object.keys(info.presets || {});
    const categories = [
      { label: l("Websites & code", "网站与代码托管"), keys: Object.keys(services) },
      { label: l("Research services", "科研服务"), keys: presets.filter(k => !info.presets[k].issuer), category: "research" },
      { label: l("Mail & cloud", "邮件与云服务"), keys: presets.filter(k => info.presets[k].issuer), category: "cloud" },
    ];
    return (
      <div ref={view} className="site-accounts">
        <div className="grant-heading">
          <button type="button" aria-label={l("Back", "返回")} onClick={() => setChoosing(false)}>
            <ArrowLeft size={16} />
          </button>
          <h3>{l("Add account", "添加账号")}</h3>
        </div>
        {categories.map(({ label, keys, category }) => (
          <section key={label} className="account-category">
            <h4>{label}</h4>
            <div className="account-services">
              {keys.map(key => {
                const preset = info.presets?.[key];
                const Icon = services[key]?.icon || (preset.issuer === "google" ? Mail : preset.issuer ? Cloud : Database);
                const desktopOnly = key === "overleaf" && !info.desktop;
                return (
                  <button type="button" key={key} data-account-service={key}
                    disabled={desktopOnly}
                    title={desktopOnly ? l("Sign in with Atlas for Mac", "请在 Mac 应用中登录") : undefined}
                    onClick={() => open(preset ? {
                      provider: "site", op: "add", preset: key, origin: preset.origin,
                      auth: preset.auth, method: preset.issuer ? "oauth" : "token",
                    } : { provider: key, op: "add" })}>
                    <Icon size={16} />
                    {preset?.name || name(key)}
                    <ChevronRight size={14} />
                  </button>
                );
              })}
              {category && (
                <button type="button" data-account-service={"custom-" + category}
                  onClick={() => open({ provider: "site", op: "add", category, method: "token" })}>
                  <Plus size={16} />
                  {customService(category)}
                  <ChevronRight size={14} />
                </button>
              )}
            </div>
          </section>
        ))}
        <p className="permission-note">
          {info.desktop
            ? l("Enter passwords and verification codes only on the official site.", "密码和验证码只在官网填写。")
            : l("Website sign-in and Keychain storage require Atlas for Mac. Tokens here last until the service stops.",
                "网页登录和钥匙串保存需使用 Mac 应用。当前服务停止后，需重新连接 API。")}
        </p>
      </div>
    );
  }
  if (!current) return (
    <div ref={view} className="site-accounts">
      <div className="grant-heading account-summary">
        <h3>{l("Accounts & permissions", "账号与授权")}</h3>
        <button type="button" className="grant-save" disabled={!!busy}
          onClick={() => { open(null); setChoosing(true); }}>
          <Plus size={15} />{l("Add account", "添加账号")}
        </button>
      </div>
      {!groups.length && <p className="permission-note">
        {l("Connect a website or service and choose what AI can do.", "连接网站或服务后，可为每个账号设置 AI 权限。")}
      </p>}
      {error && <p role="alert">{error}</p>}
      {[true, false].map((sites) => {
        const rows = groups.filter((g) => !!g.site === sites);
        if (!rows.length) return null;
        return (
          <section key={String(sites)}>
            <h3 className="account-title">
              {sites ? l("Sites", "已授权的网站") : l("Local & workspace", "本机与工作区")}{" "}
              <small>{rows.length}</small>
            </h3>
            {rows.map((g) => <GroupLink key={g.key} group={g} onOpen={() => navigate(g.key)} />)}
          </section>
        );
      })}
    </div>
  );
  return (
    <div ref={view} className="site-accounts">
      <div className="grant-heading permission-detail-heading">
        <button type="button" onClick={() => navigate("")}>
          <ArrowLeft size={15} />{l("Back", "返回")}
        </button>
        <h3 dir="auto">{current.title}</h3>
      </div>
      {error && <p role="alert">{error}</p>}
      {current.accounts.map((row: Row) => {
        const { id, provider, policy, scope, origin, method, state, login } =
          row;
        const Icon = accountIcon(row);
        const connecting = state === "login",
          web = method === "browser",
          offline = state === "desktop" || row.inactive;
        const title =
          row.label ||
          info.presets?.[row.preset]?.name ||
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
                : method === "oauth"
                  ? l("Authorized", "已授权")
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
                {method === "token" && provider === "site" ? tokenLabel(row.auth) : methodLabel(method)} · {scopes()[scope]} ·{" "}
                {accountPolicy(row) === "ask" && current.grants.some((g) => g.account === id)
                  ? l("Ask for other actions", "其余操作询问") : permissions()[accountPolicy(row)]}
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
                    <Pencil size={15} />{l("Edit permissions", "管理权限")}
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
      <SavedPermissions key={current.key} group={current} busy={!!busy} forget={(rows) => {
        if (!rows.length) return;
        const first = rows[0];
        if (first.policy && first.policy !== "allow") return change(first, "rule");
        return change({ id: first.id, ids: rows.map((g) => g.id) }, "forget");
      }} />
    </div>
  );
}
