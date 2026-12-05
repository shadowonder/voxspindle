import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { electrobunViteAliases } from "./.hutch/devkit/api/config/electrobun-vite.ts";

export default defineConfig({
  base: "./",
  resolve: {
    alias: electrobunViteAliases(fileURLToPath(new URL("./.hutch/devkit", import.meta.url))),
  },
});
