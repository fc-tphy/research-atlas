import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { EditorView } from "@codemirror/view";
import { counterpart, preview, buildPrefix } from "./writingLayout";
import { isTeX } from "./writingFigures";
import { sourcePosition, textHint, type TextHint } from "./writingSyncText";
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
  function cancel() {
    window.clearTimeout(pending.current);
    generation.current++;
  }
  useLayoutEffect(() => cancel, [layout, pdf?.id, manuscript?.digest, dirty]);
  useEffect(() => {
    if (!target && !hint) return;
    const timer = window.setTimeout(() => {
      setHint("");
      setTarget(null);
    }, 6000);
    return () => window.clearTimeout(timer);
  }, [target, hint]);

  function locate(origin: string, payload, hint?: TextHint, output = preview) {
    cancel();
    const buildId = output === preview ? pdf?.id : manuscript.builds.output_ids?.[output.slice(buildPrefix.length)];
    if (!buildId) return;
    const ticket = generation.current;
    async function resolve() {
      try {
        const drafts = dirty ? (payload.name ? {[payload.name]:manuscript.texts[payload.name]} :
          Object.fromEntries(Object.entries(manuscript.texts).filter(([name]) => isTeX(name)))) : undefined;
        const result = await request({ op: "sync", build: buildId, allow_stale:true, drafts, ...payload });
        if (ticket !== generation.current) return;
        const path = result.name ? manuscript.files[result.name]?.id : output;
        if (
          !path ||
          (result.name && manuscript.texts[result.name] === undefined)
        )
          return;
        const next = counterpart(layout, origin, path, manuscript, preferred);
        if (result.name) {
          Object.assign(
            result,
            sourcePosition(manuscript.texts[result.name], result.line, hint),
          );
          reveal([result.name]);
        }
        setHint("");
        setTarget({ ...result, hint, path, slot: next.slot, build: buildId });
        if (next.layout !== layout) setLayout(next.layout);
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
    const before = manuscript.texts[name].slice(0, offset);
    const line = before.split("\n").length;
    const column = before.length - before.lastIndexOf("\n") - 1;
    locate(
      slot,
      { name, line, column },
      textHint(manuscript.texts[name], offset),
      layout.tabs.find(t => t.path === manuscript.files[name]?.id)?.texPeer || preview,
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
  return { cancel, locate, doubleClick, mark, hint, stale };
}
