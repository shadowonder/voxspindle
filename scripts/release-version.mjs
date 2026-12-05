// Resolve the release version and apply it to every package of this checkout (not committed).
//   node scripts/release-version.mjs dev <build-number>   ->  <base>-dev.<build-number>
//   node scripts/release-version.mjs stable               ->  <base>
// The base version is the root package.json version (X.Y.Z). Prints the resolved version.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const files = ["package.json", "library/package.json", "studio/package.json"].map((file) => root + file);
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const base = read(files[0]).version;
if (!/^\d+\.\d+\.\d+$/.test(base)) throw new Error(`The base version must be X.Y.Z, found ${base}`);
for (const file of files) if (read(file).version !== base) throw new Error(`${file} does not have the base version ${base}`);

const [kind, build] = process.argv.slice(2);
let version;
if (kind === "stable" && build === undefined) version = base;
else if (kind === "dev" && /^[1-9]\d*$/.test(build ?? "")) version = `${base}-dev.${build}`;
else throw new Error("Usage: release-version.mjs dev <build-number> | stable");

for (const file of files) {
  const pkg = read(file);
  pkg.version = version;
  writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
}
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\n`);
console.log(version);
