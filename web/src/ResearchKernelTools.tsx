import { useFloatingWindow } from "./FloatingWindow";
import React, { useEffect, useState, useRef } from "react";
import { createPortal } from "react-dom";
import { Braces, ChevronLeft, ChevronRight, RotateCw, X } from "lucide-react";
import { api, type Row } from "./shared";
import { t } from "./locale";
import type { WolframSession } from "./ResearchNotebookOutput";
import "./research-kernel-tools.css";

function summary(item: any) {
  if (!item || typeof item !== "object") return String(item);
  return [
    item.type,
    Array.isArray(item.shape)
      ? "[" + item.shape.join(" × ") + "]"
      : item.length != null
        ? "(" + item.length + ")"
        : null,
    item.value ?? item.sample ?? item.columns ?? item.keys,
  ]
    .filter((x) => x != null)
    .join("  ");
}

export function VariableBrowser({
  session,
  busy,
}: {
  session: WolframSession;
  busy: boolean;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const [position, place] = useState<React.CSSProperties>();
  const [variable, inspect] = useState("");
  const [pages, page] = useState([0]);
  const [version, retry] = useState(0);
  const [data, show] = useState<Row>();
  const [error, fail] = useState("");
  const offset = pages[pages.length - 1];
  const { prefix, path, folder_key, session: id } = session;
  const open = !!position;
  function select(name: string) {
    inspect(name);
    page([0]);
  }
  const floating = useFloatingWindow(panel, t("内核变量"), () => place(undefined), open);
  useEffect(() => {
    show(undefined);
    fail("");
    if (!open || busy) return;
    const controller = new AbortController();
    const { signal } = controller;
    (session.inspect ? session.inspect("variables",{variable,offset}) : api(
      prefix + "/kernel-variables",
      "PUT",
      { path, folder_key, session: id, variable, offset },
      signal,
    ))
      .then((r) => {
        if (!signal.aborted) show(r);
      })
      .catch((e) => {
        if (!signal.aborted) fail(e.message);
      });
    return () => controller.abort();
  }, [open, busy, variable, offset, id, path, prefix, folder_key, version]);
  const next = Number(data?.next?.split(":").pop());
  return (
    <>
      <button
        type="button"
        ref={trigger}
        className="icon"
        aria-label={t("内核变量")}
        title={t("内核变量")}
        aria-expanded={open && !floating.minimized}
        onClick={(e) => {
          if (floating.minimized) return floating.restore();
          const r = e.currentTarget.getBoundingClientRect();
          if (!open) select("");
          place(
            open
              ? undefined
              : {
                  right: Math.max(
                    8,
                    Math.min(innerWidth - 424, innerWidth - r.right),
                  ),
                  top: Math.max(8, Math.min(innerHeight - 256, r.bottom + 5)),
                },
          );
        }}
      >
        <Braces size={15} />
      </button>
      {position &&
        createPortal(
          <section
            {...floating.frame}
            style={{
              ...position,
              maxHeight: "calc(100dvh - " + (Number(position.top) + 10) + "px)",
            }}
            className="rs-variable-panel"
            role="dialog"
            aria-label={t("内核变量")}
          >
            <header {...floating.handle}>
              {variable && (
                <button title={t("返回")} onClick={() => select("")}>
                  <ChevronLeft size={15} />
                </button>
              )}
              <strong>{variable || t("内核变量")}</strong>
              <small>{data?.language}</small>
              <button
                title={t("刷新")}
                disabled={busy}
                onClick={() => retry((x) => x + 1)}
              >
                <RotateCw size={14} />
              </button>
              {floating.button}
              <button title={t("关闭")} onClick={() => place(undefined)}>
                <X size={15} />
              </button>
            </header>
            <div className="rs-variable-list">
              {busy
                ? t("内核正在计算，请稍后读取变量")
                : error ||
                  (!data ? (
                    "…"
                  ) : variable ? (
                    <>
                      {data.text != null ? (
                        <pre>{data.text}</pre>
                      ) : (
                        (data.values?.map((v: any, i: number) => (
                          <div key={i}>
                            <b>{v?.key ?? offset + i}</b>
                            <code>{summary(v)}</code>
                          </div>
                        )) ?? <pre>{summary(data)}</pre>)
                      )}
                    </>
                  ) : data.items?.length ? (
                    data.items.map((v: Row) => (
                      <button
                        key={v.name}
                        disabled={
                          !v.details && data.source !== "completion_candidates"
                        }
                        onClick={() => select(v.name)}
                      >
                        <b>{v.name}</b>
                        <code>{summary(v)}</code>
                      </button>
                    ))
                  ) : (
                    t("没有可显示的变量")
                  ))}
            </div>
            {data && (pages.length > 1 || next > offset) && (
              <footer>
                <button
                  title={t("上一页")}
                  disabled={pages.length === 1}
                  onClick={() => page(pages.slice(0, -1))}
                >
                  <ChevronLeft size={15} />
                </button>
                <span>
                  {offset + 1}–{next || data.total} / {data.total}
                </span>
                <button
                  title={t("下一页")}
                  disabled={!(next > offset)}
                  onClick={() => page([...pages, next])}
                >
                  <ChevronRight size={15} />
                </button>
              </footer>
            )}
          </section>,
          document.body,
        )}
    </>
  );
}
