import React, { useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  FolderOpen,
  Minus,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Terminal,
  Network,
  Unplug,
  Trash2,
  X,
} from "lucide-react";
import {
  api,
  Busy,
  Button,
  ErrorLine,
  Field,
  Row,
  stamp,
} from "./shared";
import { t } from "./locale";
import { effortLabel } from "./chatDraft";
import { ConnectionUsage, UsageButton } from "./ConnectionUsage";
import { ModelNetwork } from "./ModelNetwork";
import {
  notifyConnections,
  useConnections,
  useModelCatalog,
} from "./modelCatalog";
import "./model-connections.css";

import { ProtocolCheck, ProtocolFields, cliChoice, isCli, protocolName } from "./ConnectionProtocol";

function apiOrigin(url: string) {
  try { return new URL(url).origin; } catch { return ""; }
}

function connectionState(c: Row) {
  if (!c.ready) return t(isCli(c) ? "未找到 CLI" : "需要密钥");
  if (c.check_failed) return t("检测失败");
  if (c.verified && c.count > c.verified)
    return t("已验证 {v} / {n}", { v: c.verified, n: c.count });
  if (c.count)
    return t(c.verified ? "已接入 {n} 个模型" : "已添加 {n} 个，待验证", {
      n: c.count,
    });
  if (c.checked_at) return t(isCli(c) ? "已连接，尚未添加模型" : "未添加模型");
  return t(isCli(c) ? "已找到 CLI" : "未检测");
}

const cliButtonId = "atlas-open-cli-picker";

function loginProvider(protocol: string) {
  if (protocol === "codex" || protocol === "codex-exec") return "OpenAI";
  if (protocol === "claude-cli") return "Claude";
  if (protocol === "gemini-cli" || protocol === "agy") return "Google";
  return "";
}

function authenticationError(problem: string) {
  return /请先登录|登录未完成|未登录|登录无效|authentication required|not (?:signed|logged) in|sign in (?:first|to)|no valid local sign-in/i.test(problem);
}

function LocalCliPicker({
  close,
  choose,
  initial,
}: {
  close: () => void;
  choose: (row: Row) => void;
  initial: Row;
}) {
  const [items, setItems] = useState<Row[] | null>(null);
  const [scan, rescan] = useState(0);
  const [pending, connect] = useState("");
  const [error, fail] = useState("");
  const [command, setCommand] = useState<string>(initial.url || "");
  const [protocol, setProtocol] = useState<string>(initial.protocol || "auto");
  const [label, setLabel] = useState("");
  const [tested, setTested] = useState<Row | null>(null);
  const [problem, setProblem] = useState("");
  const [profile, setProfile] = useState(false);
  const [auth, setAuth] = useState<Row | null>(null);
  const program = command.trim().replace(/\s+acp$/, "").replace(/^["']|["']$/g, "");
  const agy = ["auto", "agy", "acp"].includes(protocol) && /(^|\/)agy$/.test(program);
  const adjacent = agy && (auth?.has_profile || items?.some(item => item.path === program && item.has_profile));
  const profilePath = program.replace(/\/bin\/agy$/, "/profile");
  const signingIn = pending === "login";
  const selected = protocol === "auto" ? cliChoice({path: program}) : protocol;
  const loginVendor = loginProvider(agy ? "agy" : selected);
  const loginCommand = loginVendor === "OpenAI" ? "codex login" : loginVendor === "Claude" ? "claude auth login"
    : agy ? "agy" : selected === "gemini-cli" ? "gemini"
    : selected === "qwen" || selected === "opencode" ? selected : "";
  const needsLogin = !!auth?.sign_in || authenticationError(problem);
  const probe = useRef<AbortController | null>(null);
  useEffect(() => () => probe.current?.abort(), []);

  function resetTest() {
    setTested(null);
    setProblem("");
    setAuth(null);
    setProfile(false);
  }

  function chooseProtocol(id: string, _vendor: string, path: string) {
    resetTest();
    if (id !== selected) setLabel(own => items?.some(item => item.label === own && item.path === program) ? '' : own);
    setProtocol(id);
    setCommand(path);
  }

  async function browse() {
    connect("browse");
    try {
      const result = await api(
        "research-space/choose-runtime-file",
        "POST",
        {},
      );
      if (result.path) {
        resetTest();
        setCommand(result.path);
      }
    } catch (e) {
      setProblem(e.message);
    } finally {
      connect("");
    }
  }

  async function test(signIn = false) {
    if (pending || !command.trim()) return;
    setTested(null);
    setProblem("");
    connect(signIn ? "login" : "test");
    const controller = new AbortController();
    probe.current = controller;
    try {
      const result = await api(
        "chat/local-clis/manual/test",
        "PUT",
        { command: command.trim(), protocol, ...(profile ? {use_profile: true} : {}),
          ...(signIn ? {sign_in: true} : {}) },
        controller.signal,
      );
      if (!controller.signal.aborted) {
        setTested(result);
        setAuth(current => current && {has_profile: current.has_profile});
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        setProblem(e.message);
        setAuth(current => ({has_profile: current?.has_profile, ...e.data?.context}));
      }
    } finally {
      probe.current = null;
      connect("");
    }
  }

  async function add() {
    if (!tested || pending) return;
    connect("add");
    setProblem("");
    try {
      const row = await api("chat/local-clis/manual/add", "PUT", {
        token: tested.token,
        label: label.trim(),
      });
      choose(row);
      notifyConnections();
    } catch (e) {
      if (e.status === 409) setTested(null);
      setProblem(e.message);
    } finally {
      connect("");
    }
  }

  useEffect(() => {
    const request = new AbortController();
    setItems(null);
    fail("");
    api("chat/local-clis", "GET", undefined, request.signal)
      .then((result) => {
        if (!request.signal.aborted) setItems(result.items);
      })
      .catch((e) => {
        if (!request.signal.aborted) {
          fail(e.message);
          setItems([]);
        }
      });
    return () => request.abort();
  }, [scan]);

  function link(item: Row) {
    const id = cliChoice(item);
    const args = item.cli_args || [];
    // Keep explicitly supplied stdio switches on custom ACP launchers.
    const suffix = id === "acp" && args.length ? " " + args.join(" ") : "";
    chooseProtocol(id, "", item.path + suffix);
    setProfile(item.cli_profile === "adjacent");
    setLabel(item.connected ? item.label : "");
  }

  return (
    <section className="connection-editor cli-connect-picker" aria-busy={!items || !!pending}>
      <div className="connection-heading">
        <h3>{t("添加 CLI 连接")}</h3>
        {(!items || !!pending) && <RefreshCw size={15} className="cx-spin" aria-hidden="true" />}
      </div>
      <form
        className="manual-cli connection-form"
        onSubmit={(event) => {
          event.preventDefault();
          void test();
        }}
      >
        <div className="manual-cli-options">
          <ProtocolFields kind="cli" protocol={protocol} target={command.trim()} disabled={!!pending} select={chooseProtocol} />
          <Field name="连接名称（可选）">
            <input
              value={label}
              disabled={!!pending}
              maxLength={80}
              placeholder={tested?.label || t("沿用程序名")}
              onChange={(e) => setLabel(e.target.value)}
            />
          </Field>
        </div>
        <label htmlFor="atlas-cli-command">{t("CLI 命令或路径")}</label>
        <div className="manual-cli-path">
          <input
            id="atlas-cli-command"
            placeholder={t("输入命令名或可执行文件路径")}
            value={command}
            title={command}
            disabled={!!pending}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => {
              setCommand(e.target.value);
              resetTest();
            }}
          />
          <Button
            title={t("选择 CLI 程序")}
            disabled={!!pending}
            onClick={browse}
          >
            <FolderOpen size={15} />
            {t("浏览")}
          </Button>
        </div>
        <ProtocolCheck kind="cli" target={command.trim()} protocol={selected} disabled={!!pending} select={chooseProtocol} />
        {adjacent && (
          <div>
            <label className="cli-profile">
              <input type="checkbox" checked={profile} disabled={!!pending}
                onChange={event => {
                  setProfile(event.target.checked);
                  setTested(null);
                  setProblem("");
                }} />
              {t("使用此 CLI 随附的登录配置")}
            </label>
            <code className="cli-profile-path" translate="no" title={profilePath}>{profilePath}</code>
          </div>
        )}
        <p className="connection-help">
          {t(agy ? profile ? "由 CLI 使用上方配置。Atlas 不复制登录凭据。"
              : "使用本机默认登录。测试只读取模型列表，不发送对话。"
            : "仅测试可信程序。其他 CLI 需支持 ACP，可输入 my-cli acp 或 my-cli --acp。")}
        </p>
        <div aria-live="polite">
          {tested && (
            <div className="manual-cli-result">
              <Check size={15} />
              <span>
                <b translate="no">{tested.label}</b>
                {" · "}<span translate="no">{protocolName(tested)}</span>
                {" · "}
                {tested.count === 1
                  ? t("连接成功，发现 1 个模型")
                  : tested.count
                    ? t("连接成功，发现 {n} 个模型", { n: tested.count })
                    : t("连接成功，未返回模型列表。保存后可按 ID 添加模型。")}
              </span>
              <code title={tested.path} translate="no">
                {tested.path}
              </code>
              {tested.replacing && (
                <span>
                  {t("添加将替换已连接的 Codex 程序，保留已选模型。")}
                </span>
              )}
            </div>
          )}
          <ErrorLine text={problem} />
          {needsLogin && !profile && !tested && !signingIn && <p className="connection-help">
            {loginCommand ? <>{t("也可以在终端登录后重新测试")} <code translate="no">{loginCommand}</code></>
              : t("请在终端启动所选 CLI 完成登录，然后重新测试。")}
          </p>}
          {signingIn && <p className="connection-help">{t("请在浏览器完成登录，返回后会自动测试连接。")}</p>}
        </div>
        <div className="connection-actions">
          {!pending && <Button type="button" onClick={close}>{t("取消")}</Button>}
          {pending === "test" || signingIn ? (
            <Button
              key="cancel-test"
              onClick={(event) => {
                event.preventDefault();
                probe.current?.abort();
              }}
            >
              <RefreshCw size={13} className="cx-spin" />
              {t(signingIn ? "取消登录" : "取消测试")}
            </Button>
          ) : (
            <>
              {loginVendor && !profile && !tested &&
                (auth?.sign_in || (needsLogin && loginVendor !== "Google")) && (
                <Button disabled={!!pending} primary onClick={() => test(true)}>{t("登录 {vendor}", { vendor: loginVendor })}</Button>
              )}
              <Button type="submit" disabled={!!pending || !command.trim()}>
                {t("测试连接")}
              </Button>
            </>
          )}
          <Button primary disabled={!!pending || !tested} onClick={add}>
            <Plus size={14} />
            {t(tested?.replacing ? "确认替换" : "添加")}
          </Button>
        </div>
      </form>
      <details className="cli-fold" open>
        <summary>{t("本机 CLI")} · {items?.length ?? "…"}</summary>
        <div className="cli-scan-actions">
          <p className="connection-help">
            {t("使用本机已有的 CLI 登录。连接时读取可用模型，不发送对话。")}
          </p>
          <Button
            disabled={!items || !!pending}
            onClick={() => rescan((v) => v + 1)}
          >
            <RefreshCw size={13} />
            {t("重新检测")}
          </Button>
        </div>
        <div
          className="local-cli-list"
          aria-live="polite"
          aria-busy={!items || !!pending}
        >
          {!items && <p>{t("正在检测本机 CLI…")}</p>}
          {items && !items.length && !error && (
            <p>{t("未检测到 CLI，可在下方手动添加。")}</p>
          )}
          {items?.map((item) => (
            <div key={item.id} className="local-cli-row">
              <Terminal size={17} aria-hidden="true" />
              <div>
                <strong translate="no">{item.label}</strong>
                {item.connected && (
                  <span className="local-cli-connected">
                    <Check size={12} />
                    {t("已连接")}
                  </span>
                )}
                <code title={item.path} translate="no">
                  {item.path}
                </code>
              </div>
              <Button
                disabled={!!pending}
                onClick={() => link(item)}
              >
                {t("选择")}
              </Button>
            </div>
          ))}
        </div>
      </details>
      <ErrorLine text={error} />
    </section>
  );
}

const newCli = ":add-cli";
const network = ":network";

export function ModelConnections({ visible = true }: { visible?: boolean }) {
  const { data, error, setData, loading } = useConnections("", visible);
  const [selected, select] = useState("");
  const [fresh, create] = useState<Row | null>(null);
  const [cliDraft, setCliDraft] = useState<Row | null>(null);
  const [networkOpen, openNetwork] = useState(false);
  const [networkTarget, setTarget] = useState("");
  const [pending, setPending] = useState(new Set<string>());
  const rows: Row[] = data.items;
  const active = selected === network ? network
    : selected === newCli && cliDraft ? newCli
    : fresh?.id === selected || rows.some(row => row.id === selected) ? selected
    : (rows.find(row => row.available) || rows[0])?.id ?? fresh?.id ?? (cliDraft ? newCli : undefined);
  const start = (type: "API" | "CLI", preset?: Row) => {
    if (type === "CLI") {
      setCliDraft(draft => draft || preset || {});
      select(newCli);
    } else if (fresh) select(fresh.id);
    else {
      const id = "conn_" + crypto.randomUUID().replaceAll("-", "");
      create({ id, label: "", url: "https://api.openai.com/v1", protocol: "openai", provider: "openai", custom: true, ...preset });
      select(id);
    }
  };
  const saved = (row: Row) => {
    setData(previous => ({
      ...previous,
      items: previous.items.some((c: Row) => c.id === row.id)
        ? previous.items.map((c: Row) => c.id === row.id ? row : c)
        : [...previous.items, row],
    }));
    create(draft => draft?.id === row.id ? null : draft);
  };
  const remove = (id: string) => {
    setData(previous => ({
      ...previous,
      items: previous.items.filter((c: Row) => c.id !== id),
    }));
    select(current => current === id ? "" : current);
    notifyConnections();
  };
  // Retain drafts and outstanding operations in this library's React tree only.
  // Never serialize API keys or keep every provider's model catalog mounted.
  const panels = rows.filter(row => (visible && row.id === active) || pending.has(row.id));
  if (fresh && !panels.some(row => row.id === fresh.id)) panels.push(fresh);
  if (!visible && !cliDraft && !panels.length && !networkOpen) return null;
  const addActions = (
    <div className="connection-add-actions">
      {(["CLI", "API"] as const).map((type) => {
        const label = t(type === "CLI" ? "添加 CLI 连接" : "添加 API 连接");
        return (
          <button
            key={type}
            type="button"
            className="btn"
            title={label}
            aria-label={label}
            aria-pressed={type === "CLI" ? active === newCli : !!fresh && active === fresh.id}
            data-draft={type === "CLI" ? !!cliDraft : !!fresh}
            id={type === "CLI" ? cliButtonId : undefined}
            onClick={() => start(type)}
          >
            <Plus size={14} aria-hidden="true" />
            <span>{label}</span>
            <span className="connection-short">{type}</span>
          </button>
        );
      })}
      <button className="btn" type="button" title={t("网络修复")} aria-label={t("网络修复")}
        aria-pressed={active === network} onClick={() => {
          if (active !== network) setTarget(active || "");
          openNetwork(true);
          select(network);
        }}>
        <Network size={14} aria-hidden="true" />
        <span>{t("网络修复")}</span><span className="connection-short">{t("网络")}</span>
      </button>
    </div>
  );
  return (
    <>
      <div className="model-connections">
        {loading && !active && <Busy />}
        <ErrorLine text={error} />
        {!active && !loading && !error && !fresh && !cliDraft && (
          <div className="connection-empty">
            <Terminal size={24} aria-hidden="true" />
            <strong>{t("尚未添加连接")}</strong>
            <span>{t("检测本机 CLI，或使用服务商的 API 地址和密钥。")}</span>
            {addActions}
          </div>
        )}
        {(active || fresh || cliDraft) && (
          <div className="connection-layout">
            <nav aria-label={t("模型与连接")}>
              <div className="connection-list">
                {rows.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className="connection-row"
                    aria-pressed={active === c.id}
                    aria-busy={pending.has(c.id)}
                    onClick={() => select(c.id)}
                  >
                    <i
                      data-state={
                        c.available
                          ? c.verified && !c.check_failed
                            ? "ok"
                            : "pending"
                          : ""
                      }
                    />
                    <span>
                      <b translate="no" title={c.label}>
                        {c.label}
                      </b>
                      <small title={connectionState(c)}>
                        {connectionState(c)}
                      </small>
                    </span>
                  </button>
                ))}
              </div>
              {addActions}
            </nav>
            {networkOpen && <div className="connection-content" hidden={!visible || active !== network}>
              <ModelNetwork preferred={networkTarget} rows={rows} visible={visible && active === network} />
            </div>}
            {cliDraft && (
              <div className="connection-content" hidden={!visible || active !== newCli}>
                <LocalCliPicker
                  initial={cliDraft}
                  close={() => { setCliDraft(null); select(""); }}
                  choose={row => {
                    saved(row);
                    setCliDraft(null);
                    select(current => current === newCli ? row.id : current);
                  }}
                />
              </div>
            )}
            {panels.map(row => (
              <div className="connection-content" key={row.id} hidden={!visible || active !== row.id}>
                <ConnectionEditor
                  key={JSON.stringify([row.id, row.cli_path, row.cli_path && row.label])}
                  row={row}
                  visible={visible && active === row.id}
                  limited={limited => setData(previous => ({
                    ...previous,
                    items: previous.items.map((item: Row) => item.id === row.id ? { ...item, limited } : item),
                  }))}
                  isNew={row.id === fresh?.id}
                  alternate={(isCli(row) ? cliDraft : fresh) ? undefined :
                    (protocol, provider, url) => start(isCli(row) ? "CLI" : "API", { protocol, provider, url })}
                  busy={pending.has(row.id)}
                  wait={busy => setPending(previous => {
                    const next = new Set(previous);
                    if (busy) next.add(row.id);
                    else next.delete(row.id);
                    return next;
                  })}
                  cancel={() => { create(null); select(""); }}
                  saved={saved}
                  removed={remove}
                />
                {row.id !== fresh?.id && (
                  <p className="connection-help">
                    {t("添加的模型可用于所有模块的对话和后台任务。移除只影响 Atlas。")}
                  </p>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

// Hydrate just the visible rows. Scrolling through a large catalog must not
// block connection settings or eagerly contact every model on the account.
function useVisibleEfforts(endpoint: string, url: string, catalog: ReturnType<typeof useModelCatalog>, filter: string, enabled: boolean) {
  const list = useRef<HTMLDivElement>(null);
  const seen = useRef(new Set<string>());
  useEffect(() => { seen.current.clear(); }, [endpoint, url, catalog.checked_at]);
  useEffect(() => {
    if (!enabled || !list.current || typeof IntersectionObserver === "undefined") return;
    const visible = new Set<string>();
    const checked = seen.current;
    let timer = 0, pending = false, disposed = false;
    const schedule = () => {
      window.clearTimeout(timer);
      if (!disposed && !pending) timer = window.setTimeout(inspect, 220);
    };
    async function inspect() {
      const models = [...visible].filter(id => !checked.has(id)).slice(0, 8);
      if (!models.length || disposed) return;
      pending = true;
      models.forEach(id => checked.add(id));
      try {
        const result = await api(endpoint + "/model-efforts", "PUT", { url, models });
        if (result.changed) notifyConnections();
      } catch {
        // Listing is still usable offline. Add and explicit refresh retry discovery.
      } finally {
        pending = false;
        schedule();
      }
    }
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset.modelId;
        if (entry.isIntersecting) visible.add(id);
        else visible.delete(id);
      }
      schedule();
    });
    list.current.querySelectorAll("[data-discover-effort]").forEach(el => observer.observe(el));
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      observer.disconnect();
    };
  }, [catalog.candidates, enabled, endpoint, url, filter]);
  return list;
}

function ConnectionEditor({
  row,
  alternate,
  visible,
  limited,
  isNew,
  busy,
  wait,
  cancel,
  saved,
  removed,
}: {
  row: Row;
  alternate?: (protocol: string, provider: string, url: string) => void;
  visible: boolean;
  limited: (enabled: boolean) => void;
  isNew: boolean;
  busy: boolean;
  wait: (busy: boolean) => void;
  cancel: () => void;
  saved: (row: Row) => void;
  removed: (id: string) => void;
}) {
  const [edit, change] = useState(row);
  const [confirmation, setConfirmation] = useState<"remove" | "disconnect" | null>(null);
  const [key, setKey] = useState("");
  const [message, fail] = useState("");
  const [config, configure] = useState(isNew || (!isCli(row) && !row.ready));
  const [usage, showUsage] = useState(false);
  const [search, filter] = useState("");
  const [manual, showManual] = useState(false);
  const [modelId, setModelId] = useState("");
  const [levels, setLevels] = useState("");
  const [probing, probe] = useState(false);
  const [refresh, refreshProtocols] = useState(0);
  const [loginRequired, setLoginRequired] = useState(false);
  const [loginRequest, setLoginRequest] = useState<AbortController | null>(null);
  const loginVendor = isCli(row) && !row.cli_profile ? loginProvider(cliChoice(row)) : "";
  const catalog = useModelCatalog(isNew ? "" : row.id, "", true);
  const cli = isCli(row);
  const dirty =
    isNew || edit.label !== row.label || edit.url !== row.url || !!key;
  const canSave = !!edit.label.trim() && (cli || !!edit.url.trim());
  const needle = search.trim().toLowerCase();
  const [detecting, setDetecting] = useState("");
  const choices = catalog.candidates.filter((m) =>
    (m.label + " " + m.id).toLowerCase().includes(needle),
  );
  const enabled = choices.filter((m) => m.enabled),
    available = choices.filter((m) => !m.enabled);
  const endpoint = "chat/connections/" + row.id;
  const modelList = useVisibleEfforts(endpoint, row.url, catalog, needle,
    visible && !cli && !busy && !dirty && !usage && !config && row.ready);

  function chooseProtocol(protocol: string, provider: string, url: string) {
    // Never silently forward an in-progress credential to a different vendor.
    if (key && edit.url && apiOrigin(edit.url) !== apiOrigin(url)) setKey("");
    change({ ...edit, protocol, provider, url });
  }

  async function inspectEfforts(id: string) {
    setDetecting(id);
    wait(true);
    fail("");
    try {
      await api(endpoint + "/model-efforts", "PUT", { url: row.url, models: [id], validate: true });
      notifyConnections();
    } catch (err) {
      fail(err.message);
    } finally {
      setDetecting("");
      wait(false);
    }
  }

  async function confirmAction() {
    if (!confirmation || busy || isNew || (confirmation === "disconnect" && !cli)) return;
    wait(true);
    fail("");
    try {
      if (confirmation === "remove") await api(endpoint, "DELETE");
      else await api("chat/local-clis/" + row.id, "PUT", { connected: false });
      removed(row.id);
    } catch (e) {
      fail(e.message);
    } finally {
      wait(false);
    }
  }

  async function signIn() {
    if (busy || loginRequest) return;
    const controller = new AbortController();
    setLoginRequest(controller);
    wait(true);
    fail("");
    try {
      const result = await api(endpoint + "/login", "PUT", {}, controller.signal);
      if (!controller.signal.aborted) {
        setLoginRequired(false);
        saved(result);
        notifyConnections();
      }
    } catch (err) {
      if (!controller.signal.aborted) fail(err.message);
    } finally {
      setLoginRequest(null);
      wait(false);
    }
  }

  async function save(discover: boolean) {
    if (discover && !isNew) refreshProtocols(n => n + 1);
    wait(true);
    fail("");
    probe(discover);
    try {
      if (dirty || !row.managed) {
        const { label, protocol, url } = edit;
        const result = await api(endpoint, "PUT", {
          label,
          protocol,
          ...(!cli && edit.provider ? { provider: edit.provider } : {}),
          url,
          manage_models: true,
          ...(key ? { api_key: key } : {}),
        });
        setKey("");
        change(result);
        saved(result);
        notifyConnections();
      }
      if (discover) {
        await api(
          "chat/models?manage=true&refresh=true&connection=" +
            encodeURIComponent(row.id),
        );
        setLoginRequired(false);
        notifyConnections();
      }
      configure(false);
    } catch (e) {
      fail(e.message);
      if (discover) {
        setLoginRequired(!!e.data?.context?.sign_in || (loginVendor !== "Google" && authenticationError(e.message)));
        configure(true);
        notifyConnections();
      }
    } finally {
      wait(false);
      probe(false);
    }
  }

  async function membership(id: string, add: boolean, custom = false, reset = false) {
    if (!cli && add) setDetecting(id);
    wait(true);
    fail("");
    try {
      await api(endpoint, "PUT", {
        model_action: add ? "add" : "remove",
        model_id: id,
        url: row.url,
        ...(reset ? { override_efforts: true } : {}),
        ...(cli && custom
          ? {
              efforts: levels
                .split(/[,，]/)
                .map((v) => v.trim())
                .filter(Boolean),
            }
          : {}),
      });
      if (custom) {
        setModelId("");
        setLevels("");
        showManual(false);
        filter("");
      }
      notifyConnections();
    } catch (e) {
      fail(e.message);
    } finally {
      setDetecting("");
      wait(false);
    }
  }

  function group(title: string, items: Row[]) {
    if (!items.length) return null;
    return (
      <section className="connection-section">
        <h4>
          {t(title)} <span>{items.length}</span>
        </h4>
        {items.map((m) => {
          const name = m.label || m.id;
          const action = t(m.enabled ? "移除模型" : "添加模型");
          const description = (m.efforts || [])
            .map((e: string) => effortLabel(e, m))
            .join(" · ");
          return (
            <div key={m.id} data-model-id={m.id} className="connection-model"
              data-discover-effort={!cli && !m.previous && !m.manual &&
                ["unknown", "documented"].includes(m.effort_source) &&
                Date.now() - (m.effort_checked_at || 0) * 1000 > 86400000 ? "" : undefined}>
              <div>
                <b
                  translate="no"
                  title={name === m.id ? name : name + " · " + m.id}
                >
                  {name}
                </b>
                {name !== m.id && (
                  <small className="connection-id" translate="no">
                    {m.id}
                  </small>
                )}
                {(m.manual || m.previous) && (
                  <small className="connection-warn">
                    {t(
                      m.manual
                        ? "手动添加，待验证"
                        : "最近一次检测未返回此模型",
                    )}
                  </small>
                )}
                {description && (
                  <small title={description}>
                    {t("思考深度")} · <span translate="no">{description}</span>
                  </small>
                )}
                {!cli && !description && (m.enabled || !!m.effort_checked_at) && (
                  <small>{t(m.effort_source === "provider" ? "不支持调节思考深度" : "未检测到可选档位")}</small>
                )}
              </div>
              {!cli && (m.effort_override || (m.effort_source === "unknown" && !m.previous)) && (
                <button
                  type="button"
                  disabled={busy || dirty}
                  title={t(m.effort_override ? "恢复自动检测" : "检测思考深度")}
                  className={!m.enabled ? "check-candidate" : undefined}
                  aria-label={t(m.effort_override ? "恢复自动检测" : "检测思考深度") + " " + name}
                  onClick={() => m.enabled ? membership(m.id, true, false, true) : inspectEfforts(m.id)}
                >
                  <RefreshCw size={13} className={detecting === m.id ? "cx-spin" : ""}/>
                  <span>{t(m.effort_override ? "恢复自动检测" : "检测思考深度")}</span>
                </button>
              )}
              <button
                type="button"
                title={action + " · " + name}
                aria-label={action + " " + name}
                className={m.enabled ? "remove" : "add"}
                disabled={busy || dirty}
                onClick={() => membership(m.id, !m.enabled)}
              >
                {m.enabled ? <Minus size={15} /> : detecting === m.id ? <RefreshCw size={15} className="cx-spin" /> : <Plus size={15} />}
                <span>{t(m.enabled ? "移除" : "添加")}</span>
              </button>
            </div>
          );
        })}
      </section>
    );
  }

  return (
    <section className="connection-editor" aria-busy={busy}>
      <div className="connection-heading">
        <div>
          <h3 translate="no">{isNew ? t("添加 API 连接") : row.label}</h3>
          {!isNew && (
            <small>
              <span translate="no">{protocolName(row)}</span>{" · "}{connectionState(row)}
              {row.checked_at &&
                " · " +
                  t("上次检测 {time}", {
                    time: stamp(row.checked_at),
                  })}
            </small>
          )}
        </div>
        {!isNew && (
          <UsageButton
            open={usage}
            limited={row.limited}
            disabled={busy}
            toggle={() => {
              setConfirmation(null);
              if (!usage) configure(false);
              showUsage(!usage);
            }}
          />
        )}
        {!isNew && (
          <button
            type="button"
            className="connection-config"
            title={t("连接设置")}
            aria-label={t("连接设置")}
            aria-expanded={config}
            disabled={busy}
            onClick={() => {
              setConfirmation(null);
              showUsage(false);
              configure(!config);
            }}
          >
            <SlidersHorizontal size={15} />
            <ChevronDown size={12} />
          </button>
        )}
        {!isNew && row.check_failed && !config && (
          <Button title={t("删除连接")} disabled={busy} onClick={() => {
            showUsage(false);
            configure(true);
            setConfirmation("remove");
          }}>
            <Trash2 size={14} /> {t("删除连接")}
          </Button>
        )}
        {!isNew && (
          <Button
            title={t("同时检查模型和协议更新")}
            disabled={busy || !canSave || (cli && !row.ready)}
            onClick={() => save(true)}
          >
            <RefreshCw size={13} className={probing ? "cx-spin" : ""} />
            {t(dirty ? "保存并检测模型" : "检测可用模型")}
          </Button>
        )}
      </div>
      {!isNew && (config || refresh > 0) && (
        <div hidden={usage}>
          <ProtocolCheck kind={cli ? "cli" : "api"} target={cli ? row.path || row.cli_path || "" : edit.url.trim()}
            protocol={cli ? cliChoice(row) : edit.protocol} disabled={busy} select={alternate} saved refresh={refresh} />
        </div>
      )}
      {usage && (
        <ConnectionUsage
          connection={row.id}
          models={catalog.candidates}
          changed={limited}
          wait={wait}
        />
      )}
      {cli && row.ready && !row.count && !row.check_failed && (
        <p className="connection-help select-model-help">
          {t(
            row.protocol === "acp" && !catalog.candidates.length
              ? "此 CLI 未返回模型列表，可按 ID 添加模型。"
              : "点击下方模型旁的「添加」，即可在对话和后台中选择。",
          )}
        </p>
      )}
      {config && (
        <form
          className="connection-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!confirmation) void save(isNew);
          }}
        >
          <fieldset disabled={busy}>
            {isNew && <ProtocolFields kind="api" protocol={edit.protocol} provider={edit.provider}
              target={edit.url.trim()} disabled={busy} select={chooseProtocol} />}
            <Field name="连接名称">
              <input
                required
                autoFocus={isNew}
                maxLength={80}
                value={edit.label}
                onChange={(e) => change({ ...edit, label: e.target.value })}
              />
            </Field>
            {cli && (row.path || row.cli_path) && (
              <div className="connection-path">
                <span>{t("CLI 路径")}{row.cli_profile === "adjacent" && " · " + t("使用此 CLI 随附的登录配置")}</span>
                <code translate="no">
                  {[row.path || row.cli_path, ...(row.cli_args || [])].join(
                    " ",
                  )}
                </code>
              </div>
            )}
            {!cli && (
              <>
                <Field name="API 基础地址">
                  <input
                    required
                    type="url"
                    translate="no"
                    placeholder="https://…"
                    value={edit.url}
                    onChange={(e) => chooseProtocol(edit.protocol, edit.provider, e.target.value)}
                  />
                </Field>
                <Field name="API key">
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={key}
                    placeholder={
                      row.has_key ? t("已配置密钥") : t("密钥（如服务需要）")
                    }
                    onChange={(e) => setKey(e.target.value)}
                  />
                </Field>
              </>
            )}
            {isNew && <ProtocolCheck kind="api" target={edit.url.trim()}
              protocol={edit.protocol} disabled={busy} select={chooseProtocol} />}
            {!isNew && edit.url !== row.url && row.count > 0 && (
              <p className="connection-warn">
                {t("更换地址后需要重新添加模型。")}
              </p>
            )}
            {confirmation ? (
              <div className="connection-disconnect-confirm">
                <span role="status">
                  {confirmation === "remove"
                    ? t(cli
                        ? "删除「{name}」会移除模型选择，保留聊天记录和本机登录。"
                        : "删除「{name}」会移除模型选择和 Atlas 保存的密钥，保留聊天记录。",
                      { name: row.label })
                    : t("断开后会暂停使用此连接的待处理分析。保留模型选择和本机登录。")}
                </span>
                <Button onClick={() => setConfirmation(null)}>
                  {t("取消")}
                </Button>
                <Button onClick={confirmAction}>{t(confirmation === "remove" ? "确认删除" : "确认断开")}</Button>
              </div>
            ) : (
              <div className="connection-actions">
                {!isNew && <Button onClick={() => setConfirmation("remove")}>
                  <Trash2 size={13} />{t("删除连接")}
                </Button>}
                {cli && (
                  <Button
                    className="connection-unplug"
                    onClick={() => setConfirmation("disconnect")}
                  >
                    <Unplug size={13} />
                    {t("断开 CLI 连接")}
                  </Button>
                )}
                <Button
                  onClick={() => {
                    if (isNew) cancel();
                    else {
                      change(row);
                      setKey("");
                      configure(false);
                    }
                  }}
                >
                  {t("取消")}
                </Button>
                {isNew && (
                  <Button disabled={!canSave} onClick={() => save(false)}>
                    {t("仅保存")}
                  </Button>
                )}
                <Button type="submit" primary disabled={!canSave}>
                  <Check size={13} />
                  {t(isNew ? "保存并检测模型" : "保存")}
                </Button>
              </div>
            )}
          </fieldset>
        </form>
      )}
      <ErrorLine text={message || catalog.error} />
      {loginRequired && loginVendor && !isNew && <div className="connection-actions">
        {loginRequest ? <>
          <span role="status">{t("请在浏览器完成登录，返回后会自动测试连接。")}</span>
          <Button onClick={() => loginRequest.abort()}>{t("取消登录")}</Button>
        </> : <Button primary disabled={busy} onClick={signIn}>{t("登录 {vendor}", {vendor: loginVendor})}</Button>}
      </div>}
      {!isNew && (
        <>
          <div className="connection-search">
            <label>
              <Search size={14} />
              <input
                aria-label={t("筛选模型")}
                type="search"
                value={search}
                onChange={(e) => filter(e.target.value)}
                placeholder={t("筛选模型")}
              />
            </label>
            <Button
              disabled={busy || dirty}
              onClick={() => showManual(!manual)}
            >
              {manual ? <X size={13} /> : <Plus size={13} />}
              {t("按 ID 添加")}
            </Button>
          </div>
          {manual && (
            <form
              className="connection-form"
              onSubmit={(e) => {
                e.preventDefault();
                void membership(modelId.trim(), true, true);
              }}
            >
              <fieldset disabled={busy || dirty}>
                <Field name="模型 ID">
                  <input
                    required
                    value={modelId}
                    autoFocus
                    autoComplete="off"
                    onChange={(e) => {
                      setModelId(e.target.value);
                      setLevels("");
                    }}
                  />
                </Field>
                {cli ? (
                  <Field name="思考深度 ID（可选）">
                    <input
                      placeholder={t("留空使用服务商设置")}
                      value={levels}
                      onChange={(e) => setLevels(e.target.value)}
                    />
                  </Field>
                ) : (
                  <small className="effort-help">{t("添加时自动检测可用的思考深度。")}</small>
                )}
                <div className="connection-actions">
                  <Button
                    type="submit"
                    disabled={
                      !modelId.trim() ||
                      (cli && !levels.trim() && catalog.items.some((m) => m.id === modelId.trim()))
                    }
                    primary
                  >
                    {detecting ? <RefreshCw size={14} className="cx-spin" /> : <Plus size={14} />}
                    {t(detecting ? "检测思考深度" : catalog.items.some(m => m.id === modelId.trim()) ? "保存" : "添加模型")}
                  </Button>
                </div>
              </fieldset>
            </form>
          )}
          <div className="connection-model-list" ref={modelList}>
            {group("已添加", enabled)}
            {group("可添加", available)}
            {!choices.length && (
              <p className="connection-help">
                {t(
                  needle
                    ? "未找到匹配的模型"
                    : cli && !row.ready
                      ? "请先安装并登录此 CLI"
                      : "检测服务商提供的模型，或按 ID 手动添加。",
                )}
              </p>
            )}
          </div>
        </>
      )}
    </section>
  );
}
