import React, { useCallback, useEffect, useRef } from "react";
import { X } from "lucide-react";
import { t } from "./locale";
import { closePane, openFile, paperPrefix, type Layout } from "./researchLayout";
import { explorerMime } from "./researchExplorerPaths";
import { ResizablePanes } from "./ResizablePanes";
import { paneMinimum } from "./paneSplits";
import "./research-desk.css";
import { PaneHandoff, PdfEntry } from "./PaneHandoff";
import { ThemedPane } from "./appearance";
import { fileChatAction, selectedText, useDesk } from "./workspaceUI";

export function SmallAction({
  label,
  onClick,
  children,
  disabled,
  selected,
  ...attributes
}: any) {
  return (
    <button
      {...attributes}
      className="rs-icon"
      type="button"
      aria-label={t(label)}
      title={t(label)}
      onClick={onClick}
      disabled={disabled}
      aria-pressed={selected}
    >
      {children}
    </button>
  );
}
export function PaneClose({
  close,
  corner,
}: {
  close?: () => void;
  corner?: boolean;
}) {
  if (!close) return null;
  return (
    <SmallAction
      data-close-pane
      data-pane-corner={corner || undefined}
      label="关闭此窗格"
      onClick={close}
    >
      <X size={13} />
    </SmallAction>
  );
}

export type PaneProps = {
  pane: Layout["panes"][number];
  path: string;
  active: boolean;
  slot: number;
  close?: () => void;
};

export type PaneArrangement = "auto" | "columns" | "rows";

type Props = {
  storageKey: string;
  arrangement?: PaneArrangement;
  themeFile?: (path: string) => string;
  chatFile?: (path: string) => string | undefined;
  chatWork?: (path: string) => string | undefined;
  chatSource?: (path: string) => string | undefined;
  remote?: string;
  layout: Layout;
  update: React.Dispatch<React.SetStateAction<Layout>>;
  dropScope?: string;
  dropType?: string;
  dropPath?: (dt: DataTransfer, target: Element) =>
    string | undefined | Promise<string | undefined>;
  children: (props: PaneProps) => React.ReactNode;
};

export function WorkspacePanes({
  layout,
  themeFile,
  chatFile,
  chatWork,
  chatSource,
  remote,
  update: S,
  storageKey,
  arrangement = "auto",
  dropScope,
  dropType,
  dropPath,
  children,
}: Props) {
  const desk = useDesk();
  const stacked = arrangement === "rows";
  const workspace = useRef<HTMLDivElement>(null);
  const focusPane = useCallback(
    (id: string) => {
      S((old) => {
        const active = old.panes.findIndex((pane) => pane.id === id);
        return active < 0 || active === old.active ? old : { ...old, active };
      });
    },
    [S],
  );
  useEffect(() => {
    // A click inside the native PDF viewer transfers focus into an iframe.
    let frame = 0;
    const focusEmbeddedPane = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const target = document.activeElement;
        if (
          !(target instanceof HTMLIFrameElement) ||
          !workspace.current?.contains(target)
        )
          return;
        const pane = target.closest<HTMLElement>(".rs-pane");
        if (pane?.dataset.pane) focusPane(pane.dataset.pane);
      });
    };
    window.addEventListener("blur", focusEmbeddedPane);
    return () => {
      window.removeEventListener("blur", focusEmbeddedPane);
      cancelAnimationFrame(frame);
    };
  }, [focusPane]);

  return (
    <div ref={workspace} className="workspace-editor-grid">
      <ResizablePanes
        className="rs-panes"
        custom={
          layout.splitTree
            ? {
                tree: layout.splitTree,
                active: layout.panes[layout.active].id,
                labels: { x: t("调整并排窗口宽度"), y: t("调整上下窗口高度") },
                commit: (tree) =>
                  S((old) =>
                    old.splitTree === layout.splitTree
                      ? { ...old, splitTree: tree }
                      : old,
                  ),
              }
            : undefined
        }
        verticalStack={stacked}
        wrap={arrangement === "auto"}
        minSize={
          stacked
            ? paneMinimum.height
            : arrangement === "columns"
              ? paneMinimum.width
              : undefined
        }
        storageKey={storageKey + (stacked ? ":pane-heights" : ":pane-widths")}
        label={stacked ? t("调整上下窗口高度") : t("调整并排窗口宽度")}
        tracks={layout.panes.map((pane, slot) => {
          const path = layout.tabs.find((t) => t.id === pane.tab)?.path || "";
          const active = slot === layout.active;
          const filename = path && themeFile ? themeFile(path) : path;
          const pdf = /\.pdf$/i.test(filename) || (path.startsWith(paperPrefix) && (!filename || filename === path));
          const close =
            layout.panes.length > 1
              ? () => S((old) => closePane(old, pane.id))
              : undefined;
          const activate = (event: React.SyntheticEvent) => {
            if (!(event.target as Element).closest("[data-close-pane]"))
              focusPane(pane.id);
          };
          return {
            id: pane.id,
            content: (
              <ThemedPane
                path={filename?.startsWith(":") ? "" : filename}
                className={"rs-pane" + (active ? " focus" : "")}
                data-pane={pane.id}
                data-chat-path={(chatFile ? chatFile(path) : path.startsWith(":") ? undefined : filename) || undefined}
                data-chat-remote={remote}
                data-chat-source={chatSource?.(path)}
                data-chat-work={chatWork ? chatWork(path) : path.startsWith(paperPrefix) ? path.slice(paperPrefix.length) : undefined}
                onContextMenu={(e: React.MouseEvent<HTMLElement>) => {
                  if (e.defaultPrevented || (e.target as Element).closest(
                    "button,a,input,textarea,select,[contenteditable=true],.cm-editor,[role=menu],.source-toolbar,.wa-bar",
                  )) return;
                  const origin = e.currentTarget;
                  const quote = selectedText(origin);
                  const send = fileChatAction(desk, origin, quote);
                  if (!send) return;
                  e.preventDefault();
                  e.stopPropagation();
                  desk.setMenu({origin, x:e.clientX, y:e.clientY, actions:[
                    ...(quote ? [{label:t("复制"),run:()=>void navigator.clipboard.writeText(quote)}] : []),
                    send,
                  ]});
                }}
                onPointerDownCapture={activate}
                onFocusCapture={activate}
                onDragOverCapture={(e) => {
                  if (e.defaultPrevented) return;
                  if (
                    (dropScope &&
                      e.dataTransfer.types.includes(explorerMime)) ||
                    (dropType && e.dataTransfer.types.includes(dropType))
                  ) {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "copy";
                  }
                }}
                onDropCapture={async (e) => {
                  if (e.defaultPrevented) return;
                  const raw = dropScope && e.dataTransfer.getData(explorerMime);
                  let paths: string[] = [];
                  if (raw) {
                    try {
                      const input = JSON.parse(raw);
                      if (input.scope !== dropScope) return;
                      paths = input.items
                        .filter((item: any) => !item.dir)
                        .map((item: any) => item.path);
                    } catch {
                      return;
                    }
                  } else {
                    const path = dropPath?.(e.dataTransfer, e.target as Element);
                    if (!path) return;
                    // Capture the drop before any asynchronous file registration.
                    e.preventDefault();
                    e.stopPropagation();
                    const id = typeof path === "string" ? path : await path;
                    if (id) paths = [id];
                  }
                  if (!paths.length) return;
                  e.preventDefault();
                  e.stopPropagation();
                  S((old) => {
                    const active = old.panes.findIndex((p) => p.id === pane.id);
                    if (active < 0) return old;
                    let next = { ...old, active };
                    for (const id of [...paths].reverse())
                      next = openFile(next, id);
                    return next;
                  });
                }}
              >
                <PdfEntry pdf={pdf}>
                  <PaneHandoff target={path} />
                  {children({ path, pane, active, slot, close })}
                </PdfEntry>
              </ThemedPane>
            ),
          };
        })}
      />
    </div>
  );
}
