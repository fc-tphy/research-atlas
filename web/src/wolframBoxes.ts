// Interpret the presentation boxes commonly stored in notebooks without evaluating Wolfram code.
const named: Record<string, string> = {
  Alpha: "α",
  Beta: "β",
  Gamma: "γ",
  Delta: "δ",
  Epsilon: "ε",
  Zeta: "ζ",
  Eta: "η",
  Theta: "θ",
  Lambda: "λ",
  Mu: "μ",
  Nu: "ν",
  Xi: "ξ",
  Pi: "π",
  Rho: "ρ",
  Sigma: "σ",
  Tau: "τ",
  Phi: "ϕ",
  Psi: "ψ",
  Omega: "ω",
  Sum: "∑",
  Product: "∏",
  CapitalDelta: "Δ",
  CapitalGamma: "Γ",
  CapitalSigma: "Σ",
  CapitalOmega: "Ω",
  Kappa: "κ",
  Chi: "χ",
  Upsilon: "υ",
  PartialD: "∂",
  Del: "∇",
  LessEqual: "≤",
  GreaterEqual: "≥",
  NotEqual: "≠",
  Infinity: "∞",
  Integral: "∫",
  DifferentialD: "d",
  Rule: "→",
  ImaginaryI: "i",
  InvisibleTimes: " ",
  Times: "×",
};
function literal(token: string) {
  let s = token
    .slice(1, -1)
    .replace(/\\\[([A-Za-z]+)\]/g, (_, n) => named[n] ?? n)
    .replace(/\\"/g, '"');
  if (s.trim() === "") return "\\,";
  const op: Record<string, string> = {
    "->": "\\to ",
    "→": "\\to ",
    "×": "\\times ",
    "∑": "\\sum ",
    "∏": "\\prod ",
    "∞": "\\infty ",
    "∫": "\\int ",
    "{": "\\{",
    "}": "\\}",
    _: "\\_",
    "^": "\\wedge ",
    "%": "\\%",
    "#": "\\#",
    "&": "\\&",
    $: "\\$",
    "\\": "\\backslash ",
  };
  return op[s] ?? s.replace(/[\\{}#$%&_~^]/g, (ch) => op[ch] ?? "\\" + ch);
}
export function boxFormula(source: string): string | undefined {
  if (
    source.length > 45000 ||
    !/^\s*(?:BoxData|RowBox|FractionBox|SuperscriptBox|SubscriptBox|SqrtBox|GridBox|UnderoverscriptBox|SubsuperscriptBox|StyleBox|FormBox|TagBox|InterpretationBox)\[/.test(
      source,
    )
  )
    return;
  const tokens =
    source.match(/"(?:\\.|[^"\\])*"|[A-Za-z$][\w$]*|\d+(?:\.\d+)?|[^\s]/g) ||
    [];
  let at = 0;
  function parse(depth: number): string {
    if (depth > 70 || at >= tokens.length) throw Error();
    const first = tokens[at++];
    if (first.startsWith('"')) return literal(first);
    if (first === "{") return args("}", depth).join("");
    if (tokens[at] !== "[") {
      if (/^[\w.]+$/.test(first)) return first;
      throw Error();
    }
    at++;
    // Options and interpretation expressions are not part of the display.
    // Consume them structurally without interpreting their contents.
    if (
      [
        "GridBox",
        "StyleBox",
        "TagBox",
        "FormBox",
        "InterpretationBox",
        "TooltipBox",
      ].includes(first)
    ) {
      let result: string;
      if (first === "GridBox") {
        if (tokens[at++] !== "{") throw Error();
        const rows: string[] = [];
        while (tokens[at] === "{") {
          at++;
          rows.push(args("}", depth + 1).join(" & "));
          if (tokens[at] !== ",") break;
          at++;
        }
        if (tokens[at++] !== "}" || !rows.length) throw Error();
        result = "\\begin{matrix}" + rows.join(" \\\\ ") + "\\end{matrix}";
      } else result = parse(depth + 1);
      if (tokens[at] !== "," && tokens[at] !== "]") throw Error();
      let level = 1;
      while (at < tokens.length && level) {
        const token = tokens[at++];
        if (token === "[") level++;
        if (token === "]") level--;
      }
      if (level) throw Error();
      return result;
    }
    const a = args("]", depth),
      p = a[0],
      q = a[1];
    switch (first) {
      case "BoxData":
      case "RowBox":
        return p;
      case "UnderoverscriptBox":
        return "\\mathop{" + p + "}\\limits_{" + q + "}^{" + a[2] + "}";
      case "FractionBox":
        return "\\frac{" + p + "}{" + q + "}";
      case "SuperscriptBox":
        return "{" + p + "}^{" + q + "}";
      case "SubscriptBox":
        return "{" + p + "}_{" + q + "}";
      case "SubsuperscriptBox":
        return "{" + p + "}_{" + q + "}^{" + a[2] + "}";
      case "SqrtBox":
        return "\\sqrt{" + p + "}";
      case "RadicalBox":
        return "\\sqrt[" + q + "]{" + p + "}";
      case "OverscriptBox":
        return "\\overset{" + q + "}{" + p + "}";
      case "UnderscriptBox":
        return "\\underset{" + q + "}{" + p + "}";
      default:
        throw Error();
    }
  }
  function args(end: string, depth: number) {
    const a: string[] = [];
    while (at < tokens.length && tokens[at] !== end) {
      if (a.length && tokens[at++] !== ",") throw Error();
      a.push(parse(depth + 1));
    }
    if (tokens[at++] !== end) throw Error();
    return a;
  }
  try {
    const tex = parse(0);
    return at === tokens.length ? tex : undefined;
  } catch {
    return;
  }
}
