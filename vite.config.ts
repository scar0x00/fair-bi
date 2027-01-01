import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";

const FONT_ASSET_PATTERN = /\.(?:woff2?|ttf|otf|eot)$/i;

export function shouldInlineAsset(filePath: string): boolean | undefined {
  const cleanPath = filePath.replace(/[?#].*$/, "");
  return FONT_ASSET_PATTERN.test(cleanPath) ? false : undefined;
}

export default defineConfig({
  root: path.resolve(__dirname, "src/web"),
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@shared": path.resolve(__dirname, "src/shared"),
      "@web": path.resolve(__dirname, "src/web"),
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/session": { target: "http://127.0.0.1:3000" },
      "/api": {
        target: "http://127.0.0.1:3000",
      },
    },
  },
  build: {
    outDir: path.resolve(__dirname, "dist/web"),
    emptyOutDir: true,
    sourcemap: false,
    // Keep fonts as hashed files so the strict CSP `font-src 'self'` allows them.
    assetsInlineLimit: shouldInlineAsset,
    rollupOptions: {
      output: {
        manualChunks: {
          "vendor-react": ["react", "react-dom"],
          "vendor-echarts": ["echarts"],
          "vendor-codemirror": [
            "@codemirror/state",
            "@codemirror/view",
            "@codemirror/commands",
            "@codemirror/language",
            "@codemirror/lang-javascript",
            "@codemirror/autocomplete",
          ],
          "vendor-icons": ["lucide-react"],
        },
      },
    },
  },
});
