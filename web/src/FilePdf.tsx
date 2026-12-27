import type { ReactNode } from "react";
import { onDemand } from "./onDemand";
const Preview = onDemand(() =>
  import("./ArticleReader").then((m) => ({ default: m.ProjectPdf })),
);

// Let the viewer own the single row, with the host supplying file-specific actions.
export type FileBar = {
  title?: ReactNode;
  actions?: ReactNode;
  close?: () => void;
};

export function FileTitle({ title }: Pick<FileBar, "title">) {
  if (!title) return null;
  return (
    <div className="file-bar-title" title={typeof title === "string" ? title : undefined}>
      {typeof title === "string" ? <span translate="no">{title}</span> : title}
    </div>
  );
}

export type FilePdfProps = { url: string; title: string; size?: number; bar?: FileBar; linkPage?: {page?:number} };

export function FilePdf(props: FilePdfProps) {
  return <Preview key={props.url} {...props} />;
}
