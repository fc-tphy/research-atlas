import React, { useState } from "react";
import { t, localeTag } from "./locale";
import { Row, stamp } from "./shared";

export const dollars = (n: number) =>
  "$" + Number(n).toLocaleString("en-US", { maximumFractionDigits: 10 });

const tokens = (n: number) => n.toLocaleString(localeTag());
function Counts({ title, value }: { title: string; value?: Row }) {
  if (!value) return null;
  return (
    <div className="cx-counts">
      <b>{t(title)}</b>
      {[
        ["输入", value.inputTokens ?? value.prompt_tokens],
        [
          "其中缓存读取",
          value.cachedInputTokens ?? value.prompt_tokens_details?.cached_tokens,
        ],
        [
          "其中缓存写入",
          value.cacheWriteInputTokens ??
            value.prompt_tokens_details?.cache_write_tokens,
        ],
        ["输出", value.outputTokens ?? value.completion_tokens],
        [
          "其中推理",
          value.reasoningOutputTokens ??
            value.completion_tokens_details?.reasoning_tokens,
        ],
        ["合计", value.totalTokens ?? value.total_tokens],
      ]
        .filter(([, n]) => typeof n === "number")
        .map(([label, n]) => (
          <React.Fragment key={label}>
            <span>{t(label)}</span>
            <span>{tokens(n)}</span>
          </React.Fragment>
        ))}
    </div>
  );
}

function TurnUsage({ run }: { run: Row }) {
  const u = run.usage,
    bill = run.cost;
  if (run.backend === "api") {
    if (!bill && !u) return <small>{t("此轮暂无用量记录")}</small>;
    const label =
      bill?.status === "local_cache"
        ? t("本地缓存") + " · $0"
        : typeof bill?.usd === "number"
          ? t("API 估算") + " " + dollars(bill.usd)
          : t(
              bill?.status === "price_unavailable"
                ? "模型费率未知"
                : bill?.status === "usage_unavailable"
                  ? "API 未返回完整用量"
                  : "费用未记录",
            );
    return (
      <details className="cx-usage">
        <summary>{label}</summary>
        <span translate="no" title={bill?.model || run.model}>{bill?.model && bill.model !== run.model ? bill.model : run.model_label || run.model}</span>
        <Counts title={t("本次 API 调用")} value={bill?.usage || u} />
        {bill?.input_rate != null && (
          <small>
            {t("每百万 token")} · {t("输入")} {dollars(bill.input_rate)}
            {bill.cached_rate != null && (
              <>
                {" "}
                · {t("缓存读取")} {dollars(bill.cached_rate)}
              </>
            )}{" "}
            · {t("输出")} {dollars(bill.output_rate)}
          </small>
        )}
        {bill?.rate_source === "custom" ? (
          <small>{t("使用自填费率")}</small>
        ) : (
          bill?.rate_source && (
            <small>
              <a href={bill.rate_source} target="_blank" rel="noreferrer">
                {t("OpenAI 标准定价")}
              </a>{" "}
              · {bill.rate_date}
            </small>
          )
        )}
      </details>
    );
  }
  if (run.operation === "compact" && !run.turn_usage?.totalTokens)
    return <small>{t("CLI 未单独报告压缩用量")}</small>;
  if (!u?.last && !u?.total) return <small>{t("此轮暂无用量记录")}</small>;
  const turn = run.turn_usage;
  return (
    <details className="cx-usage">
      <summary>
        {turn?.totalTokens != null
          ? t("本轮用量") + " · " + tokens(turn.totalTokens) + " tokens"
          : t("CLI 用量")}
      </summary>
      <Counts title={t("本轮用量")} value={turn} />
      <Counts title={t("最近一次模型调用")} value={u.last} />
      <Counts title={t("CLI 会话累计")} value={u.total} />
      {u.modelContextWindow > 0 && (
        <small>
          {t("上下文窗口")} · {tokens(u.modelContextWindow)} tokens
        </small>
      )}
    </details>
  );
}

export function ConversationUsage({ turns }: { turns: Row[] }) {
  const [selected, setSelected] = useState("");
  const choices = turns
    .map((run, index) => ({
      run,
      label: t("第 {n} 轮").replace("{n}", String(index + 1)),
    }))
    .filter(({ run }) => run.backend === "api" || run.backend === "codex")
    .reverse();
  const current = choices.find(({ run }) => run.id === selected) || choices[0];
  if (!current) return null;
  return (
    <section className="cx-conversation-usage">
      <label>
        {t("对话用量")}
        <select
          aria-label={t("选择对话轮次")}
          value={current.run.id}
          onChange={(e) => setSelected(e.target.value)}
        >
          {choices.map(({ run, label }) => (
            <option key={run.id} value={run.id}>
              {label} · {run.prompt.slice(0, 36)}
            </option>
          ))}
        </select>
      </label>
      <TurnUsage key={current.run.id} run={current.run} />
    </section>
  );
}

export function AccountLimits({ cli }: { cli?: Row }) {
  const limits = Object.entries(cli?.limits || {}) as [string, Row][];
  if (!limits.length) return <small>{t("CLI 尚未提供额度数据")}</small>;
  return (
    <div className="cx-limits">
      {limits.map(([id, item]) => (
        <div key={id}>
          <b translate="no">
            {item.limitName || id}
            {item.planType ? " · " + item.planType : ""}
          </b>
          {(["primary", "secondary"] as const).map((k) => {
            const w = item[k];
            if (!w) return null;
            const mins = w.windowDurationMins;
            const period = !mins
              ? t(k === "primary" ? "主要额度" : "次要额度")
              : mins % 1440 === 0
                ? mins / 1440 + t("天")
                : mins % 60 === 0
                  ? mins / 60 + t("小时")
                  : mins + t("分钟");
            return (
              <div className="cx-quota" key={k}>
                <span>{period}</span>
                <span>
                  {t("已用")} {w.usedPercent}%
                </span>
                <progress value={w.usedPercent} max={100} aria-label={period} />
                {w.resetsAt > 0 && (
                  <small>
                    {t("重置")} · {stamp(w.resetsAt)}
                  </small>
                )}
              </div>
            );
          })}
          {item.credits && (
            <small>
              {t("可用点数")} ·{" "}
              {item.credits.unlimited
                ? t("无限")
                : (item.credits.balance ?? "—")}
            </small>
          )}
        </div>
      ))}
      {cli?.updated && (
        <small>
          {t("最近同步")} · {stamp(cli.updated)}
        </small>
      )}
    </div>
  );
}
