import React, { useState } from "react";
import {
  Check,
  ChevronDown,
  Columns2,
  MonitorSmartphone,
  PanelsTopLeft,
  Rows2,
} from "lucide-react";
import { atButton, Nearby } from "./Nearby";
import type { PaneArrangement } from "./WorkspacePanes";
import { tr } from "./writingUtils";

type View = "source" | "both" | "pdf";

export function WritingViewPicker({
  view,
  custom,
  arrangement,
  show,
  arrange,
}: {
  view: View | "";
  custom: boolean;
  arrangement: PaneArrangement;
  show: (view: View) => void;
  arrange: (arrangement: PaneArrangement) => void;
}) {
  const [anchor, setAnchor] = useState<ReturnType<typeof atButton> | null>(
    null,
  );
  const label = tr("Split layout", "分栏布局");
  const options = [
    ["columns", Columns2, tr("Side by side", "左右并排")],
    ["rows", Rows2, tr("Stacked", "上下排列")],
    ["auto", MonitorSmartphone, tr("Automatic", "自动适应")],
  ] as const;
  const SplitIcon = custom
    ? PanelsTopLeft
    : arrangement === "rows"
      ? Rows2
      : Columns2;
  return (
    <>
      <div className="wa-view" role="group" aria-label={tr("Layout", "布局")}>
        <button
          data-view="source"
          title={tr("Editor only", "仅编辑器")}
          aria-pressed={view === "source"}
          onClick={() => show("source")}
        >
          TeX
        </button>
        <span className="wa-split-pair">
          <button
            data-view="both"
            title={tr("Show TeX and PDF", "同时显示 TeX 和 PDF")}
            aria-pressed={view === "both"}
            onClick={() => show("both")}
          >
            <SplitIcon /> {tr("Split", "双栏")}
          </button>
          <button
            className="wa-split-toggle"
            title={label}
            aria-label={label}
            aria-expanded={!!anchor}
            aria-haspopup="menu"
            onClick={(e) =>
              setAnchor(anchor ? null : atButton(e.currentTarget))
            }
          >
            <ChevronDown />
          </button>
        </span>
        <button
          data-view="pdf"
          title={tr("PDF only", "仅 PDF")}
          aria-pressed={view === "pdf"}
          onClick={() => show("pdf")}
        >
          PDF
        </button>
      </div>
      {anchor && (
        <Nearby
          menu
          anchor={anchor}
          label={label}
          className="wa-split-options"
          close={() => setAnchor(null)}
        >
          {custom && (
            <small>{tr("Arrange all panes", "重新排列全部窗格")}</small>
          )}
          {options.map(([value, Icon, text]) => (
            <button
              key={value}
              role="menuitemradio"
              aria-checked={!custom && value === arrangement}
              onClick={() => {
                setAnchor(null);
                anchor.button.focus({ preventScroll: true });
                arrange(value);
              }}
            >
              <Icon /> {text} {!custom && value === arrangement && <Check />}
            </button>
          ))}
        </Nearby>
      )}
    </>
  );
}
