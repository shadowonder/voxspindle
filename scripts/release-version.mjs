// Package versions and release tags. The version is the root package.json version; Library and Studio must have the
// same one. A release of version <version> is tagged v<version>. Versions are X.Y.Z, or X.Y.Z-<label> for a pre-release.
//   node scripts/release-version.mjs check [v<version>]  ->  checks the packages (and that the tag matches); prints the version
//   node scripts/release-version.mjs set <version>       ->  writes a new version to all three package.json files
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const files = ["package.json", "library/package.json", "studio/package.json"].map((file) => root + file);
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const valid = (version) => /^\d+\.\d+\.\d+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$/.test(version);
const usage = () => { throw new Error("Usage: release-version.mjs check [v<version>] | set <version>"); };

const [command, argument, extra] = process.argv.slice(2);
if (extra !== undefined) usage();
if (command === "set") {
  if (!valid(argument ?? "")) throw new Error(`Expected a version X.Y.Z or X.Y.Z-<label>, found ${argument}`);
  for (const file of files) writeFileSync(file, `${JSON.stringify({ ...read(file), version: argument }, null, 2)}\n`);
  console.log(argument);
} else if (command === "check") {
  const version = read(files[0]).version;
  if (!valid(version)) throw new Error(`The package version must be X.Y.Z or X.Y.Z-<label>, found ${version}`);
  for (const file of files) if (read(file).version !== version) throw new Error(`${file} does not have the version ${version}`);
  if (argument !== undefined && argument !== `v${version}`) throw new Error(`The tag ${argument} does not match the package version ${version}; expected v${version}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\ntag=v${version}\n`);
  console.log(version);
} else usage();
