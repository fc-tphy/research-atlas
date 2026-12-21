import React from "react";
import { Clock3 } from "lucide-react";
import { localeTag, t } from "./locale";
import { tr } from "./writingUtils";
import type { Row } from "./shared";

export function cellUsageSummary(usage?: Row) {
  if (!usage?.finished || !Number.isFinite(usage.elapsed_seconds)) return null;
  const seconds = usage.elapsed_seconds,
    cpu = usage.average_cpu_percent,
    memory = usage.peak_rss_bytes;
  const format = (v: number, d = 1) =>
    v.toLocaleString(localeTag(), { maximumFractionDigits: d });
  const elapsed =
    seconds < 1
      ? format(seconds * 1000, 0) + " ms"
      : seconds < 60
        ? format(seconds, 2) + " s"
        : Math.floor(seconds / 60) + " min " + format(seconds % 60) + " s";
  const items = [elapsed],
    details = [t("耗时") + " " + elapsed];
  if (Number.isFinite(cpu)) {
    items.push("CPU " + format(cpu) + "%");
    details.push(t("平均 CPU") + " " + format(cpu) + "%");
  }
  if (Number.isFinite(memory)) {
    const size =
      memory >= 1024 ** 3
        ? format(memory / 1024 ** 3, 2) + " GiB"
        : format(memory / 1024 ** 2) + " MiB";
    items.push(size);
    details.push(t("峰值内存") + " " + size);
  }
  const tip =
    details.join(" · ") +
    "\n" +
    (usage.scope === "external_kernel"
      ? tr(
          "External kernel. Only execution time is available.",
          "外部内核仅记录耗时。",
        )
      : tr(
          "CPU and peak resident memory for the kernel or process tree during this execution. One core equals 100%.",
          "本次执行期间内核或进程树的平均 CPU 和采样峰值内存。一个逻辑核心对应 100%。",
        ));
  return { items, tip, description: details.join(" · ") };
}

export function CellUsage({ usage }: { usage?: Row }) {
  const data = cellUsageSummary(usage);
  if (!data) return null;
  const { items, tip, description } = data;
  return (
    <span className="rs-cell-usage" aria-label={description} title={tip}>
      <Clock3 size={11} />
      {items.map((item, i) => (
        <span key={i}>{item}</span>
      ))}
    </span>
  );
}
