import React, { useState } from "react";
import { Trash2 } from "lucide-react";
import { api, Field, Modal, type Row } from "./shared";
import { t } from "./locale";
import type { RuntimeScope } from "./ResearchEnvironments";

function title(row: Row) {
  if (row.removal.missing) return "移除失效配置";
  if (!row.removal.disk) return "移除运行配置";
  switch (row.removal.kind) {
    case "venv":
      return "删除虚拟环境";
    case "julia":
      return "删除 Julia 环境";
    default:
      return "移除运行配置";
  }
}

export function RemoveRuntimeButton({
  row,
  disabled,
  onClick,
}: {
  row?: Row;
  disabled: boolean;
  onClick: (row: Row) => void;
}) {
  if (!row?.removal) return null;
  const label = t(title(row));
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      className="rs-pkg-icon rs-remove-kernel rs-runtime-remove"
      disabled={disabled}
      onClick={() => onClick(row)}
    >
      <Trash2 size={15} />
      <span>{t(row.removal.disk && row.removal.kind === "venv" ? "删除环境" : title(row))}</span>
    </button>
  );
}

export function RuntimeRemoval({
  scope,
  revision,
  remote,
  row,
  cancel,
  removed,
  reopen,
}: {
  row: Row;
  cancel: () => void;
  removed: () => void;
  reopen?: () => void;
} & (
  | { scope: RuntimeScope; revision: number; remote?: never }
  | {
      scope?: never;
      revision?: never;
      remote: {
        host: string;
        submit: (purge: boolean, confirm: string) => Promise<void>;
      };
    }
)) {
  const [confirm, setConfirm] = useState("");
  const [purge, setPurge] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const target = row.removal;
  const canSubmit = !busy && confirm === target.label;
  async function remove() {
    if (!canSubmit) return;
    setBusy(true);
    setError("");
    try {
      if (remote) await remote.submit(purge, confirm);
      else
        await api("research-space/environments/remove", "PUT", {
          ...scope,
          revision,
          family: row.family,
          selection: row.choice_id || row.id,
          token: target.token,
          confirm,
          delete_files: purge,
        });
    } catch (e) {
      setError(e.message);
      setBusy(false);
      return;
    }
    removed();
  }
  return (
    <Modal
      title={title(row)}
      close={() => !busy && cancel()}
      className="rs-runtime-dialog"
    >
      <div className="rs-runtime-form">
        <div className="rs-runtime-effective">
          {remote && <span>{remote.host}</span>}
          <strong>{target.label}</strong>
          <code>{target.path}</code>
        </div>
        <p className="rs-kernel-notice">
          {t(
            target.missing
              ? "环境目录已不存在。只能清除此旧路径的配置。若环境已移动，请打开新位置管理或删除。"
              : remote
              ? "清除此远程项目中关联的运行设置，默认保留服务器上的文件。"
              : target.kind === "venv"
                ? "移除配置会解除关联的内核和文件设置，默认保留本地文件。"
                : "清除此运行配置及相关的默认和文件设置。保留已安装的程序。",
          )}
        </p>
        {target.disk ? (
          <label className={"rs-venv-kernel rs-delete-choice" + (purge ? " is-purge" : "")}>
            <input
              type="checkbox"
              checked={purge}
              disabled={busy}
              onChange={(e) => {
                setPurge(e.target.checked);
                setConfirm("");
                setError("");
              }}
            />
            {t(
              remote
                ? "同时将环境目录移到远程项目回收站"
                : target.kind === "julia"
                  ? "同时删除此 Julia 环境目录"
                  : "同时删除此虚拟环境的本地文件",
            )}
          </label>
        ) : (
          target.missing && reopen ? (
            <button type="button" disabled={busy} onClick={reopen}>{t("打开已有环境")}</button>
          ) : !target.missing && target.kind !== "runtime" && (
            <p className="rs-kernel-notice">
              {t("未识别为可独立删除的环境目录，保留磁盘文件。")}
            </p>
          )
        )}
        {purge && (
          <p className="rs-runtime-error" role="status">
            {t(
              remote
                ? "整个目录将移入服务器项目的 .atlas/trash。其他使用此环境的项目也会受影响。"
                : "将永久删除上方目录及其全部内容。其他使用此环境的项目也会受影响。",
            )}
          </p>
        )}
        <Field name="输入环境名称以确认">
          <input
            autoFocus
            autoComplete="off"
            value={confirm}
            disabled={busy}
            placeholder={target.label}
            onChange={(e) => setConfirm(e.target.value)}
          />
        </Field>
        {error && (
          <p role="alert" className="rs-runtime-error">
            {error}
          </p>
        )}
        <footer>
          <button type="button" disabled={busy} onClick={cancel}>
            {t("取消")}
          </button>
          <button
            type="button"
            className="rs-remove-kernel"
            disabled={!canSubmit}
            onClick={remove}
          >
            {t(
              busy
                ? "处理中…"
                : purge
                  ? remote
                    ? "移到远程回收站"
                    : "删除环境文件"
                  : "移除环境配置",
            )}
          </button>
        </footer>
      </div>
    </Modal>
  );
}
