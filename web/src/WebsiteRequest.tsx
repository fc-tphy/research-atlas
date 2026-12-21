import React, { useState } from "react";
import { ExternalLink, KeyRound, FileText } from "lucide-react";
import { t } from "./locale";
import { api } from "./shared";
import "./avatarAlerts.css";

export function WebsiteRequest({ id, request, done, fail }: any) {
  const [choice, setChoice] = useState<"excerpt" | "bearer" | null>(null);
  const [busy, setBusy] = useState(false);
  const [value, setValue] = useState("");
  const secure = request.bearer === true && request.url.startsWith("https://");
  function choose(mode: typeof choice) {
    setValue("");
    setChoice(choice === mode ? null : mode);
  }
  async function send(action: string) {
    if (busy) return;
    setBusy(true);
    try {
      const input = choice && action === choice ? { value: value.trim() } : {};
      if (action === "bearer") setValue("");
      await api("approvals/" + id + "/website", "PUT", { action, ...input });
      window.dispatchEvent(new Event("atlas:approval-change"));
      done();
    } catch (error) {
      fail(error.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="rs-request website-request">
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
      <details open={choice === "bearer"}>
        <summary>
          {t("查看请求地址")}
          {request.status !== 200 && " · HTTP " + request.status}
        </summary>
        <code translate="no">{request.url}</code>
      </details>
      <small>
        {t(
          secure
            ? "可在网站上登录，再提供获准分享的内容。Atlas 不会读取浏览器的登录状态。"
            : "可以跳过此页，或在浏览器中打开后提供允许分享的摘录。无需填写登录信息。",
        )}
      </small>
      <div>
        <button
          disabled={busy}
          aria-pressed={choice === "excerpt"}
          onClick={() => choose("excerpt")}
        >
          <FileText size={13} />
          {t("提供摘录")}
        </button>
        {secure && (
          <button
            disabled={busy}
            aria-pressed={choice === "bearer"}
            onClick={() => choose("bearer")}
          >
            <KeyRound size={13} />
            {t("一次性授权")}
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
            {t(
              "仅使用此网站签发的 Bearer 令牌。只向上面的网址发送一次，不跟随重定向。模型会收到网页内容。请勿填写密码、验证码或 Cookie。",
            )}
          </small>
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
      <div>
        <button
          className="rs-request-allow"
          disabled={busy || (!!choice && !value.trim())}
          onClick={() => send(choice || "retry")}
        >
          {t(
            busy
              ? "正在提交…"
              : choice === "excerpt"
                ? "发送摘录"
                : choice === "bearer"
                  ? "授权读取一次"
                  : "重试访问",
          )}
        </button>
        <button disabled={busy} onClick={() => send("skip")}>
          {t("跳过此页")}
        </button>
      </div>
    </section>
  );
}
