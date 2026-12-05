// Release versions. The base version is the root package.json version (X.Y.Z), equal in Library and Studio.
//   node scripts/release-version.mjs resolve dev <build-number>  ->  prints <base>-dev.<build-number>
//   node scripts/release-version.mjs resolve stable              ->  prints <base>
//   node scripts/release-version.mjs apply <version>             ->  writes it to every package of this checkout (not committed)
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const files = ["package.json", "library/package.json", "studio/package.json"].map((file) => root + file);
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const base = read(files[0]).version;
if (!/^\d+\.\d+\.\d+$/.test(base)) throw new Error(`The base version must be X.Y.Z, found ${base}`);
for (const file of files) if (read(file).version !== base) throw new Error(`${file} does not have the base version ${base}`);
const usage = () => { throw new Error("Usage: release-version.mjs resolve dev <build-number> | resolve stable | apply <version>"); };

const [command, ...rest] = process.argv.slice(2);
let version;
if (command === "resolve") {
  const [kind, build] = rest;
  if (kind === "stable" && build === undefined) version = base;
  else if (kind === "dev" && /^[1-9]\d*$/.test(build ?? "")) version = `${base}-dev.${build}`;
  else usage();
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\n`);
} else if (command === "apply") {
  version = rest[0] ?? usage();
  if (version !== base && !new RegExp(`^${base.replace(/\./g, "\\.")}-dev\\.[1-9]\\d*$`).test(version)) {
    throw new Error(`${version} is neither ${base} nor ${base}-dev.<build-number>`);
  }
  for (const file of files) writeFileSync(file, `${JSON.stringify({ ...read(file), version }, null, 2)}\n`);
} else usage();
console.log(version);
