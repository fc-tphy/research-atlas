// CodeMirror positions count UTF-16 units. Python counts Unicode code points.
// Scan only for surrogate pairs, without building a character array for a
// manuscript or keeping a second copy of the text between edits.
export function toPoint(text: string, index: number) {
  const prefix = text.slice(0, index);
  const pairs = /[\uD800-\uDBFF][\uDC00-\uDFFF]/g;
  let result = prefix.length;
  while (pairs.test(prefix)) result--;
  return result;
}

export function toUnit(text: string, index: number) {
  if (index === undefined || index >= text.length) return text.length;
  let end = Math.trunc(index) || 0;
  if (end < 0) end = Math.max(0, toPoint(text, text.length) + end);
  const pairs = /[\uD800-\uDBFF][\uDC00-\uDFFF]/g;
  // Each pair starting before the requested boundary adds one more unit.
  while (end < text.length && pairs.test(text) && pairs.lastIndex - 2 < end)
    end++;
  return end;
}
