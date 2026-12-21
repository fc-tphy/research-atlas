import React, { useId, useState } from "react";
import { ChartNoAxesColumn, RefreshCw } from "lucide-react";
import { api, Busy, Button, ErrorLine, Field, Row, useLoad } from "./shared";
import { localeTag, t } from "./locale";

export function UsageButton({
  open,
  limited,
  disabled,
  toggle,
}: {
  open: boolean;
  limited: boolean;
  disabled: boolean;
  toggle: () => void;
}) {
  return (
    <button
      type="button"
      className="connection-usage-link"
      aria-expanded={open}
      disabled={disabled}
      onClick={toggle}
      title={t("用量与预算")}
    >
      <ChartNoAxesColumn size={15} aria-hidden="true" />
      {t("用量与预算")}
      {limited && (
        <i aria-label={t("已启用用量限制")} title={t("已启用用量限制")} />
      )}
    </button>
  );
}

const rateFields = [
  ["monthly_usd", "月预算（美元）"],
  ["max_output_tokens", "单次最大输出 token"],
  ["input_rate", "每百万输入 token 的美元费率"],
  ["output_rate", "每百万输出 token 的美元费率"],
  ["cached_rate", "缓存输入费率（选填）"],
];

export function ConnectionUsage({
  connection,
  models,
  changed,
  wait,
}: {
  connection: string;
  models: Row[];
  changed: (enabled: boolean) => void;
  wait: (saving: boolean) => void;
}) {
  const url = "chat/connections/" + encodeURIComponent(connection) + "/usage";
  const [data, error, setData] = useLoad(() => api(url), [url]);
  const [draft, edit] = useState<Row | null>(null);
  const [pending, setPending] = useState(false);
  const [message, fail] = useState("");
  const list = useId();

  async function request(values?: Row) {
    if (values?.enabled === false) edit({ ...data.policy, enabled: false });
    setPending(true);
    wait(true);
    fail("");
    try {
      const result = values ? await api(url, "PUT", values) : await api(url);
      setData(result);
      changed(result.policy.enabled);
      edit(null);
    } catch (e: any) {
      if (values?.enabled === false) edit(draft);
      fail(e.message);
    } finally {
      wait(false);
      setPending(false);
    }
  }

  if (!data) return error ? <ErrorLine text={error} /> : <Busy />;
  const { policy, tokens, cost, month_utc } = data;
  const current = draft || policy;
  const money = current.unit === "usd" && !!cost;
  const count = (value?: number) =>
    value == null ? "—" : value.toLocaleString(localeTag());
  const dollars = (value: number) =>
    new Intl.NumberFormat(localeTag(), {
      style: "currency",
      currency: "USD",
      maximumFractionDigits: 6,
    }).format(value);
  const update = (values: Row) => {
    fail("");
    edit({ ...current, ...values });
  };
  const isActive = !!policy.enabled;
  const ceiling =
    isActive &&
    (policy.unit === "usd"
      ? dollars(Number(policy.monthly_usd))
      : count(policy.monthly_tokens) + " tokens");
  const messages = {
    pending: t("正在更新…"),
    active: isActive ? t("每月上限 {value}", { value: ceiling }) : "",
    draft: t("保存后生效"),
    tracking: t("仅统计用量，Atlas 不设上限。"),
  };
  const status = pending
    ? "pending"
    : isActive
      ? "active"
      : draft
        ? "draft"
        : "tracking";
  const tokenValue = tokens.totalTokens ?? (tokens.incomplete ? undefined : 0);
  const totalKnown =
    cost && (cost.metered_requests || (!cost.unpriced_requests && !tokenValue));
  function toggle() {
    fail("");
    if (isActive) {
      // Switching off must not require a valid model or a completed form.
      void request({ enabled: false });
    } else if (draft) {
      edit(null);
    } else {
      update({ enabled: true });
    }
  }
  return (
    <section className="connection-usage" aria-label={t("用量与预算")}>
      <header>
        <strong>{t("本月用量")}</strong>
        <small>{month_utc} UTC</small>
        <button
          type="button"
          title={t("刷新用量")}
          aria-label={t("刷新用量")}
          disabled={pending || !!draft}
          onClick={() => request()}
        >
          <RefreshCw size={13} aria-hidden="true" />
        </button>
      </header>
      <dl>
        <div>
          <dt>{t("总计")}</dt>
          <dd>
            {count(tokenValue)} <small>tokens</small>
          </dd>
        </div>
        <div>
          <dt>{t("输入")}</dt>
          <dd>{count(tokens.inputTokens)}</dd>
        </div>
        <div>
          <dt>{t("输出")}</dt>
          <dd>{count(tokens.outputTokens)}</dd>
        </div>
        {cost && (
          <div>
            <dt>{t("估算费用")}</dt>
            <dd>{totalKnown ? dollars(cost.estimated_usd) : "—"}</dd>
          </div>
        )}
      </dl>
      {tokens.incomplete && (
        <small>{t("部分请求未返回用量，仅统计已报告的 token。")}</small>
      )}
      {cost?.reserved_usd > 0 && (
        <small>
          {t("请求预留")} · {dollars(cost.reserved_usd)}
        </small>
      )}
      {cost?.unpriced_requests > 0 && (
        <small>
          {t("费用未知的请求")} · {cost.unpriced_requests}
        </small>
      )}
      <div className="preference-row">
        <div>
          <strong>{t("限制此连接的用量")}</strong>
          <small role="status" className="preference-messages">
            {Object.entries(messages).map(([id, text]) => (
              <span key={id} aria-hidden={id !== status}>
                {text}
              </span>
            ))}
          </small>
        </div>
        <input
          type="checkbox"
          role="switch"
          aria-label={t("限制此连接的用量")}
          checked={!!current.enabled}
          disabled={pending}
          onChange={toggle}
        />
      </div>
      {current.enabled && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (draft) void request(draft);
          }}
        >
          <fieldset disabled={pending}>
            {cost && (
              <Field name={t("限制方式")}>
                <select
                  value={current.unit}
                  onChange={(e) => update({ unit: e.target.value })}
                >
                  <option value="tokens">{t("每月 token 数")}</option>
                  <option value="usd">{t("每月费用（美元）")}</option>
                </select>
              </Field>
            )}
            {!money ? (
              <Field name={t("每月 token 上限")}>
                <input
                  type="number"
                  min={1}
                  step={1}
                  max={Number.MAX_SAFE_INTEGER}
                  required
                  value={current.monthly_tokens ?? ""}
                  onChange={(e) =>
                    update({
                      monthly_tokens: e.target.value
                        ? Number(e.target.value)
                        : "",
                    })
                  }
                />
              </Field>
            ) : (
              <>
                <Field name={t("计费模型")}>
                  <input
                    required
                    list={list}
                    translate="no"
                    autoComplete="off"
                    pattern={".*\\S.*"}
                    value={current.model || ""}
                    onChange={(e) => update({ model: e.target.value })}
                  />
                  <datalist id={list}>
                    {models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                      </option>
                    ))}
                  </datalist>
                </Field>
                {rateFields.map(([key, label]) => {
                  const output = key === "max_output_tokens",
                    cache = key === "cached_rate";
                  return (
                    <Field key={key} name={t(label)}>
                      <input
                        type="number"
                        required={!cache}
                        min={output ? 1 : 0}
                        max={
                          output
                            ? 100000
                            : cache && current.input_rate
                              ? current.input_rate
                              : 1000000
                        }
                        step={output ? 1 : "any"}
                        value={current[key] ?? ""}
                        onChange={(e) =>
                          update({
                            [key]:
                              output && e.target.value
                                ? Number(e.target.value)
                                : e.target.value,
                          })
                        }
                      />
                    </Field>
                  );
                })}
              </>
            )}
          </fieldset>
          <small>
            {t(
              money
                ? "按填写的费率预留费用。仅允许指定模型，余额不足时暂停新请求。"
                : "各模块的对话与后台任务共用此上限。达到后暂停新请求，已开始的请求可能超出上限。",
            )}
          </small>
          {draft && (
            <div className="preference-actions">
              <Button
                disabled={pending}
                onClick={() => {
                  edit(null);
                  fail("");
                }}
              >
                {t("取消")}
              </Button>
              <Button primary type="submit" disabled={pending}>
                {t(isActive ? "保存" : "保存并启用")}
              </Button>
            </div>
          )}
        </form>
      )}
      <ErrorLine text={message} />
    </section>
  );
}
