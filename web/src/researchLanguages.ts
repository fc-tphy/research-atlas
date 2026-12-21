export const languageNames: Record<string, string> = {
  python: "Python",
  cadabra: "Cadabra",
  sage: "SageMath",
  maxima: "Maxima",
  wolfram: "Wolfram Language",
  form: "FORM",
  c: "C",
  cpp: "C++",
  fortran: "Fortran",
  latex: "LaTeX",
  julia: "Julia",
  r: "R",
  javascript: "JavaScript",
  shell: "Shell",
};

const families: Record<string, string> = {
  ".py": "python",
  ".pyw": "python",
  ".ipynb": "jupyter",
  ".cdb": "cadabra",
  ".sage": "sage",
  ".mac": "maxima",
  ".wf": "wolfram",
  ".wl": "wolfram",
  ".wls": "wolfram",
  ".frm": "form",
  ".c": "c",
  ".cpp": "cpp",
  ".cc": "cpp",
  ".cxx": "cpp",
  ".f": "fortran",
  ".for": "fortran",
  ".f90": "fortran",
  ".f95": "fortran",
  ".f03": "fortran",
  ".f08": "fortran",
  ".tex": "latex",
  ".jl": "julia",
  ".r": "r",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".sh": "shell",
};
export const runtimeFamily = (ext?: string) => families[ext?.toLowerCase()];

const aliases: Record<string, string> = {
  bash: "shell", "c++": "cpp", sagemath: "sage", mathematica: "wolfram",
  node: "javascript", nodejs: "javascript",
};

export function sourceLanguage(label: string): string | undefined {
  const name = label.toLowerCase().replace(/^\./, "");
  if (Object.hasOwn(languageNames, name)) return name;
  const family = Object.hasOwn(aliases, name) ? aliases[name] : runtimeFamily("." + name);
  return family === "jupyter" ? undefined : family;
}
