import { StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { classHighlighter } from "@lezer/highlight";
import { python } from "@codemirror/lang-python";
import { json } from "@codemirror/lang-json";
import { javascript } from "@codemirror/lang-javascript";
import { markdown } from "@codemirror/lang-markdown";
import { mathematica } from "@codemirror/legacy-modes/mode/mathematica";
import { julia } from "@codemirror/legacy-modes/mode/julia";
import { r } from "@codemirror/legacy-modes/mode/r";
import { stex } from "@codemirror/legacy-modes/mode/stex";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { yaml } from "@codemirror/legacy-modes/mode/yaml";
import { c, cpp } from "@codemirror/legacy-modes/mode/clike";
import { fortran } from "@codemirror/legacy-modes/mode/fortran";
import { octave } from "@codemirror/legacy-modes/mode/octave";
import { css } from "@codemirror/legacy-modes/mode/css";
import { xml, html } from "@codemirror/legacy-modes/mode/xml";
import { isTexSource } from "./fileTypes";

// The same parser and token classes are used in every source editor. Keep
// execution, collaboration, and keyboard extensions with the document owner.
export function fileLanguage(family: string) {
  return [modeFor(family), syntaxHighlighting(classHighlighter)];
}

function modeFor(family: string) {
  if (isTexSource("." + family)) return StreamLanguage.define(stex);
  switch (family.toLowerCase().replace(/^\./, "")) {
    case "python":
    case "py":
    case "pyw":
    case "sage":
    case "cdb":
    case "cadabra":
      return python();
    case "mdown":
    case "mkd":
    case "md":
    case "qmd":
    case "rmd":
    case "markdown":
      return markdown();
    case "json":
    case "ipynb":
      return json();
    case "js":
    case "mjs":
    case "cjs":
    case "javascript":
    case "jsx":
    case "ts":
    case "tsx":
      return javascript({
        typescript: /tsx?$/i.test(family),
        jsx: /[jt]sx$/i.test(family),
      });
    case "wf":
    case "wl":
    case "wls":
    case "nb":
    case "wolfram":
    case "mathematica":
      return StreamLanguage.define(mathematica);
    case "jl":
    case "julia":
      return StreamLanguage.define(julia);
    case "r":
    case "ir":
      return StreamLanguage.define(r);
    case "svg":
    case "xml":
      return StreamLanguage.define(xml);
    case "htm":
    case "html":
      return StreamLanguage.define(html);
    case "css":
      return StreamLanguage.define(css);
    case "sh":
    case "bash":
    case "zsh":
    case "shell":
      return StreamLanguage.define(shell);
    case "toml":
      return StreamLanguage.define(toml);
    case "yaml":
    case "yml":
      return StreamLanguage.define(yaml);
    case "c":
    case "h":
      return StreamLanguage.define(c);
    case "cpp":
    case "cc":
    case "cxx":
    case "hpp":
    case "c++":
      return StreamLanguage.define(cpp);
    case "f":
    case "for":
    case "f77":
    case "f90":
    case "f95":
    case "f03":
    case "f08":
    case "fortran":
      return StreamLanguage.define(fortran);
    case "m":
    case "octave":
    case "matlab":
      return StreamLanguage.define(octave);
    case "frm":
    case "form":
      return StreamLanguage.define({
        startState: () => ({}),
        token(stream) {
          if (stream.sol() && stream.match(/^\*.*/)) return "comment";
          if (stream.match(/^\s*#\w+/) || stream.match(/^\.\w+/)) return "meta";
          if (
            stream.match(
              /^(?:symbols?|vectors?|indices|functions?|cfunctions?|local|global|identify|id|repeat|endrepeat|sort|print|bracket|contract|sum|multiply|if|endif)\b/i,
            )
          )
            return "keyword";
          if (stream.match(/^\d+(?:\.\d+)?/)) return "number";
          if (stream.match(/^[\w$]+/)) return "variableName";
          stream.next();
          return null;
        },
      });
    case "maxima":
    case "mac":
      return StreamLanguage.define({
        startState: () => ({ comment: false }),
        token(stream, state) {
          if (state.comment || stream.match("/*")) {
            state.comment = !stream.skipTo("*/");
            if (state.comment) stream.skipToEnd();
            else stream.match("*/");
            return "comment";
          }
          if (stream.eatSpace()) return null;
          if (stream.match(/^"(?:[^"\\]|\\.)*"?/)) return "string";
          if (stream.match(/^\d+(?:\.\d+)?/)) return "number";
          if (
            stream.match(
              /^(?:block|if|then|else|do|for|from|in|while|and|or|not|return|local)\b/i,
            )
          )
            return "keyword";
          if (stream.match(/^[\w%]+/)) return "variableName";
          stream.next();
          return null;
        },
      });
    default:
      return [];
  }
}
