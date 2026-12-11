import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { i18nSplit } from "./i18n-split-plugin.js";

/**
 * Write a .br and .gz copy next to every text asset, so the server sends compressed files without
 * compressing on each request (`preCompressed` in the static plugin). Small files are left alone.
 */
function precompress(): Plugin {
  return {
    name: "mediarr-precompress",
    apply: "build",
    writeBundle(options, bundle) {
      const dir = options.dir;
      if (!dir) return;
      for (const file of Object.keys(bundle)) {
        if (!/\.(js|css|html|svg|json)$/.test(file)) continue;
        const full = path.join(dir, file);
        const data = readFileSync(full);
        if (data.length < 1024) continue;
        writeFileSync(
          `${full}.br`,
          brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } })
        );
        writeFileSync(`${full}.gz`, gzipSync(data, { level: 9 }));
      }
    },
  };
}

export default defineConfig({
  plugins: [i18nSplit(), react(), tailwindcss(), precompress()],
  server: {
    proxy: {
      "/api": {
        target: "http://127.0.0.1:9494",
        changeOrigin: true,
        // Fastify validates unsafe requests by comparing Origin with the upstream Host. The
        // browser-origin (the Vite port) is not the API origin, so rewrite it only inside this
        // local development proxy; production remains same-origin and needs no exception.
        headers: { origin: "http://127.0.0.1:9494" },
      },
    },
  },
  build: {
    outDir: "dist",
    // Maps stay available for local analysis, but the shipped code no longer points to them.
    sourcemap: "hidden",
    // Build metadata drives the fixed startup and lazy-load transfer budgets.
    manifest: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              // The per-message modules of the i18n split: grouped by the set of pages that use them,
              // with tiny sets merged into a neighbour, so they ride along instead of being many files.
              name: "i18n",
              test: /mediarr-i18n[\/]key[\/]/,
              entriesAware: true,
              entriesAwareMergeThreshold: 24 * 1024,
            },
          ],
        },
      },
    },
  },
});
