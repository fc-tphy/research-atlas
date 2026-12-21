import React, { useId, useRef, useState } from "react";
import { FolderOpen, RefreshCw } from "lucide-react";
import { api, Button, Field, Row } from "./shared";
import { t } from "./locale";

export default function ResearchVenvForm({
  family,
  catalog,
  rescan,
  opening,
  back,
  created,
}: {
  family: string;
  catalog: Row;
  rescan: () => Promise<Row>;
  opening: boolean;
  back: () => void;
  created: (result: Row) => Promise<void>;
}) {
  const julia = family === "julia",
    language = julia ? "julia" : "python";
  const interpreters: Row[] = catalog.choices[language].filter(
    (row) => row.available,
  );
  const bases: Row[] = catalog.base_pythons || [];
  const initial = julia
    ? catalog.effective[language]?.target || interpreters[0]?.target || ""
    : bases.find(
        (row) =>
          row.base_executable === catalog.effective.python?.base_executable,
      )?.target ||
      bases[0]?.target ||
      "";
  const [form, setForm] = useState({
    parent: opening ? "" : catalog.project_folder || "",
    name: julia ? "julia-env" : ".venv",
    label: "",
    binary: initial,
    jupyter: family === "jupyter",
  });
  const [busy, setBusy] = useState(false),
    [picking, setPicking] = useState(false),
    [manual, setManual] = useState(!initial),
    [detected, setDetected] = useState<Row | null>(null),
    [error, setError] = useState("");
  const key = useRef(crypto.randomUUID()),
    list = useId();
  const change = (value: Partial<typeof form>) => {
    key.current = crypto.randomUUID();
    setForm((old) => ({ ...old, ...value }));
    setError("");
  };
  const disabled = busy || picking;
  const base =
    bases.find((row) => row.target === form.binary) ||
    (detected?.target === form.binary ? detected : null);
  async function inspect(binary: string) {
    const info = await api("research-space/environments/python-info", "PUT", {
      target: binary,
    });
    setDetected(info);
    if (!info.can_create)
      throw new Error(
        t("此 Python 缺少 venv 或 ensurepip，无法创建虚拟环境。"),
      );
    return info;
  }
  async function checkBase() {
    setPicking(true);
    setError("");
    try {
      if (manual && form.binary.trim()) await inspect(form.binary);
      else {
        const next = await rescan();
        if (!next.base_pythons.some((r: Row) => r.target === form.binary)) {
          const target = next.base_pythons[0]?.target || "";
          change({ binary: target });
          setManual(!target);
        }
      }
    } catch (e) {
      setError(e.message);
    } finally {
      setPicking(false);
    }
  }
  const fallback = opening
    ? form.parent.trim().replace(/\/+$/, "").split("/").pop()
    : form.name.trim();
  async function browse(folder: boolean) {
    setPicking(true);
    setError("");
    try {
      const r = await api(
        folder
          ? "research-space/environments/choose-folder"
          : "research-space/choose-runtime-file",
        "POST",
        {},
      );
      if (!r.cancelled) {
        change(folder ? { parent: r.path } : { binary: r.path });
        if (!folder && !julia) {
          setManual(!bases.some((row) => row.target === r.path));
          await inspect(r.path);
        }
      }
    } catch (e) {
      setError(e.message);
    } finally {
      setPicking(false);
    }
  }
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (disabled) return;
    setBusy(true);
    setError("");
    try {
      if (!julia && !opening && (!base || base.can_create === false))
        await inspect(form.binary);
      const path = "research-space/environments/";
      const common = {
        label: form.label.trim(),
        name: form.name.trim(),
        request_id: key.current,
      };
      const result = julia
        ? await api(path + "julia", "PUT", {
            ...common,
            directory: form.parent,
            create: !opening,
            executable: form.binary,
          })
        : opening
          ? await api(path + "attach", "PUT", {
              ...common,
              family: family === "jupyter" ? "python" : family,
              directory: form.parent,
            })
          : await api(path + "venv", "POST", {
              ...common,
              parent: form.parent,
              base_python: form.binary,
              jupyter: form.jupyter,
            });
      await created(result);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  const binaryLabel = julia ? "Julia 运行程序" : "基础 Python",
    directoryLabel = opening ? "环境目录" : "保存到目录";
  return (
    <form className="rs-runtime-form" onSubmit={submit} aria-busy={busy}>
      {(!opening || julia) && (
        <Field name={binaryLabel}>
          <span className="rs-runtime-path">
            {julia ? (
              <input
                disabled={disabled}
                aria-label={t(binaryLabel)}
                placeholder={t("自动检测")}
                list={list}
                value={form.binary}
                onChange={(e) => change({ binary: e.target.value })}
                spellCheck={false}
              />
            ) : (
              <select
                disabled={disabled}
                aria-label={t(binaryLabel)}
                value={manual ? "manual" : form.binary}
                onChange={(e) => {
                  const custom = e.target.value === "manual";
                  setManual(custom);
                  setDetected(null);
                  change({ binary: custom ? "" : e.target.value });
                }}
              >
                {bases.map((row) => (
                  <option key={row.target} value={row.target}>
                    Python {row.version} · {row.target}
                  </option>
                ))}
                <option value="manual">{t("指定其他解释器…")}</option>
              </select>
            )}
            {julia && (
              <datalist id={list}>
                {interpreters.map((r) => (
                  <option key={r.id} value={r.target}>
                    {r.label}
                  </option>
                ))}
              </datalist>
            )}
            {!julia && (
              <button
                type="button"
                disabled={disabled}
                title={t("重新检测")}
                aria-label={t("重新检测")}
                onClick={checkBase}
              >
                <RefreshCw size={15} />
              </button>
            )}
            <button
              type="button"
              disabled={disabled}
              aria-label={t(julia ? "浏览本地文件" : "浏览 Python 解释器")}
              onClick={() => browse(false)}
            >
              <FolderOpen size={16} />
            </button>
          </span>
        </Field>
      )}
      {!julia && !opening && manual && (
        <Field name="Python 解释器路径">
          <input
            required
            disabled={disabled}
            value={form.binary}
            spellCheck={false}
            placeholder="/path/to/bin/python"
            onChange={(e) => {
              setDetected(null);
              change({ binary: e.target.value });
            }}
          />
        </Field>
      )}
      {!julia && !opening && manual && base && (
        <p className="rs-runtime-result" role="status">
          Python {base.version}
        </p>
      )}
      <Field name={directoryLabel}>
        <span className="rs-runtime-path">
          <input
            autoFocus
            required
            disabled={disabled}
            aria-label={t(directoryLabel)}
            value={form.parent}
            placeholder={t("选择或输入本地目录")}
            onChange={(e) => change({ parent: e.target.value })}
            spellCheck={false}
          />
          <button
            type="button"
            disabled={disabled}
            aria-label={t(opening ? "选择环境目录" : "选择保存目录")}
            onClick={() => browse(true)}
          >
            <FolderOpen size={16} />
          </button>
        </span>
      </Field>
      {!opening && (
        <Field name="环境文件夹名">
          <input
            required
            disabled={disabled}
            aria-label={t("环境文件夹名")}
            value={form.name}
            onChange={(e) => change({ name: e.target.value })}
            spellCheck={false}
          />
        </Field>
      )}
      {!opening && form.parent && form.name.trim() && (
        <div className="rs-runtime-effective rs-venv-destination">
          <code>
            {form.parent.replace(/\/+$/, "")}/{form.name.trim()}
          </code>
        </div>
      )}
      <Field name="环境名称">
        <input
          disabled={disabled}
          maxLength={100}
          aria-label={t("环境名称")}
          value={form.label}
          placeholder={fallback || t("配置名称")}
          onChange={(e) => change({ label: e.target.value })}
        />
      </Field>
      {!opening &&
        !julia &&
        (family === "jupyter" ? (
          <p className="rs-venv-kernel">
            {t("此环境将安装 ipykernel，用于运行 Jupyter 笔记本。")}
          </p>
        ) : (
          <label className="rs-venv-kernel">
            <input
              type="checkbox"
              disabled={disabled}
              checked={form.jupyter}
              onChange={(e) => change({ jupyter: e.target.checked })}
            />
            {t("安装 Jupyter 支持（ipykernel）")}
          </label>
        ))}
      {busy && (
        <p className="rs-runtime-result" role="status">
          {t(
            opening
              ? "正在打开环境…"
              : form.jupyter
                ? "正在准备虚拟环境和 Jupyter 内核…"
                : "正在创建虚拟环境…",
          )}
        </p>
      )}
      {error && (
        <p className="rs-runtime-error" role="alert">
          {error}
        </p>
      )}
      <footer>
        <button type="button" disabled={disabled} onClick={back}>
          {t("返回选择")}
        </button>
        <Button type="submit" primary disabled={disabled}>
          {t(opening ? "打开环境" : "创建环境")}
        </Button>
      </footer>
    </form>
  );
}
