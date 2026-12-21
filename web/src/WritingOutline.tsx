import React, { useMemo } from "react";
import { base, tr } from "./writingUtils";
import { texHeadings, type Heading } from "./writingHeadings";

export function WritingOutline({
  name,
  source,
  canJump,
  onJump,
}: {
  name: string;
  source: string;
  canJump: boolean;
  onJump: (heading: Heading) => void;
}) {
  const rows = useMemo(() => texHeadings(name, source), [name, source]);
  return (
    <div className="wa-grow wa-scroll wa-headings" key={name}>
      {name && (
        <div className="wa-outline-name" title={name}>
          {base(name)}
        </div>
      )}
      {!rows.length && (
        <div className="wa-outline-empty">
          {name
            ? tr("No headings", "没有章节标题")
            : tr("Select a TeX file", "请选择 TeX 文件")}
        </div>
      )}
      {rows.map((row) => (
        <button
          key={row.from}
          className="wa-outline"
          disabled={!canJump}
          style={{ paddingLeft: 10 + Math.min(row.level, 6) * 12 }}
          title={canJump
            ? name + " · " + row.text
            : row.text + " · " + tr("Show this TeX file to jump", "此 TeX 未在视图中，仅预览大纲")}
          onClick={() => onJump(row)}
        >
          {row.text}
        </button>
      ))}
    </div>
  );
}
