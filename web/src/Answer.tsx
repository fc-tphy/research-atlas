import { contentLanguage } from "./workspaceUI";
import { notePdf } from "./notePdf";
import { sourceLocation } from "./noteCitation";
import React, { useEffect, useRef, useMemo, useState } from "react";
import MarkdownIt from "markdown-it";
import DOMPurify from "dompurify";
import { markdownMath, plainMath } from "./markdownMath";
import { markdownLines } from "./markdownViewport";
import "katex/dist/katex.min.css";
import { currentLanguage, t } from "./locale";
import { Row } from "./shared";

const md = new MarkdownIt({ html: false, linkify: false });
const escape = md.utils.escapeHtml;
// A source wrap between Chinese or Japanese characters has no word space.
const unspacedCjk =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff01-\uff60]/u;
md.renderer.rules.softbreak = (tokens, i) => {
  function touchesCjk(step: number) {
    for (let j = i + step; tokens[j]; j += step) {
      const token = tokens[j];
      if (token.nesting || (token.type === "text" && !token.content)) continue;
      const edge = step < 0 ? /.$/u : /^./u;
      return unspacedCjk.test(token.content.match(edge)?.[0] || "");
    }
    return false;
  }
  return touchesCjk(-1) && touchesCjk(1) ? "" : "\n";
};
md.renderer.rules.table_open = (tokens, i, options, env, self) =>
  '<div class="cx-table">' + self.renderToken(tokens, i, options);
md.renderer.rules.table_close = (tokens, i, options, env, self) =>
  self.renderToken(tokens, i, options) + "</div>\n";
md.renderer.rules.fence = (tokens, i, _options, _env, self) => {
  const token = tokens[i],
    lang = token.info.trim().split(/\s/)[0];
  return (
    '<div class="cx-code"' + self.renderAttrs(token) + '><header><span>' +
    escape(lang || t("代码")) +
    `</span><button type="button" data-copy-code="true" aria-label="${t("复制代码")}">${t("复制")}</button></header><pre><code>` +
    escape(token.content) +
    "</code></pre></div>"
  );
};
md.use(markdownMath).use(markdownLines);

export const PlainMath = React.memo(function PlainMath({
  text, inline,
}: { text: string; inline?: boolean }) {
  const html = DOMPurify.sanitize(plainMath(text, escape, inline));
  return <span className={inline ? "work-title-math" : undefined} dangerouslySetInnerHTML={{ __html: html }} />;
});

// Give the browser a real destination before the user interacts with the link.
// Keep a real href for modifier clicks and downloads. LinkNavigation handles ordinary clicks.
md.renderer.rules.link_open = (tokens, i, options, env, self) => {
  const token = tokens[i];
  const href = String(token.attrGet("href") || "");
  const chatFileUrl = env?.chatFileUrl;
  const external = /^(?:https?:)?\/\//i.test(href);
  if (
    chatFileUrl &&
    href &&
    !external &&
    !/^(?:#|\?|\/api\/v1\/|[a-z][a-z0-9+.-]*:)/i.test(href)
  ) {
    const path = href.split(/[?#]/, 1)[0];
    const fragment = href.includes("#") ? href.slice(href.indexOf("#")) : "";
    // MarkdownIt already percent-encodes the destination. Protect delimiters
    // that would otherwise be interpreted as part of the query string.
    token.attrSet(
      "href",
      chatFileUrl +
        "?path=" +
        path.replace(/&/g, "%26").replace(/\+/g, "%2B") +
        fragment,
    );
  }
  if (external || (chatFileUrl && href && !href.startsWith("#"))) {
    token.attrSet("target", "_blank");
    token.attrSet("rel", "noopener noreferrer");
  }
  return self.renderToken(tokens, i, options);
};
const originalText = md.renderer.rules.text;
md.renderer.rules.image = (tokens, i, _options, env, self) => {
  const token = tokens[i],
    src = String(token.attrGet("src") || "");
  const alt = self.renderInlineAsText(token.children || [], _options, env);
  if (typeof env?.imageSource === "function") {
    let path;
    try {
      path = decodeURIComponent(src);
    } catch {
      return escape(alt);
    }
    const image = env.imageSource(path);
    return image
      ? '<img loading="lazy" src="' +
          escape(image) +
          '" alt="' +
          escape(alt) +
          '">'
      : escape(alt);
  }
  if (!env?.readingNote) return "";
  const excerpt = /^atlas-excerpts\/(anchor_[a-f0-9]{20})\.(png|jpg|pdf)$/.exec(
    src,
  );
  if (!excerpt) return escape(alt);
  if (excerpt[2] === "pdf")
    return (
      '<span class="note-pdf-object" data-note-pdf="' +
      excerpt[1] +
      '" role="img" aria-label="' +
      escape(alt) +
      '"></span>'
    );
  return (
    '<img loading="lazy" src="/api/v1/literature/anchors/' +
    excerpt[1] +
    '/original" alt="' +
    escape(alt) +
    '">'
  );
};
// Leave stored Markdown portable. Older notes can use the compact layout too.
function formatNoteCitations(fragment: DocumentFragment) {
  const template = document.createElement("template");
  template.content.append(fragment);
  for (const link of template.content.querySelectorAll<HTMLAnchorElement>(
    'a[href^="#atlas-source-"]',
  )) {
    const ref = /^#atlas-source-(anchor_[a-f0-9]{20})$/.exec(link.hash);
    if (!ref) continue;
    const label = link.textContent.trim();
    const generated = sourceLocation(label);
    if (generated) {
      link.textContent = generated.short;
      link.title = generated.full;
      link.setAttribute("aria-label", link.title);
    }
    link.classList.add("note-page-link");
    const caption = link.parentElement;
    if (
      caption?.tagName !== "P" ||
      caption.childElementCount !== 1 ||
      caption.textContent.trim() !== link.textContent
    )
      continue;
    caption.classList.add("note-page-caption");
    const block = caption.previousElementSibling;
    if (!block) continue;
    const item = block.firstElementChild;
    const single =
      block.tagName === "P" &&
      block.childElementCount === 1 &&
      Array.from(block.childNodes).every(
        (node) => node === item || !node.textContent.trim(),
      );
    const sourceMedia =
      item?.getAttribute("data-note-pdf") === ref[1] ||
      item?.getAttribute("src") ===
        "/api/v1/literature/anchors/" + ref[1] + "/original";
    if (
      block.tagName !== "BLOCKQUOTE" &&
      !(single && (sourceMedia || item?.classList.contains("katex-display")))
    )
      continue;
    const figure = document.createElement("figure");
    figure.className = "note-citation";
    const credit = document.createElement("figcaption");
    block.before(figure);
    credit.append(link);
    figure.append(block, credit);
    caption.remove();
  }
  return template.innerHTML;
}

const sourceButton = (id: string, label: string) =>
  '<button type="button" class="source-link" data-atlas-source="' +
  escape(id) +
  `" title="${t("打开来源")}">` +
  escape(label) +
  "</button>";
const originalCode = md.renderer.rules.code_inline;
md.renderer.rules.code_inline = (tokens, i, options, env, self) => {
  const id = tokens[i].content,
    src = (env?.sources as Map<string, Row> | undefined)?.get(id);
  if (src) return sourceButton(id, src.label);
  return originalCode
    ? originalCode(tokens, i, options, env, self)
    : "<code>" + escape(id) + "</code>";
};
md.renderer.rules.text = (tokens, i, options, env, self) => {
  if (env?.highlights && tokens[i].content.includes("=="))
    return escape(tokens[i].content).replace(/==([^=\n]+?)==/g, "<mark>$1</mark>");
  if (!env?.sources)
    return originalText
      ? originalText(tokens, i, options, env, self)
      : escape(tokens[i].content);
  const pattern =
    /(?:asset_[a-f0-9]{20}:\d+:\d+|anchor_[a-f0-9]{20}|work_[a-f0-9]{20})/g;
  let html = "",
    at = 0;
  for (const m of tokens[i].content.matchAll(pattern)) {
    html += escape(tokens[i].content.slice(at, m.index));
    const src = (env.sources as Map<string, Row>).get(m[0]);
    html += src ? sourceButton(m[0], src.label) : escape(m[0]);
    at = m.index + m[0].length;
  }
  return html + escape(tokens[i].content.slice(at));
};
export default function Answer({
  run,
  open,
  inline = false,
  streaming = false,
  readingNote = false,
  sourceLine,
  highlights = false,
  imageSource,
  chatFileUrl,
}: {
  run: Row;
  inline?: boolean;
  streaming?: boolean;
  readingNote?: boolean;
  sourceLine?: number;
  highlights?: boolean;
  imageSource?: (src: string) => string | undefined;
  chatFileUrl?: string;
  open: (source: Row, focus?: Row) => void;
}) {
  const [error, E] = useState("");
  const language = currentLanguage();
  const { html, sources } = useMemo(() => {
    const s = run.snapshot || {},
      sources = new Map<string, Row>();
    for (const [id, w] of Object.entries(s.resources || {}) as [string, Row][])
      sources.set(id, { owner: { id, kind: w.kind }, label: w.title });
    for (const [id, a] of Object.entries(s.anchors || {}) as [string, Row][])
      sources.set(id, {
        owner: { id, kind: "anchor" },
        label: a.printed_page_label
          ? t("原文") + " · " + a.printed_page_label
          : a.pdf_page_index != null
            ? t("原文 · 第 {page} 页", { page: a.pdf_page_index + 1 })
            : t("原文选区"),
      });
    for (const [id, items] of Object.entries(s.passages || {}) as [
      string,
      Row[],
    ][])
      for (const p of items)
        if (p.asset)
          sources.set(p.id, {
            owner: { id, kind: "work" },
            at: { asset_id: p.asset, pdf_page_index: p.page, section: p.page },
            label:
              p.page != null
                ? t("原文 · 第 {page} 页", { page: p.page + 1 })
                : t("原文"),
          });
    const markup = inline
      ? md.renderInline(run.answer || "", { sources, chatFileUrl, streaming })
      : md.render(run.answer || "", {
          sources,
          streaming,
          readingNote,
          sourceLine,
          highlights,
          imageSource,
          chatFileUrl,
        });
    const sanitizeOptions = {
      ADD_ATTR: ["data-atlas-source", "data-copy-code", "target", "rel"],
      FORBID_TAGS:
        readingNote || imageSource
          ? ["iframe", "style"]
          : ["img", "iframe", "style"],
    };
    const html = readingNote
      ? formatNoteCitations(
          DOMPurify.sanitize(markup, {
            ...sanitizeOptions,
            RETURN_DOM_FRAGMENT: true,
          }),
        )
      : DOMPurify.sanitize(markup, sanitizeOptions);
    return { html, sources };
  }, [
    run.answer,
    run.id,
    run.snapshot,
    language,
    inline,
    streaming,
    readingNote,
    sourceLine,
    highlights,
    imageSource,
    chatFileUrl,
  ]);
  const markup = useMemo(() => ({ __html: html }), [html]);
  const output = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!readingNote || !output.current) return;
    const dispose: (() => void)[] = [];
    for (const host of output.current.querySelectorAll<HTMLElement>(
      "[data-note-pdf]",
    )) {
      const id = host.dataset.notePdf;
      if (!/^anchor_[a-f0-9]{20}$/.test(id)) continue;
      dispose.push(
        notePdf(host, "/api/v1/literature/anchors/" + id + "/original"),
      );
    }
    return () => {
      dispose.reverse().forEach((fn) => fn());
    };
  }, [html, readingNote]);
  const Element = inline ? "span" : "div";
  return (
    <>
      <Element
        ref={output as React.Ref<HTMLDivElement>}
        className={inline ? "markdown-inline" : "answer markdown-answer"}
        lang={contentLanguage(run.answer)}
        onClick={async (e) => {
          const target = (e.target as HTMLElement).closest(
            readingNote ? 'button,a[href^="#atlas-source-"]' : "button",
          ) as HTMLElement | null;
          if (!target) return;
          const src = sources.get(target.dataset.atlasSource || "");
          if (src) {
            open(src.owner, src.at);
            return;
          }
          if (target.dataset.copyCode) {
            try {
              await navigator.clipboard.writeText(
                target.closest(".cx-code")?.querySelector("code")
                  ?.textContent || "",
              );
              target.textContent = t("已复制");
              setTimeout(() => {
                target.textContent = t("复制");
              }, 1400);
            } catch (err) {
              E(String(err));
            }
          }
          if (readingNote && target.tagName === "A") {
            const anchor = /^#atlas-source-(anchor_[a-f0-9]{20})$/.exec(
              target.getAttribute("href") || "",
            );
            if (anchor) {
              e.preventDefault();
              open({ id: anchor[1], kind: "anchor" });
            }
          }
        }}
        dangerouslySetInnerHTML={markup}
      />
      {error && <small role="alert">{error}</small>}
    </>
  );
}
