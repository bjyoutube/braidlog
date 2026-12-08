import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// The app bundle. The office/Hangul document viewer is NOT part of this build: its renderer
// graph (pdf.js, Word/Excel/PowerPoint, Hangul WASM) is compiled separately by
// `vite.viewer.config.ts` into `/viewer/braidlog-viewer.js` and loaded on demand. That keeps the
// first page load small and lets the heavy renderer build run on its own.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      "/api": "http://127.0.0.1:8787",
    },
  },
  build: {
    outDir: "../dist-web",
    emptyOutDir: true,
    rollupOptions: {
      maxParallelFileOps: 2,
      output: {
        // Keep mermaid, cytoscape, d3, and @file-viewer out of manualChunks so they remain
        // in their own on-demand chunks and are never pulled into an eager vendor bundle.
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          if (/node_modules\/(react|react-dom|scheduler)\//.test(id)) return "vendor-react";
          if (/node_modules\/lucide-react\//.test(id)) return "vendor-icons";
          if (
            /node_modules\/(react-markdown|remark-[^/]+|rehype-[^/]+|micromark[^/]*|mdast[^/]*|unified|hast[^/]*|dompurify|katex)\//.test(
              id,
            )
          ) {
            return "vendor-markdown";
          }
          return undefined;
        },
      },
    },
  },
});
