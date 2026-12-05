// Combine the verified per-platform release folders into one release folder.
//   node scripts/release-assemble.mjs <out> <part-dir>...
// Every part must have the same version and commit. Each artifact appears once; checksums are recomputed and compared.
// Writes the artifacts, one artifacts.json, one SHA256SUMS and INSTALL.md (docs/distribution.md) to <out>.
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const [out, ...parts] = process.argv.slice(2).map((path) => resolve(path));
if (!out || parts.length === 0) throw new Error("Usage: release-assemble.mjs <out> <part-dir>...");
mkdirSync(out, { recursive: true });
if (readdirSync(out).length) throw new Error(`${out} must be empty`);

const manifests = parts.map((part) => ({ part, ...JSON.parse(readFileSync(join(part, "artifacts.json"), "utf8")) }));
const [{ version, commit }] = manifests;
const artifacts = [];
for (const manifest of manifests) {
  if (manifest.version !== version || manifest.commit !== commit) {
    throw new Error(`${manifest.part} was built as ${manifest.version} from ${manifest.commit}, not ${version} from ${commit}`);
  }
  for (const item of manifest.artifacts) {
    if (artifacts.some((other) => other.name === item.name)) throw new Error(`${item.name} appears in more than one part`);
    const bytes = readFileSync(join(manifest.part, item.name));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (bytes.length !== item.bytes || sha256 !== item.sha256) throw new Error(`${item.name} does not match its part's artifacts.json`);
    copyFileSync(join(manifest.part, item.name), join(out, item.name));
    artifacts.push(item);
  }
}
const required = [`voxspindle-library-${version}.tgz`, `VoxSpindle-Studio-${version}-macos-arm64.zip`, `VoxSpindle-Studio-${version}-windows-x64.zip`];
const missing = required.filter((name) => !artifacts.some((item) => item.name === name));
if (missing.length) throw new Error(`Missing release files: ${missing.join(", ")}`);
artifacts.sort((a, b) => required.indexOf(a.name) - required.indexOf(b.name));
writeFileSync(join(out, "SHA256SUMS"), `${artifacts.map((item) => `${item.sha256}  ${item.name}`).join("\n")}\n`);
writeFileSync(join(out, "artifacts.json"), `${JSON.stringify({ version, commit, artifacts }, null, 2)}\n`);
copyFileSync(join(root, "docs/distribution.md"), join(out, "INSTALL.md"));
console.log(`Assembled ${version} (${commit}): ${artifacts.map((item) => item.name).join(", ")}`);
