import { ApprovalScope } from "./ApprovalScope";
import React, { useState } from "react";
import {
  ExternalLink,
  KeyRound,
  FileText,
  ArrowRight,
  Globe,
} from "lucide-react";
import { currentLanguage, t } from "./locale";
import { api } from "./shared";
import "./avatarAlerts.css";

export function WebsiteRequest({ id, request, done, fail }: any) {
  const [choice, setChoice] = useState<"excerpt" | "bearer" | null>(null);
  const [scope, setScope] = useState("once");
  const zh = currentLanguage() === "zh";
  const [busy, setBusy] = useState(false);
  const [value, setValue] = useState("");
  const [opened, setOpened] = useState(!!request.opened);
  const [notice, setNotice] = useState("");
  const manual = !!request.verification && request.desktop;
  const inWindow = opened || !!request.opened;
  const read = !request.browser_action || ["open", "read"].includes(request.method);
  const secure = request.bearer === true && request.url.startsWith("https://");
  function choose(mode: typeof choice) {
    setValue("");
    setNotice("");
    setChoice(choice === mode ? null : mode);
  }
  async function send(action: string) {
    if (busy) return;
    setBusy(true);
    setNotice("");
    try {
      const input = choice && action === choice ? { value: value.trim() } : {};
      if (action === "bearer") setValue("");
      const reply = await api("approvals/" + id + "/website", "PUT", {
        action,
        ...(action === "bearer" ? { scope } : {}),
        ...input,
      });
      if (reply?.opened) {
        setOpened(true);
        return;
      }
      window.dispatchEvent(new Event("atlas:approval-change"));
      done();
    } catch (error) {
      if (manual) setNotice(t(error.message));
      else fail(error.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      className={
        "rs-request website-request" + (manual ? " chat-verification" : "")
      }
    >
      {manual ? (
        <>
          <strong role="status">
            <Globe size={15} />
            {t("等待你完成网站验证")}
          </strong>
          <bdi translate="no">{request.domain}</bdi>
          <small>
            {t(
              request.verification === "redirect"
                ? "网站要求跳转到其他域名。请先核对登录页面。"
                : request.status === 403
                  ? "网站拒绝访问。请检查账号权限或完成人机验证。"
                  : request.status === 402
                    ? "此页可能需要订阅。请确认你有访问权限。"
                    : "网站需要你登录或完成验证。",
            )}
          </small>
        </>
      ) : (
        <>
          <strong>{t(secure ? "网站需要授权" : "暂时无法读取网页")}</strong>
          <a
            href={request.url}
            title={request.url}
            target="_blank"
            rel="noopener noreferrer"
          >
            <bdi translate="no">{request.domain}</bdi>
            <ExternalLink size={13} />
          </a>
        </>
      )}
      <details open={choice === "bearer"}>
        <summary>
          {t("查看请求地址")}
          {request.status !== 200 && " · HTTP " + request.status}
        </summary>
        <code translate="no">{request.url}</code>
      </details>
      {manual ? (
        <>
          <small>
            {t(
              "在验证窗口操作，回到原网站后，在这里点「已完成，继续」。不要在对话中输入密码或验证码。",
            )}
          </small>
          <small>
            {t(
              !read
                ? "只验证登录状态，不会重复点击或填写表单。"
                : request.browser_action
                  ? "继续后会将目标网页的可见内容提供给模型。"
                  : "此窗口仅用于本次验证，继续后会将目标网页的可见内容提供给模型。",
            )}
          </small>
          {notice && <small role="alert">{notice}</small>}
          {!choice && (
            <div>
              <button
                disabled={busy}
                className="rs-request-allow"
                onClick={() => send(inWindow ? "continue" : "open")}
              >
                {inWindow ? (
                  <ArrowRight size={14} />
                ) : (
                  <ExternalLink size={14} />
                )}
                {t(
                  busy
                    ? "正在验证…"
                    : inWindow
                      ? "已完成，继续"
                      : "打开验证窗口",
                )}
              </button>
              <button disabled={busy} onClick={() => send("skip")}>
                {t("跳过此页")}
              </button>
            </div>
          )}
        </>
      ) : (
        <small>
          {t(
            request.browser_action
              ? "请先在 Mac 版 Atlas 中打开此对话完成验证。"
              : secure
                ? "可在网站上登录，再提供获准分享的内容。Atlas 不会读取浏览器的登录状态。"
                : "可以跳过此页，或在浏览器中打开后提供允许分享的摘录。无需填写登录信息。",
          )}
        </small>
      )}
      <div>
        {manual && inWindow && !choice && (
          <button disabled={busy} onClick={() => send("open")}>
            <ExternalLink size={13} />
            {t("返回验证窗口")}
          </button>
        )}
        {read && (
          <button
            disabled={busy}
            aria-pressed={choice === "excerpt"}
            onClick={() => choose("excerpt")}
          >
            <FileText size={13} />
            {t("提供摘录")}
          </button>
        )}
        {manual && !request.browser_action && !choice && !inWindow && (
          <button disabled={busy} onClick={() => send("retry")}>
            {t("重试访问")}
          </button>
        )}
        {secure && (
          <button
            disabled={busy}
            aria-pressed={choice === "bearer"}
            onClick={() => choose("bearer")}
          >
            <KeyRound size={13} />
            {zh ? "令牌授权" : "Use access token"}
          </button>
        )}
      </div>
      {choice === "excerpt" && (
        <textarea
          maxLength={12000}
          rows={4}
          value={value}
          onChange={(e) => setValue(e.currentTarget.value)}
          aria-label={t("网页摘录")}
          placeholder={t("仅粘贴可以发给当前模型的内容，最多 12,000 字。")}
        />
      )}
      {choice === "bearer" && (
        <>
          <small>
            {zh
              ? "仅向上面的网址发送此网站签发的 Bearer 令牌，不跟随重定向。模型会收到网页内容。退出 Atlas 后需重新输入。请勿填写密码、验证码或 Cookie。"
              : "Use a Bearer token issued for this exact URL. No redirects. The model receives page content. Tokens expire when Atlas quits. Never enter passwords, verification codes or cookies."}
          </small>
          <ApprovalScope value={scope} onChange={setScope} disabled={busy} />
          <input
            autoComplete="off"
            spellCheck={false}
            type="password"
            aria-label={t("网站访问令牌")}
            placeholder={t("网站访问令牌")}
            value={value}
            onChange={(e) => setValue(e.currentTarget.value)}
            maxLength={4096}
          />
        </>
      )}
      {(!manual || choice) && (
        <div>
          <button
            className="rs-request-allow"
            disabled={
              busy ||
              (!!choice && !value.trim()) ||
              (!choice && !!request.browser_action)
            }
            onClick={() => send(choice || "retry")}
          >
            {t(
              busy
                ? "正在提交…"
                : choice === "excerpt"
                  ? "发送摘录"
                  : choice === "bearer"
                    ? scope === "once" ? "授权读取一次" : zh ? "允许并记住" : "Allow and remember"
                    : "重试访问",
            )}
          </button>
          <button disabled={busy} onClick={() => send("skip")}>
            {t("跳过此页")}
          </button>
        </div>
      )}
    </section>
  );
}
