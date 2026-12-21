import React, { useState } from "react";
import { X, Palette, ImageOff } from "lucide-react";
import { currentLanguage, t } from "./locale";
import { Nearby, NearbyTitle, atButton } from "./Nearby";

export const modules = {
  literature: "文献",
  research: "研究",
  writing: "写作",
  learning: "探索",
} as const;
export type Scope = keyof typeof modules | "";
export type Layer = {
  source: number;
  role?: "subject" | "background" | "detail";
  position?: "left" | "center" | "right";
  opacity?: number;
  mask?: "soft" | "cutout" | "none";
  focus?: [number, number];
  crop?: [number, number, number, number];
  size?: number;
  upscale?: boolean;
};
export type Mode = "light" | "dark" | "sage";
export type Ornament = {
  source?: number;
  pattern?: "dots" | "grid" | "lines" | "rings" | "stars" | "none";
  color?: string;
  opacity?: number;
  x?: number;
  y?: number;
  size?: number;
  repeat?: boolean;
};
export type FileStyle = {
  art?: Ornament;
  background?: string;
  ink?: string;
  font?: string;
  size?: number;
};
export type Glyph = {
  source?: number;
  color?: string;
  stroke?: number;
  outline?: string;
};
type Style = {
  base: string;
  accent: string;
  mode: Mode;
  icons: "classic" | "soft" | "stellar";
  layers?: Layer[];
  fonts?: Partial<
    Record<"ui" | "reading" | "code" | "heading" | "chat", string>
  >;
  ui?: {
    avatar?: number;
    radius?: number;
    stroke?: number;
    readingSize?: number;
    codeSize?: number;
  };
  files?: Record<string, FileStyle>;
  iconMap?: Record<string, Glyph>;
  ornaments?: Partial<
    Record<
      | "rail"
      | "header"
      | "sidebar"
      | "tabs"
      | "toolbar"
      | "footer"
      | "welcome"
      | "chat"
      | "composer",
      Ornament
    >
  >;
  chat?: {
    style?: "plain" | "bubble" | "line";
    panel?: string;
    user?: string;
    assistant?: string;
    composer?: string;
    accent?: string;
    ink?: string;
    radius?: number;
    spacing?: number;
  };
  welcome?: {
    x?: number;
    y?: number;
    source?: number;
    size?: number;
    panel?: "plain" | "glass" | "card";
    width?: number;
    align?: "left" | "center" | "right";
    actions?: "row" | "column" | "grid";
  };
};
type Scoped = {
  modules?: Partial<Record<keyof typeof modules, Partial<Style>>>;
};
export type Recipe = Style &
  Scoped & {
    name: string;
    art?: string;
    images?: string[];
    opacity: number;
    focus: [number, number];
    position: NonNullable<Layer["position"]>;
    modes?: Partial<Record<Mode, Partial<Style> & Scoped>>;
  };
type Palette = Record<string, string>;
export type Design = {
  id: string;
  draft?: boolean;
  designed_modes?: boolean;
  linked?: { run: string; roles: "avatar"[] };
  pack?: { id: string; labels: { en: string; zh: string }[] };
  recipe: Recipe;
  colors: Palette;
  module_colors?: Partial<Record<keyof typeof modules, Palette>>;
  mode_colors?: Record<Mode, Record<string, Palette>>;
};
export function scopeOf(page: string): Scope {
  return Object.hasOwn(modules, page) ? (page as Scope) : "";
}
function overlay<T>(base: T, patch: Partial<T>): T {
  const out = { ...base, ...patch };
  for (const key of Object.keys(patch) as (keyof T)[]) {
    const a = base[key],
      b = patch[key];
    if (
      a &&
      b &&
      typeof a === "object" &&
      typeof b === "object" &&
      !Array.isArray(b)
    )
      out[key] = overlay(a, b as Partial<typeof a>);
  }
  return out;
}
// Complete older palette-only sets at render time. Explicit art direction in
// the recipe always wins, and switching the mode never edits the saved set.
const treatments: Record<Mode, Partial<Style>> = {
  light: {
    welcome: { panel: "card", actions: "grid", width: 366 },
    chat: { style: "plain", radius: 10, spacing: 16 },
    ornaments: { header: { pattern: "lines", opacity: 5, size: 16 } },
  },
  dark: {
    welcome: { panel: "glass", actions: "column", width: 320 },
    chat: { style: "bubble", radius: 16, spacing: 12 },
    ornaments: {
      rail: { pattern: "stars", opacity: 18, size: 54 },
      composer: { pattern: "dots", opacity: 7, size: 18 },
    },
  },
  sage: {
    welcome: { panel: "card", actions: "column", width: 348 },
    chat: { style: "line", radius: 7, spacing: 18 },
    ornaments: {
      welcome: { pattern: "rings", opacity: 7, size: 124 },
      footer: { pattern: "dots", opacity: 10, size: 12 },
    },
  },
};
function compose(item: Recipe): Recipe {
  const style = treatments[item.mode];
  const w = item.welcome;
  const main = subject(item);
  const position =
    item.art && (main || !item.layers) && opacityOf(item, main)
      ? positionOf(item, main)
      : undefined;
  const align =
    w?.align ??
    (position === "right" ? "left" : position === "left" ? "right" : "center");
  const inset = item.mode === "dark" ? 12 : 7;
  return {
    ...item,
    welcome: {
      ...style.welcome,
      align,
      x: align === "left" ? inset : align === "right" ? 100 - inset : 50,
      y:
        position === "center"
          ? 86
          : item.mode === "light"
            ? 40
            : item.mode === "sage"
              ? 56
              : 50,
      ...w,
    },
    chat: { ...style.chat, ...item.chat },
    ornaments: { ...style.ornaments, ...item.ornaments },
  };
}
// Older sets often put a file rule in just one entry point. Share unambiguous
// properties across entry points, without changing the saved set, mixing modes
// or making conflicting module designs depend on enumeration order.
function sharedFiles(styles: Scoped) {
  const shared: Record<string, FileStyle> = Object.create(null);
  const conflicts = new Map<string, Set<string>>();
  for (const module of Object.values(styles.modules ?? {})) {
    for (const [key, spec] of Object.entries(module.files ?? {})) {
      const target = shared[key] ??= {};
      for (const prop of Object.keys(spec) as (keyof FileStyle)[]) {
        if (conflicts.get(key)?.has(prop)) continue;
        if (Object.hasOwn(target, prop) && JSON.stringify(target[prop]) !== JSON.stringify(spec[prop])) {
          delete target[prop];
          if (!conflicts.has(key)) conflicts.set(key, new Set());
          conflicts.get(key).add(prop);
        } else Object.assign(target, { [prop]: spec[prop] });
      }
    }
  }
  return Object.entries(shared).filter(([, spec]) => Object.keys(spec).length);
}

function resolveFiles(base: Recipe, scope: Scope, variant: Partial<Style> & Scoped = {}) {
  const files: Record<string, FileStyle> = Object.create(null);
  // Inherit per property. Art is an entire design, never blend two image
  // sources or accidentally resurrect a disabled ornament.
  function apply(key: string, spec: FileStyle) {
    files[key] = { ...files[key], ...spec };
  }
  for (const layer of [base, variant]) {
    for (const [key, spec] of sharedFiles(layer))
      files[key] = { ...spec, ...files[key] };
    for (const [key, spec] of Object.entries(layer.files ?? {})) apply(key, spec);
    if (scope) for (const [key, spec] of Object.entries(layer.modules?.[scope]?.files ?? {})) apply(key, spec);
  }
  return Object.keys(files).length ? files : undefined;
}

export function forModule(
  design: Design,
  scope: Scope,
  override?: Mode,
): Design {
  const base = design.recipe;
  const local = scope ? base.modules?.[scope] : undefined;
  const mode = override ?? local?.mode ?? base.mode;
  const variant = base.modes?.[mode];
  const specific = scope ? variant?.modules?.[scope] : undefined;
  let recipe = base;
  for (const style of [local, variant, specific])
    if (style) recipe = overlay<Recipe>(recipe, style);
  if (recipe.files || base.modules || variant?.modules) {
    const files = resolveFiles(base, scope, variant);
    if (files) recipe = { ...recipe, files };
  }
  const palettes = design.mode_colors?.[mode];
  return {
    ...design,
    recipe: design.designed_modes
      ? compose({ ...recipe, mode })
      : { ...recipe, mode },
    colors:
      palettes?.[scope] ??
      palettes?.default ??
      ((scope && design.module_colors?.[scope]) || design.colors),
  };
}

export function adjustFont(
  pack: Recipe,
  mode: Mode,
  scope: Scope,
  slot: keyof Recipe["fonts"],
  name: string,
): Recipe {
  const fonts = { [slot]: name };
  const scoped: Scoped["modules"] = {};
  if (scope) scoped[scope] = { fonts };
  else {
    // A shared choice must also reach explicitly styled modules in this mode.
    for (const key of Object.keys(modules) as (keyof typeof modules)[]) {
      const local = pack.modes ? pack.modes[mode]?.modules : pack.modules;
      if (local?.[key]?.fonts?.[slot]) scoped[key] = { fonts };
    }
  }
  const change = {
    ...(!scope && { fonts }),
    ...(Object.keys(scoped).length && { modules: scoped }),
  };
  return overlay<Recipe>(
    pack,
    pack.modes ? { modes: { [mode]: change } } : change,
  );
}

// Opacity edits target only the visible subject. Keep the AI's other layers intact.
export function subject(item: Recipe) {
  return (
    item.layers?.find((l) => (l.role ?? "subject") === "subject") ??
    item.layers?.[0]
  );
}
export function adjustOpacity(
  pack: Recipe,
  item: Recipe,
  scope: Scope,
  opacity: number,
): Recipe {
  const layer = subject(item);
  if (!layer && !pack.modes && !scope) return { ...pack, opacity };
  const layers = layer
    ? item.layers.map((l) => (l === layer ? { ...l, opacity } : l))
    : [{ source: 1, opacity }];
  const scoped: Scoped["modules"] = {};
  if (scope) scoped[scope] = { layers };
  else {
    // A shared slider must still reach a module with its own artwork.
    for (const key of Object.keys(modules) as (keyof typeof modules)[]) {
      const variant = pack.modes?.[item.mode];
      const local =
        variant?.modules?.[key]?.layers ??
        (!variant?.layers && pack.modules?.[key]?.layers);
      if (!local?.length) continue;
      const primary =
        local.find((l) => (l.role ?? "subject") === "subject") ?? local[0];
      scoped[key] = {
        layers: local.map((l) => (l === primary ? { ...l, opacity } : l)),
      };
    }
  }
  const value = {
    ...(!scope && { layers }),
    ...(Object.keys(scoped).length && { modules: scoped }),
  };
  return overlay<Recipe>(
    pack,
    pack.modes ? { modes: { [item.mode]: value } } : value,
  );
}
export function sources(item: Recipe) {
  return item.images ?? (item.art ? [item.art] : []);
}
const steps = [96, 192, 320, 512, 768, 1024, 1280, 1600, 1920, 2560, 3200, 3840];
function physical(css: number) {
  const pixels = Math.ceil(css * (window.devicePixelRatio || 1));
  return pixels ? (steps.find(s => s >= pixels) ?? pixels) : 0;
}

// No dimensions means the original, including links opened in a new window.
export function artUrl(item: Recipe, layer?: Layer, width = 0, height = width) {
  const key = sources(item)[(layer?.source ?? 1) - 1];
  if (!key || !/^[a-f0-9]{64}$/.test(key)) return;
  const opts = new URLSearchParams();
  if (layer?.mask === "cutout") opts.set("cutout", "1");
  if (layer?.upscale) opts.set("upscale", "1");
  const base = "/api/v1/theme-art/" + key + (opts.size ? "?" + opts : "");
  return sizedArtUrl(base, width, height);
}

function sizedArtUrl(base: string, width: number, height: number) {
  const w = physical(width), h = physical(height);
  if ((!w && !h) || Math.max(w, h) > steps[steps.length - 1]) return base;
  const size = new URLSearchParams();
  if (w) size.set("width", String(w));
  if (h) size.set("height", String(h));
  return base + (base.includes("?") ? "&" : "?") + size;
}

// Reuse an already loaded thumbnail while decoding the scene. Keep only
// URLs, never retain a detached image, canvas or a second set of pixels.
const posters = new Map<string, {url: string; ratio: number}>();
function rememberPoster(base: string, url: string, ratio: number) {
  posters.delete(base);
  posters.set(base, {url, ratio});
  if (posters.size > 32) posters.delete(posters.keys().next().value!);
}

// Measure the clipping container, including crops. Only debounce changes
// in resolution, never the first image of a newly visible page.
export function useLayerSource<T extends HTMLElement = HTMLSpanElement>(
  item: Recipe, layer?: Layer, miniature = false,
) {
  const ref = React.useRef<T>(null);
  const base = artUrl(item, layer);
  // ArtLayer and SingleBackdrop are keyed by base. Initialize geometry with
  // the same poster as the source, before the first frame is presented.
  const [poster] = useState(() => !miniature && base ? posters.get(base) : undefined);
  const [url, setUrl] = useState(poster?.url);
  const [ratio, measure] = useState(poster?.ratio ?? 0);
  const [, , cropW, cropH] = layer?.crop ?? [0, 0, 100, 100];
  React.useLayoutEffect(() => {
    const target = ref.current;
    if (!target || !base) return;
    let current = target.querySelector("img")?.getAttribute("src") || undefined;
    let requested: string | undefined;
    let timer: number | undefined;
    let decoding: HTMLImageElement | undefined;
    const cancelDecode = () => {
      if (decoding && !decoding.complete) decoding.removeAttribute("src");
      decoding = undefined;
    };
    const display = (next: string) => {
      current = next;
      setUrl(next);
    };
    const load = (next: string) => {
      if (!current) return display(next);
      const image = new Image();
      decoding = image;
      image.src = next;
      image.decode().then(() => {
        if (decoding !== image) return;
        decoding = undefined;
        display(next);
      }, () => {
        if (decoding !== image) return;
        decoding = undefined;
        // Keep the last frame on a failed resize and allow a retry.
        requested = undefined;
      });
    };
    const observer = new ResizeObserver(([entry]) => {
      const {width, height} = entry.contentRect;
      const next = width && height
        ? sizedArtUrl(base, width * 100 / cropW, height * 100 / cropH)
        : undefined;
      if (next === requested) return;
      const resizing = !!requested;
      requested = next;
      clearTimeout(timer);
      cancelDecode();
      if (!next) {
        // Retain a frame across a temporary layout collapse, but don't pin
        // hidden sidebar images indefinitely while the main scene is open.
        timer = window.setTimeout(() => {
          current = undefined;
          setUrl(undefined);
        }, 500);
        return;
      }
      if (next === current) return;
      if (resizing) timer = window.setTimeout(() => load(next), 120);
      else load(next);
    });
    if ("devicePixelContentBoxSize" in ResizeObserverEntry.prototype)
      observer.observe(target, {box: "device-pixel-content-box"});
    else observer.observe(target);
    return () => { clearTimeout(timer); cancelDecode(); observer.disconnect(); };
  }, [base, cropW, cropH]);
  const onLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    const aspect = img.naturalWidth / img.naturalHeight;
    if (miniature && base && url) rememberPoster(base, url, aspect);
    measure(aspect);
  };
  return {ref, url, ratio, onLoad, onError: () => measure(0)};
}
export function opacityOf(item: Recipe, layer?: Layer) {
  return (
    layer?.opacity ??
    (layer?.role === "background"
      ? 27
      : layer?.role === "detail"
        ? 38
        : item.opacity)
  );
}
export function positionOf(item: Recipe, layer?: Layer) {
  return (
    layer?.position ??
    (layer?.role === "background"
      ? "center"
      : layer?.role === "detail"
        ? "left"
        : item.position)
  );
}
function ArtLayer({
  item,
  layer,
  number,
  miniature,
}: {
  item: Recipe;
  layer: Layer;
  number: number;
  miniature: boolean;
}) {
  const [x, y, w, h] = layer.crop ?? [0, 0, 100, 100];
  const role = layer.role ?? "subject";
  const [fx, fy] = layer.focus ?? (role === "subject" ? item.focus : [50, 50]);
  const {ref, url: source, ratio, onLoad, onError} = useLayerSource(item, layer, miniature);
  return (
    <span
      ref={ref}
      className="theme-layer"
      data-role={role}
      data-mask={layer.mask ?? "soft"}
      data-position={positionOf(item, layer)}
      data-source={layer.source}
      style={
        {
          opacity: ratio ? opacityOf(item, layer) / 100 : 0,
          "--scale": (layer.size ?? 100) / 100,
          "--offset": (number % 3) * 29 + 5 + "%",
          "--aspect": ((ratio || 1) * w) / h,
          "--subject-x": fx / 100,
          "--subject-y": fy / 100,
        } as React.CSSProperties
      }
    >
      <span className="theme-frame">
        {source && <img
          src={source}
          alt=""
          draggable={false}
          loading={miniature ? "lazy" : "eager"}
          fetchPriority={miniature ? "low" : "auto"}
          decoding="async"
          onLoad={onLoad}
          onError={onError}
          style={{
            width: 10000 / w + "%",
            height: 10000 / h + "%",
            left: (-100 * x) / w + "%",
            top: (-100 * y) / h + "%",
          }}
        />}
      </span>
    </span>
  );
}
export const Composition = React.memo(function Composition({
  item,
  miniature = false,
}: {
  item: Recipe;
  miniature?: boolean;
}) {
  let details = 0;
  return (
    <span className="theme-stack" aria-hidden="true">
      {item.layers?.map((layer, i) => {
        if (!opacityOf(item, layer)) return null;
        const displayed =
          miniature && layer.upscale ? { ...layer, upscale: false } : layer;
        return (
          <ArtLayer
            key={i + "-" + artUrl(item, displayed)}
            item={item}
            layer={displayed}
            miniature={miniature}
            number={layer.role === "detail" ? details++ : 0}
          />
        );
      })}
    </span>
  );
});

function ImagePreview({
  item,
  n,
  label,
}: {
  item: Recipe;
  n: number;
  label: string;
}) {
  const [size, setSize] = useState<string | null>("");
  return (
    <a
      href={artUrl(item, { source: n })}
      target="_blank"
      rel="noopener noreferrer"
      title={label}
    >
      {size === null ? (
        <ImageOff size={18} />
      ) : (
        <img
          src={artUrl(item, { source: n })}
          alt=""
          loading="lazy"
          onError={() => setSize(null)}
          onLoad={({ currentTarget: img }) =>
            setSize(img.naturalWidth + " × " + img.naturalHeight)
          }
        />
      )}
      <span>
        {label}
        <small>{size ?? t("图片不可用")}</small>
      </span>
    </a>
  );
}
export function ThemeDetails({
  design,
  scope,
  onScope,
  children,
}: {
  design: Design;
  scope: Scope;
  onScope: (key: Scope) => void;
  children: React.ReactNode;
}) {
  const [anchor, open] = useState<ReturnType<typeof atButton> | null>(null);
  const item = design.recipe;
  const language = currentLanguage() === "zh" ? "zh" : "en";
  return (
    <>
      <button
        type="button"
        aria-expanded={!!anchor}
        title={t("主题详情")}
        onClick={(e) => open(anchor ? null : atButton(e.currentTarget))}
      >
        <Palette size={15} />
        {t("详情")}
      </button>
      {anchor && (
        <Nearby floating
          anchor={anchor}
          label={t("主题详情")}
          className="theme-details"
          close={() => open(null)}
        >
          <NearbyTitle className="theme-detail-title"><strong>{t("主题详情")}</strong></NearbyTitle>
          <div
            className="theme-detail-scopes"
            role="group"
            aria-label={t("预览与调整模块")}
          >
            {Object.entries({ "": "通用样式", ...modules }).map(
              ([key, label]) => (
                <button
                  type="button"
                  key={key}
                  aria-pressed={scope === key}
                  onClick={() => onScope(scopeOf(key))}
                >
                  {t(label)}
                </button>
              ),
            )}
          </div>
          {sources(item).length > 0 && (
            <>
              <h5>{t("主题图案")}</h5>
              <div className="theme-images">
                {sources(item).map((key, i) => (
                  <ImagePreview
                    item={item}
                    key={key + i}
                    n={i + 1}
                    label={
                      design.pack?.labels[i]?.[language] ??
                      t("图片 {n}", { n: i + 1 })
                    }
                  />
                ))}
              </div>
            </>
          )}
          {children}
        </Nearby>
      )}
    </>
  );
}
