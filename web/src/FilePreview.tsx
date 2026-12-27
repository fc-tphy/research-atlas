import { FileImage } from "./FileImage";
import React, { useEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  File,
  RotateCw,
} from "lucide-react";
import { FilePdf, FileTitle, type FileBar } from "./FilePdf";
import { PaneClose } from "./WorkspacePanes";
import { currentLanguage } from "./locale";
import { api } from "./shared";
import "./file-preview.css";

type Target = {
  kind: string;
  id: string;
  path?: string;
  source?: string;
  folder_key?: string;
};
type Page = { title: string; rows?: string[][]; text?: string };
type View = {
  pages?: Page[];
  truncated?: boolean;
  fallback?: string;
  image?: string;
  size?: number;
};
type Props = {
  name: string;
  bar?: FileBar;
  target: Target;
  download?: string;
  version?: string;
};
const tr = (en: string, zh: string) => (currentLanguage() === "zh" ? zh : en);

function column(index: number): string {
  return (
    (index >= 26 ? column(Math.floor(index / 26) - 1) : "") +
    String.fromCharCode(65 + (index % 26))
  );
}

function Table({ rows, archive }: { rows: string[][]; archive: boolean }) {
  const [limit, setLimit] = useState(100);
  const width = rows.reduce((n, r) => Math.max(n, r.length), 0);
  return (
    <>
      <table>
        <thead>
          <tr>
            <th />
            {Array.from({ length: width }, (_, i) => (
              <th key={i}>
                {archive
                  ? [tr("File", "文件"), tr("Bytes", "字节")][i]
                  : column(i)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, limit).map((row, i) => (
            <tr key={i}>
              <th>{i + 1}</th>
              {row.map((value, j) => (
                <td key={j}>{value}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {limit < rows.length && (
        <button type="button" onClick={() => setLimit(limit + 100)}>
          {tr("Show more rows", "显示更多行")}
        </button>
      )}
    </>
  );
}

export function FilePreview(props: Props) {
  const query = new URLSearchParams(props.target).toString();
  return (
    <Preview
      key={query + ":" + (props.version || "")}
      {...props}
      query={query}
    />
  );
}

function Preview({ name, target, download, query, bar }: Props & { query: string }) {
  const [data, setData] = useState<View>();
  const [error, setError] = useState("");
  const [problem, setProblem] = useState("");
  const [page, pick] = useState(0);
  const [revision, retry] = useState(0);
  const scroll = useRef<HTMLDivElement>(null);
  const endpoint = "file-preview?" + query;
  const media = "/api/v1/" + endpoint + "&media=true&retry=" + revision;
  const sound = /\.(mp3|wav|m4a|ogg|opus|oga|flac|aac)$/i.test(name);
  const movie = /\.(mp4|m4v|webm|mov|ogv|mkv)$/i.test(name);
  const picture =
    /\.(bmp|tiff?|ico|icns|heic|heif|psd|jp2|jfif|jpe|ppm|pgm|pbm|pnm|tga)$/i.test(
      name,
    );
  const postscript = /\.(eps|ps)$/i.test(name);
  const direct = sound || movie || picture || postscript;
  const archive = /\.(zip|jar|whl|npz|kmz|tgz|tar|tar\.(gz|bz2|xz))$/i.test(
    name,
  );
  const slides = /\.(ppt[xm]|odp)$/i.test(name);
  const sheet = /\.(xls[xm]|ods)$/i.test(name);
  const native =
    navigator.userAgent.includes("AtlasDesktop/") && target.kind !== "remote";
  useEffect(() => {
    if (direct) return;
    const controller = new AbortController();
    api(endpoint, "GET", undefined, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setData(result);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [endpoint, revision, direct]);
  const pages = data?.pages || [];
  const selected = pages[page];
  const label = sheet
    ? tr("Worksheet", "工作表")
    : slides
      ? tr("Slide", "幻灯片")
      : tr("Section", "章节");
  function go(index: number) {
    pick(index);
    scroll.current?.scrollTo(0, 0);
  }
  const unavailable = tr(
    "No built-in preview for this file.",
    "此文件没有内置预览。",
  );
  const failMedia = () =>
    setError(tr("Cannot decode this media format.", "无法解码此媒体格式。"));
  const message =
    error ||
    (data?.fallback === "limit"
      ? tr("Too large for inline preview.", "文件超出内置预览范围。")
      : data?.fallback === "invalid"
        ? tr(
            "Unable to read this file. It may be damaged or encrypted.",
            "无法读取文件，可能已损坏或加密。",
          )
        : !direct && data && !selected && !data.image
          ? unavailable
          : "");
  const look = async () => {
    setProblem("");
    try {
      if (!(await api(endpoint, "POST"))) setProblem(unavailable);
    } catch (e: any) {
      setProblem(e.message);
    }
  };
  const actions = (
    <>
      {bar?.actions}
      {native && (
        <button
          type="button"
          onClick={look}
          className="afp-look"
          aria-label={tr("Quick Look", "快速查看")}
          title={tr("Quick Look in macOS", "用 macOS 快速查看")}
        >
          <Eye />
          <span>{tr("Quick Look", "快速查看")}</span>
        </button>
      )}
      {download && (
        <a
          href={download}
          download={name.split("/").pop()}
          title={tr("Save a copy", "保存副本")}
        >
          <Download />
        </a>
      )}
    </>
  );
  if ((picture || data?.image) && !message)
    return (
      <>
        {problem && <div role="alert">{problem}</div>}
        <FileImage name={name} url={data?.image || media} singleClick
          bar={{ ...bar, actions }} onError={failMedia} />
      </>
    );
  if (postscript && !message)
    return (
      <section className="atlas-file-preview" aria-label={name}>
        {problem && <div role="alert">{problem}</div>}
        <FilePdf title={name} url={media} bar={{ ...bar, actions }} />
      </section>
    );
  return (
    <section className="atlas-file-preview" aria-label={name}>
      <div className="afp-bar" data-pane-drag>
        <FileTitle title={bar?.title} />
        {pages.length > 1 || (sheet && selected) ? (
          <>
            <button
              type="button"
              title={tr("Previous", "上一项")}
              disabled={!page}
              onClick={() => go(page - 1)}
            >
              <ChevronLeft />
            </button>
            <select
              aria-label={label}
              title={selected?.title || label + " " + (page + 1)}
              value={page}
              onChange={(e) => go(+e.target.value)}
            >
              {pages.map((p, i) => (
                <option key={i} value={i}>
                  {slides
                    ? label + " " + (i + 1)
                    : p.title || label + " " + (i + 1)}
                </option>
              ))}
            </select>
            <button
              type="button"
              title={tr("Next", "下一项")}
              disabled={page === pages.length - 1}
              onClick={() => go(page + 1)}
            >
              <ChevronRight />
            </button>
          </>
        ) : (
          !bar?.title && <span>{tr("Preview", "预览")}</span>
        )}
        {data?.truncated && (
          <span
            title={tr("The original file is unchanged.", "原件内容保持不变。")}
          >
            {tr("Partial preview", "部分预览")}
          </span>
        )}
        <div className="afp-grow" />
        {actions}
        <PaneClose close={bar?.close} />
      </div>
      {problem && <div role="alert">{problem}</div>}
      <div ref={scroll} tabIndex={0} className="afp-scroll">
        {message ? (
          <div className="afp-center">
            <File />
            <strong>{name.split("/").pop()}</strong>
            <span>{message}</span>
            {error && (
              <button
                type="button"
                onClick={() => {
                  setError("");
                  retry(revision + 1);
                }}
              >
                <RotateCw />
                {tr("Retry", "重试")}
              </button>
            )}
          </div>
        ) : movie ? (
          <video
            controls
            preload="metadata"
            src={media}
            onError={failMedia}
          />
        ) : sound ? (
          <div className="afp-center">
            <strong>{name.split("/").pop()}</strong>
            <audio
              controls
              preload="metadata"
              src={media}
              onError={failMedia}
            />
          </div>
        ) : !data ? (
          <span role="status">{tr("Opening…", "正在打开…")}</span>
        ) : selected?.rows?.length ? (
          <Table key={page} rows={selected.rows} archive={archive} />
        ) : selected?.text ? (
          <pre
            className={
              /\.(doc[xm]?|rtf|odt|epub|ppt[xm]|odp)$/i.test(name)
                ? "afp-prose"
                : ""
            }
          >
            {selected.text}
          </pre>
        ) : (
          <div className="afp-center">
            {tr("No text or rows to display.", "没有可显示的文字或数据行。")}
          </div>
        )}
      </div>
    </section>
  );
}
