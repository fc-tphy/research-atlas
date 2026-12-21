(* The kernel's -noprompt loop reads the control calls. Only an ASCII ticket
   reaches it, with user code in a UTF-8 file in this session's private folder. *)
Begin["Atlas`Private`"];
Get[FileNameJoin[{DirectoryName[$InputFileName], "wolfram_graphics.wls"}]];

mime = "application/vnd.atlas.wolfram+json";
widgets = <||>;
render[value_] := Module[{data = <||>, image, graph, tex},
  If[value === Null, Return[data]];
  data["text/plain"] = ToString[value, OutputForm, PageWidth -> Infinity];
  Which[
    MatchQ[value, _Graphics | _Graphics3D | _Image | _Graph | _Legended],
      If[Head[value] === Image || $FrontEnd =!= Null,
        image = Quiet[BaseEncode[ExportByteArray[value, "PNG"]]]];
      If[StringQ[image], data["image/png"] = image,
        graph = Quiet[scene[If[Head[value] === Graph, Show[value], value]]];
        If[AssociationQ[graph], data[mime] = <|"scene" -> graph|>]],
    (!AtomQ[value] || Head[value] === Rational) && Head[value] =!= Manipulate,
      tex = Quiet[Check[ToString[TeXForm[value]], $Failed]];
      If[StringQ[tex], data["text/latex"] = "$$" <> tex <> "$$"]
  ];
  data
];

(* Hold both the body and variable names even when a name has an existing
   global value. The UI only exchanges finite numbers or choice indices. *)
SetAttributes[parse, HoldAllComplete];
parse[spec_] := control[HoldComplete[spec]];
control[HoldComplete[Control[x_]]] := control[HoldComplete[x]];
control[HoldComplete[{{s_Symbol, init_, label_}, rest___}]] :=
  makeControl[HoldComplete[s], init, displayName[label], {rest}];
control[HoldComplete[{{s_Symbol, init_}, rest___}]] :=
  makeControl[HoldComplete[s], init, displayName[HoldForm[s]], {rest}];
control[HoldComplete[{s_Symbol, rest___}]] :=
  makeControl[HoldComplete[s], Automatic, displayName[HoldForm[s]], {rest}];
control[HoldComplete[_Rule | _RuleDelayed | Delimiter | _String | _Style]] := Nothing;
control[_] := $Failed;

makeControl[s_, start_, label_, parts_] := Module[
  {args, items, labels, low, high, step = 0, init, spec},
  args = DeleteCases[parts, _Rule | _RuleDelayed];
  If[args === {} && BooleanQ[start], args = {{False,True}}];
  If[MatchQ[args, {_List}] && First[args] =!= {},
    items = First[args];
    labels = displayName /@ (items /. Rule[_, text_] :> text);
    items = items /. Rule[x_, _] :> x;
    init = First[FirstPosition[items, start, {1}, {1}]] - 1;
    spec = <|"label" -> label, "value" -> init, "choices" -> labels,
             "toggle" -> (items === {False,True} || items === {True,False})|>;
    Return[<|"var" -> s, "spec" -> spec, "choices" -> items|>]
  ];
  If[!MemberQ[{2,3}, Length[args]] || Length[vector[args]] =!= Length[args], Return[$Failed]];
  {low,high} = Take[args,2];
  If[Length[args] === 3, step = args[[3]]];
  If[!TrueQ[high > low] || !TrueQ[step >= 0], Return[$Failed]];
  init = If[NumericQ[start], Clip[N[start], N[{low,high}]], N[low]];
  spec = <|"label" -> label, "min" -> N[low], "max" -> N[high], "step" -> N[step], "value" -> init|>;
  <|"var" -> s, "spec" -> spec, "range" -> {low,high,step}|>
];

parameter[c_, v_] := Module[{lo,hi,step},
  If[KeyExistsQ[c, "choices"],
    Return[c["choices"][[1 + Clip[Round[v], {0,Length[c["choices"]]-1}]]]]];
  {lo,hi,step} = c["range"];
  If[step > 0, lo + step Clip[Round[(v-lo)/step], {0,Floor[(hi-lo)/step]}], Clip[v,{lo,hi}]]
];
bind[HoldComplete[expr_], {HoldComplete[s_], v_}] := HoldComplete[Block[{s=v}, expr]];
redraw[id_, values_] := Module[{entry, controls, bindings},
  If[!KeyExistsQ[widgets, id], Return[$Failed]];
  entry = widgets[id]; controls = entry["controls"];
  If[!VectorQ[values, NumberQ] || Length[values] =!= Length[controls], Return[$Failed]];
  bindings = MapThread[{#1["var"],parameter[#1,#2]} &, {controls,values}];
  ReleaseHold[Fold[bind, entry["body"], bindings]]
];
interactive[id_, value:HoldPattern[Manipulate[body_, args___]]] := Module[{controls, specs, frame},
  controls = List @@ Map[parse, HoldComplete[args]];
  If[controls === {} || Length[controls] > 64 || !AllTrue[controls, AssociationQ], Return[render[value]]];
  specs = Lookup[controls,"spec"];
  If[Length[widgets] >= 64, KeyDropFrom[widgets, First[Keys[widgets]]]];
  widgets[id] = <|"controls" -> controls, "body" -> HoldComplete[body]|>;
  frame = render[redraw[id,Lookup[specs,"value"]]];
  <|"text/plain" -> Lookup[frame,"text/plain","Manipulate"],
    mime -> <|"widget" -> id, "controls" -> specs, "frame" -> frame|>|>
];
interactive[_, value_] := render[value];

writeResult[base_, data_] := Module[{response, target = base <> ".json"},
  response = Which[
    data === $Aborted, <|"error" -> "Evaluation aborted."|>,
    data === $Failed, <|"error" -> "Evaluation failed."|>,
    True, <|"data" -> data|>
  ];
  If[Quiet[Export[target, response, "RawJSON", "Compact" -> True]] === $Failed,
    Export[target, <|"data" -> <|"text/plain" -> Lookup[data, "text/plain", "Unsupported output"]|>|>, "RawJSON"]]
];

evaluate[ticket_String, count_Integer] := Module[{base, value},
  base = FileNameJoin[{Environment["TMPDIR"], ticket}];
  Block[{$Line = count},
    value = CheckAbort[Get[base <> ".wl", CharacterEncoding -> "UTF8"], $Aborted];
    writeResult[base, If[MemberQ[{$Failed,$Aborted},value], value, interactive[ticket,value]]]
  ]
];
refresh[ticket_String] := Module[{base, req, value},
  base = FileNameJoin[{Environment["TMPDIR"], ticket}];
  req = Import[base <> ".json.in", "RawJSON"];
  value = CheckAbort[redraw[req["widget"], req["values"]], $Aborted];
  writeResult[base, If[MemberQ[{$Failed,$Aborted},value], value, render[value]]]
];
End[];

