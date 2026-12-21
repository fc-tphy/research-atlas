import React, { useEffect, useRef, useState } from "react";
import { api, type Row } from "./shared";
import { t } from "./locale";
import NotebookOutput, { type WolframSession } from "./ResearchNotebookOutput";

// A live file has one execution lease. Read visible widgets sequentially.
const reads = new Map<string, Promise<void>>();
function schedule(id: string, request: () => Promise<void>) {
  const next = (reads.get(id) || Promise.resolve()).then(request);
  reads.set(id, next);
  void next.finally(() => {
    if (reads.get(id) === next) reads.delete(id);
  });
}

function Control({
  row,
  send,
  busy,
}: {
  row: Row;
  send: (id: string, value: unknown) => void;
  busy: boolean;
}) {
  const { kind, id, description, disabled } = row;
  const [draft, set] = useState(String(row.value ?? ""));
  useEffect(() => set(String(row.value ?? "")), [row]);
  const attrs = {
    disabled: busy || disabled,
    "aria-label": description || kind,
  };
  const change = (v: unknown) => send(id, v);
  if (kind === "Label") return <span>{row.value}</span>;
  if (kind === "Button")
    return (
      <button type="button" {...attrs} onClick={() => change(true)}>
        {description || kind}
      </button>
    );
  if (kind === "ToggleButton" || kind === "Checkbox")
    return (
      <label>
        <input
          type="checkbox"
          {...attrs}
          checked={row.value}
          onChange={(e) => change(e.target.checked)}
        />
        {description}
      </label>
    );
  if (row.options)
    return (
      <label>
        {description}
        <select
          {...attrs}
          value={row.index ?? ""}
          onChange={(e) => change(Number(e.target.value))}
        >
          {row.index == null && (
            <option value="" disabled>
              —
            </option>
          )}
          {row.options.map((name: string, i: number) => (
            <option key={i} value={i}>
              {name}
            </option>
          ))}
        </select>
      </label>
    );
  if (kind.endsWith("Progress"))
    return (
      <label>
        {description}
        <progress max={row.max - row.min} value={row.value - row.min} />
      </label>
    );
  const slider = kind.endsWith("Slider"),
    numeric = slider || /Int|Float/.test(kind);
  const commit = () => {
    if (busy || draft === String(row.value)) return;
    if (numeric && (!draft || !Number.isFinite(Number(draft)))) {
      set(String(row.value));
      return;
    }
    change(numeric ? Number(draft) : draft);
  };
  const field = {
    ...attrs,
    value: draft,
    placeholder: row.placeholder,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      set(e.target.value),
    onBlur: commit,
  };
  return (
    <label>
      {description}
      {kind === "Textarea" ? (
        <textarea {...field} />
      ) : (
        <input
          {...field}
          type={slider ? "range" : numeric ? "number" : "text"}
          min={row.min}
          max={row.max}
          step={row.step || (kind.includes("Float") ? "any" : 1)}
          onPointerUp={slider ? commit : undefined}
          onKeyUp={(e) => {
            if (slider || e.key === "Enter") commit();
          }}
        />
      )}
      {slider && <output>{draft}</output>}
    </label>
  );
}

export default function NotebookWidget({
  model,
  session,
  fallback,
}: {
  model: string;
  session: WolframSession;
  fallback: string;
}) {
  const [state, show] = useState<Row>();
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const node = useRef<HTMLDivElement>(null);
  const pending = useRef<AbortController | null>(null);
  const { path, prefix, folder_key, session: id } = session;
  async function load(control?: string, value?: unknown) {
    if (pending.current) return;
    const c = new AbortController();
    pending.current = c;
    wait(true);
    fail("");
    try {
      const result = session.inspect ? await session.inspect("widget",{model,control,value}) : await api(
        prefix + "/notebook-widget",
        "PUT",
        { path, folder_key, session: id, model, control, value },
        c.signal,
      );
      if (!c.signal.aborted) show(result);
    } catch (e: any) {
      if (!c.signal.aborted) fail(e.message);
    } finally {
      if (!c.signal.aborted) {
        pending.current = null;
        wait(false);
      }
    }
  }
  useEffect(() => {
    show(undefined);
    let active = true;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          observer.disconnect();
          schedule(id, async () => {
            if (active) await load();
          });
        }
      },
      { rootMargin: "120px" },
    );
    if (node.current) observer.observe(node.current);
    return () => {
      active = false;
      observer.disconnect();
      pending.current?.abort();
      pending.current = null;
    };
  }, [prefix, path, folder_key, id, model]);
  const captured = state?.outputs?.length
    ? state.outputs
    : state?.controls.flatMap((v: Row) => v.outputs || []) || [];
  return (
    <div ref={node} className="rs-widgets" aria-busy={busy}>
      {!state && <small>{fallback}</small>}
      {state?.controls
        .filter((v: Row) => v.kind !== "Output")
        .map((row: Row) => (
          <Control key={row.id} row={row} busy={busy} send={load} />
        ))}
      {captured.map((v: Row, i: number) => (
        <NotebookOutput key={i} output={v} nested />
      ))}
      {error && (
        <small>
          {error} <button onClick={() => load()}>{t("刷新")}</button>
        </small>
      )}
    </div>
  );
}
