import React, { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { api, Button, Field, Row } from "./shared";
import { t } from "./locale";

type Kind = "cli" | "api";
type Choice = { id: string; name: string; target: string; wire: string };
type Group = { id: string; name: string; options: Choice[] };
const cli = (id: string, name: string, target: string, wire: string) => ({ id, name, target, wire });

const commands: Group[] = [
  { id: "auto", name: "自动识别", options: [cli("auto", "按程序名识别", "", "")] },
  { id: "openai", name: "OpenAI", options: [
    cli("codex", "Codex App Server", "codex", "codex app-server · JSON-RPC / stdio"),
    cli("codex-exec", "Codex Exec JSONL", "codex", "codex exec --json · JSONL"),
  ] },
  { id: "google", name: "Google", options: [
    cli("gemini-cli", "Gemini CLI (ACP)", "gemini", "gemini --acp · ACP / stdio"),
    cli("agy", "Antigravity CLI (ACP)", "agy", "agy acp · ACP / stdio"),
  ] },
  { id: "anthropic", name: "Anthropic", options: [
    cli("claude-cli", "Claude Code (Stream JSON)", "claude", "claude -p · stream-json / stdio"),
  ] },
  { id: "alibaba", name: "Alibaba", options: [cli("qwen", "Qwen Code (ACP)", "qwen", "qwen --acp · ACP / stdio")] },
  { id: "opencode", name: "OpenCode", options: [cli("opencode", "OpenCode (ACP)", "opencode", "opencode acp · ACP / stdio")] },
  { id: "other", name: "其他或兼容服务", options: [
    cli("acp", "ACP (stdio)", "", "ACP / stdio"),
  ] },
];
const routes = {
  openai: ["OpenAI Chat Completions", "/chat/completions"],
  responses: ["OpenAI Responses", "/responses"],
  anthropic: ["Anthropic Messages", "/messages"],
  google: ["Gemini generateContent", "/models/{model}:generateContent"],
  ollama: ["Ollama Chat", "/api/chat"],
};
const route = (id: keyof typeof routes, target = ""): Choice =>
  ({ id, name: routes[id][0], target, wire: "POST " + routes[id][1] });
const openai = "https://api.openai.com/v1";
const google = "https://generativelanguage.googleapis.com/v1beta";
const ollama = "http://127.0.0.1:11434";
const endpoints: Group[] = [
  { id: "openai", name: "OpenAI", options: [route("openai", openai), route("responses", openai)] },
  { id: "google", name: "Google", options: [route("google", google), route("openai", google + "/openai")] },
  { id: "anthropic", name: "Anthropic", options: [route("anthropic", "https://api.anthropic.com/v1")] },
  { id: "deepseek", name: "DeepSeek", options: [
    route("openai", "https://api.deepseek.com"), route("anthropic", "https://api.deepseek.com/anthropic/v1"),
  ] },
  { id: "ollama", name: "Ollama", options: [route("ollama", ollama), route("openai", ollama + "/v1"), route("responses", ollama + "/v1")] },
  { id: "other", name: "其他或兼容服务", options: [
    route("openai"), route("responses"), route("anthropic"), route("google"), route("ollama"),
  ] },
];

const commandOptions = commands.flatMap(g => g.options);
const acpFlags: Record<string,string> = {
  "acp-command":"acp", "acp-flag":"--acp", "acp-legacy":"--experimental-acp",
};
export const isCli = (row: Row) => commandOptions.some(o => o.id === row.protocol);
export function cliChoice(row: Row) {
  if (row.protocol && row.protocol !== "acp") return row.protocol;
  const file = (row.path || row.cli_path || "").split("/").pop();
  const flag = row.cli_args?.[0];
  if (row.protocol === "acp") {
    if (flag === "acp" && ["agy", "opencode"].includes(file)) return file;
    if (flag === "--acp" && file === "qwen") return "qwen";
    return "acp";
  }
  return commandOptions.find(o => o.id === row.id || o.target === file)?.id || "auto";
}
export function protocolName(row: Row) {
  if (isCli(row)) return commandOptions.find(o => o.id === cliChoice(row))?.name || row.protocol;
  return routes[row.protocol as keyof typeof routes]?.[0] || row.protocol;
}

export function ProtocolFields({ kind, protocol, provider, target, disabled, select }: {
  kind: Kind; protocol: string; provider?: string; target: string; disabled: boolean;
  select: (id: string, vendor: string, target: string) => void;
}) {
  const groups = kind === "cli" ? commands : endpoints;
  const group = groups.find(g => g.id === provider && g.options.some(p => p.id === protocol))
    || groups.find(g => g.options.some(p => p.id === protocol)) || groups[0];
  const current = group.options.find(p => p.id === protocol) || group.options[0];
  function choose(vendor: Group, next: Choice) {
    const preset = !target || target === current.target;
    const file = target.split("/").pop();
    const replace = kind === "cli"
      ? next.target && file !== next.target && (preset || commandOptions.some(o => o.target === file))
      : preset || (vendor !== group && !!next.target);
    select(next.id, vendor.id, replace ? next.target : target);
  }
  const label = (name: string) => /[\u4e00-\u9fff]/.test(name) ? t(name) : name;
  return <>
    <Field name="厂商">
      <select className="protocol-vendor" disabled={disabled} value={group.id}
        onChange={e => {
          const vendor = groups.find(g => g.id === e.target.value)!;
          choose(vendor, vendor.options[0]);
        }}>
        {groups.map(g => <option key={g.id} value={g.id}>{label(g.name)}</option>)}
      </select>
    </Field>
    <Field name="协议">
      <select className="protocol-select" translate="no" value={current.id}
        title={label(current.name)} disabled={disabled || group.id === "auto"}
        onChange={e => choose(group, group.options.find(p => p.id === e.target.value)!)}>
        {group.options.map(p => <option key={p.id} value={p.id}>{label(p.name)}</option>)}
      </select>
    </Field>
  </>;
}

type Found = { protocol: string; url?: string };
export function ProtocolCheck({ kind, target, protocol, disabled, select, refresh = 0, saved = false }: {
  kind: Kind; target: string; protocol: string; disabled: boolean;
  refresh?: number; saved?: boolean;
  select?: (id: string, vendor: string, target: string) => void;
}) {
  const [busy, loading] = useState(false);
  const [results, update] = useState<Found[] | null>(null);
  const [failure, fail] = useState("");
  const request = React.useRef<AbortController | null>(null);
  useEffect(() => {
    update(null);
    fail("");
    loading(false);
    return () => request.current?.abort();
  }, [target]);
  useEffect(() => {
    if (refresh && target) void scan();
  }, [refresh]);
  const current = kind === "cli" ? commandOptions.find(o => o.id === protocol)
    : route(protocol as keyof typeof routes);
  async function scan() {
    request.current?.abort();
    const job = new AbortController();
    request.current = job;
    loading(true);
    fail("");
    update(null);
    try {
      const body = kind === "cli" ? { kind, command: target } : { kind, url: target };
      const data = await api("chat/protocols/probe", "PUT", body, job.signal);
      if (!job.signal.aborted) update(data.items);
    } catch (error) {
      if (!job.signal.aborted) fail(error.message);
    } finally {
      if (!job.signal.aborted) loading(false);
    }
  }
  return <div className="protocol-check">
    <div>
      <code translate="no">{current?.wire}</code>
      <Button disabled={disabled || busy || !target.trim()} onClick={scan}
        title={t(kind === "cli" ? "只运行所选可信程序的帮助命令" : "读取公开的接口说明，不发送密钥")}>
        <RefreshCw size={13} className={busy ? "cx-spin" : ""} />{t("检测协议")}
      </Button>
    </div>
    <div aria-live="polite">
      {failure && <span className="error">{failure}</span>}
      {results && !results.length && t("未发现公开的协议说明，可手动选择并测试连接。")}
      {saved && !!results?.length && <span className="protocol-note">{t(select ?
        "选择其他协议将新建连接，当前连接保持不变。" : "先保存或取消同类草稿，才能添加其他协议。")}</span>}
      {results?.map(item => {
        const groups = kind === "cli" ? commands : endpoints;
        const flag = kind === "cli" && acpFlags[item.protocol];
        const id = flag ? "acp" : item.protocol;
        const address = flag ? target.replace(/\s+(?:acp|--(?:experimental-)?acp|--stdio)(?: --stdio)?$/, "") + " " + flag : item.url || target;
        const vendor = groups.find(g => g.options.some(o => o.id === id && (!item.url || o.target === item.url)))
          || groups[groups.length - 1];
        const name = vendor.options.find(o => o.id === id)?.name;
        const selected = protocol === id && address === target;
        return <button type="button" className="protocol-match" key={item.protocol + item.url}
          disabled={disabled || !select || (saved && selected)} aria-pressed={selected} onClick={() => select?.(id, vendor.id, address)}>
          <b translate="no">{name}</b>
          {(flag || item.url) && <code translate="no">{flag || item.url}</code>}
        </button>;
      })}
    </div>
  </div>;
}
