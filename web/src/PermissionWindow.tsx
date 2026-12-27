import { useFloatingWindow } from "./FloatingWindow";
import ConnectedAccounts from "./ConnectedAccounts";
import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  BookOpen,
  FolderLock,
  UserRound,
  ShieldCheck,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { t } from "./locale";
import { useSharing, stopSharing } from "./liveContext";
import type { Row } from "./shared";
import ResearchAccessPanel, { moduleLocationData } from "./ResearchAccessPanel";

const tabs = [
  ["defaults", "通用设置", SlidersHorizontal],
  ["records", "已有资料", BookOpen],
  ["files", "文件权限", FolderLock],
  ["online", "账号与网站", UserRound],
] as const;
type Tab = (typeof tabs)[number][0];

type WindowProps = {
  slot: HTMLElement | null;
  workspace: string;
  root?: Row;
  research?: Row;
  onLocationChange?: () => void;
  scale: number;
  general: React.ReactNode;
  records: React.ReactNode;
};

export function PermissionWindow({
  slot,
  workspace,
  root,
  research,
  onLocationChange,
  scale,
  general,
  records,
}: WindowProps) {
  const scope =
    root?.id && (workspace === "writing" || workspace === "learning");
  const pid =
    research?.project.id || "@" + workspace + (scope ? ":" + root.id : "");
  const data = research || moduleLocationData(pid);
  const context =
    research?.project.title || (scope && root.title) || data.project.title;
  const box = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<Tab | null>(null);
  const [visited, setVisited] = useState<Partial<Record<Tab, boolean>>>({});
  const [path, setPath] = useState("");
  const visible = !!tab;
  const floating = useFloatingWindow(box, t("AI 权限") + " · " + context, close, visible);
  const sharing = useSharing(workspace);
  useEffect(() => () => stopSharing(), [pid, workspace]);

  function show(next: Tab) {
    floating.restore();
    setVisited((old) => (old[next] ? old : { ...old, [next]: true }));
    setTab(next);
  }
  function close() {
    setTab(null);
    setVisited({});
    setPath("");
  }

  useEffect(() => {
    function access(event: CustomEvent<string>) {
      setPath(event.detail || "");
      show("files");
    }
    window.addEventListener("atlas:open-file-access", access);
    const online = () => show("online");
    window.addEventListener("atlas:open-site-access", online);
    return () => {
      window.removeEventListener("atlas:open-file-access", access);
      window.removeEventListener("atlas:open-site-access", online);
    };
  }, []);

  return (
    <>
      {slot &&
        createPortal(
          <button
            className="ai-permissions-trigger"
            type="button"
            title={t("AI 权限")}
            aria-label={t("AI 权限")}
            aria-haspopup="dialog"
            aria-expanded={visible && !floating.minimized}
            aria-controls="ai-permissions"
            onClick={() => show(tab || "defaults")}
          >
            <ShieldCheck size={16} />
            <span>{t(sharing ? "共享屏幕中" : "AI 权限")}</span>
          </button>,
          slot,
        )}
      {createPortal(
        <dialog
          {...floating.frame}
          open={visible}
          id="ai-permissions"
          data-workspace={workspace}
          data-permission-tab={tab || undefined}
          className="ai-permissions"
          aria-labelledby="permission-title"
          style={{ "--ui-scale": scale } as React.CSSProperties}
        >
          <header {...floating.handle} className="permission-heading" title={t("移动权限窗口")}>
            <ShieldCheck size={18} />
            <h2 id="permission-title">{t("AI 权限")}</h2>
            <span title={context}>{context}</span>
            {floating.button}
            <button
              type="button"
              title={t("关闭")}
              aria-label={t("关闭")}
              onClick={close}
            >
              <X size={16} />
            </button>
          </header>
          <div
            className="permission-tabs"
            role="tablist"
            aria-label={t("AI 权限")}
          >
            {tabs.map(([id, name, Icon], i) => (
              <button
                key={id}
                id={"permission-tab-" + id}
                type="button"
                role="tab"
                aria-label={t(name)}
                aria-controls={"permission-" + id}
                aria-selected={tab === id}
                tabIndex={tab === id ? 0 : -1}
                onClick={() => show(id)}
                onKeyDown={(e) => {
                  const n = tabs.length;
                  const next = {
                    ArrowLeft: (i + n - 1) % n,
                    ArrowRight: (i + 1) % n,
                    Home: 0,
                    End: n - 1,
                  }[e.key];
                  if (next == null) return;
                  e.preventDefault();
                  (
                    e.currentTarget.parentElement.children[
                      next
                    ] as HTMLButtonElement
                  ).focus();
                  show(tabs[next][0]);
                }}
              >
                <Icon size={14} />
                {t(name)}
              </button>
            ))}
          </div>
          <div
            role="tabpanel"
            id="permission-defaults"
            aria-labelledby="permission-tab-defaults"
            hidden={tab !== "defaults"}
          >
            {visited.defaults && general}
          </div>
          <div
            role="tabpanel"
            id="permission-records"
            aria-labelledby="permission-tab-records"
            hidden={tab !== "records"}
          >
            {visited.records && records}
          </div>
          <div
            role="tabpanel"
            id="permission-files"
            aria-labelledby="permission-tab-files"
            hidden={tab !== "files"}
          >
            {visited.files && (
              <ResearchAccessPanel
                key={pid}
                data={data}
                prefix={"research-space/" + encodeURIComponent(pid)}
                initial={visited.files ? path : null}
                active={tab === "files" && !floating.minimized}
                close={close}
                changed={onLocationChange}
              />
            )}
          </div>
          <div role="tabpanel" id="permission-online" aria-labelledby="permission-tab-online" hidden={tab !== "online"}>
            {visited.online && <div className="action-grants"><ConnectedAccounts owner={pid} key={pid} /></div>}
          </div>
        </dialog>,
        document.body,
      )}
    </>
  );
}
