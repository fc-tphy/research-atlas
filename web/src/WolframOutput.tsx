import { canStartDrag } from "./primaryDrag";
import React, {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Download,
  LoaderCircle,
  Minus,
  Pause,
  Play,
  Plus,
  RotateCcw,
} from "lucide-react";
import { api } from "./shared";
import { t } from "./locale";
import { decodeScene, home, paint, type Scene } from "./wolframScene";
import type { WolframSession } from "./ResearchNotebookOutput";
import "./wolfram-output.css";

function Tool({
  name,
  onClick,
  children,
  disabled = false,
}: {
  name: string;
  onClick: () => void;
  children: React.ReactNode;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      title={name}
      aria-label={name}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function Figure({ scene: s }: { scene: Scene }) {
  const canvas = useRef<HTMLCanvasElement>(null),
    stage = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [view, setView] = useState(() => home(s));
  const drag = useRef<{ x: number; y: number; view: typeof view; id: number }>(
    undefined,
  );
  const read = useRef<(x: number, y: number) => string>(undefined);
  const caption = useRef<HTMLSpanElement>(null);
  const spatial = s.dim === 3;
  const ratio =
    s.aspect > 0
      ? s.aspect
      : (s.bounds[1][1] - s.bounds[1][0]) / (s.bounds[0][1] - s.bounds[0][0]);
  const legendHeight = s.legend.length
    ? 8 + 18 * Math.ceil(s.legend.length / Math.max(1, Math.floor(width / 115)))
    : 0;
  const height =
    legendHeight +
    Math.round(
      Math.min(
        spatial ? 470 : 445,
        Math.max(
          155,
          spatial
            ? width * 0.73
            : (width - 64) * Math.min(1.1, Math.max(0.32, ratio)) +
                46 +
                (s.title ? 22 : 0),
        ),
      ),
    );
  useLayoutEffect(() => {
    const el = stage.current;
    const size = () => setWidth(el.clientWidth);
    size();
    const watcher = new ResizeObserver(size);
    watcher.observe(el);
    return () => watcher.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (!width) return;
    const id = requestAnimationFrame(() => {
      if (canvas.current)
        read.current = paint(canvas.current, s, view, width, height);
    });
    return () => cancelAnimationFrame(id);
  }, [s, width, height, view]);
  function zoom(f: number) {
    setView((v) => ({ ...v, zoom: Math.max(0.35, Math.min(v.zoom * f, 8)) }));
  }
  function reset() {
    setView(home(s));
  }
  function save() {
    canvas.current?.toBlob((blob) => {
      if (!blob) return;
      const a = document.createElement("a");
      a.download =
        (s.title || (spatial ? "Graphics3D" : "Graphics")).replace(
          /[\\/:*?"<>|]/g,
          "_",
        ) + ".png";
      a.href = URL.createObjectURL(blob);
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    });
  }
  function move(v: typeof view, dx: number, dy: number) {
    return spatial
      ? {
          ...v,
          yaw: v.yaw - dx * 0.012,
          pitch: Math.max(-1.56, Math.min(1.56, v.pitch + dy * 0.012)),
        }
      : {
          ...v,
          x: v.x + dx / Math.max(width - 76, 80),
          y: v.y + dy / Math.max(height - 40, 80),
        };
  }
  const help = t(spatial ? "拖动旋转，双击复位" : "拖动平移，双击复位");
  return (
    <div className="wl-figure" ref={stage}>
      <canvas
        ref={canvas}
        role="img"
        tabIndex={0}
        aria-label={s.title || t(spatial ? "三维图形" : "二维图形")}
        data-dimension={s.dim}
        style={{ height }}
        title={help}
        onPointerDown={(e) => {
          if (!canStartDrag(e)) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { x: e.clientX, y: e.clientY, view, id: e.pointerId };
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (d && d.id === e.pointerId)
            setView(move(d.view, e.clientX - d.x, e.clientY - d.y));
          if (!spatial && read.current && caption.current)
            caption.current.textContent =
              read.current(e.nativeEvent.offsetX, e.nativeEvent.offsetY) ||
              help;
        }}
        onPointerLeave={() => {
          if (caption.current) caption.current.textContent = help;
        }}
        onLostPointerCapture={() => {
          drag.current = undefined;
        }}
        onDoubleClick={(e) => {
          e.stopPropagation();
          reset();
        }}
        onKeyDown={(e) => {
          const delta = {
            ArrowLeft: [-12, 0],
            ArrowRight: [12, 0],
            ArrowUp: [0, -12],
            ArrowDown: [0, 12],
          }[e.key];
          if (delta) setView((v) => move(v, delta[0], delta[1]));
          else if (e.key === "+" || e.key === "=") zoom(1.25);
          else if (e.key === "-") zoom(0.8);
          else if (e.key === "Home" || e.key === "0") reset();
          else return;
          e.preventDefault();
          e.stopPropagation();
        }}
      />
      <div className="wl-figure-tools">
        <span ref={caption}>{help}</span>
        <Tool
          name={t("缩小")}
          onClick={() => zoom(0.8)}
          disabled={view.zoom <= 0.35}
        >
          <Minus />
        </Tool>
        <Tool name={t("重置图形视角")} onClick={reset}>
          <RotateCcw />
        </Tool>
        <Tool
          name={t("放大")}
          onClick={() => zoom(1.25)}
          disabled={view.zoom >= 8}
        >
          <Plus />
        </Tool>
        <Tool name={t("保存为 PNG")} onClick={save}>
          <Download />
        </Tool>
      </div>
    </div>
  );
}

type Control = {
  label: string;
  min?: number;
  max?: number;
  value: number;
  step?: number;
  choices?: string[];
  toggle?: boolean;
};
type Props = {
  model: any;
  session?: WolframSession;
  fallback: string;
  output: (data: any) => React.ReactNode;
};
function validControl(c: Control) {
  if (!c || typeof c.label !== "string" || !Number.isFinite(c.value))
    return false;
  if (c.choices)
    return (
      Array.isArray(c.choices) &&
      c.choices.length > 0 &&
      c.choices.every((x) => typeof x === "string") &&
      Number.isInteger(c.value) &&
      c.value >= 0 &&
      c.value < c.choices.length
    );
  return (
    [c.min, c.max, c.step].every(Number.isFinite) &&
    c.min < c.max &&
    c.step >= 0
  );
}

function Frame({ data, output }: { data: any; output: Props["output"] }) {
  const s = useMemo(
    () => decodeScene(data?.["application/vnd.atlas.wolfram+json"]?.scene),
    [data],
  );
  return s ? <Figure key={s.dim} scene={s} /> : <>{output(data)}</>;
}

function ParameterValue({
  control: c,
  value,
  disabled,
  change,
}: {
  control: Control;
  value: number;
  disabled: boolean;
  change: (n: number) => void;
}) {
  // Keep drafts such as "-0." editable until the user commits the number.
  const [draft, setDraft] = useState<string>();
  return (
    <input
      type="number"
      min={c.min}
      max={c.max}
      step={c.step || "any"}
      aria-label={t("参数值") + " " + c.label}
      disabled={disabled}
      value={draft ?? Number(value.toPrecision(10))}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.stopPropagation();
          e.currentTarget.blur();
        }
        if (e.key === "Escape") {
          e.stopPropagation();
          setDraft(undefined);
        }
      }}
      onBlur={(e) => {
        if (
          draft !== undefined &&
          Number.isFinite(e.currentTarget.valueAsNumber)
        )
          change(e.currentTarget.valueAsNumber);
        setDraft(undefined);
      }}
    />
  );
}

function ManipulateView({ model, session, output }: Props) {
  const controls: Control[] = model.controls;
  const initial = useMemo(() => controls.map((c) => c.value), [controls]);
  const [frame, setFrame] = useState(model.frame);
  const [values, setValues] = useState(initial);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [playing, play] = useState(-1);
  const live = !!session?.session;
  const busy = useRef(false);
  const latest = useRef<number[]>(undefined);
  const timer = useRef<number>(undefined);
  const sent = useRef<AbortController>(undefined);
  const current = useRef(initial);
  const saved = useRef(initial);
  const path = session?.path,
    token = session?.session;
  useEffect(() => {
    if (!live) {
      play(-1);
      setPending(false);
    }
    return () => {
      window.clearTimeout(timer.current);
      sent.current?.abort();
      latest.current = undefined;
    };
  }, [path, token]);

  // Coalesce fast drags into at most one running and one pending update.
  async function draw() {
    if (!live || busy.current || !latest.current) return;
    const target = latest.current;
    latest.current = undefined;
    busy.current = true;
    const controller = new AbortController();
    sent.current = controller;
    try {
      const { prefix, ...scope } = session;
      const data = session.inspect ? await session.inspect("wolfram",{widget:model.widget,values:target}) : await api(
        prefix + "/wolfram-view",
        "PUT",
        { ...scope, widget: model.widget, values: target },
        controller.signal,
      );
      if (!controller.signal.aborted) {
        saved.current = target;
        setFrame(data);
        setError("");
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        play(-1);
        latest.current = undefined;
        setError(e.message);
        current.current = saved.current;
        setValues(current.current);
      }
    } finally {
      busy.current = false;
      if (!controller.signal.aborted) {
        if (latest.current) void draw();
        else setPending(false);
      }
    }
  }
  function change(next: number[]) {
    if (!live) return;
    latest.current = current.current = next;
    setValues(next);
    setPending(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(draw, 30);
  }
  function set(i: number, value: number, manual = true) {
    if (manual) play(-1);
    const c = controls[i];
    if (!Number.isFinite(value)) return;
    if (!c.choices) {
      if (c.step > 0)
        value =
          c.min +
          Math.min(
            Math.floor((c.max - c.min) / c.step + 1e-10),
            Math.round((value - c.min) / c.step),
          ) *
            c.step;
      value = Math.min(c.max, Math.max(c.min, Number(value.toPrecision(13))));
    }
    const next = current.current.slice();
    next[i] = value;
    change(next);
  }
  useEffect(() => {
    if (playing < 0 || !live) return;
    const c = controls[playing];
    const id = window.setInterval(
      () => {
        if (busy.current || latest.current || document.hidden) return;
        const value =
          current.current[playing] + (c.step || (c.max - c.min) / 100);
        set(
          playing,
          value > c.max + 1e-12 * Math.abs(c.max) ? c.min : value,
          false,
        );
      },
      c.step > 0 ? 180 : 84,
    );
    return () => window.clearInterval(id);
  }, [playing, token, path]);
  return (
    <div className="wl-widget">
      <div className="wl-controls" aria-busy={pending}>
        {controls.map((c, i) => (
          <div key={i} className="wl-control">
            <span title={c.label}>{c.label}</span>
            {c.choices ? (
              c.toggle ? (
                <input
                  type="checkbox"
                  aria-label={c.label}
                  checked={c.choices[values[i]] === "True"}
                  disabled={!live}
                  onChange={(e) =>
                    set(
                      i,
                      c.choices.indexOf(e.target.checked ? "True" : "False"),
                    )
                  }
                />
              ) : (
                <select
                  aria-label={c.label}
                  disabled={!live}
                  value={values[i]}
                  onChange={(e) => set(i, Number(e.target.value))}
                >
                  {c.choices.map((l, j) => (
                    <option key={j} value={j}>
                      {l}
                    </option>
                  ))}
                </select>
              )
            ) : (
              <>
                <input
                  type="range"
                  min={c.min}
                  max={c.max}
                  step={c.step || "any"}
                  aria-label={c.label}
                  disabled={!live}
                  value={values[i]}
                  onChange={(e) => set(i, e.target.valueAsNumber)}
                />
                <ParameterValue
                  control={c}
                  value={values[i]}
                  disabled={!live}
                  change={(v) => set(i, v)}
                />
                <Tool
                  name={t(playing === i ? "暂停" : "播放参数") + " " + c.label}
                  disabled={!live}
                  onClick={() => play(playing === i ? -1 : i)}
                >
                  {playing === i ? <Pause /> : <Play />}
                </Tool>
              </>
            )}
          </div>
        ))}
        <div className="wl-widget-status">
          {pending ? (
            <LoaderCircle className="wl-pending" aria-label={t("正在计算")} />
          ) : (
            <Tool
              name={t("重置参数")}
              disabled={!live}
              onClick={() => {
                play(-1);
                change(initial);
              }}
            >
              <RotateCcw />
            </Tool>
          )}
        </div>
      </div>
      {(!live || error) && (
        <div className="wl-widget-notice" role="status">
          {!live ? t("请重新运行单元格以连接动态控件") : error}
        </div>
      )}
      <Frame data={frame} output={output} />
    </div>
  );
}

export default function WolframOutput(props: Props) {
  const { model, fallback } = props;
  const s = useMemo(() => decodeScene(model.scene), [model]);
  if (s) return <Figure scene={s} />;
  if (
    typeof model.widget === "string" &&
    Array.isArray(model.controls) &&
    model.controls.length &&
    model.controls.length <= 64 &&
    model.controls.every(validControl) &&
    model.frame
  )
    return <ManipulateView key={model.widget} {...props} />;
  return <pre>{fallback}</pre>;
}
