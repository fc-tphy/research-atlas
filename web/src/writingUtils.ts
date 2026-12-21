import { localeTag } from "./locale";
export const tr = (en: string, zh: string) =>
  localeTag().startsWith("zh") ? zh : en;
export const time = (t: number) =>
  new Date(t * 1000).toLocaleString(localeTag(), {
    dateStyle: "short",
    timeStyle: "short",
  });
export const base = (n: string) => n?.split("/").pop() || "";
export function outputPdfName(entry?: string) {
  const file = base(entry || "");
  return file ? file.replace(/(?!^)\.[^.]+$/, "") + ".pdf" : "PDF";
}
export const parent = (n: string) => n?.split("/").slice(0, -1).join("/") || "";
export const join = (dir: string, n: string) => (dir ? dir + "/" + n : n);
export const pathFor = (s, rid) =>
  Object.keys(s.files).find((n) => s.files[n].id === rid);
export const toPoint = (text: string, index: number) =>
  Array.from(text.slice(0, index)).length;
export const toUnit = (text: string, index: number) =>
  Array.from(text).slice(0, index).join("").length;
export const fileData = (file: File) =>
  new Promise<string>((resolve, reject) => {
    let r = new FileReader();
    r.onerror = () => reject(r.error);
    r.onload = () => resolve(String(r.result).split(",")[1]);
    r.readAsDataURL(file);
  });
export function download(name: string, data: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(
    new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))]),
  );
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
export function outline(texts) {
  const rows = [];
  for (const [name, source] of Object.entries<string>(texts))
    if (/\.(tex|ltx|rnw)$/i.test(name)) {
      for (const m of source.matchAll(
        /^[ \t]*\\(title|part|chapter|section|subsection|subsubsection|paragraph|label)\*?(?:\[[^\]]*\])?\{([^}\n]+)\}/gm,
      ))
        rows.push({
          name,
          from: m.index,
          level: (m[1].match(/sub/g) || []).length,
          label: m[1] === "label",
          text: m[2],
        });
    }
  return rows;
}
export const tableTeX = (rows: string[][]) =>
  "\\begin{table}[ht]\n\\centering\n\\begin{tabular}{" +
  "l".repeat(Math.max(...rows.map((r) => r.length))) +
  "}\n" +
  rows.map((r) => r.join(" & ") + " \\\\").join("\n") +
  "\n\\end{tabular}\n\\caption{Caption}\\label{tab:result}\n\\end{table}\n";
export const figureTeX = (n: string) =>
  "\\begin{figure}[ht]\n\\centering\n\\includegraphics[width=.9\\linewidth]{" +
  n +
  "}\n\\caption{Caption}\\label{fig:" +
  base(n)
    .split(".")[0]
    .replace(/[^\w-]/g, "") +
  "}\n\\end{figure}\n";

export function occurrences(text: string, query: string, matchCase: boolean) {
  if (!query) return [];
  // Match literal TeX (including $, braces and backslashes) in UTF-16 editor offsets.
  const pattern = new RegExp(
    query.replace(/[.*+?^$()|[\]\\]/g, "\\$&"),
    matchCase ? "gu" : "giu",
  );
  const starts: number[] = [];
  for (const match of text.matchAll(pattern)) starts.push(match.index);
  return starts;
}
