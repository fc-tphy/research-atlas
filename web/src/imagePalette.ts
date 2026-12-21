// Bound the sample and keep the tiny palette in the draft, never image pixels.
export async function imagePalette(file: File): Promise<string[]> {
  if (!/\.(?:png|apng|jpe?g|gif|webp)$/i.test(file.name)) return [];
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await createImageBitmap(file, {
      resizeWidth: 64,
      resizeHeight: 64,
      resizeQuality: "medium",
    });
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return [];
    ctx.drawImage(bitmap, 0, 0);
    const pixels = ctx.getImageData(0, 0, 64, 64).data;
    const bins = new Map<number, { count: number; rgb: number[] }>();
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i + 3] < 100) continue;
      const key =
        ((pixels[i] >> 5) << 6) |
        ((pixels[i + 1] >> 5) << 3) |
        (pixels[i + 2] >> 5);
      const bin = bins.get(key) ?? { count: 0, rgb: [0, 0, 0] };
      bin.count++;
      for (let c = 0; c < 3; c++) bin.rgb[c] += pixels[i + c];
      bins.set(key, bin);
    }
    const groups = [...bins.values()]
      .sort((a, b) => b.count - a.count)
      .map(({ rgb, count }) => ({
        rgb: rgb.map((n) => Math.round(n / count)),
        count,
      }));
    const picked: number[][] = [];
    // Preserve a small colourful highlight even in a mostly sky or paper image.
    const vivid = (v: (typeof groups)[number]) =>
      (Math.max(...v.rgb) - Math.min(...v.rgb)) * Math.log1p(v.count);
    const accent = groups.reduce(
      (a, b) => (vivid(a) >= vivid(b) ? a : b),
      groups[0],
    );
    if (!accent) return [];
    for (const { rgb } of [groups[0], accent, ...groups]) {
      if (picked.every((c) => Math.hypot(...c.map((v, i) => v - rgb[i])) > 46))
        picked.push(rgb);
      if (picked.length === 6) break;
    }
    return picked.map(
      (c) => "#" + c.map((n) => n.toString(16).padStart(2, "0")).join(""),
    );
  } catch {
    // Attachment upload is independent of optional local colour extraction.
    return [];
  } finally {
    bitmap?.close();
  }
}
