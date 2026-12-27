import { t } from "./locale";

export type FileChange = { from: string | null; to: string | null };
export type FileResult = { op: string; changes: FileChange[]; batch?: string };
export const parentPath = (path: string) =>
  path.split("/").slice(0, -1).join("/");
export const isRunSnapshot = (path: string) =>
  /^runs\/run_[0-9a-f]{20}(?:\/|$)/i.test(path);
export const inside = (path: string, parent: string) =>
  path === parent || path.startsWith(parent + "/");
export const absolutePath = (root: string, path: string) =>
  path ? root + "/" + path : root;
export function ancestors(path: string) {
  const parts = path.split("/");
  return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join("/"));
}
export function remap(path: string, result: FileResult): string | null {
  if (!["move", "rename", "trash"].includes(result.op)) return path;
  const hit = result.changes.find(({ from }) => from && inside(path, from));
  return hit
    ? hit.to === null
      ? null
      : hit.to + path.slice(hit.from!.length)
    : path;
}

type DraftScope = {
  library: string;
  prefix: string;
  folderKey: string;
  legacy: boolean;
};
export function draftKey(scope: DraftScope, path: string) {
  return (
    "atlas-research-draft:" +
    scope.library +
    ":" +
    scope.prefix +
    ":" +
    path +
    (scope.legacy ? "" : ":" + scope.folderKey)
  );
}
export function migrateDrafts(scope: DraftScope, result: FileResult) {
  if (["copy", "import"].includes(result.op)) return;
  const base =
    "atlas-research-draft:" + scope.library + ":" + scope.prefix + ":";
  const suffix = scope.legacy ? "" : ":" + scope.folderKey;
  const archive =
    "atlas-research-trash-draft:" +
    scope.library +
    ":" +
    scope.prefix +
    ":" +
    scope.folderKey +
    ":" +
    result.batch +
    ":";
  for (const key of Object.keys(localStorage)) {
    if (result.op === "purge") {
      if (key.startsWith(archive)) localStorage.removeItem(key);
      continue;
    }
    let next: string | null;
    if (result.op === "restore") {
      if (!key.startsWith(archive)) continue;
      next = draftKey(scope, key.slice(archive.length));
    } else {
      if (!key.startsWith(base) || !key.endsWith(suffix)) continue;
      const path = key.slice(base.length, suffix ? -suffix.length : undefined);
      const target = remap(path, result);
      if (target === path) continue;
      next = target === null ? archive + path : draftKey(scope, target);
    }
    const value = localStorage.getItem(key);
    if (value !== null && next !== key) {
      localStorage.setItem(next, value);
      localStorage.removeItem(key);
    }
  }
}

export const explorerMime = "application/x-atlas-research-files";
export async function visitDroppedFiles(
  transfer: DataTransfer,
  file: (file: File, path: string) => Promise<void> | void,
  directory: (path: string) => boolean,
) {
  // Capture the entries during the drop event. Browsers clear DataTransfer afterwards.
  const roots = Array.from(transfer.items || [])
    .filter((item) => item.kind === "file")
    .map((item) => ({
      entry: item.webkitGetAsEntry?.(),
      file: item.getAsFile(),
    }));
  const fallback = Array.from(transfer.files);
  async function visit(entry: FileSystemEntry, parent: string) {
    const path = parent ? parent + "/" + entry.name : entry.name;
    if (entry.isFile) {
      const f = await new Promise<File>((r, j) =>
        (entry as FileSystemFileEntry).file(r, j),
      );
      await file(f, path);
    } else if (entry.isDirectory) {
      if (!directory(path)) return;
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      while (true) {
        const children = await new Promise<FileSystemEntry[]>((r, j) =>
          reader.readEntries(r, j),
        );
        if (!children.length) break;
        for (const child of children) await visit(child, path);
      }
    }
  }
  if (roots.length) {
    for (const root of roots) {
      if (root.entry) await visit(root.entry, "");
      else if (root.file) await file(root.file, root.file.name);
    }
  } else for (const item of fallback) await file(item, item.name);
}

export async function externalFiles(transfer: DataTransfer) {
  const output: { path: string; directory?: boolean; data?: string }[] = [];
  let bytes = 0;
  async function file(f: File, path: string) {
    bytes += f.size;
    if (bytes > 64 * 1024 ** 2) throw new Error(t("导入文件每批最多 64 MiB"));
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1]);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(f);
    });
    output.push({ path, data });
  }
  await visitDroppedFiles(transfer, file, path => {
    output.push({ path, directory: true });
    return true;
  });
  return output;
}
