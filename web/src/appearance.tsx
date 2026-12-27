import { fileKind } from "./fileTypes";
import React, {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  Check,
  Leaf,
  Moon,
  Sun,
  Palette,
  Trash2,
  BookHeart,
  FlaskRound,
  Feather,
  Flower2,
  Layers2,
  Blend,
  Settings,
  BookOpenText,
  Atom,
  NotebookPen,
  Orbit,
  PanelsTopLeft,
  Sparkles,
  SlidersHorizontal,
  Library,
  FlaskConical,
  FilePenLine,
  GraduationCap,
  FileText,
  FolderOpen,
  Search,
  type LucideIcon,
} from "lucide-react";
import "./themes.css";
import { AvatarAlerts } from "./AvatarAlerts";
import {
  ThemeSkin,
  ornamentBackground,
  family,
  defaultFonts,
  fileStyle,
  fileVariables,
  contrastInk,
  isNightPaper,
} from "./themeStyle";
import { api, type Row } from "./shared";
import { t } from "./locale";
import { stored, remember } from "./workspaceUI";

export const papers = {
  original: { label: "原纸", background: "#ffffff", ink: "#000000" },
  sepia: { label: "暖纸", background: "#f1e5cd", ink: "#332b23" },
  sage: { label: "鼠尾草", background: "#dce8de", ink: "#202220" },
  night: { label: "夜读", background: "#24282e", ink: "#f1f3f5" },
} as const;
export type Paper = keyof typeof papers;

// Recolour near-neutral paper and ink while keeping colour-coded plots readable.
// Filtering only the display canvas preserves original pixels for evidence captures.
type PaperColors = { ink: string; background: string };

// Map luminance to the paper palette, keeping the original chroma (RGB - Y).
// One linear sample per pixel also works while a zoomed canvas is between
// raster sizes. A difference mask amplifies slight RGB/edge discrepancies.
function lightPaperMatrix({ ink, background }: PaperColors) {
  const luma = [0.2126, 0.7152, 0.0722];
  const rows = [1, 3, 5].map((offset, i) => {
    const low = parseInt(ink.slice(offset, offset + 2), 16) / 255;
    const high = parseInt(background.slice(offset, offset + 2), 16) / 255;
    const weights = luma.map((w, j) => (i === j ? 1 : 0) + w * (high - low - 1));
    return [...weights, 0, low].join(" ");
  });
  return [...rows, "0 0 0 1 0"].join(" ");
}

function PaperFilter({
  id,
  paper,
  colors,
}: {
  id: string;
  paper: Paper;
  colors: PaperColors;
}) {
  const { ink, background } = colors;
  const night = paper === "night";
  const channel = (i: number) =>
    [background, ink]
      .map((c) => parseInt(c.slice(i, i + 2), 16) / 255)
      .join(" ");
  return (
    <svg width="0" height="0" aria-hidden="true" className="pdf-paper-filter">
      <defs>
        <filter
          id={id}
          x="0"
          y="0"
          width="100%"
          height="100%"
          colorInterpolationFilters="sRGB"
        >
          {night ? (
            <>
              {/* Reverse luminance and retain channel differences. This also brightens dark blue citation text. */}
              <feColorMatrix
                type="matrix"
                values=".5748 -1.4304 -.1444 0 1  -.4252 -.4304 -.1444 0 1  -.4252 -1.4304 .8556 0 1  0 0 0 1 0"
              />
              <feComponentTransfer>
                <feFuncR type="table" tableValues={channel(1)} />
                <feFuncG type="table" tableValues={channel(3)} />
                <feFuncB type="table" tableValues={channel(5)} />
              </feComponentTransfer>
            </>
          ) : (
            <feColorMatrix type="matrix" values={lightPaperMatrix(colors)} />
          )}
        </filter>
      </defs>
    </svg>
  );
}

const modes = {
  light: { label: "白天模式", icon: Sun, paper: "original", next: "dark" },
  dark: { label: "黑夜模式", icon: Moon, paper: "night", next: "sage" },
  sage: { label: "护眼模式", icon: Leaf, paper: "sage", next: "light" },
} as const;
type Mode = keyof typeof modes;
const appIcons = {
  day: new URL("./atlas-day.png", import.meta.url).href,
  night: new URL("./atlas-night.png", import.meta.url).href,
};
const iconVariant = (mode: Mode) => mode === "dark" ? "night" : "day";
type Theme = Mode | "system";
type PaperChoice = Paper | "auto";
import {
  Composition,
  ThemeDetails,
  subject,
  adjustOpacity,
  adjustFont,
  artUrl,
  useLayerSource,
  forModule,
  modules,
  opacityOf,
  positionOf,
  scopeOf,
  type Scope,
  type Recipe,
  type Design,
} from "./themeLayers";
const iconPacks: Record<string, Record<string, LucideIcon>> = {
  soft: {
    literature: BookHeart,
    research: FlaskRound,
    writing: Feather,
    learning: Flower2,
    jobs: Layers2,
    models: Blend,
    settings: Settings,
  },
  stellar: {
    literature: BookOpenText,
    research: Atom,
    writing: NotebookPen,
    learning: Orbit,
    jobs: PanelsTopLeft,
    models: Sparkles,
    settings: SlidersHorizontal,
  },
};
export function NavigationIcon({
  name,
  fallback,
  size,
}: {
  name: string;
  fallback: LucideIcon;
  size: number;
}) {
  const { icons } = useAppearance();
  const Icon = iconPacks[icons]?.[name] ?? fallback;
  return <Icon data-nav-icon={name} size={size} aria-hidden="true" />;
}
export const iconSizes = [75, 90, 100, 110, 125];

type Appearance = {
  icon_size: number;
  custom_themes: Design[];
  active_theme?: string;
  theme: Theme;
  theme_mode?: Theme;
  pdf_paper: PaperChoice;
  appearance_rev: number;
};
type Change =
  | { icon_size: number }
  | { theme: Theme }
  | { theme_mode: Theme }
  | { pdf_paper: PaperChoice }
  | { custom_theme: Recipe; replace_theme?: string; theme_mode?: Theme }
  | { save_theme: Recipe }
  | { remove_theme: string };

function customize(
  current: Appearance,
  item: Design,
  mode?: Theme,
): Appearance {
  return {
    ...current,
    theme: mode ?? item.recipe.mode,
    theme_mode: mode,
    active_theme: item.id,
    pdf_paper: "auto",
    custom_themes: current.custom_themes.some((v) => v.id === item.id)
      ? current.custom_themes.map((v) => (v.id === item.id ? item : v))
      : [...current.custom_themes, item],
  };
}

function readAppearance(prefs: Row, legacy: PaperChoice): Appearance {
  return {
    theme:
      prefs.theme === "system" || Object.hasOwn(modes, prefs.theme)
        ? prefs.theme
        : "light",
    pdf_paper:
      prefs.pdf_paper === "auto" || Object.hasOwn(papers, prefs.pdf_paper)
        ? prefs.pdf_paper
        : legacy,
    icon_size: iconSizes.includes(prefs.icon_size) ? prefs.icon_size : 100,
    custom_themes: prefs.custom_themes ?? [],
    active_theme: prefs.active_theme,
    theme_mode: prefs.theme_mode,
    appearance_rev: prefs.appearance_rev || 0,
  };
}
const darkQuery = "(prefers-color-scheme: dark)";
function watchSystemTheme(notify: () => void) {
  const media = matchMedia(darkQuery);
  media.addEventListener("change", notify);
  return () => media.removeEventListener("change", notify);
}
const AppearanceContext = createContext<{
  theme: Theme;
  mode: Mode;
  paper: Paper;
  paperChoice: PaperChoice;
  paperColors: PaperColors;
  customPaper: boolean;
  icons: Recipe["icons"];
  iconSize: number;
  selected?: Design;
  design?: Design;
  designs: Design[];
  preview: (item: Design, scope?: Scope, mode?: Mode) => void;
  switchMode: (mode: Theme) => void;
  change: (patch: Change, item?: Design, done?: (ok: boolean) => void) => void;
}>(null!);
export function useAppearance() {
  return useContext(AppearanceContext);
}
export function AppearanceProvider({
  page = "literature",
  library,
  preferences,
  onError,
  children,
}: {
  page?: string;
  library: string;
  preferences: Row;
  onError: (message: string) => void;
  children: React.ReactNode;
}) {
  const [legacy] = useState<PaperChoice>(() => {
    // Previous releases also stored "original" as their default. Preserve deliberate non-default paper choices.
    const old = stored<Row>("atlas-workbench:" + library, {}).pdfPaper;
    return old !== "original" && Object.hasOwn(papers, old) ? old : "auto";
  });
  const [view, display] = useState(() => readAppearance(preferences, legacy));
  const [trial, setTrial] = useState<Design>();
  const [scope, selectScope] = useState<Scope>("");
  const [trialMode, setTrialMode] = useState<Theme>();
  function preview(item?: Design, target?: Scope, requested?: Mode) {
    setTrialMode(
      requested ??
        (item && item.id === view.active_theme ? view.theme_mode : undefined),
    );
    setTrial(item);
    selectScope(target ?? (item?.recipe.modules ? scopeOf(page) : ""));
  }
  useLayoutEffect(() => {
    selectScope(scopeOf(page));
  }, [page]);
  const confirmed = useRef(view),
    pending = useRef(0),
    writes = useRef(Promise.resolve());
  const key = "atlas-appearance:" + library;
  function accept(next: Appearance) {
    if (next.appearance_rev < confirmed.current.appearance_rev) return;
    confirmed.current = next;
    if (!pending.current) display(current => {
      // A new bootstrap includes the same themes after most unrelated edits.
      // Reuse their identities to avoid reapplying root CSS and PDF filters.
      const sameThemes = current.appearance_rev === next.appearance_rev &&
        current.custom_themes.length === next.custom_themes.length &&
        current.custom_themes.every((item, n) => item.id === next.custom_themes[n].id);
      if (!sameThemes) return next;
      const stable = { ...next, custom_themes: current.custom_themes };
      return (Object.keys(stable) as (keyof Appearance)[]).every(k => current[k] === stable[k])
        ? current : stable;
    });
  }
  useLayoutEffect(() => {
    accept(readAppearance(preferences, legacy));
  }, [preferences, legacy]);
  useEffect(() => {
    const changed = (e: StorageEvent) => {
      if (e.key === key && e.newValue) {
        try {
          accept(readAppearance(JSON.parse(e.newValue), legacy));
        } catch {}
      }
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [key, legacy]);
  useEffect(() => {
    if (!trial) return;
    const cancel = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      if (event.target instanceof Element && event.target.closest("[data-atlas-window],.atlas-nearby")) return;
      event.preventDefault();
      event.stopPropagation();
      preview(undefined);
    };
    window.addEventListener("keydown", cancel, true);
    return () => window.removeEventListener("keydown", cancel, true);
  }, [trial]);
  function change(patch: Change, item?: Design, done?: (ok: boolean) => void) {
    preview(undefined);
    pending.current++;
    display((current) => {
      if (item && "custom_theme" in patch)
        return customize(
          current,
          item,
          patch.theme_mode ??
            (current.active_theme === item.id ? current.theme_mode : undefined),
        );
      if ("theme_mode" in patch)
        return {
          ...current,
          theme: patch.theme_mode,
          theme_mode: current.active_theme ? patch.theme_mode : undefined,
          pdf_paper: "auto",
        };
      if ("remove_theme" in patch)
        return {
          ...current,
          custom_themes: current.custom_themes.filter(
            (v) => v.id !== patch.remove_theme,
          ),
        };
      if ("theme" in patch)
        return {
          ...current,
          theme: patch.theme,
          pdf_paper: "auto",
          active_theme: undefined,
          theme_mode: undefined,
        };
      if ("pdf_paper" in patch || "icon_size" in patch)
        return { ...current, ...patch };
      return current;
    });
    writes.current = writes.current.then(async () => {
      let saved = false;
      try {
        const next = readAppearance(
          await api("settings", "PATCH", patch),
          legacy,
        );
        accept(next);
        remember(key, confirmed.current);
        saved = true;
      } catch (error) {
        onError(error.message);
      } finally {
        pending.current -= 1;
        if (pending.current === 0) display(confirmed.current);
        done?.(saved);
      }
    });
  }
  const systemDark = useSyncExternalStore(
    watchSystemTheme,
    () => matchMedia(darkQuery).matches,
  );
  const selected = view.custom_themes.find((v) => v.id === view.active_theme);
  function switchMode(next: Theme) {
    if (trial) setTrialMode(next);
    else change({ theme_mode: next });
  }
  const override = trial ? trialMode : view.theme_mode;
  const target = trial ?? selected;
  const normal =
    override === "system" ? (systemDark ? "dark" : "light") : override;
  const visibleScope = trial ? scope : scopeOf(page);
  const design = React.useMemo(
    () => target && forModule(target, visibleScope, normal),
    [target, visibleScope, normal],
  );
  // Menus and permission dialogs may be portalled outside the workbench.
  useLayoutEffect(() => {
    const root = document.documentElement.style;
    if (view.icon_size === 100) root.removeProperty("--ui-icon-scale");
    else root.setProperty("--ui-icon-scale", String(view.icon_size / 100));
    return () => {
      root.removeProperty("--ui-icon-scale");
    };
  }, [view.icon_size]);
  const icons = design?.recipe.icons ?? "classic";
  const theme = design?.recipe.mode ?? view.theme;
  const mode = theme === "system" ? (systemDark ? "dark" : "light") : theme;
  const variant = iconVariant(mode);
  useLayoutEffect(() => {
    const link = document.querySelector<HTMLLinkElement>("#atlas-app-icon");
    if (!link || link.dataset.variant === variant) return;
    link.href = appIcons[variant];
    link.dataset.variant = variant;
  }, [variant]);
  const paperChoice = trial ? "auto" : view.pdf_paper;
  const paper = paperChoice === "auto" ? modes[mode].paper : paperChoice;
  const customPaper = !!design && paperChoice === "auto";
  const paperColors = React.useMemo(() => {
    if (!customPaper) return papers[paper];
    const background = design.colors.surface;
    // Keep the comfort paper tint, without inheriting a coloured UI text
    // palette. Explicit per-file ink is still applied in usePdfSurface.
    const ink = paper === "sage"
      ? contrastInk(background, papers.sage.ink)
      : design.colors.ink;
    return { ink, background };
  }, [customPaper, design, paper]);
  const art = design && artUrl(design.recipe, undefined, 512, 0);
  const layers = design?.recipe.layers;
  const opacity = layers
    ? Math.max(0, ...layers.map((layer) => opacityOf(design.recipe, layer)))
    : (design?.recipe.opacity ?? 0);
  const position =
    design &&
    positionOf(
      design.recipe,
      layers?.find((layer) => (layer.role ?? "subject") === "subject"),
    );
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.icons = icons;
    if (design?.pack) root.dataset.themePack = design.pack.id;
    if (design?.designed_modes) root.dataset.designedModes = "true";
    if (art && opacity && position) {
      root.dataset.art = position;
      if (layers) root.dataset.layered = "true";
      else root.style.setProperty("--theme-art", 'url("' + art + '")');
      root.style.setProperty("--art-opacity", String(opacity / 100));
      root.style.setProperty("--art-position", position);
    }
    return () => {
      delete root.dataset.art;
      delete root.dataset.themePack;
      delete root.dataset.designedModes;
      delete root.dataset.icons;
      delete root.dataset.layered;
      for (const key of ["--theme-art", "--art-opacity", "--art-position"])
        root.style.removeProperty(key);
    };
  }, [
    icons,
    art,
    opacity,
    position,
    layers,
    design?.pack?.id,
    design?.designed_modes,
  ]);
  const palette = design?.colors;
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    const colors = Object.entries(palette ?? {});
    for (const [k, value] of colors) root.style.setProperty("--" + k, value);
    root.style.setProperty(
      "--pdf-display-filter",
      !customPaper && paper === "original"
        ? "none"
        : "url(#atlas-paper-filter)",
    );
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute(
        "content",
        getComputedStyle(root).getPropertyValue("--rail").trim(),
      );
    return () => {
      for (const [k] of colors) root.style.removeProperty("--" + k);
    };
  }, [theme, mode, paper, palette, customPaper]);
  // Workbench updates (including AI stream activity) should not invalidate
  // every consumer of the theme and every PDF surface on each render.
  const context = React.useMemo(() => ({
        theme: override ?? theme,
        switchMode,
        mode,
        paper,
        paperChoice,
        paperColors,
        customPaper,
        icons,
        iconSize: view.icon_size,
        selected,
        design,
        designs: view.custom_themes,
        preview,
        change,
      }), [override,theme,mode,paper,paperChoice,paperColors,customPaper,icons,view,selected,design,trial,page,key,onError]);
  return (
    <AppearanceContext.Provider value={context}>
      <PaperFilter id="atlas-paper-filter" paper={paper} colors={paperColors} />
      {design && <ThemeSkin item={design.recipe} colors={design.colors} />}
      {design?.pack && (
        <link
          rel="stylesheet"
          href={"/" + design.pack.id + "/theme.css"}
          media="screen"
        />
      )}
      {children}
      {trial && (
        <aside aria-label={t("主题预览")} className="theme-trial">
          <span>
            {design.recipe.layers?.length ? (
              <span className="theme-tile">
                <Composition item={design.recipe} miniature />
              </span>
            ) : artUrl(design.recipe) ? (
              <Portrait key={design.recipe.art} recipe={design.recipe} />
            ) : (
              <Palette size={16} />
            )}
            <input
              aria-label={t("主题名称")}
              className="theme-name"
              value={trial.recipe.name}
              maxLength={48}
              onChange={(e) =>
                setTrial({
                  ...trial,
                  recipe: { ...trial.recipe, name: e.target.value },
                })
              }
            />
          </span>
          <ModePicker mode={mode} choose={switchMode} />
          {art && (!layers || layers.length > 0) && (
            <label
              className="theme-opacity"
              title={t(
                scope ? "人物不透明度" : "调整此模式下所有模块的主体不透明度",
              )}
            >
              {scope ? t(modules[scope]) : t("不透明度")}
              <input
                aria-label={t("人物不透明度")}
                type="range"
                min="0"
                max="100"
                value={opacityOf(design.recipe, subject(design.recipe))}
                onChange={(e) =>
                  setTrial({
                    ...trial,
                    recipe: adjustOpacity(
                      trial.recipe,
                      design.recipe,
                      scope,
                      Number(e.currentTarget.value),
                    ),
                  })
                }
              />
              <output>
                {opacityOf(design.recipe, subject(design.recipe))}%
              </output>
            </label>
          )}
          <ThemeDetails design={design} scope={scope} onScope={selectScope}>
            <ThemeInventory
              design={design}
              onFont={(slot, name) =>
                setTrial({
                  ...trial,
                  recipe: adjustFont(trial.recipe, mode, scope, slot, name),
                })
              }
            />
          </ThemeDetails>
          <button
            type="button"
            disabled={trial.draft || !trial.recipe.name.trim()}
            title={t("保存到设置，保留当前外观")}
            onClick={() => change({ save_theme: trial.recipe })}
          >
            {t(
              view.custom_themes.some((v) => v.id === trial.id)
                ? "另存一套"
                : "保存套装",
            )}
          </button>
          <button
            type="button"
            title={t("取消预览") + " (Esc)"}
            onClick={() => preview(undefined)}
          >
            {t("取消预览")}
          </button>
          <button
            type="button"
            className="primary"
            disabled={trial.draft || !trial.recipe.name.trim()}
            onClick={() =>
              change(
                {
                  custom_theme: trial.recipe,
                  ...(trialMode && { theme_mode: trialMode }),
                  ...(view.custom_themes.some((v) => v.id === trial.id) && {
                    replace_theme: trial.id,
                  }),
                },
                trial,
              )
            }
          >
            <Check size={15} />
            {t("应用主题")}
          </button>
        </aside>
      )}
    </AppearanceContext.Provider>
  );
}

export function ThemeSwitch({ library }: { library: string }) {
  const { mode, switchMode, design } = useAppearance();
  const { icon: Icon, next, label } = modes[mode];
  const title = t("{current} · 切换到{next}", {
    current: design ? design.recipe.name + " · " + t(label) : t(label),
    next: t(modes[next].label),
  });
  return (
    <AvatarAlerts
      key={library}
      title={title}
      onSwitch={() => switchMode(next)}
    >
      {design?.recipe.ui?.avatar ? (
        <Icon size={20} strokeWidth={1.65} aria-hidden="true" />
      ) : (
        <img className="atlas-mark" alt="" draggable={false} src={appIcons[iconVariant(mode)]} />
      )}
    </AvatarAlerts>
  );
}

export function ThemeChoices() {
  const {
    theme,
    mode,
    change,
    switchMode,
    design,
    selected,
    designs,
    preview,
  } = useAppearance();
  const [removing, remove] = useState("");
  function sample(key: string) {
    const p = design?.mode_colors?.[key]?.default;
    return p
      ? ({
          "--side": p.rail,
          "--canvas": p.surface,
          "--accent": p.green,
          "--stroke": p.line,
        } as React.CSSProperties)
      : undefined;
  }
  return (
    <>
      <fieldset className="preference-themes">
        <legend>{t("主题")}</legend>
        <div>
          {([...Object.keys(modes), "system"] as Theme[]).map((key) => (
            <label key={key} data-mode={key}>
              <input
                type="radio"
                name="theme"
                value={key}
                checked={theme === key}
                onChange={() => switchMode(key)}
              />
              <span
                className="theme-sample"
                aria-hidden="true"
                style={sample(key === "system" ? "light" : key)}
              >
                <span />
                <span style={key === "system" ? sample("dark") : undefined} />
                {theme === key && <Check size={16} strokeWidth={2.5} />}
              </span>
              {t(key === "system" ? "跟随系统" : modes[key].label)}
            </label>
          ))}
        </div>
      </fieldset>
      <section className="theme-library" aria-label={t("主题套装")}>
        <div className="theme-library-header">
          <h4>{t("主题套装")}</h4>
          {selected && (
            <button
              className="theme-reset"
              type="button"
              onClick={() =>
                change({ theme: theme === "system" ? "system" : mode })
              }
            >
              {t("使用内置主题")}
            </button>
          )}
        </div>
        {designs.map((item) => {
          const active = selected?.id === item.id;
          const sample = forModule(item, "", active ? mode : undefined);
          return (
            <div className="theme-library-row" key={item.id}>
              <button
                type="button"
                aria-pressed={active}
                title={item.recipe.name}
                onClick={() =>
                  active
                    ? preview(item)
                    : change({ custom_theme: item.recipe }, item)
                }
              >
                {sample.recipe.layers?.length ? (
                  <span className="theme-tile">
                    <Composition item={sample.recipe} miniature />
                  </span>
                ) : (
                  artUrl(sample.recipe) && <Portrait recipe={sample.recipe} />
                )}
                <Swatches design={sample} />
                <span className="theme-set-name">
                  <strong>{item.recipe.name}</strong>
                  <ModeSummary design={item} />
                </span>
                {(item.recipe.modules ||
                  Object.values(item.recipe.modes ?? {}).some(
                    (m) => m.modules,
                  )) && (
                  <span className="theme-variant-mark" title={t("分模块搭配")}>
                    <Layers2 size={13} />
                  </span>
                )}
                {active && <Check size={15} />}
              </button>
              {active && (
                <button type="button" onClick={() => preview(item)}>
                  {t("调整主题")}
                </button>
              )}
              {!active &&
                (removing === item.id ? (
                  <>
                    <button type="button" onClick={() => remove("")}>
                      {t("取消")}
                    </button>
                    <button
                      type="button"
                      className="theme-delete"
                      onClick={() => {
                        change({ remove_theme: item.id });
                        remove("");
                      }}
                    >
                      {t("确认删除")}
                    </button>
                  </>
                ) : (
                  <>
                    <button type="button" onClick={() => preview(item)}>
                      {t("预览")}
                    </button>
                    <button
                      type="button"
                      title={t("删除主题")}
                      aria-label={t("删除主题")}
                      onClick={() => remove(item.id)}
                    >
                      <Trash2 size={14} />
                    </button>
                  </>
                ))}
            </div>
          );
        })}
        <small>
          <Palette size={14} />
          {t("在探索的 AI 对话中添加图片，即可设计新主题。")}
        </small>
      </section>
    </>
  );
}

function Swatches({ design }: { design: Design }) {
  const { colors } = design;
  return (
    <span className="theme-inks" aria-hidden="true">
      {[colors.surface, colors.rail, colors.mint, colors.green, colors.ink].map(
        (value, i) => (
          <i key={i} style={{ background: value }} title={value} />
        ),
      )}
    </span>
  );
}

function ModeSummary({ design }: { design: Design }) {
  return (
    <small
      className="theme-mode-summary"
      data-complete={!!design.designed_modes}
    >
      {t(
        design.designed_modes
          ? "三种模式独立配色"
          : design.draft
            ? "模式尚未配齐"
            : "旧版 · 自动适配模式",
      )}
    </small>
  );
}

export function ThemeProposal({
  design: original,
  sampled,
}: {
  design: Design;
  sampled?: boolean;
}) {
  const {
    selected,
    designs,
    change,
    preview,
    mode: activeMode,
  } = useAppearance();
  const [bound, bind] = useState<Design>();
  const [roles, setRoles] = useState(original.linked?.roles ?? []);
  const [busy, loading] = useState(false);
  const [problem, report] = useState("");
  const design = bound ?? original;
  const active = selected?.id === design.id && !(design.linked && roles.length);
  async function useCard(save = false) {
    if (busy) return;
    loading(true);
    report("");
    try {
      let item = design;
      if (item.linked && roles.length) {
        item = await api(
          "chat/learning/turns/" +
            encodeURIComponent(item.linked.run) +
            "/theme-assets",
          "POST",
          { roles },
        );
        bind(item);
      }
      if (save) change({ save_theme: item.recipe });
      else preview(item, scope, selectedMode);
    } catch (error) {
      report(t("未能载入项目图片，可取消勾选后重试。") + " " + error.message);
    } finally {
      loading(false);
    }
  }
  const [scope, selectScope] = useState<Scope>(
    design.recipe.modules?.learning ||
      Object.values(design.recipe.modes ?? {}).some((v) => v.modules?.learning)
      ? "learning"
      : "",
  );
  const [proposalMode, setProposalMode] = useState<Mode>();
  useEffect(() => {
    if (active) setProposalMode(undefined);
  }, [active, activeMode]);
  const selectedMode = proposalMode ?? (active ? activeMode : undefined);
  const current = forModule(design, scope, selectedMode);
  const { recipe, colors } = current;
  const saved = designs.some((v) => v.id === design.id);
  const hiddenArt =
    artUrl(recipe) &&
    (recipe.layers
      ? recipe.layers.length > 0 &&
        recipe.layers.every((layer) => opacityOf(recipe, layer) === 0)
      : recipe.opacity === 0);
  return (
    <section className="theme-proposal" aria-label={t("主题方案")}>
      <button
        type="button"
        className="theme-mini"
        aria-label={t("预览主题")}
        disabled={busy}
        onClick={() => void useCard()}
        style={
          {
            background: colors.surface,
            color: colors.ink,
            "--mini-line": colors.line,
            "--mini-mark": colors.green,
          } as React.CSSProperties
        }
      >
        <span aria-hidden="true" style={{ background: colors.rail }}>
          <i />
          <i />
          <i />
        </span>
        <span aria-hidden="true" style={{ background: colors.paper }}>
          <i />
          <i
            style={{ background: colors.mint, color: colors["selected-ink"] }}
          />
          <i />
          <i />
        </span>
        <span aria-hidden="true">
          {recipe.layers ? (
            <Composition item={recipe} miniature />
          ) : (
            artUrl(recipe) &&
            recipe.opacity > 0 && <Portrait recipe={recipe} miniature />
          )}
          <b
            style={{
              fontFamily: family(recipe.fonts?.heading ?? recipe.fonts?.ui),
            }}
          >
            Ag
          </b>
          <i />
          <i />
          <i />
          <em style={{ background: colors.green, color: colors["on-accent"] }}>
            <Check size={11} strokeWidth={2.5} />
          </em>
        </span>
      </button>
      <ModePicker
        mode={recipe.mode}
        choose={setProposalMode}
        showLabels
        design={design}
        scope={scope}
      />
      <div className="theme-mode-info">
        {recipe.ui?.avatar && (
          <img
            src={artUrl(recipe, { source: recipe.ui.avatar }, 48)}
            loading="lazy"
            alt={t("主题头像")}
          />
        )}
        <ModeSummary design={design} />
      </div>
      {(design.recipe.modules ||
        design.recipe.modes?.[recipe.mode]?.modules) && (
        <div
          className="theme-variants"
          role="group"
          aria-label={t("分模块搭配")}
        >
          {Object.entries(modules).map(([key, label]) => (
            <button
              type="button"
              key={key}
              aria-pressed={key === scope}
              onClick={() => selectScope(scopeOf(key))}
            >
              {t(label)}
            </button>
          ))}
        </div>
      )}
      {original.linked && (
        <div className="theme-linked">
          {original.linked.roles.map((role) => (
            <label key={role}>
              <input
                type="checkbox"
                checked={roles.includes(role)}
                disabled={busy}
                onChange={(e) => {
                  setRoles(
                    e.currentTarget.checked
                      ? [...roles, role]
                      : roles.filter((r) => r !== role),
                  );
                  bind(undefined);
                  report("");
                }}
              />
              {t("配套头像")}
            </label>
          ))}
        </div>
      )}
      {problem && (
        <div role="alert" className="theme-art-error">
          {problem}
        </div>
      )}
      <div className="theme-caption">
        <div>
          <b title={recipe.name}>{sampled ? t("原图取色") : recipe.name}</b>
          <Swatches design={current} />
        </div>
        {!active &&
          !design.draft &&
          (saved ? (
            <span>
              <Check size={13} />
              {t("已保存")}
            </span>
          ) : (
            <button
              type="button"
              className="theme-store"
              title={t("保存到设置，保留当前外观")}
              disabled={busy}
              onClick={() => void useCard(true)}
            >
              {t("保存套装")}
            </button>
          ))}
        {active ? (
          <span>
            <Check size={14} />
            {t("已应用")}
          </span>
        ) : (
          <button type="button" disabled={busy} onClick={() => void useCard()}>
            {t(busy ? "载入中…" : "试用")}
          </button>
        )}
      </div>
      {design.draft && (
        <small className="theme-hidden-art">
          {t("主题草稿尚未配齐三种模式，请让 AI 补全后再保存。")}
        </small>
      )}
      {hiddenArt && (
        <small className="theme-hidden-art">
          {t("背景图已隐藏 · 不透明度 0%")}
        </small>
      )}
    </section>
  );
}

function Portrait({
  recipe,
  miniature = false,
}: {
  recipe: Recipe;
  miniature?: boolean;
}) {
  const [failed, fail] = useState(false);
  if (failed)
    return miniature ? null : (
      <span title={t("图片已移动，请重新附上")}>
        <Palette size={16} />
      </span>
    );
  return (
    <img
      alt=""
      loading="lazy"
      className="theme-portrait"
      src={artUrl(recipe, undefined, miniature ? 320 : 48)}
      onError={() => fail(true)}
      style={{
        objectPosition: recipe.focus.join("% ") + "%",
        opacity: miniature ? recipe.opacity / 100 : 1,
      }}
    />
  );
}

export function ThemeSidebar() {
  const item = useAppearance().design?.recipe;
  if (!item?.layers?.length || item.ornaments?.sidebar) return null;
  return (
    <span className="theme-side-art" aria-hidden="true">
      <Composition item={item} miniature />
    </span>
  );
}

// Keep the subject in the open area as the Explorer and AI panes resize.
// Only the image moves. No mirrored text or baked-in edited images.
export function ThemeBackdrop() {
  const { design } = useAppearance();
  const item = design?.recipe;
  if (item?.layers)
    return item.layers.some((layer) => opacityOf(item, layer) > 0) ? (
      <div aria-hidden="true" className="theme-scene theme-layered">
        <Composition item={item} />
      </div>
    ) : null;
  if (!item || !item.opacity || !artUrl(item)) return null;
  return <SingleBackdrop key={artUrl(item)} item={item} />;
}
function SingleBackdrop({item}: {item: Recipe}) {
  const {ref, url, ratio, onLoad, onError} = useLayerSource<HTMLDivElement>(item);
  const [x, y] = item.focus;
  return (
    <div ref={ref} aria-hidden="true" className="theme-scene">
      {url && <img
        alt=""
        src={url}
        decoding="async"
        onError={onError}
        onLoad={onLoad}
        style={
          {
            visibility: ratio ? "visible" : "hidden",
            "--aspect": ratio || 1,
            "--subject-x": x / 100,
            "--subject-y": y / 100,
          } as React.CSSProperties
        }
      />}
    </div>
  );
}
function ModePicker({
  mode,
  choose,
  showLabels = false,
  design,
  scope = "",
}: {
  design?: Design;
  scope?: Scope;
  mode: Mode;
  choose: (mode: Mode) => void;
  showLabels?: boolean;
}) {
  return (
    <div className="theme-modes" role="group" aria-label={t("主题模式")}>
      {(Object.keys(modes) as Mode[]).map((key) => {
        const { icon: Icon, label } = modes[key];
        const palette = design && forModule(design, scope, key).colors;
        return (
          <button
            type="button"
            key={key}
            title={t(label)}
            aria-label={t(label)}
            aria-pressed={mode === key}
            onClick={() => choose(key)}
          >
            {palette ? (
              <i
                className="theme-mode-dot"
                aria-hidden="true"
                style={{ background: palette.surface, color: palette.green }}
              >
                <Icon size={13} />
              </i>
            ) : (
              <Icon size={15} />
            )}
            {showLabels && (
              <span>
                {t({ light: "白天", dark: "黑夜", sage: "护眼" }[key])}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

type FontSlot = keyof NonNullable<Recipe["fonts"]>;
const bundled = [
  "Inter",
  "Noto Sans SC",
  "system-ui",
  "ui-monospace",
  "serif",
  "sans-serif",
  "monospace",
];
function ThemeInventory({
  design,
  onFont,
}: {
  design: Design;
  onFont: (slot: FontSlot, name: string) => void;
}) {
  const r = design.recipe;
  const [local, setLocal] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    api("theme-fonts")
      .then((names) => {
        if (live && Array.isArray(names))
          setLocal(names.filter((s) => !bundled.includes(s) && !!family(s)));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  const defaults = {
    ...defaultFonts,
    heading: r.fonts?.ui ?? "Inter",
    reading: r.fonts?.ui ?? "Inter",
    chat: r.fonts?.ui ?? "Inter",
  };
  const fontNames = {
    ui: "界面字体",
    reading: "正文字体",
    heading: "标题字体",
    code: "代码字体",
    chat: "对话字体",
  };
  const iconNames = {
    classic: "经典图标",
    soft: "柔和图标",
    stellar: "星空图标",
  };
  return (
    <>
      <h5>
        {t("主题配色")}
        <Swatches design={design} />
      </h5>
      {r.ui?.avatar && (
        <div className="theme-avatar-line">
          <span>{t("主题头像")}</span>
          <img src={artUrl(r, { source: r.ui.avatar }, 48)} alt={t("主题头像")} />
        </div>
      )}
      <div className="theme-inventory">
        {(Object.keys(fontNames) as FontSlot[]).map((slot) => {
          const label = fontNames[slot];
          const name = r.fonts?.[slot] ?? defaults[slot];
          const style = { fontFamily: family(name, slot === "code") };
          return (
            <div key={slot} className="theme-font-row">
              <span>{t(label)}</span>
              <select
                aria-label={t(label)}
                title={name}
                value={name}
                style={style}
                onChange={(e) => onFont(slot, e.currentTarget.value)}
              >
                {!bundled.includes(name) && !local.includes(name) && (
                  <option>{name}</option>
                )}
                {bundled.map((font) => (
                  <option key={font}>{font}</option>
                ))}
                {!!local.length && (
                  <optgroup label={t("本机字体")}>
                    {local.map((font) => (
                      <option key={font}>{font}</option>
                    ))}
                  </optgroup>
                )}
              </select>
              <b aria-hidden="true" style={style}>
                Aa 文
              </b>
            </div>
          );
        })}
      </div>
      <h5>{t(iconNames[r.icons])}</h5>
      <div className="theme-glyphs">
        {Object.entries({
          literature: Library,
          research: FlaskConical,
          writing: FilePenLine,
          learning: GraduationCap,
          settings: Settings,
        }).map(([name, icon]) => (
          <NavigationIcon key={name} name={name} fallback={icon} size={18} />
        ))}{" "}
        <Search size={18} />
        <FileText size={18} />
        <FolderOpen size={18} />
      </div>
      {r.iconMap && (
        <div className="theme-inventory">
          {Object.entries(r.iconMap).map(([key, glyph]) => (
            <div key={key}>
              <span>{key}</span>
              {glyph.source ? (
                <img alt={key} src={artUrl(r, { source: glyph.source }, 48)} />
              ) : glyph.outline ? (
                <svg
                  aria-label={key}
                  viewBox="0 0 24 24"
                  width="20"
                  height="20"
                  stroke={glyph.color ?? "currentColor"}
                  strokeWidth={glyph.stroke ?? 1.8}
                  fill="none"
                >
                  <path d={glyph.outline} />
                </svg>
              ) : (
                <b style={{ color: glyph.color }}>
                  {glyph.color} {glyph.stroke ? glyph.stroke + " px" : ""}
                </b>
              )}
            </div>
          ))}
        </div>
      )}
      {r.files && (
        <>
          <h5>{t("文件样式")}</h5>
          <div className="theme-inventory">
            {Object.entries(r.files).map(([name, style]) => (
              <div key={name}>
                <span>{name}</span>
                <b style={{ fontFamily: family(style.font) }}>
                  <i style={{ background: style.background }} />
                  {style.background} {style.font}{" "}
                  {style.size ? style.size + " px" : ""}
                </b>
              </div>
            ))}
          </div>
        </>
      )}
    </>
  );
}

const FilePath = createContext("");
export function useFileSurface(path: string) {
  const { design } = useAppearance();
  const style = fileStyle(design?.recipe, path);
  return {
    "data-file-kind": path ? fileKind(path) : undefined,
    "data-file-art": style?.art ? true : undefined,
    "data-file-style": style ? "active" : undefined,
    "data-file-font": style?.font ? true : undefined,
    "data-file-size": style?.size ? true : undefined,
    style: style ? fileVariables(style, design.colors, design.recipe) : undefined,
  };
}

export function ThemedPane({
  path,
  children,
  ...props
}: React.ComponentProps<"section"> & { path: string }) {
  const surface = useFileSurface(path);
  return (
    <section {...props} {...surface} style={{ ...props.style, ...surface.style }}>
      <FilePath.Provider value={path}>{children}</FilePath.Provider>
    </section>
  );
}

// Both ordinary and live TeX PDFs choose paper here. Only the display canvas
// receives the filter. PDF coordinates, selection, exports and AI crops stay raw.
export function usePdfSurface(filename: string) {
  const { design, paperChoice, paperColors } = useAppearance();
  const path = useContext(FilePath);
  const file = fileStyle(
    design?.recipe,
    /\.pdf$/i.test(path)
      ? path
      : /\.pdf$/i.test(filename)
        ? filename
        : filename + ".pdf",
  );
  const id = "reader-paper-" + React.useId().replace(/:/g, "");
  const custom = paperChoice === "auto" && (file?.background || file?.ink);
  const background = (custom && file?.background) || paperColors.background;
  const ink = custom && contrastInk(background, file.ink ?? paperColors.ink);
  const artwork = file?.art && ornamentBackground(design.recipe, file.art, background);
  return {
    props: {
      "data-pdf-art": artwork ? true : undefined,
      style: {
        "--pdf-page-color": background,
        "--pdf-file-art": artwork,
        "--pdf-display-filter": custom ? "url(#" + id + ")" : undefined,
      } as React.CSSProperties,
    },
    element: custom ? (
      <PaperFilter
        id={id}
        paper={isNightPaper(background) ? "night" : "original"}
        colors={{ ink, background }}
      />
    ) : null,
  };
}
