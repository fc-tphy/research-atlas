import type { Row } from "./shared";

/** Keep the environment path the launcher actually uses, including symlinked venvs. */
export function kernelEnvironment(row?: Row): string {
  if (!row) return "";
  if (row.venv) return row.venv;
  const id = row.choice_id || row.id || "";
  if (id.startsWith("venv-kernel:/")) return id.slice("venv-kernel:".length);
  const spec = id.startsWith("kernelspec:/")
    ? id.slice("kernelspec:".length)
    : "";
  const executable = row.binary || (spec ? "" : row.target);
  if (executable?.startsWith("/")) {
    const directory = executable.slice(0, executable.lastIndexOf("/"));
    return (
      (row.kind === "live"
        ? directory
        : directory.replace(/\/(?:s?bin|Scripts)$/, "")) || "/"
    );
  }
  // Relative launchers on an offline installation can still be located by their spec.
  if (!spec) return "";
  return (
    spec.replace(/\/(?:share\/jupyter\/)?kernels\/[^/]+\/kernel\.json$/, "") ||
    "/"
  );
}

export function kernelsByEnvironment(catalog?: Row | null) {
  const groups = new Map<string, Row[]>();
  for (const row of catalog?.choices?.jupyter || []) {
    const path = kernelEnvironment(row);
    if (!path) continue;
    if (!groups.has(path)) groups.set(path, []);
    groups.get(path)!.push(row);
  }
  for (const row of catalog?.choices?.python || []) {
    if (row.venv && !groups.has(row.venv)) groups.set(row.venv, []);
  }
  return groups;
}

export function runtimeTitle(row?: Row): string {
  if (!row) return "";
  if (row.wolfram_kernel_version) {
    const launcher = [row.label, row.version].filter(Boolean).join(" ");
    return `${launcher} → WolframKernel ${row.wolfram_kernel_version}`;
  }
  if (!row.version) return row.label;
  if (
    /^(python|pythonw|pypy)[\d.]*$/i.test(row.label) &&
    row.version_language === "Python"
  )
    return `Python ${row.version}`;
  if (
    !row.custom &&
    row.version_language === "Python" &&
    /\bPython\s+\d[\d.]*\b/i.test(row.label)
  )
    return row.label.replace(/\bPython\s+\d[\d.]*\b/i, `Python ${row.version}`);
  if (row.label.includes(row.version)) return row.label;
  const version =
    row.version_language === "Python" ? `Python ${row.version}` : row.version;
  return `${row.label} · ${version}`;
}
