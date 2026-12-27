import React, { useEffect, useState } from "react";
import { Check, ChevronDown, CircleAlert, RefreshCw, Route, Sparkles } from "lucide-react";
import { t } from "./locale";
import { api, Busy, Button, ErrorLine, Field, Row } from "./shared";

const modes = { system: "跟随系统代理", manual: "手动代理", direct: "直连" };
type Mode = keyof typeof modes;
type Policy = { mode: Mode; proxy: string; https_only: boolean };
type Info = { policy: Policy; targets: Row[]; local: string[]; active: Record<string, string>; saved_local: string[]; background: string };

function splitProxy(value: string) {
  const match = value.trim().match(/^((?:https?:\/\/)?(?:\[[^\]]+\]|[^:/\s]+)):(\d+)\/?$/i);
  return match ? [match[1].replace(/^http:\/\//i, ""), match[2]] : [value, ""];
}

const routeName = (item: Policy) =>
  item.mode === "manual" ? item.proxy : t(modes[item.mode]);

const suggestedAddress = (info: Info) => info.policy.proxy || info.local[0] || info.saved_local[0] || "";

function SystemProxy({ info }: { info: Info }) {
  const addresses = new Map<string, string[]>();
  for (const [protocol, address] of Object.entries(info.active)) {
    const protocols = addresses.get(address) || [];
    protocols.push(protocol.toUpperCase());
    addresses.set(address, protocols);
  }
  return <details className="network-proxy">
    <summary>
      <ChevronDown size={14} aria-hidden="true" />
      {addresses.size ? t("系统代理详情") : info.local.length ? t("检测到本机代理") : t("未检测到本机代理")}
      {addresses.size === 1 && <code translate="no">{[...addresses.keys()][0]}</code>}
    </summary>
    <div>
      {Array.from(addresses, ([url, protocols]) => <div key={url} translate="no">
        {protocols.join(" / ")} <code>{url}</code>
      </div>)}
      {!addresses.size && !!info.local.length && <code translate="no">{info.local.join(" · ")}</code>}
      {info.saved_local.length ? <>
        {t("系统当前未报告代理。自动修复可测试 Mac 保存的地址，连通后会保存为手动代理。")}{" "}
        <code translate="no">{info.saved_local.join(" · ")}</code>
      </> : t("每次新请求都读取系统的 HTTP(S) 代理。更换端口后无需重新填写。")}
    </div>
  </details>;
}

export function ModelNetwork({ preferred, rows, visible }: { preferred: string; rows: Row[]; visible: boolean }) {
  const [info, setInfo] = useState<Info>();
  const [target, setTarget] = useState("");
  const [mode, setMode] = useState<Mode>("system");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("");
  const [httpsOnly, setHttpsOnly] = useState(false);
  const [tryDirect, setTryDirect] = useState(false);
  const [busy, setBusy] = useState("");
  const [repairFeedback, setRepairFeedback] = useState(false);
  const [report, setReport] = useState<Row>();
  const [error, setError] = useState("");
  const [revision, refresh] = useState(0);
  const rowKey = JSON.stringify([revision, rows.map(r => [r.id, r.label, r.url, r.protocol])]);
  const [loaded, setLoaded] = useState("");
  const scanning = visible && !busy && loaded !== rowKey;

  function fillAddress(value: string) {
    const [ip, number] = splitProxy(value);
    setHost(ip);
    setPort(number);
  }

  function loadPolicy(data: Info) {
    setInfo(data);
    setMode(data.policy.mode);
    fillAddress(suggestedAddress(data));
    setHttpsOnly(data.policy.https_only);
    setTryDirect(false);
  }

  useEffect(() => {
    if (!scanning) return;
    const controller = new AbortController();
    setRepairFeedback(false);
    setError("");
    setReport(undefined);
    api("chat/network", "GET", undefined, controller.signal).then((data: Info) => {
      if (controller.signal.aborted) return;
      // Rediscovering system routes should not replace a manual draft.
      const previous = info?.policy;
      if (previous && previous.mode === data.policy.mode && previous.proxy === data.policy.proxy &&
          previous.https_only === data.policy.https_only) {
        setInfo(data);
        const [oldHost, oldPort] = splitProxy(suggestedAddress(info));
        if (host === oldHost && port === oldPort) fillAddress(suggestedAddress(data));
      } else loadPolicy(data);
      setTarget(current => data.targets.find(r => r.id === current)?.id ||
        data.targets.find(r => r.id === preferred)?.id ||
        data.targets.find(r => r.id === data.background)?.id || data.targets[0]?.id || "");
    }).catch(e => { if (!controller.signal.aborted) setError(e.message); })
      .finally(() => { if (!controller.signal.aborted) setLoaded(rowKey); });
    return () => controller.abort();
  }, [rowKey, preferred, scanning]);

  useEffect(() => {
    if (!busy && info?.targets.some(r => r.id === preferred) && preferred !== target) {
      setTarget(preferred);
      setReport(undefined);
      setError("");
    }
  }, [preferred]);

  const destination = info?.targets.find(r => r.id === target);
  const background = rows.find(r => r.id === info?.background);
  const manual = mode === "manual";
  const pending = !!busy || scanning;
  const ready = !pending && !!destination && (!manual || (!!host.trim() && !!port));
  const canReset = info && (info.policy.mode !== "system" || info.policy.https_only);

  function clearResult() {
    setReport(undefined);
    setError("");
  }

  async function run(action: "test" | "save" | "repair" | "reset") {
    if (!info || pending) return;
    setBusy(action);
    setRepairFeedback(action === "repair");
    clearResult();
    try {
      const ip = host.trim();
      const addr = ip.includes(":") && !ip.includes("://") && !ip.startsWith("[") ? "[" + ip + "]" : ip;
      const data = await api("chat/network", "PUT", {
        action, previous: info.policy, target, mode, proxy: manual ? addr + ":" + port : "",
        https_only: action === "repair" || httpsOnly, try_direct: tryDirect,
      });
      if (data.saved) loadPolicy({ ...info, policy: data.policy });
      setReport(data);
    } catch (e: any) { setError(e.message); }
    finally { setBusy(""); }
  }

  // Put progress and results below the action that started the check.
  const feedback = <>
    <ErrorLine text={error} />
    <div role="status" aria-live="polite">
      {!!busy && <div className="network-progress"><RefreshCw size={14} className="cx-spin" />{t("正在检测，可继续使用其他功能…")}</div>}
      {report && <div className="network-results">
        <strong>{t(report.saved ? report.advisor === "local" ? "后台模型不可用，已根据本机检测保存" :
          report.advisor === "model" ? "已保存后台 AI 选择的线路" : "已保存" :
          report.checks.some((r: Row) => r.ok) ? "网络可达，未更改设置" : "连接失败，已保留原设置")}</strong>
        {report.checks.map((r: Row) => <div className="network-result" key={r.mode + r.proxy}>
          {r.ok ? <Check size={15} /> : <CircleAlert size={15} />}
          <span translate="no">{routeName(r as Policy)}</span>
          <small>{r.status ? "HTTP " + r.status + " · " + r.ms + " ms" :
            t(r.reason === "timeout" ? "检测超时" : r.reason === "proxy" ? "代理拒绝连接" : "无法建立安全连接")}</small>
        </div>)}
      </div>}
    </div>
  </>;

  return <section className="connection-editor network-repair" aria-busy={pending}>
    <div className="connection-heading">
      <h3>{t("网络修复")}</h3>
      <button type="button" className="network-refresh" disabled={pending}
        onClick={() => refresh(n => n + 1)}>
        <RefreshCw size={14} className={scanning ? "cx-spin" : ""} aria-hidden="true" />{t("重新检测")}
      </button>
    </div>
    {!info && (error ? <ErrorLine text={error} /> : <Busy />)}
    {info && <>
      <div className="network-current">
        <Route size={16} aria-hidden="true" />
        <span>{t("当前线路")}</span>
        <strong translate="no">{routeName(info.policy)}</strong>
        {info.policy.https_only && <span translate="no">Codex · HTTPS</span>}
        {canReset && <button type="button" disabled={pending} onClick={() => run("reset")}
          title={t("跟随系统代理，关闭 Codex 的 HTTPS 强制选项")}>{t("恢复默认")}</button>}
      </div>
      <fieldset disabled={pending} onChange={clearResult}>
        <div className="network-row">
          <label htmlFor="network-target">{t("检测目标")}</label>
          <div>
            <select id="network-target" value={target} title={destination?.origin} onChange={e => setTarget(e.target.value)}>
              {info.targets.map(r => <option key={r.id} value={r.id} translate="no">{r.label} · {r.origin}</option>)}
            </select>
            <small>{t("仅测试 HTTPS 连通性，不发送密钥或对话，不验证登录。")}</small>
          </div>
        </div>
        <div className="network-row">
          <span id="network-mode">{t("连接方式")}</span>
          <div>
            <div className="network-modes" role="group" aria-labelledby="network-mode">
              {(Object.keys(modes) as Mode[]).map(v => <button key={v} type="button" aria-pressed={v === mode}
                onClick={() => { if (mode !== v) { setMode(v); clearResult(); } }}>{t(modes[v])}</button>)}
            </div>
            {mode === "system" && <SystemProxy info={info} />}
            {manual && <>
              <div className="network-address">
                <Field name="代理 IP 或主机名">
                  <input value={host} spellCheck={false} autoComplete="off" placeholder="127.0.0.1"
                    onChange={e => {
                      const value = e.target.value;
                      if (splitProxy(value)[1]) fillAddress(value);
                      else setHost(value);
                    }} />
                </Field>
                <Field name="代理端口">
                  <input value={port} inputMode="numeric" placeholder="7890" onChange={e => setPort(e.target.value)} />
                </Field>
              </div>
              <small>{t("可直接粘贴 IP:端口 或 HTTP(S) 代理地址。请使用可信代理的 HTTP 或混合端口。")}</small>
            </>}
          </div>
        </div>
        <div className="network-row">
          <span id="network-codex" translate="no">Codex</span>
          <label className="network-switch preference-row">
            <span id="network-https">{t("使用 HTTPS")}<small>{t("减少 WebSocket 反复重连")}</small></span>
            <input type="checkbox" role="switch" aria-labelledby="network-codex network-https"
              checked={httpsOnly} onChange={e => setHttpsOnly(e.target.checked)} />
          </label>
        </div>
        <div className="network-actions">
          <small>{t("仅影响当前资料库的 API 和 CLI，下次请求生效。不修改系统代理。")}</small>
          <Button disabled={!ready} onClick={() => run("test")}>{t("测试连接")}</Button>
          <Button primary disabled={!ready} onClick={() => run("save")}>{t("测试并保存")}</Button>
        </div>
      </fieldset>
      {!repairFeedback && feedback}
      <details className="network-auto">
        <summary>
          <Sparkles size={16} aria-hidden="true" /><span>{t("自动修复")}</span>
          {background && <small>{t("后台连接")} · <span translate="no">{background.label}</span></small>}
          <ChevronDown size={15} aria-hidden="true" />
        </summary>
        <fieldset disabled={pending} onChange={clearResult}>
          <small>{t("后台 AI 仅收到匿名检测结果，可能使用少量额度。连不上模型时由本机选择。修复成功后保存线路并为 Codex 启用 HTTPS。")}</small>
          {mode !== "direct" && <label className="network-switch preference-row">
            <span>{t("有代理时也允许测试并选用直连")}</span>
            <input type="checkbox" role="switch" checked={tryDirect} onChange={e => setTryDirect(e.target.checked)} />
          </label>}
          <Button disabled={!ready} onClick={() => run("repair")}>{t("后台 AI 修复并保存")}</Button>
        </fieldset>
      </details>
      {repairFeedback && feedback}
    </>}
  </section>;
}
