import { isImageFile, isPdfFile } from "./fileTypes";

export type LinkTarget = {
  kind: "web" | "file" | "asset" | "selection";
  href: string;
  label: string;
  name: string;
  path: string;
  action?: string;
  preview?: "pdf" | "image" | "text";
  page?: number;
};

// Match Atlas-managed files by their route, never by a remote site's filename.
// Preserve the original URL for explicit open, including query and fragment.
export function parseLink(href: string, origin: string, text: string): LinkTarget | undefined {
  let url: URL;
  try { url = new URL(href, origin); } catch { return; }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return;
  const label = text.replace(/\s+/g, " ").trim();
  if (url.origin !== origin)
    return {kind: "web", href: url.href, label: label || url.href, name: "", path: url.href};

  const file = /^\/api\/v1\/chat\/[\w-]+\/conversations\/[\w-]+\/turns\/[\w-]+\/(file|selection)$/.exec(url.pathname);
  const asset = /^\/api\/v1\/assets\/[\w-]+\/file$/.test(url.pathname);
  if (!file && !asset) return;
  const kind = asset ? "asset" : file![1] === "selection" ? "selection" : "file";
  const path = kind === "file" ? url.searchParams.get("path") : kind === "asset" ? label : "selection.png";
  if (!path || /[\x00-\x1f]/.test(path)) return;
  const name = path.split("/").pop() || path;
  const preview = isPdfFile(name) ? "pdf" : isImageFile(name) ? "image" :
    /\.(?:md|markdown|txt|tex|bib|log|py|wl|jl|r|csv|tsv|json|ya?ml|toml|js|ts|c|cpp|h|sh)$/i.test(name) ? "text" : undefined;
  const value = /(?:^#|&)page=(\d+)(?:&|$)/i.exec(url.hash)?.[1];
  const page = preview === "pdf" && Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : undefined;
  return {kind, href: url.href, label: label || name, name, path, preview, page,
    action: kind === "file" ? url.pathname.slice("/api/v1/".length) + "-action" : undefined};
}

export function linkAt(target: EventTarget | null) {
  const anchor = target instanceof Element ? target.closest<HTMLAnchorElement>("a[href]") : null;
  if (!anchor || anchor.isContentEditable || anchor.hasAttribute("download") || !(anchor instanceof HTMLAnchorElement)) return;
  return parseLink(anchor.href, location.origin, anchor.textContent || anchor.querySelector("img")?.alt || anchor.title);
}

export function readableAddress(link: LinkTarget) {
  if (link.kind !== "file") return link.kind === "web" ? link.href : link.name;
  return link.path.replace(/^@project\/[a-f0-9]{24}\//, "") + new URL(link.href).hash;
}

export function markdownLink(link: LinkTarget) {
  const dest = link.kind === "file"
    ? encodeURI(link.path.replace(/^@project\/[a-f0-9]{24}\//, "")).replace(/#/g, "%23").replace(/\?/g, "%3F") + new URL(link.href).hash
    : link.href;
  return "[" + link.label.replace(/[\\[\]]/g, "\\$&") + "](<" + dest + ">)";
}

export type ProjectLink = {module:string; owner:string; relative:string; page?: number};
export const projectLinkEvent = "atlas:open-project-link";
export function listenForFile(module: string, owner:string, open: (link:ProjectLink) => boolean) {
  const listener = (e: Event) => {
    const info = (e as CustomEvent<ProjectLink>).detail;
    if (!e.defaultPrevented && info.module === module && info.owner === owner && open(info)) e.preventDefault();
  };
  window.addEventListener(projectLinkEvent, listener);
  return () => window.removeEventListener(projectLinkEvent, listener);
}
