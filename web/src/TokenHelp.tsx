import React from "react";
import { currentLanguage, t } from "./locale";

export function TokenHelp({auth, accounts = false}: {auth:string; accounts?:boolean}) {
  const zh = currentLanguage() === "zh";
  const header = {bearer:"Authorization: Bearer", "x-api-key":"X-API-Key", "private-token":"PRIVATE-TOKEN"}[auth];
  return <>
    <small>
      {auth === "none" ? (zh
        ? "公开内容通常无需令牌。需要账号时，可先连接网站，再重新发起请求。"
        : "Public content usually needs no token. For private content, connect the account first, then retry.")
        : auth === "git-token" ? (zh
        ? "在托管平台的账号设置中创建个人访问令牌，只勾选本次需要的仓库和权限。请勿填写登录密码。"
        : "Create a personal access token in the hosting account’s settings. Limit it to the required repositories and permissions. Never use your password.")
        : (zh
        ? "先核对目标网站，在该网站的开发者设置中创建仅含所需权限的令牌。按其 API 文档选择认证方式，只粘贴令牌值，不含前缀。"
        : "Check the destination. Create a limited token in that site’s developer settings. Match the method to its API documentation and paste only the token, without a prefix.")}
      {header && <><br/>{zh ? "Atlas 自动添加请求头 " : "Atlas adds the header "}<code>{header}</code></>}
    </small>
    {accounts && <button type="button" onClick={() => window.dispatchEvent(new Event("atlas:open-site-access"))}>
      {t("前往账号与网站")}
    </button>}
  </>;
}

export const tokenMethods = ["bearer", "x-api-key", "private-token", "token", "basic", "basic-key", "header", "query"];
export function tokenLabel(key:string) {
  const zh = currentLanguage() === "zh";
  return ({
    none: zh ? "不使用令牌" : "No token",
    "git-token": "HTTPS · Personal access token",
    bearer: "Bearer",
    "x-api-key": "X-API-Key",
    "private-token": "PRIVATE-TOKEN",
    token: "Authorization · Token",
    basic: zh ? "Basic · 用户名和令牌" : "Basic · Username and token",
    "basic-key": zh ? "Basic · 令牌作为用户名" : "Basic · Token as username",
    header: zh ? "自定义请求头" : "Custom header",
    query: zh ? "网址参数" : "Query parameter",
  })[key] || key;
}

export function TokenOptions({auth, options, onChange, field}: {
  auth:string;
  options:Record<string,string>;
  onChange:(value:Record<string,string>)=>void;
  field?:string;
}) {
  const zh = currentLanguage() === "zh";
  const input = (key:string, title:string, placeholder:string) => (
    <label>{title}
      <input dir="ltr" autoComplete="off" spellCheck={false} required={key==="field"}
        value={options[key] || ""} placeholder={placeholder}
        onChange={(e)=>onChange({...options,[key]:e.target.value})} />
    </label>
  );
  if (auth==="basic") return input("username",zh?"用户名或账号 ID":"Username or account ID",zh?"按网站要求填写，可留空":"Optional, as required by the service");
  if (auth==="basic-key") return <small>{zh?"以令牌作为用户名，密码留空。":"Uses the token as the username and leaves the password empty."}</small>;
  if (auth==="header") return <div className="grant-pair">
    {input("field",zh?"请求头名称":"Header name","Authorization")}
    {input("scheme",zh?"前缀（可选）":"Prefix (optional)","ApiKey")}
  </div>;
  if (auth==="query") return <>
    {!field && input("field",zh?"参数名":"Parameter name","api_key")}
    <small>{zh?"令牌会随网址发送，可能被网站日志记录。仅在服务要求时使用。":"Tokens in URLs can appear in server logs. Only use this when required by the service."}</small>
  </>;
  return null;
}
