// PDF.js can split one citation across text items, marked-content wrappers and lines.
// Keep the text selectable. Hit-testing reads the text layer without adding overlays.
type Run = { node: Text; start: number; end: number; box: DOMRect };
type Flow = { text: string; runs: Run[]; byNode: Map<Node, Run>; first: Element; last: Element;
  width: number; height: number; origin: DOMRect };
const flows = new WeakMap<HTMLElement, Flow>();

export function coordinates(r: DOMRect, angle: number) {
  switch (angle) {
    case 90: return [r.top, -r.right, r.bottom, -r.left];
    case 180: return [-r.right, -r.bottom, -r.left, -r.top];
    case 270: return [-r.bottom, r.left, -r.top, r.right];
    default: return [r.left, r.top, r.right, r.bottom];
  }
}

export function flowFor(layer: HTMLElement, bounds: DOMRect) {
  let flow = flows.get(layer);
  if (flow && flow.first === layer.firstElementChild && flow.last === layer.lastElementChild &&
      flow.width === bounds.width && flow.height === bounds.height) return flow;
  flow = { text: "", runs: [], byNode: new Map(), first: layer.firstElementChild, last: layer.lastElementChild,
    width: bounds.width, height: bounds.height, origin: bounds };
  const angle = Number(layer.dataset.mainRotation) || 0;
  let previous: number[] | undefined, lineLeft = 0;
  for (const span of layer.querySelectorAll("span")) {
    const node = span.firstChild;
    if (node?.nodeType !== Node.TEXT_NODE || !node.textContent) continue;
    const box = span.getBoundingClientRect();
    if (!box.width || !box.height) continue;
    const b = coordinates(box, angle);
    let separator = "";
    if (previous) {
      const h = Math.max(b[3] - b[1], previous[3] - previous[1]);
      const dy = (b[1] + b[3] - previous[1] - previous[3]) / 2, gap = b[0] - previous[2];
      const same = Math.abs(dy) < .56 * h && gap >= -.65 * h && gap < 2.3 * h;
      const wrap = dy > .43 * h && dy < 2.05 * h && Math.abs(b[0] - lineLeft) < 3.4 * h;
      separator = same ? (gap > .12 * h ? " " : "") : wrap ? " " : "\0";
      if (!same) lineLeft = b[0];
    } else lineLeft = b[0];
    flow.text += separator;
    const start = flow.text.length;
    flow.text += node.textContent;
    const run = { node: node as Text, start, end: flow.text.length, box };
    flow.runs.push(run); flow.byNode.set(node, run); previous = b;
  }
  flows.set(layer, flow);
  return flow;
}

export function referenceText(x: number, y: number, layer?: HTMLElement | null) {
  const caret = document.caretRangeFromPoint?.(x, y);
  const pos = !caret && document.caretPositionFromPoint?.(x, y);
  const node = caret?.startContainer || (pos && pos.offsetNode);
  layer ||= node?.parentElement?.closest<HTMLElement>(".textLayer");
  if (!layer) return;
  const bounds = layer.getBoundingClientRect(), flow = flowFor(layer, bounds);
  const px = x + flow.origin.left - bounds.left, py = y + flow.origin.top - bounds.top;
  const distance = (r: DOMRect) => Math.hypot(Math.max(0, r.left-px, px-r.right), Math.max(0, r.top-py, py-r.bottom));
  let run = node && flow.byNode.get(node), offset = caret?.startOffset ?? (pos ? pos.offset : 0);
  if (!run || distance(run.box) > 2) {
    let nearest = 3;
    run = undefined;
    for (const candidate of flow.runs) {
      const d = distance(candidate.box);
      if (d < nearest) { run = candidate; nearest = d; }
    }
    if (!run) return;
    // A gap between text items has no caret. Find the nearest printed character.
    const range = document.createRange();
    let best = Infinity;
    for (let i = 0; i < run.node.length; i++) {
      range.setStart(run.node, i); range.setEnd(run.node, i+1);
      const r = range.getBoundingClientRect();
      const d = Math.hypot(Math.max(0,r.left-x,x-r.right), Math.max(0,r.top-y,y-r.bottom));
      if (d < best) { best = d; offset = i; }
    }
  }
  const at = run.start + Math.min(offset, run.node.length);
  const left = Math.max(flow.text.lastIndexOf("\0", Math.max(0,at-1)) + 1, at-320);
  const next = flow.text.indexOf("\0", at);
  const right = Math.min(next < 0 ? flow.text.length : next, at+320);
  return { text: flow.text.slice(left, right), offset: at-left };
}
