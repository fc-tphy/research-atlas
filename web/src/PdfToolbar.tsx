import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { FileTitle, type FileBar } from "./FilePdf";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  Ellipsis,
  MousePointer2,
  Pin,
  PinOff,
  SlidersHorizontal,
  X,
  type LucideIcon,
} from "lucide-react";
import { t } from "./locale";
import { Modal } from "./shared";
import { useDesk } from "./workspaceUI";

export type ToolbarAction = {
  id: string;
  label: string;
  icon: LucideIcon;
  group: "view" | "nav" | "pens" | "end";
  run: () => void;
  extra?: boolean;
  disabled?: boolean;
  pressed?: boolean;
  expanded?: boolean;
  pen?: boolean;
  color?: string;
};

export function ReaderOptions({ label, icon: Icon, children }: any) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    function away(e: PointerEvent) {
      if (ref.current?.open && !ref.current.contains(e.target as Node))
        ref.current.open = false;
    }
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, []);
  return (
    <details
      className="toolbar-pop"
      ref={ref}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          e.currentTarget.open = false;
          e.currentTarget.querySelector("summary")?.focus();
        }
      }}
    >
      <summary aria-label={label} title={label}>
        <Icon size={15} />
      </summary>
      <div className="reader-options">{children}</div>
    </details>
  );
}
// Size the flexible track, never the buttons it contains. Showing/hiding a
// tool cannot feed back into the measured width while a pane is being resized.
const priority = [
  "previous", "next", "zoom-out", "zoom-in", "highlight", "outline", "capture", "find",
  "fit-width", "underline", "color", "eraser", "back", "fit-page",
];

function useToolCapacity(readOnly: boolean) {
  const track = useRef<HTMLDivElement>(null);
  const [capacity, setCapacity] = useState(0);
  useLayoutEffect(() => {
    const row = track.current;
    const page = row.querySelector<HTMLElement>(".pdf-page-index");
    const pin = row.parentElement.querySelector<HTMLElement>(".pdf-pin");
    const measure = () => {
      const size = pin.offsetWidth;
      if (!row.clientWidth || !size) return;
      // Reserve the group gaps, separator and the wider color picker.
      const room = row.clientWidth - (page?.offsetWidth || 0) - 34;
      setCapacity(Math.max(0, Math.floor(room / size) - (readOnly ? 0 : 1)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    observer.observe(pin);
    if (page) observer.observe(page);
    return () => observer.disconnect();
  }, [readOnly]);
  return { track, capacity };
}

export function PdfToolbar({
  actions,
  bar,
  readOnly,
  pageField,
  pointer,
  select,
  close,
}: {
  actions: ToolbarAction[];
  bar?: FileBar;
  readOnly?: boolean;
  pageField: React.ReactNode;
  pointer: boolean;
  select: () => void;
  close?: () => void;
}) {
  const desk = useDesk();
  const [editing, setEditing] = useState(false);
  const preferred =
    desk.settings.pdfToolbarItems ??
    actions.filter((a) => !a.extra).map((a) => a.id);
  const { track, capacity } = useToolCapacity(!!readOnly);
  const available = actions.filter((a) => preferred.includes(a.id));
  const rank = (a: ToolbarAction) => {
    if (a.pressed && a.group === "pens") return -1;
    // Tools explicitly brought out of More should not lose to all defaults.
    if (a.extra) return 1.5;
    const index = priority.indexOf(a.id);
    return index < 0 ? priority.length : index;
  };
  const visible = new Set(
    available.sort((a, b) => rank(a) - rank(b)).slice(0, capacity),
  );
  const pinned = !!desk.settings.focusPdfToolsPinned;
  function actionButton(action: ToolbarAction, inMenu: boolean) {
    const Icon = action.icon;
    const label = t(action.label);
    return (
      <button
        key={action.id}
        type="button"
        title={label}
        aria-label={label}
        data-tool={action.id}
        data-pen={action.pen ? action.id : undefined}
        className={
          action.id === "outline"
            ? "pdf-outline-toggle"
            : action.color && !inMenu
              ? "pdf-color-toggle"
              : undefined
        }
        aria-pressed={action.pressed}
        aria-expanded={action.expanded}
        disabled={action.disabled}
        onClick={(e) => {
          if (
            inMenu &&
            (action.expanded !== undefined ||
              (action.group === "pens" && action.id !== "undo") ||
              ["source-note", "ask", "ask-image"].includes(action.id))
          ) {
            const menu = e.currentTarget.closest("details");
            if (menu) menu.open = false;
          }
          action.run();
        }}
      >
        {action.color ? (
          <>
            <i style={{ background: action.color }} />
            {!inMenu && <ChevronDown />}
          </>
        ) : (
          <Icon />
        )}
        {inMenu && (
          <>
            {label}
            {action.pressed && <Check />}
          </>
        )}
      </button>
    );
  }
  const group = (name: ToolbarAction["group"]) =>
    actions
      .filter((a) => a.group === name && visible.has(a))
      .map((a) => actionButton(a, false));
  return (
    <div
      className="source-toolbar pdf-toolbar"
      role="toolbar"
      aria-label={t("PDF 阅读工具")}
    >
      <FileTitle title={bar?.title} />
      <div className="pdf-tool-track" ref={track}>
        <div className="pdf-tool-group pdf-view-group">{group("view")}</div>
        <div className="pdf-tool-group source-location">
          {group("nav")}
          {pageField}
        </div>
        <div className="pdf-tool-group pdf-pens">
          {!readOnly && (
            <button
              type="button"
              title={t("普通指针")}
              aria-label={t("普通指针")}
              data-tool="pointer"
              aria-pressed={pointer}
              onClick={select}
            >
              <MousePointer2 />
            </button>
          )}
          {group("pens")}
        </div>
        <div className="pdf-tool-group pdf-end-tools">{group("end")}</div>
      </div>
      <div className="pdf-tool-group pdf-fixed-tools">
        {bar?.actions}
        <button
          type="button"
          className="pdf-pin"
          data-pin-control
          title={t(pinned ? "自动隐藏阅读工具栏" : "固定阅读工具栏")}
          aria-pressed={pinned}
          onClick={() => desk.change({ focusPdfToolsPinned: !pinned })}
        >
          {pinned ? <Pin /> : <PinOff />}
        </button>
        <ReaderOptions icon={Ellipsis} label={t("更多阅读工具")}>
          {actions
            .filter((a) => !visible.has(a))
            .map((a) => actionButton(a, true))}
          {!readOnly && (
            <button
              type="button"
              className="pdf-customize-button"
              onClick={(e) => {
                const details = e.currentTarget.closest("details");
                if (details) details.open = false;
                setEditing(true);
              }}
            >
              <SlidersHorizontal />
              {t("自定义阅读工具栏")}
            </button>
          )}
        </ReaderOptions>
        {close && (
          <button
            type="button"
            data-close-pane
            title={t("关闭此窗格")}
            aria-label={t("关闭此窗格")}
            onClick={close}
          >
            <X />
          </button>
        )}
      </div>
      {editing &&
        createPortal(
          <Modal
            title={t("自定义阅读工具栏")}
            close={() => setEditing(false)}
            className="pdf-toolbar-settings"
          >
            <div className="pdf-toolbar-settings-grid">
              {actions.map((a) => (
                <label key={a.id}>
                  <input
                    type="checkbox"
                    checked={preferred.includes(a.id)}
                    onChange={(e) =>
                      desk.change({
                        pdfToolbarItems: e.target.checked
                          ? [...preferred, a.id]
                          : preferred.filter((id) => id !== a.id),
                      })
                    }
                  />
                  <a.icon size={15} />
                  <span>{t(a.label)}</span>
                </label>
              ))}
            </div>
            <button
              className="pdf-toolbar-defaults"
              type="button"
              onClick={() => desk.change({ pdfToolbarItems: undefined })}
            >
              {t("恢复默认工具栏")}
            </button>
          </Modal>,
          document.body,
        )}
    </div>
  );
}
