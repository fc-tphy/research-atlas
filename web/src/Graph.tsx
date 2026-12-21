import { t } from "./locale";
import React, { useEffect, useRef, useState } from "react";
import { api, Field, L, Modal, Row } from "./shared";
export function Graph({ id, initial, close, open }: any) {
  const [net, N] = useState(initial),
    [depth, D] = useState(2),
    [kind, K] = useState(""),
    [active, A] = useState(""),
    [w, W] = useState(650);
  const frame = useRef<HTMLDivElement>(null),
    canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let alive = true;
    api("graph?id=" + id + "&depth=" + depth).then((v) => alive && N(v));
    return () => {
      alive = false;
    };
  }, [id, depth]);
  useEffect(() => {
    if (!frame.current) return;
    const ob = new ResizeObserver(([e]) => W(e.contentRect.width));
    ob.observe(frame.current);
    return () => ob.disconnect();
  }, []);
  const edges = net.edges.filter((e) => !kind || e.kind === kind),
    nodeIds = new Set([id, ...edges.flatMap((e) => [e.source, e.target])]),
    nodes = net.nodes.filter((n) => nodeIds.has(n.id));
  const height = Math.max(285, Math.ceil((nodes.length - 1) / 3) * 57 + 80),
    pts: Record<string, any> = {};
  const remaining = nodes.filter((n) => n.id !== id);
  pts[id] = { x: w / 2, y: height / 2 };
  remaining.forEach((n, i) => {
    const theta =
      (i * 2 * Math.PI) / Math.max(remaining.length, 1) - Math.PI / 2;
    pts[n.id] = {
      x: w / 2 + Math.cos(theta) * Math.max(55, w / 2 - 82),
      y: height / 2 + Math.sin(theta) * (height / 2 - 34),
    };
  });
  useEffect(() => {
    const cv = canvas.current;
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    cv.width = w * dpr;
    cv.height = height * dpr;
    const ctx = cv.getContext("2d");
    ctx.scale(dpr, dpr);
    for (const e of edges) {
      const a = pts[e.source],
        b = pts[e.target];
      if (!a || !b) continue;
      ctx.strokeStyle =
        active && [e.source, e.target].includes(active) ? "#285b45" : "#bccbbf";
      ctx.lineWidth = active && [e.source, e.target].includes(active) ? 2 : 1;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
  }, [net, w, height, kind, active]);
  return (
    <Modal wide title={t("局部关系图谱")} close={close}>
      <div className="toolbar">
        <label className="inline">
          {t("展开深度")}
          <select value={depth} onChange={(e) => D(Number(e.target.value))}>
            {[1, 2, 3].map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </label>
        <select
          aria-label={t("关系类型")}
          value={kind}
          onChange={(e) => K(e.target.value)}
        >
          <option value="">{t("全部关系")}</option>
          {Array.from(new Set<string>(net.edges.map((e) => e.kind))).map(
            (k) => (
              <option key={k} value={k}>
                {L(k)}
              </option>
            ),
          )}
        </select>
      </div>
      <div className="graph-canvas" ref={frame} style={{ height }}>
        <canvas ref={canvas} style={{ width: w, height }} />
        {nodes.map((n) => (
          <button
            key={n.id}
            title={n.title}
            className={n.id === id ? "central" : ""}
            style={{ left: pts[n.id].x, top: pts[n.id].y }}
            onMouseEnter={() => A(n.id)}
            onFocus={() => A(n.id)}
            aria-pressed={active === n.id}
            onClick={() => A(n.id)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.repeat) {
                e.preventDefault();
                close();
                open(n);
              }
            }}
            onDoubleClick={() => {
              close();
              open(n);
            }}
          >
            {n.title}
          </button>
        ))}
      </div>
      <div className="graph-list">
        {edges
          .filter((e) => !active || [e.source, e.target].includes(active))
          .map((e) => (
            <div key={e.id}>
              {e.source_title} <span> ─ {L(e.kind)} → </span> {e.target_title}
              {e.data.purpose && <small> · {e.data.purpose}</small>}
            </div>
          ))}
      </div>
    </Modal>
  );
}
