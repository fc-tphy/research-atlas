import React from "react";
import DOMPurify from "dompurify";
import katex from "katex";
import Answer from "./Answer";
import { t } from "./locale";

export const asText = (v: unknown) =>
  Array.isArray(v) ? v.join("") : typeof v === "string" ? v : "";
const decolor = (v: string) => v.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");

export function MathOutput({ value }: { value: string }) {
  const tex = value
    .trim()
    .replace(
      /^\$\$([\s\S]*)\$\$$|^\$([\s\S]*)\$$|^\\\[([\s\S]*)\\\]$|^\\\(([\s\S]*)\\\)$/,
      (_, a, b, c, d) => a ?? b ?? c ?? d,
    );
  const html = React.useMemo(
    () =>
      katex.renderToString(tex, {
        displayMode: true,
        throwOnError: false,
        trust: false,
        maxSize: 10,
        maxExpand: 1000,
      }),
    [tex],
  );
  return (
    <div className="rs-equation" dangerouslySetInnerHTML={{ __html: html }} />
  );
}

export function notebookImage(bundle: Record<string, unknown> = {}) {
  for (const mime of ["image/png", "image/jpeg", "image/gif", "image/webp"])
    if (bundle[mime])
      return (
        "data:" + mime + ";base64," + asText(bundle[mime]).replace(/\s/g, "")
      );
  if (bundle["image/svg+xml"])
    return (
      "data:image/svg+xml;charset=utf-8," +
      encodeURIComponent(asText(bundle["image/svg+xml"]))
    );
}

export type WolframSession = {
  inspect?: (action:string,params:Record<string,unknown>)=>Promise<any>;
  prefix: string;
  path: string;
  folder_key: string;
  session: string;
};
const NotebookWidget = React.lazy(() => import("./NotebookWidget"));
const WolframOutput = React.lazy(() => import("./WolframOutput"));

function NotebookOutput({
  output,
  session,
  nested,
}: {
  output: any;
  session?: WolframSession;
  nested?: boolean;
}) {
  if (!output || typeof output !== "object") return null;
  if (output.output_type === "error")
    return (
      <pre className="rs-cell-error">
        {decolor(
          output.traceback?.length
            ? output.traceback.join("\n")
            : [output.ename, output.evalue].filter(Boolean).join(" · "),
        )}
      </pre>
    );
  if (output.output_type === "stream") {
    const text = decolor(asText(output.text));
    // Keep the kernel's sandbox startup diagnostic available without letting
    // it obscure the first plot or swallowing subsequent Print output.
    const startup = text.match(
      /^(?:(?:OMP: Warning #179: Function Can't set size of \/tmp file failed:|Matplotlib is building the font cache; this may take a moment\.)[ \t]*(?:\r?\n|$))+/,
    );
    if (startup)
      return (
        <>
          <details className="rs-omp-diagnostic">
            <summary>
              {[
                startup[0].includes("OMP:") && "OpenMP #179",
                startup[0].includes("Matplotlib") && "Matplotlib",
              ]
                .filter(Boolean)
                .join(" · ")}
            </summary>
            <pre>{startup[0]}</pre>
          </details>
          {text.slice(startup[0].length).trim() && (
            <pre>{text.slice(startup[0].length)}</pre>
          )}
        </>
      );
    return <pre>{text}</pre>;
  }
  const data = output.data || {};
  const widget = data["application/vnd.jupyter.widget-view+json"]?.model_id;
  if (!nested && session && typeof widget === "string")
    return (
      <React.Suspense fallback={<span>…</span>}>
        <NotebookWidget
          session={session}
          model={widget}
          fallback={asText(data["text/plain"])}
        />
      </React.Suspense>
    );
  const model = data["application/vnd.atlas.wolfram+json"];
  if (model && !nested)
    return (
      <React.Suspense fallback={<span>…</span>}>
        <WolframOutput
          model={model}
          session={session}
          fallback={asText(data["text/plain"])}
          output={(frame) => <NotebookOutput output={{ data: frame }} nested />}
        />
      </React.Suspense>
    );
  const image = notebookImage(data);
  if (image)
    return (
      <img loading="lazy" decoding="async" alt={t("单元输出")} src={image} />
    );
  if (data["text/html"]) {
    const html = DOMPurify.sanitize(asText(data["text/html"]), {
      ALLOWED_TAGS: [
        "div",
        "p",
        "span",
        "b",
        "strong",
        "i",
        "em",
        "s",
        "code",
        "pre",
        "br",
        "sub",
        "sup",
        "table",
        "thead",
        "tbody",
        "tfoot",
        "tr",
        "td",
        "th",
        "caption",
        "ul",
        "ol",
        "li",
        "details",
        "summary",
        "h1",
        "h2",
        "h3",
        "h4",
      ],
      ALLOWED_ATTR: ["rowspan", "colspan", "scope"],
      ALLOW_DATA_ATTR: false,
    });
    if (html.trim())
      return (
        <div
          className="rs-output-html"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      );
  }
  if (data["text/latex"])
    return <MathOutput value={asText(data["text/latex"])} />;
  if (data["text/markdown"])
    return (
      <Answer run={{ answer: asText(data["text/markdown"]) }} open={() => {}} />
    );
  if (data["application/json"] !== undefined)
    return <pre>{JSON.stringify(data["application/json"], null, 2)}</pre>;
  return data["text/plain"] ? (
    <pre>{decolor(asText(data["text/plain"]))}</pre>
  ) : null;
}

export default React.memo(
  NotebookOutput,
  (a, b) =>
    a.output === b.output &&
    a.nested === b.nested &&
    a.session?.session === b.session?.session &&
    a.session?.path === b.session?.path &&
    a.session?.prefix === b.session?.prefix &&
    a.session?.folder_key === b.session?.folder_key,
);
