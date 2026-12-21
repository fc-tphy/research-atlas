import { RemoveRuntimeButton, RuntimeRemoval } from "./RuntimeRemoval";
import { useRuntimeSurface } from "./runtimeScreen";
import React, { useEffect, useState } from "react";
import {
  Check,
  FolderOpen,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Trash2,
  Undo2,
} from "lucide-react";
import { api, Button, Busy, Field, Modal, Row } from "./shared";
import { t } from "./locale";
import ResearchVenvForm from "./ResearchVenvForm";
import ResearchToolbarSelect from "./ResearchToolbarSelect";
import {
  kernelEnvironment,
  kernelsByEnvironment,
  runtimeTitle,
} from "./researchKernels";

export type RuntimeScope = {
  project?: string;
  folder_key?: string;
  path?: string;
  kernel?: string;
};
export type RuntimeRequest = { family: string; path?: string; kernel?: string };
export function runtimeCatalog(
  scope: RuntimeScope,
  signal?: AbortSignal,
  family = "",
  refresh = false,
) {
  return api(
    "research-space/environments?" +
      new URLSearchParams(
        Object.entries({
          ...scope,
          family,
          refresh: refresh ? "true" : "",
        }).filter(([, v]) => !!v),
      ).toString(),
    "GET",
    undefined,
    signal,
  );
}

function unavailable(row: Row) {
  if (row.unavailable_reason === "ipykernel_missing")
    return t("这个 Python 环境尚未安装 ipykernel。");
  if (row.unavailable_reason === "volume_unmounted")
    return t("外接卷「{volume}」未挂载。连接后请重新检测。", {
      volume: row.volume,
    });
  if (row.unavailable_reason === "not_executable")
    return t("所选文件没有执行权限。");
  if (row.unavailable_reason === "broken_symlink")
    return t("解释器链接指向的文件已不存在。");
  return t("在登记的位置找不到运行程序。");
}
export function ResearchEnvironments({
  scope,
  initialFamily,
  close,
  changed,
}: {
  scope: RuntimeScope;
  initialFamily: string;
  close: () => void;
  changed: () => void;
}) {
  const [data, setData] = useState<Row | null>(null),
    [family, setFamily] = useState(initialFamily);
  const [{ id: choice, pendingPath }, setDraft] = useState({
      id: "",
      pendingPath: "",
    }),
    [editor, setEditor] = useState<Row | null>(null);
  function setChoice(id: string, pendingPath = "") {
    setDraft({ id, pendingPath });
  }
  const [error, setError] = useState(""),
    [result, setResult] = useState(""),
    [working, setBusy] = useState(false);
  const [retry, refresh] = useState(0);
  const [removing, setRemoving] = useState<Row | null>(null);
  const [formMode, setFormMode] = useState<"create" | "open" | null>(
    null,
  );
  const [deleting, setDeleting] = useState<Row | null>(null);
  const isFile = !!scope.path;
  useEffect(() => {
    const controller = new AbortController();
    runtimeCatalog(scope, controller.signal, family)
      .then((next) => {
        if (controller.signal.aborted) return;
        setData(next);
        setChoice((isFile ? next.overrides : next.defaults)[family] || "");
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [
    scope.project,
    scope.folder_key,
    scope.path,
    scope.kernel,
    family,
    retry,
  ]);
  const rows: Row[] = data?.choices[family] || [];
  const previous = (isFile ? data?.overrides : data?.defaults)?.[family] || "";
  const inherited = data?.inherited?.[family];
  const effective = data?.effective?.[family];
  const optionId =
    choice && choice === effective?.id ? effective.choice_id || choice : choice;
  const selected = rows.find((row) => row.id === optionId);
  const candidate = pendingPath
    ? undefined
    : choice
      ? selected || (effective?.id === choice ? effective : undefined)
      : inherited;
  const missing = !!choice && !selected;
  const notebook = family === "jupyter";
  const groups = kernelsByEnvironment(notebook ? data : null);
  const environment = pendingPath || kernelEnvironment(candidate);
  const kernels = groups.get(environment) || [];
  const paths = Array.from(groups.keys());
  if (environment && !groups.has(environment)) paths.push(environment);
  const currentKernel = candidate?.choice_id || candidate?.id || "";
  const visibleRows = notebook ? kernels : rows;
  const titles = visibleRows.map(runtimeTitle);
  const Options = notebook ? "details" : "div";
  // A notebook may have no kernel yet, or several sharing one environment.
  const managementProfile = notebook
    ? data?.choices.python.find((r: Row) => r.venv === environment) ||
      kernels.find((r: Row) => r.venv === environment)
    : candidate;
  const hidden: Row[] = (data?.removed_runtimes || []).filter(
    (item: Row) => item.families.includes(family) ||
      (notebook && item.key.startsWith("venv:") && item.families.includes("python")),
  );
  const catalogReady = Object.hasOwn(data?.inherited || {}, family);
  useRuntimeSurface(
    catalogReady && !formMode && !editor && !removing && !deleting,
    scope.project || "",
    scope.path || "",
    family,
    data,
    scope.kernel,
    undefined,
    { environment, candidate, dirty: !!pendingPath || choice !== previous },
  );
  const busy = working || !catalogReady;
  const canApply =
    !!editor || (!pendingPath && (!choice || !!candidate?.available));
  function chooseEnvironment(path: string, options = groups.get(path) || []) {
    const available = options.filter((row) => row.available);
    if (available.length === 1) setChoice(available[0].id);
    else if (!available.length && options.length === 1)
      setChoice(options[0].id);
    else setChoice("", path);
    resetFeedback();
  }
  function resetFeedback() {
    setError("");
    setResult("");
  }
  async function rescan() {
    const next = await runtimeCatalog(scope, undefined, family, true);
    setData(next);
    return next;
  }
  async function restoreRuntime(key: string) {
    if (busy) return;
    resetFeedback();
    setBusy(true);
    try {
      await api("research-space/environments/remove", "PUT", {
        ...scope, op: "restore", key, revision: data?.revision,
      });
      await rescan();
      changed();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function changeKernel(row: Row, op: "remove" | "restore") {
    if (busy) return;
    resetFeedback();
    setBusy(true);
    try {
      await api("research-space/environments/kernel", "PUT", {
        ...scope,
        op,
        kernel_key: row.kernel_key,
        selection: row.choice_id || row.id,
        revision: data?.revision,
      });
      setRemoving(null);
      changed();
      const next = await runtimeCatalog(scope, undefined, family);
      setData(next);
      const restored =
        op === "restore" &&
        next.choices.jupyter.find((r: Row) => r.kernel_key === row.kernel_key);
      setChoice(
        restored?.id || (isFile ? next.overrides : next.defaults).jupyter || "",
      );
      setResult(
        t(
          op === "remove"
            ? "已从 Atlas 删除内核配置。"
            : "内核已恢复。点击应用即可使用。",
        ),
      );
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  function begin(kind: string, existing?: Row) {
    resetFeedback();
    setEditor(
      existing
        ? {
            id: existing.choice_id || existing.id,
            kind,
            label: existing.label,
            target: existing.target,
          }
        : {
            kind,
            label: "",
            target:
              kind === "python-kernel"
                ? data?.choices.python.find(
                    (r: Row) => kernelEnvironment(r) === environment,
                  )?.target || ""
                : "",
          },
    );
  }
  async function chooseFile() {
    try {
      const r = await api("research-space/choose-runtime-file", "POST", {});
      if (!r.cancelled) {
        resetFeedback();
        setEditor(
          (old) =>
            old && {
              ...old,
              target: r.path,
              label: old.label || r.path.split("/").pop(),
            },
        );
      }
    } catch (e) {
      setError(e.message);
    }
  }
  async function submit(apply: boolean) {
    if (busy || (apply ? !canApply : !editor && !candidate?.available)) return;
    resetFeedback();
    setBusy(true);
    const payload = {
      ...scope,
      family,
      selection: optionId,
      previous,
      revision: data?.revision,
      ...(editor ? { profile: editor } : {}),
    };
    try {
      if (!apply || editor) {
        const r = await api("research-space/environments/probe", "PUT", {
          ...payload,
          validate_only: apply && editor?.kind === "python-kernel",
        });
        setResult(r.detail);
        if (!apply && !editor)
          setData(await runtimeCatalog(scope, undefined, family));
      }
      if (apply) {
        await api("research-space/environments/selection", "PUT", payload);
        changed();
        close();
      }
    } catch (e) {
      setError(e.message);
      if (e.status === 409) refresh((v) => v + 1);
    } finally {
      setBusy(false);
    }
  }
  if (removing) {
    const cancel = () => {
      if (!working) {
        resetFeedback();
        setRemoving(null);
      }
    };
    return (
      <Modal title="删除内核" close={cancel} className="rs-runtime-dialog">
        <div className="rs-runtime-form">
          <div className="rs-runtime-effective">
            <strong>{runtimeTitle(removing)}</strong>
            {removing.kind !== "live" && (
              <code>{removing.binary || removing.target}</code>
            )}
          </div>
          <p className="rs-kernel-notice">
            {t(
              removing.kind === "live"
                ? "将从 Atlas 移除此连接配置，外部内核和连接文件会保留。"
                : "将从当前资料库删除此内核配置，并清除使用它的默认和文件设置。虚拟环境、依赖和本地内核文件会保留。",
            )}
          </p>
          {error && (
            <p role="alert" className="rs-runtime-error">
              {error}
            </p>
          )}
          <footer>
            <button type="button" autoFocus disabled={working} onClick={cancel}>
              {t("取消")}
            </button>
            <button
              type="button"
              disabled={working}
              className="rs-remove-kernel"
              onClick={() => changeKernel(removing, "remove")}
            >
              {t(working ? "处理中…" : "确认删除")}
            </button>
          </footer>
        </div>
      </Modal>
    );
  }
  if (deleting && data) {
    return (
      <RuntimeRemoval
        row={deleting}
        scope={scope}
        revision={data.revision}
        cancel={() => setDeleting(null)}
        reopen={deleting.removal.kind === "venv" ? () => {
          setDeleting(null);
          resetFeedback();
          setFormMode("open");
        } : undefined}
        removed={() => {
          setDeleting(null);
          resetFeedback();
          setChoice("");
          setData(null);
          refresh((n) => n + 1);
          changed();
        }}
      />
    );
  }
  if ((formMode === "create" || formMode === "open") && data) {
    return (
      <Modal
        title={
          formMode === "open"
            ? "打开已有环境"
            : family === "julia"
              ? "创建 Julia 环境"
              : "创建虚拟环境"
        }
        close={close}
        className="rs-runtime-dialog"
      >
        <ResearchVenvForm
          family={family}
          catalog={data}
          rescan={rescan}
          opening={formMode === "open"}
          back={() => setFormMode(null)}
          created={async (result) => {
            const next = await runtimeCatalog(scope, undefined, family);
            setData(next);
            if (notebook) {
              chooseEnvironment(
                result.directory,
                kernelsByEnvironment(next).get(result.directory) || [],
              );
            } else {
              setChoice(result.profiles[family]);
              const available = next.choices[family].find(
                (r: Row) => r.id === result.profiles[family],
              )?.available;
              setResult(
                t(
                  !available
                    ? "环境已保存。连接本机运行程序后即可使用。"
                    : formMode === "open"
                      ? "环境已打开。点击应用即可使用。"
                      : "环境已创建。点击应用即可使用。",
                ),
              );
            }
            setFormMode(null);
            changed();
          }}
        />
      </Modal>
    );
  }
  return (
    <Modal
      title={isFile ? "文件运行环境" : "运行环境"}
      close={close}
      className="rs-runtime-dialog"
    >
      <form
        className="rs-runtime-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (data) void submit(true);
        }}
      >
        <div className="rs-runtime-scope">
          {isFile ? (
            <>
              <span>{t("仅此文件")}</span>
              <strong title={scope.path}>{scope.path}</strong>
            </>
          ) : (
            <span>{t("所有课题的默认环境")}</span>
          )}
        </div>
        {data ? (
          <>
            {!isFile && (
              <Field name="语言或文件类型">
                <select
                  aria-label={t("语言或文件类型")}
                  value={family}
                  disabled={busy}
                  onChange={(e) => {
                    setFamily(e.target.value);
                    setChoice(data.defaults[e.target.value] || "");
                    setEditor(null);
                    resetFeedback();
                  }}
                >
                  {Object.entries(data.languages).map(([key, label]) => (
                    <option key={key} value={key}>
                      {String(label)}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            {!editor ? (
              <>
                {notebook && (
                  <div className="rs-environment-row">
                    <Field name="环境路径">
                      <ResearchToolbarSelect
                        className="rs-environment-path"
                        label={t("环境路径")}
                        value={environment}
                        options={[
                          ...(!environment
                            ? [{ value: "", label: t("选择环境…") }]
                            : []),
                          ...paths.map((path) => ({
                            value: path,
                            label: path,
                          })),
                        ]}
                        disabled={busy}
                        onChange={chooseEnvironment}
                      />
                    </Field>
                    <button
                      type="button"
                      title={t("打开已有环境")}
                      aria-label={t("打开已有环境")}
                      disabled={busy}
                      onClick={() => {
                        resetFeedback();
                        setFormMode("open");
                      }}
                    >
                      <FolderOpen size={15} />
                    </button>
                    <RemoveRuntimeButton row={managementProfile} disabled={busy} onClick={setDeleting} />
                  </div>
                )}
                <div className="rs-environment-row">
                  <Field
                    name={
                      family === "jupyter" ? "Jupyter 内核" : "解释器或运行程序"
                    }
                  >
                    <select
                      aria-label={t(
                        family === "jupyter"
                          ? "Jupyter 内核"
                          : "解释器或运行程序",
                      )}
                      value={notebook ? currentKernel : optionId}
                      disabled={busy || (notebook && !kernels.length)}
                      onChange={(e) => {
                        setChoice(e.target.value);
                        resetFeedback();
                      }}
                    >
                      {notebook ? (
                        !currentKernel && (
                          <option value="" disabled>
                            {t(
                              !environment
                                ? "请先选择环境"
                                : kernels.length
                                  ? "选择内核"
                                  : "此环境没有可用内核",
                            )}
                          </option>
                        )
                      ) : (
                        <option value="">
                          {t(isFile ? "继承默认配置" : "自动检测")}
                        </option>
                      )}
                      {(notebook
                        ? currentKernel &&
                          !kernels.some((r) => r.id === currentKernel)
                        : missing) && (
                        <option
                          value={notebook ? currentKernel : choice}
                          disabled
                        >
                          {runtimeTitle(candidate) || choice} · {t("不可用")}
                        </option>
                      )}
                      {visibleRows.map((row, i) => (
                        <option value={row.id} key={row.id}>
                          {titles[i]}
                          {titles.indexOf(titles[i]) !==
                          titles.lastIndexOf(titles[i])
                            ? " · " + row.target
                            : ""}
                          {!row.available &&
                            " · " +
                              t(
                                row.unavailable_reason === "ipykernel_missing"
                                  ? "缺少 ipykernel"
                                  : "不可用",
                              )}
                        </option>
                      ))}
                    </select>
                  </Field>
                  {!notebook && (
                    <RemoveRuntimeButton row={managementProfile} disabled={busy} onClick={setDeleting} />
                  )}
                  {notebook && (
                    <button
                      type="button"
                      title={t("删除内核")}
                      aria-label={t("删除内核")}
                      className="rs-remove-kernel rs-runtime-remove"
                      disabled={busy || !candidate?.kernel_key}
                      onClick={() => {
                        resetFeedback();
                        setRemoving(candidate!);
                      }}
                    >
                      <Trash2 size={15} />
                      <span>{t("删除内核")}</span>
                    </button>
                  )}
                </div>
                <div className="rs-runtime-effective">
                  {!notebook && (
                    <strong>
                      {runtimeTitle(candidate) || t("未找到可用环境")}
                    </strong>
                  )}
                  {candidate?.available &&
                    candidate.kernel_version &&
                    family === "jupyter" && (
                      <small>
                        {candidate.kernel_implementation}{" "}
                        {candidate.kernel_version}
                      </small>
                    )}
                  {!notebook && candidate?.target && (
                    <code>{candidate.binary || candidate.target}</code>
                  )}
                  {candidate?.available &&
                    !candidate.version &&
                    family === "jupyter" && (
                      <small>{t("测试连接以读取内核版本。")}</small>
                    )}
                  {candidate && !candidate.available && (
                    <p className="rs-runtime-error" role="status">
                      {unavailable(candidate)}
                    </p>
                  )}
                </div>
                {notebook && (
                  <label className="rs-venv-kernel">
                    <input
                      type="checkbox"
                      checked={!choice && !pendingPath}
                      disabled={
                        busy ||
                        (!choice && !pendingPath && !inherited?.available)
                      }
                      onChange={(e) => {
                        setChoice(
                          e.target.checked
                            ? ""
                            : inherited?.choice_id || inherited?.id || "",
                        );
                        resetFeedback();
                      }}
                    />
                    {t(isFile ? "继承默认配置" : "自动检测")}
                  </label>
                )}
                <Options className={notebook ? "rs-kernel-options" : undefined}>
                  {notebook && <summary>{t("更多内核选项")}</summary>}
                  {notebook && candidate?.target && (
                    <div className="rs-runtime-effective">
                      <code>{candidate.binary || candidate.target}</code>
                    </div>
                  )}
                  <div className="rs-runtime-actions">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        resetFeedback();
                        try {
                          await rescan();
                          changed();
                        } catch (e) {
                          setError(e.message);
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      <RefreshCw size={13} />
                      {t("重新检测")}
                    </button>
                    {family === "julia" &&
                      scope.project &&
                      (data.julia_project ? (
                        <code className="rs-env-location">
                          Project.toml · {data.julia_project}
                        </code>
                      ) : (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={async () => {
                            setBusy(true);
                            resetFeedback();
                            try {
                              await api(
                                "research-space/" +
                                  scope.project +
                                  "/julia-environment",
                                "POST",
                                { folder_key: scope.folder_key },
                              );
                              setData(
                                await runtimeCatalog(scope, undefined, family),
                              );
                              changed();
                            } catch (e) {
                              setError(e.message);
                            } finally {
                              setBusy(false);
                            }
                          }}
                        >
                          <Plus size={13} />
                          {t("创建课题 Julia 环境")}
                        </button>
                      ))}
                    {["python", "jupyter", "julia"].includes(family) && (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            resetFeedback();
                            setFormMode("create");
                          }}
                        >
                          <Plus size={13} />
                          {t(
                            family === "julia"
                              ? "创建 Julia 环境"
                              : "创建虚拟环境",
                          )}
                        </button>
                        {!notebook && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => {
                              resetFeedback();
                              setFormMode("open");
                            }}
                          >
                            <FolderOpen size={13} />
                            {t("打开已有环境")}
                          </button>
                        )}
                      </>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        begin(
                          family === "jupyter" ? "python-kernel" : "executable",
                        )
                      }
                    >
                      <Plus size={13} />
                      {t(
                        family === "jupyter"
                          ? "新建 Python 内核配置"
                          : "新建运行配置",
                      )}
                    </button>
                    {family === "jupyter" && isFile && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => begin("live")}
                      >
                        <Plug size={13} />
                        {t("连接已有内核")}
                      </button>
                    )}
                    {candidate?.custom && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => begin(candidate.kind, candidate)}
                      >
                        <Pencil size={12} />
                        {t("编辑配置")}
                      </button>
                    )}
                  </div>
                  {hidden.length > 0 && (
                    <div className="rs-removed-kernels">
                      <strong>{t("已移除的自动检测环境")}</strong>
                      {hidden.map((item) => (
                        <div key={item.key}>
                          <span>
                            {item.label}
                            <code title={item.path}><bdi dir="ltr">{item.path}</bdi></code>
                          </span>
                          <button type="button" disabled={busy} onClick={() => restoreRuntime(item.key)}>
                            <Undo2 size={13} /> {t("恢复环境")}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  {notebook && !!data.removed_kernels?.length && (
                    <div className="rs-removed-kernels">
                      <strong>{t("已隐藏的自动检测内核")}</strong>
                      {data.removed_kernels.map((row: Row) => (
                        <div key={row.kernel_key}>
                          <span>
                            {row.label}
                            <code title={row.target}>
                              <bdi dir="ltr">{row.venv || row.target}</bdi>
                            </code>
                          </span>
                          <button
                            type="button"
                            disabled={busy}
                            title={t("恢复内核")}
                            onClick={() => changeKernel(row, "restore")}
                          >
                            <Undo2 size={13} /> {t("恢复内核")}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </Options>
              </>
            ) : (
              <>
                <div className="rs-runtime-kind">
                  <strong>
                    {t(
                      editor.kind === "live"
                        ? "连接已有内核"
                        : editor.kind === "python-kernel"
                          ? "Python 内核配置"
                          : "运行程序配置",
                    )}
                  </strong>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setEditor(null);
                      resetFeedback();
                    }}
                  >
                    {t("返回选择")}
                  </button>
                </div>
                <Field name="配置名称">
                  <input
                    autoFocus
                    required
                    value={editor.label}
                    maxLength={100}
                    onChange={(e) => {
                      setEditor({ ...editor, label: e.target.value });
                      resetFeedback();
                    }}
                  />
                </Field>
                <Field
                  name={
                    editor.kind === "live"
                      ? "Jupyter 连接文件"
                      : editor.kind === "python-kernel"
                        ? "Python 解释器路径"
                        : "可执行文件路径"
                  }
                >
                  <span className="rs-runtime-path">
                    <input
                      required
                      value={editor.target}
                      spellCheck={false}
                      onChange={(e) => {
                        setEditor({ ...editor, target: e.target.value });
                        resetFeedback();
                      }}
                    />
                    <button
                      type="button"
                      title={t("浏览本地文件")}
                      aria-label={t("浏览本地文件")}
                      disabled={busy}
                      onClick={chooseFile}
                    >
                      <FolderOpen size={16} />
                    </button>
                  </span>
                </Field>
              </>
            )}
            <div className="rs-runtime-feedback" aria-live="polite">
              {result && (
                <p className="rs-runtime-result">
                  <Check size={13} />
                  {result}
                </p>
              )}
              {error && (
                <p role="alert" className="rs-runtime-error">
                  {error}
                </p>
              )}
            </div>
            <footer>
              <button
                type="button"
                disabled={
                  busy ||
                  (!editor && !candidate?.available) ||
                  (editor && (!editor.label.trim() || !editor.target.trim()))
                }
                onClick={() => submit(false)}
              >
                {t("测试连接")}
              </button>
              <Button type="submit" primary disabled={busy || !canApply}>
                {t(busy ? "处理中…" : editor ? "验证并使用" : "应用")}
              </Button>
            </footer>
          </>
        ) : error ? (
          <p role="alert">{error}</p>
        ) : (
          <Busy />
        )}
      </form>
    </Modal>
  );
}
