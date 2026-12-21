"""Fixed inspections for local kernels without a common variable explorer.

These snippets never receive a model-supplied expression, path or variable name.
A private, per-request reply is needed for engines that discard user_expressions
and suppress stdout during silent execution.
"""

import json
import tempfile
from pathlib import Path

# Read definitions under HoldAllComplete. Do not evaluate a delayed assignment
# or call a function merely to find out what it means.
_WOLFRAM = r'''
Module[{names, describe, entries},
  names = Select[Names["Global`*"], !StringMatchQ[#, ___ ~~ "$" ~~ DigitCharacter..] && StringFreeQ[ToLowerCase[#],
    "token"|"secret"|"passwd"|"password"|"cookie"|"credential"|"key"|"auth"] &];
  describe = Function[s, {OwnValues[s], DownValues[s], SubValues[s], UpValues[s]}, HoldAllComplete];
  entries = Map[Function[n, Module[{defs},
    defs = ToExpression[n, InputForm, describe];
    If[defs === {{},{},{},{}}, Nothing,
      <|"name" -> StringReplace[n, "Global`" -> ""], "type" -> "definition",
        "value" -> ToString[Short[defs, 5], InputForm, PageWidth -> Infinity]|>]
  ]], Take[names, UpTo[4096]]];
  Export[__REPLY__, entries, "RawJSON"];
  Null
]
'''

_R = r'''
base::local({
  env <- globalenv()
  n <- ls(envir=env, all.names=FALSE)
  n <- n[!grepl("token|secret|password|passwd|cookie|credential|key|auth", n, ignore.case=TRUE)]
  n <- n[seq_len(min(4096L, length(n)))]
  rows <- lapply(n, function(k) {
    if (bindingIsActive(k, env)) return(list(name=k, type="active binding"))
    if ("rlang" %in% loadedNamespaces() && "env_binding_are_lazy" %in% getNamespaceExports("rlang") &&
        isTRUE(rlang::env_binding_are_lazy(env, k)[[1L]]))
      return(list(name=k, type="promise"))
    x <- get(k, envir=env, inherits=FALSE)
    if (is.function(x) || is.environment(x)) return(NULL)
    row <- list(name=k, type=paste(class(x), collapse=" "))
    dims <- attr(x, "dim", exact=TRUE)
    if (!is.null(dims)) row$shape <- dims
    if (!is.object(x)) {
      row$length <- length(x)
      if (typeof(x) %in% c("logical","integer","double","complex","character")) {
        y <- x[seq_len(min(length(x), 32L))]
        row$value <- paste(substr(as.character(y), 1L, 128L), collapse=", ")
      }
    } else if (inherits(x, "data.frame")) {
      row$columns <- names(unclass(x))[seq_len(min(length(unclass(x)), 24L))]
      row$shape <- c(.row_names_info(x, 2L), length(unclass(x)))
    }
    row
  })
  writeLines(jsonlite::toJSON(Filter(Negate(is.null), rows), auto_unbox=TRUE, na="string"),
             con=__REPLY__, useBytes=TRUE)
}, envir=base::new.env(parent=base::baseenv()))
'''

# IJulia evaluates user_expressions in the notebook module. Encode each field
# separately to handle arbitrary strings without requiring a JSON package.
_JULIA = r'''
let mod = (@__MODULE__), rows = String[]
    encode(s) = bytes2hex(codeunits(s))
    scalar = Union{Bool,Int8,Int16,Int32,Int64,Int128,UInt8,UInt16,UInt32,UInt64,UInt128,
                   Float16,Float32,Float64,ComplexF32,ComplexF64,Char,Nothing,Missing}
    for k in names(mod; all=false, imported=false)
        n = String(k)
        (startswith(n, "_") || occursin(r"token|secret|password|passwd|cookie|credential|key|auth"i, n) ||
         !isdefined(mod,k) || k in (:In,:Out,:ans,:err)) && continue
        x = getfield(mod, k)
        (x isa Module || x isa Function || x isa Type) && continue
        value = if x isa scalar
            string(x)
        elseif x isa String
            first(x, 1500)
        elseif x isa Array && eltype(x) <: scalar
            string(size(x), " ", [x[i] for i in 1:min(length(x),32) if isassigned(x,i)])
        elseif x isa Array
            string(size(x))
        else
            ""
        end
        push!(rows, join(encode.((n, string(nameof(typeof(x))), value)), ":"))
        length(rows) >= 4096 && break
    end
    join(rows, ";")
end
'''

# 'values' is Maxima's list of bound user variables. Reading the symbol table
# avoids re-evaluating stored formulas as commands.
_MAXIMA = r'''with_stdout(__REPLY__, for atlas_var_name in values do print(string(atlas_var_name)))$'''


def julia(request):
    response = request("", user_expressions={"atlas": _JULIA})
    text = response["user_expressions"]["atlas"]["data"]["text/plain"].strip().strip('"')
    rows = []
    for item in text.split(";") if text else []:
        name, kind, value = (bytes.fromhex(part).decode() for part in item.split(":"))
        rows.append({"name": name, "type": kind, "value": value})
    return rows


def local(request, scratch, language, python, *, offset=0, variable=""):
    with tempfile.TemporaryDirectory(dir=scratch, prefix="inspect-") as directory:
        result = Path(directory) / "variables.json"
        if language == "cadabra":
            snippet = (python + "\nfrom pathlib import Path\nPath(" + repr(str(result)) +
                       ").write_text(report, encoding='utf-8')")
            code = ("exec(" + repr(snippet) + ", {'ns':globals(), 'key':" + repr(variable) +
                    ", 'start':" + str(offset) + "})")
        else:
            snippet = {"r": _R, "maxima": _MAXIMA, "wolfram": _WOLFRAM}[language]
            code = snippet.replace("__REPLY__", json.dumps(str(result), ensure_ascii=False))
        response = request(code)
        if response.get("status") != "ok" or result.is_symlink() or not result.is_file():
            return None
        if result.stat().st_size > 4 * 1024 * 1024:
            return None
        raw = result.read_text(encoding="utf-8")
        if language == "maxima":
            return [{"name": key.strip(), "type": "symbol"} for key in raw.splitlines()]
        return json.loads(raw)
