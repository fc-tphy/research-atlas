import { fileKeys } from "./fileTypes";
import React from "react";
import {
  artUrl,
  type Recipe,
  type FileStyle,
  type Ornament,
} from "./themeLayers";

export const defaultFonts = {
  ui: "Inter",
  heading: "Inter",
  code: "ui-monospace",
  chat: "Inter",
  reading: "Inter",
};
export function family(name?: string, code = false) {
  if (!name || !/^[\p{L}\p{N}_ .-]{1,64}$/u.test(name)) return undefined;
  if (
    ["system-ui", "ui-monospace", "serif", "sans-serif", "monospace"].includes(
      name,
    )
  )
    return name;
  return (
    '"' +
    name +
    '", ' +
    (code ? "ui-monospace, monospace" : '"Noto Sans SC", system-ui, sans-serif')
  );
}
function brightness(color: string) {
  const linear = [1, 3, 5].map((i) => {
    const v = parseInt(color.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}
export function isNightPaper(color: string) {
  return brightness(color) < 0.18;
}
export function contrastInk(bg: string, ink: string) {
  const a = brightness(bg) + 0.05,
    b = brightness(ink) + 0.05;
  return Math.max(a / b, b / a) >= 4.5
    ? ink
    : a > 0.229
      ? "#000000"
      : "#ffffff";
}
export function fileStyle(
  recipe: Recipe | undefined,
  path: string,
): FileStyle | undefined {
  const map = recipe?.files;
  if (!map || !path) return;
  let result: FileStyle | undefined;
  for (const key of fileKeys(path)) {
    if (key && Object.hasOwn(map, key)) result = { ...result, ...map[key] };
  }
  return result;
}
export function fileVariables(
  style: FileStyle,
  colors: Record<string, string>,
  recipe: Recipe,
) {
  const bg = style.background ?? colors.surface;
  const ink = contrastInk(bg, style.ink ?? colors.ink);
  return {
    "--file-bg": bg,
    "--file-art": style.art && ornamentBackground(recipe, style.art, bg),
    "--file-ink": ink,
    "--file-font": family(style.font),
    "--file-size": style.size ? style.size + "px" : undefined,
  } as React.CSSProperties;
}

const targets = {
  rail: ".sidebar",
  header:
    ":is(#workspace-topbar,:is(.rs-tree,.wa-tree,.ex-sidebar) > .rs-local-project,.rs-machine-heading,.cx-header)",
  sidebar:
    ":is(.dir-panel,.workspace-explorer-list,.preferences-nav,.connection-layout nav)",
  tabs: ":is(.rs-tabs,.reading-tabs-bar,.wa-tabs,.dock-tabs)",
  toolbar:
    ":is(.catalog-toolbar,.wa-edit-tools,.ex-padhead,.ex-strip,.rs-doc-bar,.rs-image-toolbar,.wa-pdf-tools,.pdf-toolbar)",
  footer:
    ":is(.wa-footer,.list-footer,.rs-project-location,.rs-bottom-strip,.rs-status,.ex-project-location,.wa-location)",
  welcome: ":is(.ex-empty:has(.ex-start),.wa-blank.theme-welcome,.rs-welcome)",
  chat: ".codex-panel .cx-body",
  composer: ".codex-panel .cx-composer",
};

// A single painted background, never a transparent overlay over a selection,
// input, PDF link, or drag target. Bitmaps reuse the verified theme-art URL.
export function ornamentBackground(item: Recipe, art: Ornament, base: string) {
  const opacity = Math.min(35, Math.max(0, Number(art.opacity ?? 10)));
  if (!opacity || art.pattern === "none") return base;
  const url = art.source && artUrl(item, { source: art.source }, art.size ?? 210, 0);
  const size = Number(art.size ?? (url ? 210 : 24)) + "px";
  const tile = (art.repeat ?? !url) ? "repeat" : "no-repeat";
  const at =
    Number(art.x ?? (url ? 95 : 50)) +
    "% " +
    Number(art.y ?? (url ? 92 : 50)) +
    "%";
  if (url) {
    const wash =
      "color-mix(in srgb," + base + " " + (100 - opacity) + "%,transparent)";
    return (
      "linear-gradient(" +
      wash +
      "," +
      wash +
      '),url("' +
      url +
      '") ' +
      at +
      "/" +
      size +
      " auto " +
      tile +
      " " +
      base
    );
  }
  const tint = art.color ?? item.accent;
  const ink = "color-mix(in srgb," + tint + " " + opacity + "%,transparent)";
  const patterns = {
    dots: ["radial-gradient(circle," + ink + " 1px,transparent 1.4px)"],
    grid: [
      "linear-gradient(" + ink + " 1px,transparent 1px)",
      "linear-gradient(90deg," + ink + " 1px,transparent 1px)",
    ],
    lines: [
      "linear-gradient(135deg,transparent 48%," +
        ink +
        " 49% 51%,transparent 52%)",
    ],
    rings: [
      "repeating-radial-gradient(circle at 100% 100%,transparent 0 9px," +
        ink +
        " 9.5px 10.5px,transparent 11px 14px)",
    ],
    stars: [
      "radial-gradient(circle at 24% 30%," + ink + " 1px,transparent 1.6px)",
      "radial-gradient(circle at 81% 86%," + ink + " 1.5px,transparent 2px)",
    ],
  };
  const pattern = patterns[art.pattern ?? "dots"];
  return (
    pattern
      .map((layer) => layer + " " + at + "/" + size + " " + size + " " + tile)
      .join(",") +
    " " +
    base
  );
}

function panelRules(item: Recipe, colors: Record<string, string>) {
  const rules: string[] = [];
  const c = item.chat;
  const panel = c?.panel ?? colors.surface;
  const composer = c?.composer ?? panel;
  if (c) {
    const base = ".shell .codex-panel";
    const ink = contrastInk(panel, c.ink ?? colors.ink);
    const accent = contrastInk(panel, c.accent ?? colors.green);
    const radius = Number(c.radius ?? 12) + "px";
    const user = c.user ?? colors.mint ?? colors["surface-hover"] ?? panel;
    const answer =
      c.assistant ?? (c.style === "bubble" ? colors.paper : panel) ?? panel;
    const fg = contrastInk(answer, ink);
    rules.push(
      base +
        "{--surface:" +
        panel +
        ";--ink:" +
        ink +
        ";--cx-text:" +
        ink +
        ";--cx-prose:" +
        fg +
        ";background-color:" +
        panel +
        "!important;color:" +
        ink +
        "}",
      base + " .cx-turn{padding-block:" + Number(c.spacing ?? 14) + "px}",
      base +
        " .cx-turn .cx-user{background:" +
        user +
        "!important;color:" +
        contrastInk(user, ink) +
        "!important;border-radius:" +
        radius +
        " " +
        radius +
        " 4px " +
        radius +
        "!important}",
      base +
        " .cx-turn .answer{--ink:" +
        fg +
        ";--cx-prose:" +
        fg +
        ";color:" +
        fg +
        "!important;" +
        (c.assistant || c.style === "bubble"
          ? "background:" +
            answer +
            ";border-radius:" +
            radius +
            ";padding:.65em .85em;"
          : "") +
        (c.style === "line"
          ? "border-inline-start:2px solid " +
            accent +
            ";padding-inline-start:.85em;"
          : "") +
        "}",
      base +
        " .cx-composer{--ink:" +
        contrastInk(composer, ink) +
        ";--cx-text:var(--ink);background-color:" +
        composer +
        "!important;border-radius:" +
        radius +
        "!important}",
      base +
        " .cx-composer:focus-within{border-color:" +
        accent +
        "!important}",
      base + " .cx-composer textarea{color:var(--ink)!important}",
    );
  }
  for (const [key, art] of Object.entries(item.ornaments ?? {})) {
    if (!art || !Object.hasOwn(targets, key)) continue;
    const base =
      key === "rail"
        ? colors.rail
        : key === "chat"
          ? panel
          : key === "composer"
            ? composer
            : key === "sidebar"
              ? colors.paper
              : colors.surface;
    const selector = targets[key as keyof typeof targets];
    const welcome = key === "welcome";
    const surface = welcome && item.welcome?.panel === "glass"
      ? "color-mix(in srgb," + colors.surface + " 78%,transparent)"
      : welcome && item.welcome?.panel === "plain" ? "transparent" : base;
    rules.push(
      (welcome ? ":root[data-icons][data-welcome] .shell .rs-pane " : ":root[data-icons] .shell ") +
        selector +
        "{background:" +
        ornamentBackground(item, art, surface ?? colors.surface) +
        "!important}",
    );
  }
  return rules;
}

// Only emit app-owned selectors and typed values; no user-provided CSS or external locations.
export const ThemeSkin = React.memo(function ThemeSkin({
  item,
  colors,
}: {
  item: Recipe;
  colors: Record<string, string>;
}) {
  const rules = panelRules(item, colors);
  const fonts = item.fonts ?? {},
    ui = item.ui ?? {};
  const tokens: string[] = [];
  for (const [role, variable] of Object.entries({
    ui: "body",
    code: "code",
    reading: "serif",
    chat: "theme-chat",
    heading: "theme-heading",
  })) {
    const font = family(fonts[role], role === "code");
    if (font) tokens.push("--" + variable + ":" + font);
  }
  if (ui.readingSize)
    tokens.push(
      "--read-size:" + Number(ui.readingSize) + "px",
      "--read-line:" + Number(ui.readingSize) * 1.65 + "px",
    );
  if (ui.codeSize)
    tokens.push(
      "--source-size:" + Number(ui.codeSize) + "px",
      "--source-line:" + Number(ui.codeSize) * 1.6 + "px",
    );
  if (tokens.length) rules.push(":root[data-icons]{" + tokens.join(";") + "}");
  if (fonts.heading)
    rules.push(
      ".shell :is(h1,h2,h3,h4,h5,h6,.ex-title){font-family:var(--theme-heading)!important}",
    );
  if (fonts.chat)
    rules.push(
      ".codex-panel :is(.cx-text,.cx-text p,.cx-composer textarea,.cx-text li){font-family:var(--theme-chat)!important}",
    );
  if (fonts.reading)
    rules.push(
      ".shell :is(.ex-preview,.markdown-body,.rs-markdown,.ex-editor:not(.source) .cm-scroller){font-family:var(--serif)!important}",
    );
  if (ui.readingSize)
    rules.push(
      ".shell :is(.ex-preview,.markdown-body,.rs-markdown,.ex-editor:not(.source) .cm-scroller){font-size:var(--read-size)!important}",
    );
  if (ui.codeSize || fonts.code)
    rules.push(
      ".shell :is(.rs-code,.wa-code,.ex-editor.source) .cm-scroller,.shell pre code{" +
        (fonts.code ? "font-family:var(--code)!important;" : "") +
        (ui.codeSize ? "font-size:var(--source-size)!important;" : "") +
        "}",
    );
  if (ui.radius != null)
    rules.push(
      ".shell :is(.btn,.ex-start button,.wa-blank button,.cx-composer,.wa-form),.atlas-nearby,.theme-trial{border-radius:" +
        Number(ui.radius) +
        "px!important}",
    );
  if (ui.stroke)
    rules.push(
      ".shell svg.lucide{stroke-width:" + Number(ui.stroke) + "!important}",
    );
  const avatar = ui.avatar && artUrl(item, { source: ui.avatar }, 48);
  if (avatar)
    rules.push(
      '.shell .brand>.theme-switch{position:relative;border-radius:50%;box-shadow:0 0 0 2px var(--green);background:var(--rail) url("' +
        avatar +
        '") center 24%/cover no-repeat!important}.shell .brand>.theme-switch svg{position:absolute;bottom:-2px;right:-2px;transform-origin:bottom right;width:15px;height:15px;background:var(--green);color:var(--on-accent);padding:2px;border-radius:50%}',
    );
  const canvas = ":is(.shell,.theme-glyphs)";
  for (const [name, glyph] of Object.entries(item.iconMap ?? {})) {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(name)) continue;
    const selector = name.startsWith("nav-")
      ? canvas + ' svg.lucide[data-nav-icon="' + name.slice(4) + '"]'
      : canvas + " svg.lucide.lucide-" + name;
    const props: string[] = [];
    if (glyph.color && /^#[a-f0-9]{6}$/i.test(glyph.color))
      props.push("color:" + glyph.color + "!important");
    if (glyph.stroke)
      props.push("stroke-width:" + Number(glyph.stroke) + "!important");
    const url = glyph.source && artUrl(item, { source: glyph.source }, 48);
    if (url) {
      props.push(
        'background-image:url("' + url + '")!important',
        "background-position:center!important",
        "background-repeat:no-repeat!important",
        "background-size:contain!important",
      );
      rules.push(selector + ">*{visibility:hidden!important}");
    } else if (
      glyph.outline &&
      /^[Mm][0-9 .,+MmZzLlHhVvCcSsQqTtAa-]{4,1023}$/.test(glyph.outline)
    ) {
      const width = Number(glyph.stroke ?? ui.stroke ?? 1.8);
      const mask = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="${glyph.outline}" fill="none" stroke="black" stroke-linecap="round" stroke-linejoin="round" stroke-width="${width}"/></svg>`;
      props.push(
        "background:currentColor!important",
        `mask:url("data:image/svg+xml,${encodeURIComponent(mask)}") center/contain no-repeat!important`,
      );
      rules.push(selector + ">*{visibility:hidden!important}");
    }
    if (props.length) rules.push(selector + "{" + props.join(";") + "}");
  }
  // Welcome-page variants use the existing controls, never rearrange editor chrome.
  const w = item.welcome;
  const illustration = w?.source && artUrl(item, { source: w.source }, w.size ?? 86);
  React.useLayoutEffect(() => {
    if (!w) return;
    const root = document.documentElement;
    root.dataset.welcome = w.panel ?? "plain";
    root.dataset.welcomeAlign = w.align ?? "center";
    if (w.actions) root.dataset.welcomeActions = w.actions;
    if (illustration) root.dataset.welcomeArt = "true";
    if (w.x != null || w.y != null) root.dataset.welcomePlaced = "true";
    return () => {
      delete root.dataset.welcome;
      delete root.dataset.welcomeAlign;
      delete root.dataset.welcomeActions;
      delete root.dataset.welcomeArt;
      delete root.dataset.welcomePlaced;
    };
  }, [w, illustration]);
  if (w)
    rules.push(
      ":root[data-welcome]{--welcome-x:" +
        Number(
          w.x ?? (w.align === "left" ? 6 : w.align === "right" ? 94 : 50),
        ) +
        "%;--welcome-y:" +
        Number(w.y ?? 50) +
        "%;--welcome-width:" +
        Number(w.width ?? 360) +
        "px;--welcome-radius:" +
        Number(ui.radius ?? 16) +
        "px;--welcome-art-size:" +
        Number(w.size ?? 86) +
        "px;" +
        (illustration ? '--welcome-art:url("' + illustration + '")' : "") +
        "}",
    );
  return rules.length ? (
    <style data-atlas-skin="">{rules.join("\n")}</style>
  ) : null;
});
