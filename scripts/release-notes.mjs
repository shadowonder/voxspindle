// Write RELEASE_NOTES.md for the release files in <dir> from artifacts.json and the Git history.
//   node scripts/release-notes.mjs <dir>
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const dir = resolve(process.argv[2] ?? "");
const { version, commit, artifacts } = JSON.parse(readFileSync(join(dir, "artifacts.json"), "utf8"));
const git = (...args) => { try { return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; } };
const repository = process.env.GITHUB_REPOSITORY ?? "shadowonder/voxspindle";
const prerelease = version.includes("-");
// A stable release lists the changes since the previous stable release; a pre-release, since the previous release.
const previous = git("describe", "--tags", "--abbrev=0", "--match", "v*", ...(prerelease ? [] : ["--exclude", "v*-*"]), `${commit}^`);
const changes = git("log", "--no-merges", "--max-count=30", "--format=- %s (%h)", previous ? `${previous}..${commit}` : commit);
const name = (kind, platform) => artifacts.find((item) => item.kind === kind && (!platform || item.platform === platform))?.name;
const library = name("library");

writeFileSync(join(dir, "RELEASE_NOTES.md"), `${prerelease
  ? `Pre-release **${version}**. Pre-releases are for testing; they are not stable releases.`
  : `VoxSpindle **${version}**.`}

Built from commit [\`${commit.slice(0, 12)}\`](https://github.com/${repository}/commit/${commit}).

| File | Size | SHA-256 |
|---|---:|---|
${artifacts.map((item) => `| \`${item.name}\` | ${(item.bytes / 1048576).toFixed(1)} MiB | \`${item.sha256}\` |`).join("\n")}

- **Studio for macOS** (Apple silicon): extract \`${name("studio", "macos-arm64")}\` and open \`VoxSpindle Studio.app\`. The app has an ad-hoc signature only: it is not signed with an Apple Developer ID and not notarized, so macOS blocks the first launch until you approve the app; see \`INSTALL.md\` first.
- **Studio for Windows** (x64, Windows 11): extract \`${name("studio", "windows-x64")}\` and run \`VoxSpindle Studio\\bin\\launcher.exe\`. Keep the extracted folder together. The executables are not code-signed, so Windows SmartScreen may warn; see \`INSTALL.md\`.
- **Library**: \`npm install https://github.com/${repository}/releases/download/v${version}/${library}\`, or download the file and \`npm install ./${library}\`.
- Check downloads against \`SHA256SUMS\`. VoxSpindle does not include speech or language models; see the documentation for supported services.

${changes ? `Changes${previous ? ` since ${previous}` : ""}:\n\n${changes}\n` : ""}`);
console.log(readFileSync(join(dir, "RELEASE_NOTES.md"), "utf8"));
