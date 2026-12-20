// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import vue from "@vitejs/plugin-vue";
import { viteSingleFile } from "vite-plugin-singlefile";

function renameSingleFileOutput(): Plugin {
  return {
    name: "rename-opslet-console-html",
    closeBundle() {
      const rootDir = path.dirname(fileURLToPath(import.meta.url));
      const distDir = path.join(rootDir, "dist");
      const src = path.join(distDir, "index.html");
      const dst = path.join(distDir, "opslet-console.html");
      if (fs.existsSync(src)) {
        if (fs.existsSync(dst)) {
          fs.unlinkSync(dst);
        }
        fs.renameSync(src, dst);
      }
    },
  };
}

export default defineConfig({
  plugins: [vue(), viteSingleFile(), renameSingleFileOutput()],
  build: {
    target: "es2020",
    outDir: "dist",
    emptyOutDir: true,
    cssCodeSplit: false,
    assetsInlineLimit: 100_000_000,
    reportCompressedSize: true,
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});
