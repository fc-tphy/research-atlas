import React, { useState } from "react";
import { Archive, RotateCw, Trash2 } from "lucide-react";
import { api, Button, ErrorLine, Modal, useLoad } from "./shared";
import { localeTag, t } from "./locale";

export type Group = "background" | "chat";
export type Bucket = "queued" | "attention" | "succeeded" | "cancelled" | "history";
type Period = "succeeded_days" | "cancelled_days" | "failed_days" | "history_days";
export type Retention = Record<Period, number | null> & {
  enabled: boolean;
  archive_resolved: boolean;
  merge_failures: boolean;
};
export type CleanupTarget = {
  group: Group;
  bucket: Bucket | "due";
  ids?: string[];
  retry?: boolean;
};
type Summary = { archive: number; purge: number; bytes: number; token: string };
const days = [0, 1, 3, 7, 30, 90];
const periods: [Period, string][] = [
  ["succeeded_days", "已完成"], ["cancelled_days", "已取消"],
  ["failed_days", "失败"], ["history_days", "历史记录"],
];
const groupName = (group: Group) => t(group === "chat" ? "对话任务" : "后台任务");
const count = (n: number) => n.toLocaleString(localeTag());
function bytes(n: number) {
  const unit = n < 1024 ? 0 : n < 1048576 ? 1 : n < 1073741824 ? 2 : 3;
  return (n / 1024 ** unit).toLocaleString(localeTag(), {maximumFractionDigits: 1}) +
    " " + ["B", "KiB", "MiB", "GiB"][unit];
}

function PeriodField({label, value, onChange}: {
  label: string; value: number | null; onChange: (v: number | null) => void;
}) {
  const [custom, setCustom] = useState(value !== null && !days.includes(value));
  return <div className="task-setting">
    <span>{t(label)}</span>
    <div className="task-period">
      <select aria-label={t(label)} value={custom ? "custom" : value ?? "forever"} onChange={e => {
        const next = e.target.value;
        setCustom(next === "custom");
        onChange(next === "custom" ? value || 14 : next === "forever" ? null : Number(next));
      }}>
        {days.map(n => <option key={n} value={n}>{!n ? t("立即") : n === 1 ? t("1 天") : t("{n} 天", {n})}</option>)}
        <option value="forever">{t("永久保留")}</option>
        <option value="custom">{t("自定义")}</option>
      </select>
      {custom && <input aria-label={t("自定义保留天数")} type="number" required min={1} step={1} max={36500}
        value={value || ""} onChange={e => onChange(Number(e.target.value))}/>}
      {custom && t("天")}
    </div>
  </div>;
}

export function TaskSettings({group, initial, concurrency, anchor, close, saved, preview}: {
  group: Group; initial: Retention; concurrency?: number; anchor: DOMRect;
  close: () => void; saved: () => void; preview: () => void;
}) {
  const [draft, set] = useState(initial);
  const [limit, edit] = useState(String(concurrency ?? ""));
  const [busy, setBusy] = useState(false), [error, fail] = useState("");
  const modified = Object.keys(initial).some(k => draft[k] !== initial[k]) ||
    (concurrency != null && Number(limit) !== concurrency);
  async function apply() {
    if (busy) return;
    setBusy(true);
    try {
      const changes = concurrency == null || concurrency === Number(limit)
        ? draft : {...draft, concurrency: Number(limit)};
      await api("jobs/retention", "PATCH", {group, changes});
      saved();
    } catch (e) { fail((e as Error).message); }
    finally { setBusy(false); }
  }
  const toggle = (key: "enabled" | "archive_resolved" | "merge_failures", title: string) =>
    <label className="task-setting"><span>{t(title)}</span>
      <input type="checkbox" role="switch" checked={draft[key]}
        onChange={e => set({...draft, [key]:e.target.checked})}/>
    </label>;
  return <Modal title={groupName(group) + " · " + t("任务设置")} className="task-panel task-settings"
    close={close} style={{top: Math.min(anchor.bottom + 7, Math.max(10, innerHeight - 552)),
      right: Math.max(10, Math.min(innerWidth - anchor.right, innerWidth - 440))}}>
    <form onSubmit={e => { e.preventDefault(); void apply(); }}>
      {concurrency != null && <label className="task-setting" title={t("调整后立即生效，已开始的任务会继续完成。")}>
        <span>{t("文献分析并发数")}</span>
        <input type="number" min={1} step={1} required value={limit} onChange={e => edit(e.target.value)}/>
      </label>}
      {toggle("merge_failures", "合并同一任务的连续失败记录")}
      <section>
        {toggle("enabled", "自动清理")}
        <p>{t(draft.enabled ? "每天空闲时整理，立即清理的项目会在下次空闲时处理。" : "已暂停自动清理，仍可手动按规则整理。")}</p>
        {toggle("archive_resolved", "同一目标成功后归档之前的失败记录")}
      </section>
      <section>
        <h3>{t("保留时间")}</h3>
        {periods.map(([key, label]) => <PeriodField key={key} label={label} value={draft[key]}
          onChange={v => set({...draft, [key]:v})}/>)}
        <p>{t("任务到期后归档。历史记录从归档日起计时，到期后清理。")}</p>
      </section>
      <ErrorLine text={error}/>
      <footer>
        <Button disabled={busy || modified} onClick={preview} title={modified ? t("请先保存设置") : ""}>
          {t("清理预览")}
        </Button>
        <Button primary type="submit" disabled={busy || !modified}>{t("保存")}</Button>
      </footer>
    </form>
  </Modal>;
}

export function TaskConfirmation({target, close, finished}: {
  target: CleanupTarget; close: () => void; finished: (message: string, errors: string[]) => void;
}) {
  const [busy, setBusy] = useState(false), [error, fail] = useState("");
  const {bucket, ids, retry, group} = target;
  const [revision, refresh] = useState(0);
  const [data, loadError, setData] = useLoad(
    () => retry ? Promise.resolve(null) : api("jobs/cleanup", "POST", target),
    [target, revision],
  );
  const preview: Summary = data;
  async function apply() {
    if (busy) return;
    setBusy(true);
    try {
      if (retry) {
        const errors: string[] = [];
        for (const id of ids) {
          try { await api("jobs/" + id + "/retry", "POST", {group, bucket}); }
          catch (e) { errors.push(t((e as Error).message)); }
        }
        finished(t("已提交 {n} 项重试", {n: count(ids.length - errors.length)}), errors);
      } else {
        const result: Summary = await api("jobs/cleanup", "POST", {...target, token: preview.token});
        finished(t("已归档 {a} 项，清理 {b} 项历史记录", {a:count(result.archive), b:count(result.purge)}), []);
      }
    } catch (e) { fail((e as Error).message); }
    finally { setBusy(false); }
  }
  const eligible = retry ? ids?.length : preview && preview.archive + preview.purge;
  const title = retry ? "重试所选" : "清理预览";
  const action = retry ? "确认重试" : bucket === "history" ? "清理历史记录" : bucket === "due" ? "按规则清理" : "确认归档";
  const Icon = retry ? RotateCw : bucket === "history" ? Trash2 : Archive;
  const category = {attention:"需处理", succeeded:"已完成", cancelled:"已取消", history:"历史记录", queued:"排队中", due:"按保留规则"}[bucket];
  return <Modal title={t(title)} close={() => {if (!busy) close();}} className="task-panel task-confirmation">
    <h3>{groupName(group)} · {t(category)}
      {ids ? " · " + t("已选 {n} 项", {n:count(ids.length)}) : bucket !== "due" && " · " + t("所有分页")}</h3>
    {retry ? <p>{t("将重新执行所选任务，可能使用模型额度。不会重试折叠在内的其他任务。")}</p>
      : preview ? <>
        <div className="task-summary">
          <div>{t("移入历史记录")}<strong>{count(preview.archive)}</strong></div>
          <div>{t("清理历史记录")}<strong>{count(preview.purge)}</strong></div>
          <div>{t("预计可复用空间")}<strong>{bytes(preview.bytes)}</strong></div>
        </div>
        <p>{t("保留对话、用量、文件和任务成果。只清理历史列表项和重复数据，数据库文件大小可能保持不变。")}</p>
        <p>{t("运行、排队、待授权、待核对和待恢复的分析不会被清理。")}</p>
        {!eligible && <p role="status">{t("当前没有可清理的记录。")}</p>}
      </> : !loadError && <p>{t("加载中…")}</p>}
    <ErrorLine text={error || loadError}/>
    <footer>
      <Button disabled={busy} onClick={close}>{t("取消")}</Button>
      {!retry && (error || loadError)
        ? <Button primary disabled={busy} onClick={() => {
            fail("");
            setData(null);
            refresh(n => n + 1);
          }}><RotateCw size={14}/>{t("重新预览")}</Button>
        : <Button primary disabled={busy || !eligible} onClick={apply}><Icon size={14}/>{t(action)}</Button>}
    </footer>
  </Modal>;
}
