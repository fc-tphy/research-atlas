import { defineConfig } from "vite";
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

// Keep CJK character maps and font fallbacks available when the laptop is offline.
export default defineConfig({
  build: { license: { fileName: "THIRD-PARTY-LICENSES.md" } },
  plugins: [
    {
      name: "atlas-pdf-resources",
      writeBundle() {
        const dest = resolve("dist/pdfjs");
        mkdirSync(dest, { recursive: true });
        for (const name of [
          "cmaps",
          "standard_fonts",
          "wasm",
          "iccs",
          "LICENSE",
        ]) {
          const src = resolve("node_modules/pdfjs-dist", name);
          if (existsSync(src))
            cpSync(src, resolve(dest, name), { recursive: true });
        }
      },
    },
  ],
});
