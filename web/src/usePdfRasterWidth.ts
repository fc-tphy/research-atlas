import { useLayoutEffect, useState } from "react";

// Keep the live box, text and links scaling together during a drag. Only
// repaint at device resolution once the viewport has stopped changing.
// One timer per reader, never one per sheet. Do not delay explicit zoom,
// rotation, or the first frame of a new document.
export function usePdfRasterWidth(
  width: number, doc: object | undefined, zoom: number, rotation: number,
) {
  const [paint, setPaint] = useState({ width, doc, zoom, rotation });
  const immediate = doc !== paint.doc || zoom !== paint.zoom || rotation !== paint.rotation;
  useLayoutEffect(() => {
    if (!immediate && width === paint.width) return;
    const update = () => setPaint({ width, doc, zoom, rotation });
    if (immediate || !doc) return update();
    const id = window.setTimeout(update, 100);
    return () => window.clearTimeout(id);
  }, [doc, zoom, rotation, width, immediate, paint.width]);
  return immediate ? width : paint.width;
}
