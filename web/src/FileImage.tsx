import React, { useState } from "react";
import { createPortal } from "react-dom";
import { Maximize2, ZoomIn, ZoomOut } from "lucide-react";
import { FileTitle, type FileBar } from "./FilePdf";
import { PaneClose, SmallAction } from "./WorkspacePanes";
import { t } from "./locale";
import "./file-preview.css";

type Props = {
  url: string;
  name: string;
  bar?: FileBar;
  host?: HTMLElement | null;
  embedded?: boolean;
  singleClick?: boolean;
  onError?: () => void;
};

// The editor can host the same controls in its existing header. No duplicate bar.
export function FileImage({ url, name, bar, host, embedded, singleClick, onError }: Props) {
  const [scale, setScale] = useState<number | null>(null);
  const [natural, setNatural] = useState({ width: 0, height: 0 });
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const viewer = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    if (embedded) setSlot(viewer.current?.closest(".rs-pane")?.querySelector<HTMLElement>("[data-image-tools]") ?? null);
  }, [embedded]);
  const toggle = () => setScale(n => n === null ? 1 : null);
  const tools = (
    <div
      className="rs-image-toolbar"
      role="toolbar"
      aria-label={t("图像预览")}
    >
      <span>
        {natural.width ? natural.width + " × " + natural.height : ""}
      </span>
      <SmallAction
        label="缩小"
        onClick={() => setScale((n) => Math.max(0.125, (n ?? 1) / 1.25))}
      >
        <ZoomOut size={14} />
      </SmallAction>
      <button type="button" title={t("原始大小")} onClick={() => setScale(1)}>
        {scale === null ? t("适合窗口") : Math.round(scale * 100) + "%"}
      </button>
      <SmallAction
        label="放大"
        onClick={() => setScale((n) => Math.min(8, (n ?? 1) * 1.25))}
      >
        <ZoomIn size={14} />
      </SmallAction>
      <SmallAction label="适合窗口" onClick={() => setScale(null)}>
        <Maximize2 size={14} />
      </SmallAction>
    </div>
  );
  const target = host ?? slot;
  return (
    <div ref={viewer} className="rs-image-viewer atlas-file-preview">
      {target ? createPortal(tools, target) : !embedded && host === undefined && (
        <div className="afp-bar" data-pane-drag>
          <FileTitle title={bar?.title} />
          <div className="afp-grow" />
          {tools}
          {bar?.actions}
          <PaneClose close={bar?.close} />
        </div>
      )}
      <div className="rs-image ex-image" data-fit={scale === null || undefined} data-actual={scale !== null}>
        <img
          src={url}
          alt={name}
          onError={onError}
          data-zoom={scale !== null}
          onClick={singleClick ? toggle : undefined}
          onDoubleClick={singleClick ? undefined : toggle}
          style={
            scale === null
              ? undefined
              : {
                  width: natural.width * scale,
                  maxWidth: "none",
                  maxHeight: "none",
                }
          }
          onLoad={(e) =>
            setNatural({
              width: e.currentTarget.naturalWidth,
              height: e.currentTarget.naturalHeight,
            })
          }
        />
      </div>
    </div>
  );
}
