(* Evaluated inside Atlas' private context. Keep Wolfram's own tessellation,
   split curves, style groups and plot bounds. No front end or MathLink needed. *)
displayName[None | Automatic | Null] := "";
displayName[HoldForm[v_]] := ToString[HoldForm[v], OutputForm];
displayName[Style[v_, ___]] := displayName[v];
displayName[v_] := StringTake[ToString[v, OutputForm, PageWidth -> Infinity], UpTo[160]];

rgb[c_RGBColor] := Take[Flatten[N[List @@ c]], UpTo[4]];
rgb[GrayLevel[v_, rest___]] := N[{v,v,v,rest}];
rgb[c_] := Module[{col = Quiet[ColorConvert[c, "RGB"]]}, If[Head[col] === RGBColor, rgb[col], {}]];
vector[v_] := Module[{n = Quiet[N[v]]}, If[VectorQ[n, NumberQ] && FreeQ[n, _Complex], n, {}]];

(* Directives apply to the rest of their list, with inheritance into sublists. *)
visit[items_List] := Block[{style = style}, Scan[visit, items]];
visit[Directive[opts___]] := Scan[visit, {opts}];
visit[(Annotation | Tooltip | GraphicsGroup | EventHandler | StatusArea | Legended)[v_, ___]] := visit[v];
visit[Style[v_, opts___]] := visit[{opts, v}];
visit[c:(_RGBColor | _GrayLevel | _Hue | _LABColor | _CMYKColor)] := (style["rgb"] = rgb[c]);
visit[Opacity[a_]] := (style["alpha"] = N[a]);
visit[AbsoluteThickness[a_]] := (style["width"] = N[a]);
visit[Thickness[a_]] := (style["width"] = 450. N[a]);
visit[AbsolutePointSize[a_]] := (style["point"] = N[a]);
visit[PointSize[a_]] := (style["point"] = 450. N[a]);
visit[Dashing[d_List, ___]] := (style["dash"] = vector[450 (d /. {
  Tiny -> .004, Small -> .012, Medium -> .025, Large -> .05})]);
visit[AbsoluteDashing[d_List, ___]] := (style["dash"] = vector[d]);
visit[EdgeForm[] | EdgeForm[None]] := (style["edge"] = False);
visit[FaceForm[None]] := (style["face"] = False);
visit[GraphicsComplex[points_, items_, opts___]] := Module[{vertices = N[points], colors},
  If[!MatrixQ[vertices, NumberQ], Return[]];
  colors = VertexColors /. {opts} /. VertexColors -> None;
  If[!ListQ[colors] || Length[colors] != Length[points], colors = {}, colors = rgb /@ colors];
  AppendTo[grids, <|"v" -> vertices, "colors" -> colors|>];
  Block[{style = Append[style, "grid" -> Length[grids]]}, visit[items]]
];
emit[kind_, coords_, extra_:<||>] := Module[{p = If[KeyExistsQ[style, "grid"], coords, Quiet[N[coords]]]},
  If[!FreeQ[p, _Complex | _DirectedInfinity | _Missing | _Offset | _Scaled], Return[]];
  Sow[Join[style, <|"kind" -> kind, "p" -> p|>, extra], layer]
];
visit[obj:(Line | Point | Arrow | Polygon | BSplineCurve | BezierCurve)[p_, ___]] :=
  emit[SymbolName[Head[obj]], p];
visit[Rectangle[{x_,y_}]] := visit[Rectangle[{x,y}, {x+1,y+1}]];
visit[Rectangle[{x_,y_},{a_,b_},___]] := emit["Polygon", {{x,y},{x,b},{a,b},{a,y}}];
visit[obj:(Circle | Disk | Sphere)[p_, r_:1, arc_:{}]] :=
  emit[SymbolName[Head[obj]], p, <|"r" -> N[r], "arc" -> vector[arc]|>];
visit[Text[v_, p_, ___]] := emit["Text", p, <|"text" -> displayName[v]|>];
visit[Cuboid[p_]] := visit[Cuboid[p, p+1]];
visit[Cuboid[{x_,y_,z_},{a_,b_,c_}]] := visit[GraphicsComplex[
  {{x,y,z},{x,b,z},{a,b,z},{a,y,z},{x,y,c},{x,b,c},{a,b,c},{a,y,c}},
  Polygon[{{1,2,3,4},{5,6,7,8},{1,2,6,5},{2,3,7,6},{3,4,8,7},{4,1,5,8}}]]];
visit[_] := Null;

(* Legends and logarithmic ticks are wrapped around or attached to the
   graphics expression. Preserve the mapping back to physical axis values. *)
logBase[tick_] := Which[!FreeQ[tick, Log10], 10, !FreeQ[tick, Log2], 2,
  !FreeQ[tick, Log] && !FreeQ[tick, Exp], N[E], True, 0];
legendMark[opts_, name_] := Block[{style = <||>},
  visit[opts]; Append[style, "label" -> displayName[name]]
];
scene[Legended[g_, legend_]] := Module[{result = scene[g], entries},
  If[!AssociationQ[result], Return[$Failed]];
  entries = Cases[{legend},
    HoldPattern[(LineLegend | PointLegend | SwatchLegend)[styles_List, names_List, ___]] /;
      Length[styles] === Length[names] :> MapThread[legendMark,{styles,names}], Infinity];
  Append[result, "legend" -> Flatten[entries]]
];
scene[g_] := Block[{style = <||>, grids = {}}, Module[
  {dim, opts, get, bounds, axes, frame, labels, layers, aspect, background, ticks},
  dim = If[Head[g] === Graphics3D, 3, 2];
  opts = FilterRules[Options[g], {PlotRange, Axes, Frame, AxesLabel, FrameLabel, PlotLabel, Ticks,
          AspectRatio, Background, BoxRatios, ViewPoint, Boxed}];
  get[name_, default_] := name /. opts /. name -> default;
  bounds = get[PlotRange, Automatic];
  bounds = Which[MatchQ[bounds, {Except[_List],Except[_List]}] && Length[vector[bounds]] == 2,
      { {}, vector[bounds] }, ListQ[bounds], vector /@ bounds, True, {}];
  axes = get[Axes, False];
  ticks = get[Ticks, {}];
  frame = !FreeQ[get[Frame, False], True];
  labels = get[AxesLabel, {}];
  If[frame && Cases[Flatten[{get[FrameLabel, {}]}], Except[None | Automatic]] =!= {},
     labels = get[FrameLabel, labels] /. {{y_,_},{x_,_}} :> {x,y}];
  aspect = N[get[AspectRatio, Automatic]];
  background = get[Background, None];
  layers = Reap[visit[First[g]], layer][[2]];
  If[layers === {}, Return[$Failed]];
  <|"dim" -> dim, "layers" -> First[layers], "grids" -> grids, "bounds" -> bounds,
    "frame" -> frame, "axes" -> If[ListQ[axes], TrueQ /@ axes, ConstantArray[TrueQ[axes],dim]],
    "labels" -> If[ListQ[labels], displayName /@ labels, {}],
    "logs" -> If[ListQ[ticks], logBase /@ ticks, {}],
    "title" -> displayName[get[PlotLabel,None]], "aspect" -> If[NumberQ[aspect],aspect,0],
    "ratios" -> vector[get[BoxRatios, {}]], "view" -> vector[get[ViewPoint, {}]],
    "boxed" -> TrueQ[get[Boxed, True]], "background" -> If[background === None, {}, rgb[background]]|>
]];

