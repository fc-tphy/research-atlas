import { useFloatingWindow } from "./FloatingWindow";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, X } from "lucide-react";
import { api, Busy, ErrorLine } from "./shared";
import { t } from "./locale";

type Entry = { text: string; source: string };
export function CitationPopover({ ids, anchor, close }: { ids: string[]; anchor: DOMRect; close: () => void }) {
  const [entries, setEntries] = useState<Entry[]>([]), [error, fail] = useState(""), [copied, mark] = useState(false);
  const box = useRef<HTMLElement>(null), cite = useRef<HTMLPreElement>(null);
  const [position, place] = useState({left:8, top:8});
  const floating = useFloatingWindow(box, "BibTeX", close);
  const key = ids.join(",");
  useEffect(() => {
    let live = true;
    setEntries([]); fail(""); mark(false);
    (async () => {
      const rows: Entry[] = [];
      for (const id of ids) {
        if (!live) return;
        rows.push(await api("literature/works/" + encodeURIComponent(id) + "/citation"));
      }
      if (live) setEntries(rows);
    })().catch(e => { if (live) fail(e.message); });
    return () => { live = false; };
  }, [key]);
  useLayoutEffect(() => {
    function fit() {
      if (box.current.hidden || box.current.dataset.moved) return;
      const { width, height } = box.current.getBoundingClientRect();
      const x = anchor.right + width <= innerWidth - 8 ? anchor.right : anchor.left - width;
      place({left: Math.max(8, Math.min(x, innerWidth-width-8)), top: Math.max(8, Math.min(anchor.top, innerHeight-height-8))});
    }
    const ro = new ResizeObserver(fit); ro.observe(box.current); fit();
    window.addEventListener("resize", fit);
    return () => { ro.disconnect(); window.removeEventListener("resize",fit); };
  }, [anchor]);
  const text = entries.map(entry => entry.text).join("\n\n");
  async function copy() {
    try { await navigator.clipboard.writeText(text); mark(true); }
    catch {
      const selection = window.getSelection(), range = document.createRange();
      range.selectNodeContents(cite.current); selection.removeAllRanges(); selection.addRange(range);
      if (document.execCommand("copy")) mark(true);
    }
  }
  return createPortal(<section {...floating.frame} className="citation-popup" data-citation-popover
    style={position} role="dialog" aria-label="BibTeX">
    <header {...floating.handle}><strong>BibTeX</strong>
      {entries.length > 0 && <small>{[...new Set(entries.map(e => e.source === "INSPIRE" ? "INSPIRE" : t("馆藏书目信息")))].join(" · ")}</small>}
      <button type="button" title={t(copied ? "已复制" : "复制")} aria-label={t(copied ? "已复制" : "复制")} onClick={copy} disabled={!text}>
        {copied ? <Check size={14}/> : <Copy size={14}/>}</button>
      {floating.button}
      <button type="button" aria-label={t("关闭")} onClick={close}><X size={14}/></button>
    </header>
    {error ? <ErrorLine text={error}/> : entries.length ? <pre ref={cite} tabIndex={0}>{text}</pre> : <Busy/>}
  </section>, document.body);
}

export function CitationButton({ work }: { work: string }) {
  const [anchor, open] = useState<DOMRect | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    open(null);
  }, [work]);
  return <><button type="button" ref={trigger} className="btn" onClick={e => open(anchor ? null : e.currentTarget.getBoundingClientRect())}>BibTeX</button>
    {anchor && <CitationPopover ids={[work]} anchor={anchor} close={() => open(null)}/>}</>;
}
