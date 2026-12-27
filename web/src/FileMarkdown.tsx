import React, { useMemo } from "react";
import Answer from "./Answer";
import type { MarkdownViewport } from "./markdownViewport";

// Links in a document are relative to its own folder. Backends still enforce
// each workspace's filesystem and attachment permissions.
export function relativeFile(path: string, ref: string) {
  if (!ref || /^(?:[a-z][a-z\d+.-]*:|\/|[?#])|[\\\0]/i.test(ref)) return;
  const parts = path.split("/").slice(0, -1);
  for (const part of ref.split("/")) {
    if (part === "..") {
      if (!parts.length) return;
      parts.pop();
    } else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/") || undefined;
}

function footnotes(body: string) {
  const defs = new Map<string, string>();
  const text = body.replace(/^\[\^([\w-]+)\]:[ \t]+(.+)$/gm, (_, k, s) => {
    defs.set(k, s);
    return "";
  });
  if (!defs.size) return body;
  return (
    text.replace(/\[\^([\w-]+)\]/g, (m, k) =>
      defs.has(k) ? "[" + k + "](#footnote/" + k + ")" : m,
    ) +
    "\n\n---\n" +
    Array.from(defs, ([k, v]) => "\n" + k + ". " + v).join("\n")
  );
}

type Props = Pick<React.ComponentProps<typeof Answer>, "imageSource" | "readingNote" | "highlights"> & {
  text: string;
  open?: React.ComponentProps<typeof Answer>["open"];
};
export function MarkdownBody({ text, open = () => {}, ...options }: Props) {
  const run = useMemo(() => ({ answer: footnotes(text) }), [text]);
  return <Answer run={run} open={open} sourceLine={0} {...options} />;
}

export function scrollToHeading(root: Element, hash: string) {
  const slug = (s: string) => s.toLowerCase().trim().replace(/\s+/g, "-");
  let name;
  try { name = slug(decodeURIComponent(hash.slice(1))); } catch { return; }
  for (const heading of root.querySelectorAll("h1,h2,h3,h4,h5,h6,[id]")) {
    if (slug(heading.id) === name || slug(heading.textContent || "") === name) {
      heading.scrollIntoView({ block: "nearest" });
      break;
    }
  }
}

export function FileMarkdown({ path, openFile, viewport, ...props }: Props & {
  path: string;
  openFile: (path: string) => void;
  viewport?: MarkdownViewport;
}) {
  return (
    <div
      ref={viewport?.attach}
      className="rs-markdown"
      onClickCapture={event => {
        const href = (event.target as Element).closest("a")?.getAttribute("href");
        if (!href || /^(?:https?:|mailto:|\/\/)/i.test(href)) return;
        event.preventDefault();
        event.stopPropagation();
        if (href.startsWith("#footnote/")) {
          event.currentTarget.lastElementChild?.lastElementChild?.scrollIntoView({ block: "end" });
          return;
        }
        const root = href.startsWith("#atlas-file=");
        if (!root && href.startsWith("#")) return scrollToHeading(event.currentTarget, href);
        let ref;
        try { ref = decodeURIComponent(root ? href.slice(12) : href.split(/[?#]/, 1)[0]); }
        catch { return; }
        const file = relativeFile(root ? "" : path, ref);
        if (file) openFile(file);
      }}
    >
      <MarkdownBody {...props} />
    </div>
  );
}
