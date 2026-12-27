import { ChatText } from "./ChatText";
import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MessageSquarePlus, Quote, X } from "lucide-react";
import type { ChatQuote } from "./chatDraft";
import { t } from "./locale";
import { linkAt, readableAddress } from "./linkTargets";
import { linkActions } from "./LinkMenu";
import { useDesk } from "./workspaceUI";
import { richFragment } from "./MenuOptions";

// Keep the source on the corresponding bubble only, without duplicating it in DOM attributes.
const messageText = new WeakMap<HTMLElement, string>();
export function rememberMessage(raw: string) {
  return (node: HTMLDivElement | null) => { if (node) messageText.set(node, raw); };
}

export function mergeQuotes(current: ChatQuote[], added: ChatQuote[]) {
  const items = current.slice();
  for (const q of added) {
    if (!items.some(a => a.id === q.id && a.role === q.role && a.text === q.text)) items.push(q);
  }
  return items;
}

export function ChatQuotes({ quotes, remove }: { quotes?: ChatQuote[]; remove?: (q: ChatQuote) => void }) {
  if (!quotes?.length) return null;
  return <div className="cx-quote-list">
    {quotes.map(q => {
      const author = t(q.role === "assistant" ? "引用助手回复" : "引用我的消息");
      return <div className="cx-quote-item" key={JSON.stringify([q.id, q.role, q.text])}>
        <details>
          <summary title={author} aria-label={author + " · " + q.text}>
            <Quote size={12} aria-hidden="true" /><span>{q.text}</span>
          </summary>
          <blockquote><ChatText text={q.text} /></blockquote>
        </details>
        {remove && <button type="button" title={t("移除引用")} aria-label={t("移除引用")} onClick={() => remove(q)}>
          <X size={12} aria-hidden="true" />
        </button>}
      </div>;
    })}
  </div>;
}

const messageSelector = "[data-quote-role][data-quote-id]";
function messageAt(node: Node) {
  const element = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement;
  return element?.closest<HTMLElement>(messageSelector);
}

// A matrix is made of positioned glyphs and a hidden accessibility tree.
// Treat a selected formula as one unit instead of copying both trees.
export function selectedMathText(range: Range): string | undefined {
  function equation(node: Node) {
    const element = node instanceof Element ? node : node.parentElement;
    return element?.closest<HTMLElement>("[data-atlas-tex]");
  }
  const first = equation(range.startContainer), last = equation(range.endContainer);
  if (first && first === last) return first.dataset.atlasTex;
  const root = range.commonAncestorContainer;
  if (!(root instanceof Element) || !root.querySelector("[data-atlas-tex]")) return;
  const part = range.cloneRange();
  if (first) part.setStartBefore(first);
  if (last) part.setEndAfter(last);
  const copy = part.cloneContents();
  const formulas = copy.querySelectorAll<HTMLElement>("[data-atlas-tex]");
  if (!formulas.length) return;
  for (const formula of formulas) formula.replaceWith(formula.dataset.atlasTex!);
  for (const block of copy.querySelectorAll("p, li, pre, br, h1, h2, h3")) block.after("\n");
  return copy.textContent?.trim();
}

export function copyChatMath(event: React.ClipboardEvent<HTMLElement>) {
  const selection = window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed || event.defaultPrevented) return;
  const range = selection.getRangeAt(0);
  const message = messageAt(range.startContainer);
  if (!message || !event.currentTarget.contains(message) || message !== messageAt(range.endContainer)) return;
  const text = selectedMathText(range);
  if (!text) return;
  event.clipboardData.setData("text/plain", text);
  event.preventDefault();
}

function selectedMessages(body: HTMLElement, selection: Selection, range: Range): ChatQuote[] {
  if (!body.contains(range.commonAncestorContainer)) return [];
  const first = messageAt(range.startContainer), last = messageAt(range.endContainer);
  const single = first && first === last;
  const messages = single ? [first] : Array.from(body.querySelectorAll<HTMLElement>(messageSelector))
    .filter(el => range.intersectsNode(el));
  return messages.flatMap(el => {
    let text: string;
    if (single) {
      text = selectedMathText(range) ?? selection.toString();
    } else {
      const part = range.cloneRange();
      if (el !== first) part.setStart(el, 0);
      if (el !== last) part.setEnd(el, el.childNodes.length);
      text = selectedMathText(part) ?? part.toString();
    }
    return text.trim() ? [{id: el.dataset.quoteId!, role: el.dataset.quoteRole as ChatQuote["role"], text}] : [];
  });
}

type Candidate = { quotes: ChatQuote[]; left: number; top: number; maxWidth: number };

export function AddSelectionToChat({ transcript, add }: {
  transcript: React.RefObject<HTMLDivElement | null>;
  add: (quotes: ChatQuote[]) => void;
}) {
  const [candidate, setCandidate] = useState<Candidate | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const {menu, setMenu} = useDesk();
  useEffect(() => {
    const body = transcript.current;
    if (!body) return;
    function context(event: MouseEvent) {
      const target = event.target;
      if (event.defaultPrevented || !(target instanceof Element) ||
          target.closest("input,textarea,[contenteditable=true]")) return;
      const message = messageAt(target);
      const link = linkAt(target);
      const url = link && readableAddress(link);
      const selection = window.getSelection();
      const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
      const quotes = range && selection && range.intersectsNode(target)
        ? selectedMessages(body!, selection, range) : [];
      let text = quotes.map(q => q.text).join("\n\n");
      let copyLabel = t("复制");
      if (!quotes.length && !link && message && !target.closest("a,button,[role=button],summary")) {
        const part = richFragment(target);
        const raw = part?.text || messageText.get(message);
        if (raw) {
          text = raw;
          copyLabel = part?.label || t("复制 Markdown");
          quotes.push({id:message.dataset.quoteId!,role:message.dataset.quoteRole as ChatQuote["role"],text});
        }
      }
      if (url && message) {
        if (!quotes.length) {
          quotes.push({id:message.dataset.quoteId!, role:message.dataset.quoteRole as ChatQuote["role"], text:url});
        } else if (quotes.length === 1 && text.trim() === target.closest("a")?.textContent?.trim() && !text.includes(url)) {
          quotes[0].text = text.trim() + "\n" + url;
        }
      }
      if (!quotes.length) return;
      event.preventDefault();
      event.stopPropagation();
      setCandidate(null);
      const actions = [
        {label:t("发送到 AI 对话"), run:() => { add(quotes); selection?.removeAllRanges(); }},
        ...(text ? [{label:copyLabel, run:() => void navigator.clipboard.writeText(text)}] : []),
      ];
      setMenu({origin:message || body!, x:event.clientX, y:event.clientY, actions:link ? linkActions(link, actions) : actions});
    }
    body.addEventListener("contextmenu", context);
    return () => body.removeEventListener("contextmenu", context);
  }, [transcript, setMenu, add]);
  useEffect(() => {
    const body = transcript.current;
    if (!body) return;
    let frame = 0, dragging = false;
    let sourceNode: Node | null = null;
    function update() {
      if (dragging || (button.current && document.activeElement === button.current)) return;
      const selection = window.getSelection();
      if (!selection?.rangeCount || selection.isCollapsed) {
        // Streaming Markdown can replace the selected text node between pointer-up and the click.
        if (sourceNode && !sourceNode.isConnected) return;
        setCandidate(null);
        return;
      }
      const range = selection.getRangeAt(0);
      const quotes = selectedMessages(body!, selection, range);
      const bounds = body!.getBoundingClientRect();
      const rects = quotes.length ? Array.from(range.getClientRects()).filter(r =>
        r.width && r.height && r.top < bounds.bottom && r.bottom > bounds.top && r.left < bounds.right && r.right > bounds.left) : [];
      if (!rects.length) {
        sourceNode = null;
        setCandidate(null);
        return;
      }
      const forward = selection.focusNode === range.endContainer && selection.focusOffset === range.endOffset;
      const anchor = forward ? rects[rects.length - 1] : rects[0];
      const right = Math.min(bounds.right, window.innerWidth) - 4;
      const left = Math.max(0, bounds.left) + 4;
      const maxWidth = Math.min(118, right - left);
      const above = anchor.top - 34;
      const top = above >= Math.max(2, bounds.top) ? above : Math.min(anchor.bottom + 4, window.innerHeight - 33, bounds.bottom - 32);
      sourceNode = selection.focusNode;
      setCandidate({ quotes, maxWidth, left: Math.max(left, Math.min(anchor.left, right - maxWidth)), top });
    }
    function schedule() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    }
    function down(e: PointerEvent) {
      if (button.current?.contains(e.target as Node)) return;
      sourceNode = null;
      dragging = body!.contains(e.target as Node);
      setCandidate(null);
    }
    function up() { dragging = false; schedule(); }
    function key(e: KeyboardEvent) {
      if (!button.current) return;
      if (e.key === "Tab" && !e.shiftKey && document.activeElement !== button.current) {
        e.preventDefault();
        button.current.focus({ preventScroll: true });
      } else if (e.key === "Escape") {
        sourceNode = null;
        window.getSelection()?.removeAllRanges();
        setCandidate(null);
      }
    }
    function clear() { dragging = false; sourceNode = null; setCandidate(null); }
    document.addEventListener("selectionchange", schedule);
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("pointerup", up, true);
    document.addEventListener("pointercancel", clear, true);
    document.addEventListener("keydown", key);
    window.addEventListener("scroll", schedule, true);
    window.addEventListener("resize", schedule);
    window.addEventListener("blur", clear);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("selectionchange", schedule);
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("pointerup", up, true);
      document.removeEventListener("pointercancel", clear, true);
      document.removeEventListener("keydown", key);
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("blur", clear);
    };
  }, [transcript]);
  return !menu && candidate && createPortal(
    <button type="button" ref={button} className="cx-selection-action"
      style={{ left: candidate.left, top: candidate.top, maxWidth: candidate.maxWidth }}
      onPointerDown={e => e.preventDefault()} onClick={() => {
        add(candidate.quotes);
        window.getSelection()?.removeAllRanges();
        setCandidate(null);
      }}>
      <MessageSquarePlus size={13} aria-hidden="true" />{t("添加到对话")}
    </button>, document.body);
}
