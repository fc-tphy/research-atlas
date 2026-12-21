import { RemoveRuntimeButton, RuntimeRemoval } from "./RuntimeRemoval";
import React, { useEffect, useRef, useState } from "react";
import {
  Check,
  PackageOpen,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { api, Button, Field, Modal, type Row } from "./shared";
import { t } from "./locale";
import { kernelEnvironment, runtimeTitle } from "./researchKernels";
import { runtimeCatalog, type RuntimeScope } from "./ResearchEnvironments";

type Props = {
  scope: RuntimeScope;
  initialFamily: string;
  close: () => void;
  changed: () => void;
};
type Entry = { name: string; version: string; removable: boolean };
type Inventory = {
  manager: string;
  location: string;
  context: string;
  reason: string;
  writable: boolean;
  packages: Entry[];
};
const examples: Record<string, string> = {
  pip: "numpy==2.2.6",
  npm: "lodash@4.17.21",
  pnpm: "lodash@4.17.21",
  Pkg: "DataFrames",
  R: "ggplot2",
};
const supported = new Set([
  "python",
  "jupyter",
  "julia",
  "javascript",
  "r",
  "latex",
  "wolfram",
  "sage",
  "c",
  "cpp",
  "fortran",
]);
const endpoint = "research-space/environments/packages";

function runtimePath(row: Row) {
  if (row.kind === "live") return "";
  return row.julia_project || row.venv || row.binary || row.target;
}

export default function ResearchPackages({
  scope,
  initialFamily,
  close,
  changed,
}: Props) {
  const [family, setFamily] = useState(initialFamily);
  const [data, setData] = useState<Row>();
  const [choice, setChoice] = useState("");
  const [inventory, setInventory] = useState<Inventory>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [revision, refresh] = useState(0);
  const forceScan = useRef(false);
  const [query, setQuery] = useState("");
  const [input, setInput] = useState("");
  const [install, showInstall] = useState(false);
  const [deleting, setDeleting] = useState<Row | null>(null);
  const [removal, setRemoval] = useState("");
  const [notice, setNotice] = useState("");
  const [limit, setLimit] = useState(100);
  const { project, folder_key, path, kernel } = scope;
  const rows: Row[] = data?.choices[family] || [];
  const effective = data?.effective[family];
  const current = effective?.choice_id || effective?.id || "";
  const selected = choice || current;
  const row = rows.find((r) => r.id === selected);
  const inspectable =
    !!row && (row.available || row.unavailable_reason === "ipykernel_missing");
  const selection = { ...scope, family, selection: selected };
  const languages = data?.languages || { [family]: family };

  function reset() {
    setError("");
    setInventory(undefined);
    setQuery("");
    setInput("");
    setRemoval("");
    setNotice("");
    showInstall(false);
    setLoading(true);
  }
  // Only switching languages or refreshing needs a new runtime catalog.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    runtimeCatalog(
      { project, folder_key, path, kernel },
      signal,
      family,
      forceScan.current,
    )
      .then((next) => {
        if (signal.aborted) return;
        forceScan.current = false;
        setData(next);
      })
      .catch((e) => {
        if (signal.aborted) return;
        setError(e.message);
        setLoading(false);
      });
    return () => controller.abort();
  }, [family, project, folder_key, path, kernel, revision]);

  useEffect(() => {
    if (!Object.hasOwn(data?.inherited || {}, family)) return;
    if (!supported.has(family) || !inspectable) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    api(
      endpoint,
      "PUT",
      { project, folder_key, path, family, selection: selected },
      signal,
    )
      .then((result) => {
        if (!signal.aborted) setInventory(result);
      })
      .catch((e) => {
        if (!signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [data, family, selected, inspectable, project, folder_key, path]);

  async function modify(action: "install" | "uninstall", value: string) {
    if (loading || working || !inventory?.writable || !value) return;
    setWorking(true);
    setNotice("");
    setError("");
    try {
      const result = await api(endpoint, "PUT", {
        ...selection,
        context: inventory.context,
        action,
        package: value,
      });
      setInventory(result);
      setInput("");
      setRemoval("");
      setQuery("");
      showInstall(false);
      setNotice(
        t(action === "install" ? "已安装 {name}" : "已卸载 {name}", {
          name: value,
        }),
      );
      changed();
    } catch (e) {
      setError(e.message);
      if (e.status === 409) setInventory(undefined);
    } finally {
      setWorking(false);
    }
  }

  const filter = query.trim().toLowerCase();
  const matches =
    inventory?.packages.filter(
      (pkg) =>
        !filter ||
        (pkg.name + " " + pkg.version).toLowerCase().includes(filter),
    ) || [];
  const directory = inventory?.location || (row && runtimePath(row));
  useEffect(() => setLimit(100), [inventory, query]);
  const names = rows.map(runtimeTitle);
  if (deleting && data) {
    return (
      <RuntimeRemoval
        row={deleting}
        scope={scope}
        revision={data.revision}
        cancel={() => setDeleting(null)}
        removed={() => {
          setDeleting(null);
          reset();
          setChoice("");
          setData(undefined);
          refresh((n) => n + 1);
          changed();
        }}
      />
    );
  }
  return (
    <Modal
      title="包管理"
      className="rs-packages"
      close={() => {
        if (!working) close();
      }}
    >
      <div className="rs-package-controls">
        <Field name="语言或文件类型">
          <select
            value={family}
            disabled={working}
            aria-label={t("语言或文件类型")}
            onChange={(e) => {
              if (family === e.target.value) return;
              reset();
              setChoice("");
              setFamily(e.target.value);
            }}
          >
            {Object.keys(languages)
              .filter((key) => supported.has(key) || key === family)
              .map((key) => (
                <option key={key} value={key}>
                  {languages[key]}
                </option>
              ))}
          </select>
        </Field>
        <Field name="运行环境">
          <select
            value={selected}
            disabled={
              !rows.length ||
              working ||
              !Object.hasOwn(data?.inherited || {}, family)
            }
            aria-label={t("运行环境")}
            title={
              row &&
              [
                runtimeTitle(row),
                selected === current && t("当前"),
                runtimePath(row),
              ]
                .filter(Boolean)
                .join(" · ")
            }
            onChange={(e) => {
              if (selected === e.target.value) return;
              reset();
              setChoice(e.target.value);
            }}
          >
            {!row && (
              <option value={selected} disabled>
                {data
                  ? t(selected ? "运行环境不可用" : "未找到可用环境")
                  : t("正在读取…")}
              </option>
            )}
            {rows.map((r, i) => (
              <option key={r.id} value={r.id}>
                {r.id === current && "✓ "}
                {names[i]}
                {names.indexOf(names[i]) !== names.lastIndexOf(names[i]) &&
                  " · " +
                    (family === "jupyter"
                      ? kernelEnvironment(r)
                      : runtimePath(r))}
                {!r.available &&
                  r.unavailable_reason !== "ipykernel_missing" &&
                  " · " + t("不可用")}
              </option>
            ))}
          </select>
        </Field>
        <button
          className="rs-pkg-icon"
          title={t("刷新软件包")}
          aria-label={t("刷新软件包")}
          disabled={loading || working}
          onClick={() => {
            setInventory(undefined);
            setError("");
            setNotice("");
            setRemoval("");
            setLoading(true);
            forceScan.current = true;
            refresh((n) => n + 1);
          }}
        >
          <RefreshCw size={15} />
        </button>
        <RemoveRuntimeButton row={row} disabled={working || loading} onClick={setDeleting} />
      </div>
      <div className="rs-package-path">
        {inventory && <strong>{inventory.manager}</strong>}
        {directory && (
          <code dir="rtl" title={directory}>
            <bdi dir="ltr">{directory}</bdi>
          </code>
        )}
      </div>
      <div className="rs-package-search">
        <label>
          <Search size={15} />
          <input
            type="search"
            value={query}
            disabled={!inventory || working}
            aria-label={t("筛选软件包")}
            placeholder={t("筛选软件包")}
            onChange={(e) => {
              setQuery(e.target.value);
              setRemoval("");
            }}
          />
        </label>
        {inventory?.writable && (
          <button
            disabled={working}
            aria-expanded={install}
            onClick={() => {
              showInstall(!install);
              setRemoval("");
              setError("");
              setNotice("");
            }}
          >
            {install ? <X size={14} /> : <Plus size={14} />}
            {t(install ? "取消" : "安装")}
          </button>
        )}
      </div>
      {install && inventory?.writable && (
        <form
          className="rs-package-install"
          onSubmit={(e) => {
            e.preventDefault();
            void modify("install", input.trim());
          }}
        >
          <input
            autoFocus
            value={input}
            disabled={working}
            maxLength={200}
            aria-label={t("软件包名称或版本")}
            placeholder={examples[inventory.manager]}
            onChange={(e) => setInput(e.target.value)}
          />
          <Button type="submit" primary disabled={working || !input.trim()}>
            {t("确认安装")}
          </Button>
        </form>
      )}
      <div className="rs-package-head">
        <span>
          {t("已安装")}
          {inventory && (
            <small>
              {filter ? matches.length + " / " : ""}
              {inventory.packages.length}
            </small>
          )}
        </span>
        <span>{t("版本")}</span>
      </div>
      <div
        className="rs-package-list"
        key={query + selected}
        aria-busy={loading || working}
        onScroll={(e) => {
          const list = e.currentTarget;
          if (
            limit < matches.length &&
            list.scrollTop + list.clientHeight >= list.scrollHeight - 180
          )
            setLimit((n) => n + 100);
        }}
      >
        {loading || !inventory || matches.length === 0 ? (
          <div className="rs-package-empty" role="status">
            <PackageOpen size={24} />
            {loading
              ? t("正在读取软件包…")
              : !inventory
                ? error ||
                  t(
                    !supported.has(family)
                      ? "此运行程序没有可用的包管理器"
                      : !inspectable
                        ? "未找到可用环境"
                        : "请刷新软件包列表",
                  )
                : t(filter ? "没有匹配的软件包" : "此环境中没有已安装的软件包")}
          </div>
        ) : (
          matches.slice(0, limit).map((pkg, index) => (
            <div className="rs-package-row" key={pkg.name + ":" + index}>
              <span title={pkg.name}>{pkg.name}</span>
              {removal === pkg.name ? (
                <div className="rs-package-confirm">
                  <button disabled={working} onClick={() => setRemoval("")}>
                    {t("取消")}
                  </button>
                  <button
                    className="rs-remove-environment"
                    disabled={working}
                    onClick={() => modify("uninstall", pkg.name)}
                  >
                    {t("确认卸载")}
                  </button>
                </div>
              ) : (
                <>
                  <code title={pkg.version}>{pkg.version || "—"}</code>
                  {pkg.removable && (
                    <button
                      className="rs-pkg-icon"
                      disabled={working}
                      aria-label={t("卸载 {name}", { name: pkg.name })}
                      title={t("卸载 {name}", { name: pkg.name })}
                      onClick={() => {
                        setRemoval(pkg.name);
                        setError("");
                        setNotice("");
                        showInstall(false);
                      }}
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                </>
              )}
            </div>
          ))
        )}
      </div>
      <div className="rs-package-caption" role="status">
        {working ? (
          t("处理中…")
        ) : inventory && error ? (
          <span className="rs-runtime-error" role="alert">
            {error}
          </span>
        ) : notice ? (
          <span className="rs-runtime-result">
            <Check size={13} />
            {notice}
          </span>
        ) : inventory?.reason ? (
          t(inventory.reason)
        ) : inventory && !inventory.writable ? (
          t("当前环境仅供查看")
        ) : path && selected === current ? (
          <span title={path}>
            {t("当前文件")} · {path}
          </span>
        ) : (
          t("这里的选择不会更改运行配置。")
        )}
      </div>
    </Modal>
  );
}
