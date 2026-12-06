// Check release files before anything is published.
//   node scripts/verify-release.mjs <dir> [--launch]
// <dir> holds artifacts.json and the files it lists. The Library is checked anywhere; the macOS app on macOS (signature
// and Gatekeeper assessment of the extracted ZIP); the Windows app on Windows (PE architecture, layout, and with
// --launch a bounded start of the extracted app). Prints a JSON summary of what was checked.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const dir = resolve(args.find((arg) => !arg.startsWith("--")) ?? "");
const launch = args.includes("--launch");
const identity = "local.voxspindle.studio.local";
const run = (command, list, options = {}) => execFileSync(command, list, { encoding: "utf8", maxBuffer: 1 << 26, ...options });
const check = (condition, message) => { if (!condition) throw new Error(`Release check failed: ${message}`); };
const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const files = (folder) => readdirSync(folder, { recursive: true }).map(String).filter((file) => statSync(join(folder, file)).isFile());
const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";

const manifest = JSON.parse(readFileSync(join(dir, "artifacts.json"), "utf8"));
const { version, commit } = manifest;
const license = readFileSync(join(root, "LICENSE"), "utf8").replace(/\r\n/g, "\n");
const text = (file) => readFileSync(file, "utf8").replace(/\r\n/g, "\n");
check(version === JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version, "manifest version differs from package.json");
check(commit === run("git", ["rev-parse", "HEAD"], { cwd: root }).trim(), "manifest commit differs from the checkout");
const expected = { library: `voxspindle-library-${version}.tgz`, "macos-arm64": `VoxSpindle-Studio-${version}-macos-arm64.zip`,
  "windows-x64": `VoxSpindle-Studio-${version}-windows-x64.zip` };
const sums = readFileSync(join(dir, "SHA256SUMS"), "utf8").trim().split(/\r?\n/).map((line) => line.split(/\s+/));
for (const item of manifest.artifacts) {
  check(item.name === expected[item.kind === "library" ? "library" : item.platform], `unexpected artifact ${item.name}`);
  const file = join(dir, item.name);
  check(statSync(file).size === item.bytes && sha256(file) === item.sha256, `${item.name} does not match artifacts.json`);
  check(sums.some(([hash, name]) => hash === item.sha256 && name === item.name), `${item.name} is missing from SHA256SUMS`);
}
check(sums.length === manifest.artifacts.length, "SHA256SUMS lists files that artifacts.json does not");

/** PE machine type and whether an Authenticode signature is embedded. */
function pe(file) {
  const bytes = readFileSync(file);
  const offset = bytes.readUInt32LE(0x3c);
  check(bytes.toString("latin1", 0, 2) === "MZ" && bytes.toString("latin1", offset, offset + 4) === "PE\0\0", `${file} is not a PE file`);
  const optional = offset + 24;
  const magic = bytes.readUInt16LE(optional);
  const directories = optional + (magic === 0x20b ? 112 : 96);
  return { machine: bytes.readUInt16LE(offset + 4), signed: bytes.readUInt32LE(directories + 4 * 8 + 4) > 0 };
}

const summary = { version, commit, checked: [] };
const temp = mkdtempSync(join(tmpdir(), "voxspindle-release-"));
try {
  for (const item of manifest.artifacts) {
    const target = join(temp, item.kind === "library" ? "library" : item.platform);
    if (item.kind === "library") {
      const entries = run(tar, ["-tzf", join(dir, item.name)]).trim().split(/\r?\n/);
      for (const file of ["package/package.json", "package/README.md", "package/LICENSE", "package/dist/index.js", "package/dist/index.d.ts"]) {
        check(entries.includes(file), `${item.name} lacks ${file}`);
      }
      check(entries.every((file) => /^package\/(?:dist\/.*\.(?:js|d\.ts)|package\.json|README\.md|LICENSE)$/.test(file)), `${item.name} has unexpected files`);
      mkdirSync(target, { recursive: true });
      run(tar, ["-xzf", join(dir, item.name), "-C", target]);
      const pkg = JSON.parse(readFileSync(join(target, "package/package.json"), "utf8"));
      check(pkg.name === "@voxspindle/library" && pkg.version === version && pkg.license === "Apache-2.0", "Library package metadata");
      check(pkg.exports?.["."]?.import === "./dist/index.js" && pkg.exports["."].types === "./dist/index.d.ts", "Library exports");
      check(!pkg.dependencies || Object.keys(pkg.dependencies).length === 0, "Library has runtime dependencies");
      check(text(join(target, "package/LICENSE")) === license, "Library LICENSE differs from the repository LICENSE");
      summary.checked.push({ name: item.name, library: pkg.version });
    } else if (item.platform === "macos-arm64" && process.platform === "darwin") {
      const names = run("unzip", ["-Z1", join(dir, item.name)]).trim().split("\n");
      const app = "VoxSpindle Studio.app/";
      check(names.every((name) => name.startsWith(app)), `${item.name} contains files outside the app`);
      const required = ["Contents/Info.plist", "Contents/MacOS/launcher", "Contents/MacOS/bun", "Contents/Resources/app/bun/index.js",
        "Contents/Resources/app/views/studio/index.html", "Contents/Resources/version.json", "Contents/Resources/LICENSE",
        "Contents/Resources/THIRD_PARTY_NOTICES.md", "Contents/_CodeSignature/CodeResources"];
      for (const file of required) check(names.includes(app + file), `${item.name} lacks ${file}`);
      check(!names.some((name) => /\/Resources\/uninstall$|\.(?:vox|wav|mp3|tgz)$|\/(?:develop|workspace|node_modules)\//.test(name)), `${item.name} contains unexpected files`);
      run("ditto", ["-x", "-k", join(dir, item.name), target]);
      const bundle = join(target, "VoxSpindle Studio.app");
      const contents = join(bundle, "Contents");
      const plist = JSON.parse(run("plutil", ["-convert", "json", "-o", "-", join(contents, "Info.plist")]));
      const info = JSON.parse(readFileSync(join(contents, "Resources/version.json"), "utf8"));
      check(plist.CFBundleVersion === version && info.version === version, "Studio version metadata");
      check(plist.CFBundleIdentifier === identity && info.identifier === identity, "Studio application identity changed");
      for (const file of readdirSync(join(contents, "MacOS"))) {
        const path = join(contents, "MacOS", file);
        check((statSync(path).mode & 0o111) !== 0, `${file} is not executable`);
        check(run("lipo", ["-archs", path]).trim() === "arm64", `${file} is not an ARM64-only binary`);
      }
      check(text(join(contents, "Resources/LICENSE")) === license, "Studio LICENSE differs from the repository LICENSE");
      for (const file of ["Resources/app/bun/index.js", "Resources/main.js"]) {
        check(!readFileSync(join(contents, file), "utf8").includes(root), `${file} refers to the source tree`);
      }
      // Bun must carry the same local ad-hoc policy as the bundle, preserving its runtime entitlements.
      const bun = join(contents, "MacOS/bun");
      run("codesign", ["--verify", "--strict", "--verbose=2", bun], { stdio: "pipe" });
      const bunDetails = spawnSync("codesign", ["-dv", "--verbose=2", bun], { encoding: "utf8" }).stderr;
      check(/Signature=adhoc/.test(bunDetails), "bundled Bun is not ad-hoc signed");
      // The signature of the app as extracted from the ZIP: nested code, sealed resources and bound Info.plist.
      run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", bundle], { stdio: "pipe" });
      const details = spawnSync("codesign", ["-dv", "--verbose=2", bundle], { encoding: "utf8" }).stderr;
      check(/Signature=adhoc/.test(details) && new RegExp(`Identifier=${identity.replace(/\./g, "\\.")}`).test(details), "bundle is not ad-hoc signed with its identifier");
      check(/Sealed Resources version=2/.test(details) && !/Info\.plist=not bound/.test(details), "bundle resources or Info.plist are not sealed");
      check(item.signing?.signature === "ad-hoc" && item.signing.developerId === false && item.signing.notarized === false, "signing metadata");
      let gatekeeper;
      try { gatekeeper = run("spctl", ["--assess", "--type", "execute", "--verbose=2", bundle], { stdio: ["ignore", "pipe", "pipe"] }).trim() || "accepted"; }
      catch (error) { gatekeeper = String(error.stderr ?? error.message).trim().split(": ").pop(); }
      summary.checked.push({ name: item.name, studio: plist.CFBundleVersion, identifier: plist.CFBundleIdentifier, arch: "arm64",
        signature: "ad-hoc, valid (codesign --verify --deep --strict)", gatekeeper });
    } else if (item.platform === "windows-x64" && process.platform === "win32") {
      mkdirSync(target, { recursive: true });
      run(tar, ["-xf", join(dir, item.name), "-C", target]);
      const top = readdirSync(target);
      check(top.length === 1 && top[0] === "VoxSpindle Studio", `${item.name} must contain only the "VoxSpindle Studio" folder`);
      const app = join(target, "VoxSpindle Studio");
      const listing = files(app).map((file) => file.replace(/\\/g, "/"));
      const required = ["bin/launcher.exe", "bin/bun.exe", "Resources/app/bun/index.js", "Resources/app/views/studio/index.html",
        "Resources/version.json", "Resources/LICENSE", "Resources/THIRD_PARTY_NOTICES.md"];
      for (const file of required) check(listing.includes(file), `${item.name} lacks ${file}`);
      check(!listing.some((file) => /uninstall|\.(?:vox|wav|mp3|tgz)$|(?:^|\/)(?:develop|workspace|node_modules)\//i.test(file)), `${item.name} contains unexpected files`);
      const binaries = listing.filter((file) => /\.(?:exe|dll)$/i.test(file));
      const signed = [];
      for (const file of binaries) {
        const header = pe(join(app, file));
        check(header.machine === 0x8664, `${file} is not an x64 binary`);
        if (header.signed) signed.push(file);
      }
      const info = JSON.parse(readFileSync(join(app, "Resources/version.json"), "utf8"));
      check(info.version === version && info.identifier === identity, "Studio version metadata or identity");
      check(text(join(app, "Resources/LICENSE")) === license, "Studio LICENSE differs from the repository LICENSE");
      check(!readFileSync(join(app, "Resources/app/bun/index.js"), "utf8").includes(root.replace(/[\\/]$/, "")), "Host refers to the source tree");
      check(item.signing?.authenticode === false, "signing metadata");
      const result = { name: item.name, studio: info.version, arch: "x64", binaries, authenticodeSigned: signed };
      if (launch) result.launch = await smoke(join(app, "bin", "launcher.exe"));
      summary.checked.push(result);
    } else {
      summary.checked.push({ name: item.name, skipped: `checked on ${item.platform}` });
    }
  }
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 1000 });
}
console.log(JSON.stringify(summary, null, 2));

/** Start the extracted Windows app with its own data folder, observe it for a bounded time, then stop it. */
async function smoke(exe) {
  const data = mkdtempSync(join(tmpdir(), "voxspindle-smoke-data-"));
  const output = [];
  const child = spawn(exe, [], { cwd: join(exe, ".."), env: { ...process.env, VOXSPINDLE_STUDIO_DATA: data }, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (chunk) => output.push(String(chunk)));
  child.stderr.on("data", (chunk) => output.push(String(chunk)));
  let exit;
  child.on("exit", (code) => { exit = code; });
  await new Promise((resolve) => setTimeout(resolve, 30_000));
  const processes = run("tasklist", ["/fo", "csv", "/nh"]).split(/\r?\n/).map((line) => line.split('","')[0].replace(/^"/, ""))
    .filter((name) => /^(launcher|bun|msedgewebview2)\.exe$/i.test(name));
  const counts = Object.fromEntries([...new Set(processes)].map((name) => [name, processes.filter((item) => item === name).length]));
  const alive = exit === undefined;
  try { run("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore" }); } catch { /* already gone */ }
  for (const name of ["bun.exe", "msedgewebview2.exe"]) { try { run("taskkill", ["/F", "/IM", name], { stdio: "ignore" }); } catch { /* none */ } }
  const created = existsSync(data) ? files(data).map((file) => relative(data, join(data, file))) : [];
  check(alive, `the app exited within 30 s (exit code ${exit}): ${output.join("").slice(-2000)}`);
  check(counts["bun.exe"] > 0, "the app started no bun.exe process");
  return { aliveAfterSeconds: 30, processes: counts, dataFiles: created, output: output.join("").slice(-1500) };
}
