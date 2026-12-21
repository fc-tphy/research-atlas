import React, { useEffect, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  PanelLeftClose,
  type LucideIcon,
} from "lucide-react";
import { t } from "./locale";
import { tr } from "./writingUtils";
import { atButton, Nearby } from "./Nearby";
import { type useNameEditor } from "./NameEditor";
import { ResizablePanes } from "./ResizablePanes";
import { SmallAction } from "./WorkspacePanes";
import type { Row } from "./shared";
import "./project-sidebar.css";

type Anchor = ReturnType<typeof atButton>;
type FolderActions = {
  choosing?: boolean;
  choose: () => void;
  hide: () => void;
};

export function LocalFolderActions({ choosing, choose, hide }: FolderActions) {
  return (
    <>
      <SmallAction label="打开文件夹…" disabled={choosing} onClick={choose}>
        <FolderOpen size={15} />
      </SmallAction>
      <SmallAction label="收起目录" onClick={hide}>
        <PanelLeftClose size={14} />
      </SmallAction>
    </>
  );
}

type Action = {
  id: string;
  icon: LucideIcon;
  label: string;
  run: (origin: Anchor) => void;
};

type Controls = FolderActions & {
  id: string;
  title: string;
  label: string;
  icon: LucideIcon;
  projects: Row[] | ((signal: AbortSignal) => Promise<Row[]>);
  select: (id: string) => void;
  rename: ReturnType<ReturnType<typeof useNameEditor>["renameActions"]>;
  actions: Action[];
  children: React.ReactNode;
};

// The SSH layout hosts the same controls in the local machine row.
export function ProjectControls({
  id,
  title,
  icon: Icon,
  label,
  projects,
  select,
  rename,
  actions,
  children,
  ...folder
}: Controls) {
  const [anchor, show] = useState<Anchor | null>(null);
  const [items, setItems] = useState<Row[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!anchor || typeof projects !== "function") return;
    const controller = new AbortController();
    const { signal } = controller;
    setError("");
    projects(signal)
      .then((rows) => {
        if (!signal.aborted) setItems(rows);
      })
      .catch((e) => {
        if (!signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [anchor, projects]);

  function commit(run: Action["run"]) {
    show(null);
    anchor.button.focus({ preventScroll: true });
    run(anchor);
  }
  const list = typeof projects === "function" ? items : projects;
  // Keep the current title available while a large manuscript list loads.
  const options = list.some((p) => p.id === id)
    ? list
    : [{ id, title }, ...list];
  return (
    <>
      <button
        type="button"
        value={id}
        className="rs-project-switch"
        aria-label={label + " · " + title}
        aria-haspopup="menu"
        aria-expanded={!!anchor}
        title={title + " · " + label}
        onContextMenu={rename.onContextMenu}
        onClick={(e) => show(anchor ? null : atButton(e.currentTarget))}
        onKeyDown={(e) => {
          rename.onKeyDown(e);
          if (!anchor && ["ArrowDown", "ArrowUp"].includes(e.key)) {
            e.preventDefault();
            show(atButton(e.currentTarget));
          }
        }}
      >
        <Icon size={15} />
        <span translate="no">{title}</span>
        <ChevronDown size={13} />
      </button>
      {children}
      <LocalFolderActions {...folder} />
      {anchor && (
        <Nearby
          menu
          className="rs-project-menu"
          anchor={anchor}
          label={label}
          close={() => show(null)}
        >
          <div className="rs-project-options" role="group" aria-label={label}>
            {options.map((p) => (
              <button
                key={p.id}
                role="menuitemradio"
                value={p.id}
                aria-checked={p.id === id}
                title={[p.title, p.folder || p.path]
                  .filter(Boolean)
                  .join(" · ")}
                onFocus={(e) =>
                  e.currentTarget.scrollIntoView({ block: "nearest" })
                }
                onClick={() => commit(() => select(p.id))}
              >
                {p.id === id ? <Check size={14} /> : <Icon size={14} />}
                <span translate="no">{p.id === id ? title : p.title}</span>
              </button>
            ))}
            {error && <small role="alert">{error}</small>}
          </div>
          {actions.map(({ id, label, run, icon: ActionIcon }) => (
            <button
              key={id}
              value={id}
              role="menuitem"
              onClick={() => commit(run)}
            >
              <ActionIcon size={14} />
              <span>{label}</span>
            </button>
          ))}
        </Nearby>
      )}
    </>
  );
}

export function ProjectSections({
  storageKey,
  foldKey = storageKey + ":papers-folded",
  hasPapers,
  files,
  children,
}: {
  storageKey: string;
  foldKey?: string;
  hasPapers: boolean;
  files: React.ReactNode;
  children: React.ReactNode;
}) {
  const [folded, fold] = useState<boolean | null>(() => {
    const saved = localStorage.getItem(foldKey);
    return saved === null ? null : saved === "true";
  });
  const closed = folded ?? !hasPapers;
  const label = tr("Linked literature", "关联文献");
  return (
    <ResizablePanes
      className="rs-sidebar-sections"
      storageKey={storageKey}
      verticalStack
      label={t("调整文件和文献区域高度")}
      minSize={72}
      collapseLast={closed}
      tracks={[
        { id: "files", weight: 0.6, content: files },
        {
          id: "papers",
          weight: 0.4,
          content: (
            <>
              <header className="rs-papers-heading workspace-explorer-head">
                <button
                  className="rs-explorer-title"
                  aria-expanded={!closed}
                  title={label}
                  onClick={() => {
                    localStorage.setItem(foldKey, String(!closed));
                    fold(!closed);
                  }}
                >
                  <span>{label}</span>
                  {closed ? (
                    <ChevronRight size={12} />
                  ) : (
                    <ChevronDown size={12} />
                  )}
                </button>
              </header>
              {children}
            </>
          ),
        },
      ]}
    />
  );
}
