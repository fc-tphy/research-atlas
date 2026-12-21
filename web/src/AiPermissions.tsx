import { PermissionWindow } from "./PermissionWindow";
import { LiveSettings, shareEditor } from "./liveContext";
import {
  openModelSettings,
  useConnections,
  useModelCatalog,
} from "./modelCatalog";
import { RefreshCw } from "lucide-react";
import React, { useState } from "react";
import { t } from "./locale";
import { effortLabel } from "./chatDraft";
import { api, Busy, ErrorLine, useLoad } from "./shared";
import {
  PermissionRecordPicker,
  type PermissionDirectory,
} from "./PermissionRecordPicker";

const sharing = [
  ["local", "仅本地处理"],
  ["selection", "允许发送选区"],
  ["full", "允许发送全文"],
];
const analysis = [
  ["local", "仅本地整理"],
  ["abstract", "允许分析摘要"],
  ["full", "允许分析全文"],
];

function Choice({
  label,
  value,
  options,
  change,
}: {
  label: string;
  value: string;
  options: string[][];
  change: (value: string) => void;
}) {
  return (
    <label className="permission-row">
      <span>{t(label)}</span>
      <select
        aria-label={t(label)}
        value={value}
        onChange={(e) => change(e.target.value)}
      >
        {options.map(([v, name]) => (
          <option key={v} value={v}>
            {t(name)}
          </option>
        ))}
      </select>
    </label>
  );
}

type SettingsProps = Omit<
  React.ComponentProps<typeof PermissionWindow>,
  "records" | "general"
> &
  Partial<PermissionDirectory> & {
    manuscript?: React.ReactNode;
    refresh: () => void;
  };

export function AiPermissions({
  initialView = "",
  schemes = [],
  counts,
  recursive = true,
  refresh,
  manuscript,
  ...windowProps
}: SettingsProps) {
  return (
    <PermissionWindow
      {...windowProps}
      general={<GeneralSettings manuscript={manuscript} workspace={windowProps.workspace} />}
      records={
        <RecordSettings
          {...{ initialView, schemes, counts, recursive, refresh }}
        />
      }
    />
  );
}

function GeneralSettings({ manuscript, workspace }: { manuscript?: React.ReactNode; workspace: string }) {
  const [busy, saving] = useState(false);
  const [error, fail] = useState("");
  const [policy, loadError, setPolicy] = useLoad(
    () => api("ai-permissions"),
    [],
  );
  const connections = useConnections();
  const connection =
    connections.available.find((c) => c.id === policy?.background_connection)
      ?.id || "";
  const catalog = useModelCatalog(policy ? connection : "");
  const { items: models, open: loadModels, error: modelError } = catalog;
  async function update(changes: Record<string, string | boolean>) {
    saving(true);
    fail("");
    try {
      setPolicy({ ...policy, ...changes });
      const saved = await api("ai-permissions", "PATCH", changes);
      setPolicy(saved);
      if ("share_editor" in changes) shareEditor(saved.share_editor);
    } catch (e) {
      fail(e.message);
      setPolicy(policy);
    } finally {
      saving(false);
    }
  }
  const write = (field: string, value: string | boolean) => update({[field]: value});
  const modes = [
    ["agent", "工作区读写"],
    ["discuss", "只读"],
  ];
  const background = models.find(
    (m) => m.id === (policy?.background_model || catalog.default),
  );
  if (policy?.chat_mode === "legacy")
    modes.unshift(["legacy", "沿用已有对话设置"]);
  return (
    <>
      <ErrorLine text={error || loadError} />
      {policy ? (
        <fieldset disabled={busy} className="permission-fields">
          <Choice
            label="对话权限"
            value={policy.chat_mode}
            options={modes}
            change={(v) => write("chat_mode", v)}
          />
          <p className="permission-note">
            {t("应用于所有模块和连接，从下一轮对话生效。")}
          </p>
          {manuscript}
          <LiveSettings workspace={workspace} policy={policy} update={update} />
          <h3 className="background-model-heading">
            {t("后台自动分析")}
            <button
              type="button"
              disabled={!connection || catalog.loading}
              onClick={catalog.refresh}
              title={t("刷新模型列表")}
              aria-label={t("刷新模型列表")}
            >
              <RefreshCw
                size={13}
                className={catalog.loading ? "cx-spin" : ""}
              />
            </button>
          </h3>
          <label className="permission-row">
            <span>{t("自动处理新文献")}</span>
            <input type="checkbox" role="switch" checked={policy.automatic_analysis !== false}
              onChange={e => write("automatic_analysis", e.target.checked)} />
          </label>
          <p className="permission-note">{t("关闭后暂停排队的自动分析。可在馆藏中右键分析选中的文献。")}</p>
          <label className="permission-row">
            <span>{t("后台连接")}</span>
            <select
              translate="no"
              disabled={!connections.available.length}
              value={connection}
              onChange={(e) => write("background_connection", e.target.value)}
            >
              {!connection && (
                <option value="" disabled>
                  {t(connections.available.length ? "选择连接" : "暂无连接")}
                </option>
              )}
              {connections.available.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          <label className="permission-row">
            <span>{t("后台模型")}</span>
            <select
              translate="no"
              title={background?.id}
              aria-label={t("后台模型")}
              value={background?.id || ""}
              disabled={!models.length}
              onFocus={loadModels}
              onChange={(e) => write("background_model", e.target.value)}
            >
              {!background && (
                <option value="" disabled>
                  {t("选择模型")}
                </option>
              )}
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          </label>
          {!!background?.efforts.length && (
            <label className="permission-row">
              <span>{t("后台思考深度")}</span>
              <select
                translate="no"
                aria-label={t("后台思考深度")}
                value={
                  background.efforts.includes(policy.background_effort)
                    ? policy.background_effort
                    : ""
                }
                onFocus={loadModels}
                onChange={(e) => write("background_effort", e.target.value)}
              >
                <option value="">
                  {t("自动选择")}
                  {background.effort &&
                    " · " + effortLabel(background.effort, background)}
                </option>
                {background.efforts.map((e: string) => (
                  <option key={e} value={e}>
                    {effortLabel(e, background)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {!connections.available.length ? (
            <button type="button" className="btn" onClick={openModelSettings}>
              {t("模型与连接")}
            </button>
          ) : (
            !background &&
            !catalog.loading && (
              <p className="permission-note">{t("请重新选择已接入的模型")}</p>
            )
          )}
          <p className="permission-note">
            {t(
              "新设置会应用于排队中和今后提交的自动分析。正在运行的任务会用原模型完成。",
            )}
          </p>
          <ErrorLine text={modelError || connections.error} />
          <h3>{t("新入库的文献")}</h3>
          <Choice
            label="AI 资料范围"
            value={policy.ai_scope}
            options={sharing}
            change={(v) => write("ai_scope", v)}
          />
          <Choice
            label="AI 分析"
            value={policy.analysis_policy}
            options={analysis}
            change={(v) => write("analysis_policy", v)}
          />
          <p className="permission-note">
            {t(
              "入库后按所选范围补全书目信息、生成简读，并依据可核对的材料评分。",
            )}
          </p>
          {[
            ["fetch_original", "缺少原件时自动查找并下载公开 PDF"],
            ["lookup", "使用确切 DOI 或 arXiv 标识查询公开书目"],
          ].map(([key, label]) => (
            <label key={key} className="permission-check">
              <input
                type="checkbox"
                checked={policy[key]}
                onChange={(e) => write(key, e.target.checked)}
              />
              {t(label)}
            </label>
          ))}
        </fieldset>
      ) : (
        !loadError && <Busy />
      )}
    </>
  );
}

function RecordSettings({
  initialView,
  schemes,
  counts,
  recursive,
  refresh,
}: PermissionDirectory & { refresh: () => void }) {
  const [resource, select] = useState("");
  const [revision, reload] = useState(0);
  const [busy, saving] = useState(false);
  const [error, fail] = useState("");
  const [record, recordError, setRecord] = useLoad(
    () => (resource ? api("objects/" + resource) : Promise.resolve(null)),
    [resource, revision],
  );
  async function write(field: string, value: string) {
    saving(true);
    fail("");
    try {
      const result =
        record.kind === "work"
          ? await api("literature/works/" + resource + "/feedback", "POST", {
              field,
              value,
              rev: record.rev,
            })
          : await api("objects/" + resource, "PATCH", {
              data: { [field]: value },
              rev: record.rev,
            });
      setRecord(result);
      refresh();
    } catch (e) {
      fail(e.message);
      reload((i) => i + 1);
    } finally {
      saving(false);
    }
  }
  return (
    <>
      <ErrorLine text={error || recordError} />
      <fieldset disabled={busy} className="permission-fields">
        <PermissionRecordPicker
          initialView={initialView}
          schemes={schemes}
          counts={counts}
          recursive={recursive}
          selected={resource}
          choose={(id) => {
            select(id);
            fail("");
          }}
        />
        <div className="permission-record-settings">
          {resource && record?.id !== resource && !recordError && <Busy />}
          {!resource && (
            <p className="permission-note">
              {t("点选条目即可调整其 AI 权限。")}
            </p>
          )}
          {record?.id === resource && (
            <>
              <h3 className="permission-selected-title" title={record.title}>
                {record.title}
              </h3>
              <Choice
                label="AI 资料范围"
                value={record.data.ai_scope || "local"}
                options={sharing}
                change={(v) => write("ai_scope", v)}
              />
              {record.kind === "work" && (
                <Choice
                  label="AI 分析"
                  value={record.data.analysis_policy || "local"}
                  options={analysis}
                  change={(v) => write("analysis_policy", v)}
                />
              )}
            </>
          )}
        </div>
      </fieldset>
    </>
  );
}
