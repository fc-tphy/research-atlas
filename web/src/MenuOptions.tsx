import React, { useLayoutEffect, useRef } from "react";
import { placeSubmenu } from "./menuInteraction";
import type { EntryAction } from "./workspaceUI";
import { t } from "./locale";
import { referenceFormats } from "./referenceClipboard";
import type { Axis } from "./paneSplits";

function Options({
  items,
  rect,
  label,
  close,
}: {
  items: EntryAction[];
  rect: DOMRect;
  label: string;
  close: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => placeSubmenu(ref.current!, rect), [rect]);
  return (
    <div
      ref={ref}
      role="menu"
      aria-label={label}
      className="resource-menu editor-menu"
    >
      {items.map((item) => (
        <button
          role="menuitem"
          key={item.label}
          disabled={item.disabled}
          data-divider={item.divider || undefined}
          data-atlas-navigation={item.navigation || undefined}
          onClick={() => {
            close();
            item.run?.();
          }}
        >
          {item.label}
          {item.shortcut && <kbd aria-hidden="true">{item.shortcut}</kbd>}
        </button>
      ))}
    </div>
  );
}
export function moreActions(label: string, items: EntryAction[]): EntryAction {
  return {
    label,
    submenu: true,
    preview: (rect, close) => <Options {...{ items, rect, label, close }} />,
  };
}

export function copyAction(label: string, text: string): EntryAction {
  return {label, run: () => void navigator.clipboard.writeText(text)};
}

export function splitActions(open: (axis: Axis, before: boolean) => void): EntryAction {
  const side = (label: string, axis: Axis, before: boolean): EntryAction =>
    ({label:t(label),navigation:true,run:() => open(axis, before)});
  return {...moreActions(t("分屏打开"), [
    side("在左侧打开","x",true), side("在右侧打开","x",false),
    side("在上方打开","y",true), side("在下方打开","y",false),
  ]), navigation:true};
}

export function pageCopyActions(filename: string, page: number) {
  return [
    copyAction(t("复制页码"), String(page)),
    copyAction(t("复制文件名与页码"), filename.split("/").pop() + " · p. " + page),
  ];
}

export function richFragment(target: Element) {
  const tex = target.closest<HTMLElement>("[data-atlas-tex]")?.dataset.atlasTex ||
    target.closest(".katex")?.querySelector('annotation[encoding="application/x-tex"]')?.textContent;
  if (tex) return {text:tex, label:t("复制 LaTeX")};
  const code = target.closest("code")?.textContent;
  if (code) return {text:code, label:t("复制代码")};
}

export function copyReferenceActions(rows: Parameters<typeof referenceFormats>[0]): EntryAction[] {
  const r = referenceFormats(rows);
  const items = [
    [t("题名"), r.title],
    [t("题名与出处"), r.citation],
    ["DOI", r.doi],
    ["DOI URL", r.doiUrl],
    ["arXiv URL", r.arxivUrl],
    [t("文献链接"), r.url],
    [t("引用键"), r.key],
    ["LaTeX · \\cite{…}", r.latex],
  ].filter(([, text]) => text);
  return items.length ? [moreActions(t("复制为"), items.map(([label, text]) => copyAction(label, text)))] : [];
}
