import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath, URL } from "node:url";

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;
const fromRoot = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [react()],
  resolve: {
    alias: {
      "typst-preview-backend": fromRoot(
        "./modules/typst-preview-backend/src/index.ts",
      ),
      "typst-preview-backend/mathPreviewModule": fromRoot(
        "./modules/typst-preview-backend/src/mathPreviewModule.ts",
      ),
      "typst-preview-backend/mathRenderer": fromRoot(
        "./modules/typst-preview-backend/src/mathRenderer/index.ts",
      ),
      "typst-preview-backend/mathSyntax": fromRoot(
        "./modules/typst-preview-backend/src/mathSyntax/index.ts",
      ),
    },
  },
  worker: {
    format: "es",
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
