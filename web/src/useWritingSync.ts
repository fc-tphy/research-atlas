import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { EditorView } from "@codemirror/view";
import { counterpart, preview, buildPrefix } from "./writingLayout";
import { isTeX } from "./writingFigures";
import { sourceAnchor, sourcePosition, type TextHint } from "./writingSyncText";
import { tr } from "./writingUtils";

type Target = {
  path: string;
  slot: string;
  build: string;
  line?: number;
  hint?: TextHint;
  column?: number;
  length?: number;
  page?: number;
  x?: number;
  y?: number;
  box?: number[];
};

export function useWritingSync({
  mid,
  layout,
  setLayout,
  manuscript,
  dirty,
  request,
  preferred,
  reveal,
}) {
  const pdf = manuscript?.builds.pdf;
  const stale = !!pdf &&
    (dirty || !(pdf.source_current ?? pdf.digest === manuscript.digest));
  const [target, setTarget] = useState<Target>(null);
  const [hint, setHint] = useState("");
  const pending = useRef(0);
  const generation = useRef(0);
  function cancelPending() {
    window.clearTimeout(pending.current);
    generation.current++;
  }
  function dismiss() {
    cancelPending();
    if (target) setTarget(null);
    if (hint) setHint("");
  }
  // Saving the same draft or polling the build list must not discard a
  // double-click while SyncTeX is running. Never restore a stale layout.
  const latest = useRef({layout, manuscript, preferred});
  useLayoutEffect(() => {
    latest.current = {layout, manuscript, preferred};
  });
  const visibleTabs = JSON.stringify(layout.panes.map(p => [p.id, p.tab]));
  // A successful jump can itself open a pane. Keep its new highlight.
  useLayoutEffect(() => cancelPending, [mid, visibleTabs, pdf?.id]);
  useEffect(() => {
    if (!target && !hint) return;
    const timer = window.setTimeout(() => {
      setHint("");
      setTarget(null);
    }, 6000);
    return () => window.clearTimeout(timer);
  }, [target, hint]);

  function locate(origin: string, payload, hint?: TextHint, output = preview, fallback?: {name:string; line:number; column:number}) {
    cancelPending();
    const buildId = output === preview ? pdf?.id : manuscript.builds.output_ids?.[output.slice(buildPrefix.length)];
    if (!buildId) {
      setHint(tr("Compile this file to enable PDF sync", "编译此文件后可与 PDF 互相定位"));
      return;
    }
    const ticket = generation.current;
    async function resolve() {
      try {
        const sync = (p) => {
          const drafts = dirty ? (p.name ? {[p.name]:manuscript.texts[p.name]} :
            Object.fromEntries(Object.entries(manuscript.texts).filter(([name]) => isTeX(name)))) : undefined;
          return request({ op: "sync", build: buildId, allow_stale:true, drafts, ...p });
        };
        const result = await sync(payload).catch(error => {
          if (ticket !== generation.current || !fallback || ![400,404,409].includes(error.status)) throw error;
          return sync(fallback);
        });
        if (ticket !== generation.current) return;
        const {layout: current, manuscript: live, preferred: slot} = latest.current;
        if (result.name && typeof live.texts[result.name] === "string")
          Object.assign(result, sourcePosition(live.texts, result.name, result.line, hint, pdf?.entry));
        const path = result.name ? live.files[result.name]?.id : output;
        if (
          !path ||
          (result.name && live.texts[result.name] === undefined)
        ) {
          setHint(tr("Source unavailable. Recompile to sync", "源文件不可用，请重新编译后定位"));
          return;
        }
        const next = counterpart(current, origin, path, live, slot);
        if (result.name) {
          reveal([result.name]);
        }
        setHint("");
        setTarget({ ...result, hint, path, slot: next.slot, build: buildId });
        if (next.layout !== current) setLayout(next.layout);
      } catch (error) {
        if (ticket !== generation.current) return;
        setHint(
          error.status === 409
            ? tr("Recompile to sync", "重新编译后可定位")
            : tr("No matching SyncTeX location", "未找到对应的 SyncTeX 位置"),
        );
      }
    }
    // Give a third click time to select the line without navigating.
    pending.current = window.setTimeout(resolve, 220);
  }

  function fromSource(slot: string, name: string, offset: number) {
    const { anchor, hint, fallback } = sourceAnchor(manuscript.texts, name, offset, pdf?.entry);
    locate(
      slot,
      anchor,
      hint,
      layout.tabs.find(t => t.path === manuscript.files[name]?.id)?.texPeer || preview,
      fallback,
    );
  }

  function doubleClick(
    event: React.MouseEvent,
    slot: string,
    name: string,
    view: EditorView,
  ) {
    const el = event.target as HTMLElement;
    if (
      !isTeX(name) ||
      event.button ||
      event.shiftKey ||
      el.closest("button,a,input,select")
    )
      return;
    const block = el.closest<HTMLElement>(".wa-block[data-pos]");
    if (block) {
      const file =
        block.closest<HTMLElement>("[data-manuscript-file]")?.dataset
          .manuscriptFile || name;
      const offset =
        el instanceof HTMLTextAreaElement
          ? Number(block.dataset.start) + el.selectionStart
          : Number(block.dataset.pos);
      fromSource(slot, file, offset);
    } else if (view?.contentDOM.contains(el)) {
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos !== null) fromSource(slot, name, pos);
    }
  }

  function mark(slot: string, path: string) {
    return target &&
      target?.slot === slot &&
      target?.path === path
      ? target
      : null;
  }
  return { cancelPending, dismiss, locate, doubleClick, mark, hint, stale };
}
