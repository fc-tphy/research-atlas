import { useFloatingWindow } from "./FloatingWindow";
import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, ShieldCheck, X } from "lucide-react";
import { api, type Row } from "./shared";
import { t } from "./locale";
import { LocationRequest } from "./ResearchAccessPanel";
import "./avatarAlerts.css";

// Foreground requests belong to their chat. Background work only updates the badge.
export function AvatarAlerts({
  title,
  onSwitch,
  children,
}: {
  title: string;
  onSwitch: () => void;
  children: React.ReactNode;
}) {
  const brand = useRef<HTMLButtonElement>(null);
  const [requests, setRequests] = useState<Row[]>([]);
  const [open, select] = useState("");
  const [error, fail] = useState("");
  useEffect(() => {
    let timer: number, current: AbortController | undefined;
    const poll = async () => {
      clearTimeout(timer);
      current?.abort();
      const controller = (current = new AbortController());
      try {
        const pendingRows: Row[] = await api(
          "approvals/pending",
          "GET",
          undefined,
          controller.signal,
        );
        if (controller.signal.aborted || !Array.isArray(pendingRows)) return;
        const rows = pendingRows.filter((r) => r.background === 1 || r.background === true);
        const ids = new Set(rows.map((r) => r.id));
        setRequests((old) =>
          old.length === rows.length && old.every((r, i) => r.id === rows[i].id)
            ? old
            : rows,
        );
        select((id) => (ids.has(id) ? id : ""));
      } catch {
        // Keep the last request visible across a local service restart.
      } finally {
        if (!controller.signal.aborted)
          timer = window.setTimeout(poll, document.hidden ? 10000 : 2500);
      }
    };
    void poll();
    window.addEventListener("atlas:approval-change", poll);
    document.addEventListener("visibilitychange", poll);
    return () => {
      current?.abort();
      clearTimeout(timer);
      window.removeEventListener("atlas:approval-change", poll);
      document.removeEventListener("visibilitychange", poll);
    };
  }, []);
  useEffect(() => fail(""), [open]);
  const count = requests.length;
  const index = requests.findIndex((r) => r.id === open);
  const req = requests[index];
  const card = useRef<HTMLElement>(null);
  const floating = useFloatingWindow(card, t("后台任务"), () => select(""), !!req);
  const pending = t("{n} 项待授权", { n: count });
  const anchor = brand.current?.getBoundingClientRect();
  return (
    <>
      <button
        type="button"
        ref={brand}
        className="theme-switch"
        title={count ? title + " · " + pending : title}
        aria-label={title}
        onContextMenu={(event) => {
          if (!count) return;
          event.preventDefault();
          floating.restore();
          select(open || requests[0].id);
        }}
        onClick={onSwitch}
      >
        {children}
      </button>
      {count > 0 && (
        <button
          type="button"
          className="avatar-count"
          title={pending}
          aria-label={pending}
          aria-expanded={!!req && !floating.minimized}
          onClick={() => floating.minimized ? floating.restore() : select(open ? "" : requests[0].id)}
        >
          {count}
        </button>
      )}
      {req &&
        createPortal(
          <aside
            {...floating.frame}
            className="avatar-card"
            role="dialog"
            aria-label={t("AI 授权请求")}
            style={{
              left:
                "clamp(8px, " +
                ((anchor?.right || 42) + 10) +
                "px, 100vw - 354px)",
              top: Math.min(Math.max(8, anchor?.top || 8), 16),
            }}
          >
            <header {...floating.handle}>
              <ShieldCheck size={16} />
              <strong aria-live="polite">
                {t("后台任务")}
              </strong>
              {count > 1 && (
                <>
                  <button
                    aria-label={t("上一项请求")}
                    onClick={() =>
                      select(requests[(index + count - 1) % count].id)
                    }
                  >
                    <ChevronLeft size={15} />
                  </button>
                  <span>
                    {index + 1} / {count}
                  </span>
                  <button
                    aria-label={t("下一项请求")}
                    onClick={() => select(requests[(index + 1) % count].id)}
                  >
                    <ChevronRight size={15} />
                  </button>
                </>
              )}
              {floating.button}
              <button aria-label={t("收起提醒")} onClick={() => select("")}>
                <X size={15} />
              </button>
            </header>
            {!!req.title && (
              <div className="avatar-task" translate="no" title={req.title}>
                {req.title}
              </div>
            )}
            <LocationRequest
              key={req.id}
              {...req}
              fail={fail}
              done={() => {
                // Only continue a queue the user already opened.
                select(
                  count > 1
                    ? requests[(index + 1) % count].id
                    : "",
                );
              }}
            />
            {error && <div role="alert">{error}</div>}
          </aside>,
          document.body,
        )}
    </>
  );
}
