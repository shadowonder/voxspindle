import { readFileSync } from "node:fs";
import type { ElectrobunConfig } from "electrobun";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

export default {
  app: { name: "VoxSpindle Studio", identifier: process.env.VOXSPINDLE_BUILD_ID || "local.voxspindle.studio", version },
  runtime: { exitOnLastWindowClosed: false },
  build: {
    mainProcess: "bun",
    mac: { codesign: false, notarize: false, createDmg: false },
    bun: { entrypoint: "src/host/index.ts" },
    copy: { dist: "views/studio" },
  },
  scripts: { postBuild: "scripts/standalone.mjs" },
  release: { updateAuthority: "none", generatePatch: false },
} satisfies ElectrobunConfig;
