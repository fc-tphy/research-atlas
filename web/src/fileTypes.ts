// File identities are relative to the open folder. Keep the spelling used by
// the file system for I/O, normalising only for display and rule matching.
export function extension(path: string) {
  const base = path?.split("/").pop() || "";
  return base.includes(".") ? base.slice(base.lastIndexOf(".")).toLowerCase() : "";
}

export const isMarkdownFile = (path: string) => [".md", ".markdown", ".mdown", ".mkd"].includes(extension(path));
export const isImageFile = (path: string) => /^\.(?:jpe?g|png|gif|webp|avif)$/i.test(extension(path));
export const isPdfFile = (path: string) => extension(path) === ".pdf";
export const isTableFile = (path: string) => /^\.(csv|tsv)$/.test(extension(path));
export const isTexSource = (path: string) => /^\.(?:tex|ltx|latex|sty|cls|dtx|ins|bib|bst|bbx|cbx|tikz|pgf|bbl|aux)$/.test(extension(path));

// A precise extension always wins over family defaults.
const aliases = [
  ["md", "markdown", "mdown", "mkd"], ["jpg", "jpeg", "jfif"], ["yaml", "yml"],
  ["htm", "html"], ["tex", "ltx", "latex"], ["tif", "tiff"], ["js", "mjs", "cjs"],
  ["wl", "wls", "wf"], ["cpp", "cc", "cxx"], ["hpp", "hxx", "hh"],
];
export function fileKeys(path: string) {
  const relative = path.replace(/^\.\//, "");
  const base = relative.split("/").pop() || "";
  const suffix = extension(base).slice(1);
  const family = aliases.find(group => group.includes(suffix)) || [];
  const keys = new Set(["*"]);
  for (const ext of [...family.filter(ext => ext !== suffix).reverse(), suffix]) {
    if (ext) { keys.add(ext); keys.add("." + ext); }
  }
  for (const name of [base, relative]) {
    keys.add(name.normalize("NFD"));
    keys.add(name.normalize());
    keys.add(name);
  }
  return keys;
}

// Themes match the document, independently of the pane or toolbar hosting it.
export function fileKind(path: string) {
  const ext = extension(path);
  if (isMarkdownFile(path) || ext === ".qmd" || ext === ".rmd") return "markdown";
  if (ext === ".bib") return "bibliography";
  if (isTexSource(path)) return "tex";
  if (isPdfFile(path)) return "pdf";
  if (isImageFile(path) || ext === ".svg") return "image";
  if (isTableFile(path)) return "table";
  if (/^\.(json|ya?ml|toml|ini)$/.test(ext)) return "config";
  if (/^\.(ipynb|nb|cnb)$/.test(ext)) return "notebook";
  if (/^\.(pyw?|jl|r|sage|cdb|wl|wls|wf|[cm]?js|tsx?|jsx|sh|bash|zsh|mac|frm)$/.test(ext)) return "script";
  return "text";
}
