// Check the release files written by `pnpm package:local <dir>` before anything is published (macOS).
//   node scripts/verify-release.mjs <dir>
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = resolve(process.argv[2] ?? "");
const run = (command, args, options = {}) => execFileSync(command, args, { encoding: "utf8", maxBuffer: 1 << 26, ...options });
const check = (condition, message) => { if (!condition) throw new Error(`Release check failed: ${message}`); };
const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

const manifest = JSON.parse(readFileSync(join(dir, "artifacts.json"), "utf8"));
const { version, commit } = manifest;
const library = `voxspindle-library-${version}.tgz`;
const studio = `VoxSpindle-Studio-${version}-macos-arm64.zip`;
const license = readFileSync(join(root, "LICENSE"), "utf8");
check(version === JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version, "manifest version differs from package.json");
check(commit === run("git", ["rev-parse", "HEAD"], { cwd: root }).trim(), "manifest commit differs from the checkout");
check(manifest.artifacts.map((item) => item.name).sort().join() === [studio, library].sort().join(), "unexpected artifact names");

// Checksums: the manifest and SHA256SUMS agree with the files.
const sums = readFileSync(join(dir, "SHA256SUMS"), "utf8").trim().split("\n").map((line) => line.split(/\s+/));
for (const item of manifest.artifacts) {
  const file = join(dir, item.name);
  check(statSync(file).size === item.bytes && sha256(file) === item.sha256, `${item.name} does not match artifacts.json`);
  check(sums.some(([hash, name]) => hash === item.sha256 && name === item.name), `${item.name} is missing from SHA256SUMS`);
}

const temp = mkdtempSync(join(tmpdir(), "voxspindle-release-"));
try {
  // Library: public files only, the resolved version, declarations, exports and the license.
  const entries = run("tar", ["-tzf", join(dir, library)]).trim().split("\n");
  for (const file of ["package/package.json", "package/README.md", "package/LICENSE", "package/dist/index.js", "package/dist/index.d.ts"]) {
    check(entries.includes(file), `${library} lacks ${file}`);
  }
  check(entries.every((file) => /^package\/(?:dist\/.*\.(?:js|d\.ts)|package\.json|README\.md|LICENSE)$/.test(file)), `${library} has unexpected files`);
  run("tar", ["-xzf", join(dir, library), "-C", temp]);
  const pkg = JSON.parse(readFileSync(join(temp, "package/package.json"), "utf8"));
  check(pkg.name === "@voxspindle/library" && pkg.version === version && pkg.license === "Apache-2.0", "Library package metadata");
  check(pkg.exports?.["."]?.import === "./dist/index.js" && pkg.exports["."].types === "./dist/index.d.ts", "Library exports");
  check(!pkg.dependencies || Object.keys(pkg.dependencies).length === 0, "Library has runtime dependencies");
  check(readFileSync(join(temp, "package/LICENSE"), "utf8") === license, "Library LICENSE differs from the repository LICENSE");

  // Studio: one complete app with the production Host and Renderer, ARM64 binaries, version and licensing information.
  const names = run("unzip", ["-Z1", join(dir, studio)]).trim().split("\n");
  const app = "VoxSpindle Studio.app/";
  check(names.every((name) => name.startsWith(app)), `${studio} contains files outside the app`);
  const required = ["Contents/Info.plist", "Contents/MacOS/launcher", "Contents/MacOS/bun", "Contents/Resources/app/bun/index.js",
    "Contents/Resources/app/views/studio/index.html", "Contents/Resources/version.json", "Contents/Resources/LICENSE",
    "Contents/Resources/THIRD_PARTY_NOTICES.md"];
  for (const file of required) check(names.includes(app + file), `${studio} lacks ${file}`);
  check(!names.some((name) => /\/Resources\/uninstall$|\.(?:vox|wav|mp3|tgz)$|\/(?:develop|workspace|node_modules)\//.test(name)), `${studio} contains unexpected files`);
  run("ditto", ["-x", "-k", join(dir, studio), temp]);
  const contents = join(temp, app, "Contents");
  const plist = JSON.parse(run("plutil", ["-convert", "json", "-o", "-", join(contents, "Info.plist")]));
  const info = JSON.parse(readFileSync(join(contents, "Resources/version.json"), "utf8"));
  check(plist.CFBundleVersion === version && info.version === version, "Studio version metadata");
  check(plist.CFBundleIdentifier === "local.voxspindle.studio.local" && info.identifier === plist.CFBundleIdentifier, "Studio application identity changed");
  for (const file of readdirSync(join(contents, "MacOS"))) {
    const path = join(contents, "MacOS", file);
    check((statSync(path).mode & 0o111) !== 0, `${file} is not executable`);
    check(run("lipo", ["-archs", path]).trim() === "arm64", `${file} is not an ARM64-only binary`);
  }
  check(readFileSync(join(contents, "Resources/LICENSE"), "utf8") === license, "Studio LICENSE differs from the repository LICENSE");
  for (const file of ["Resources/app/bun/index.js", "Resources/main.js"]) {
    check(!readFileSync(join(contents, file), "utf8").includes(root), `${file} refers to the source tree`);
  }
  console.log(JSON.stringify({ version, commit, library: pkg.version, studio: plist.CFBundleVersion, identifier: plist.CFBundleIdentifier,
    arch: "arm64", artifacts: manifest.artifacts }, null, 2));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
