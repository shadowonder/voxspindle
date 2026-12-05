// Write RELEASE_NOTES.md for the release files in <dir> from artifacts.json and the Git history.
//   node scripts/release-notes.mjs <dir>
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const dir = resolve(process.argv[2] ?? "");
const { version, commit, artifacts } = JSON.parse(readFileSync(join(dir, "artifacts.json"), "utf8"));
const git = (...args) => { try { return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; } };
const repository = process.env.GITHUB_REPOSITORY ?? "shadowonder/voxspindle";
const previous = git("describe", "--tags", "--abbrev=0", "--match", "v*", `${commit}^`);
const changes = git("log", "--no-merges", "--max-count=30", "--format=- %s (%h)", previous ? `${previous}..${commit}` : commit);
const prerelease = version.includes("-");
const library = artifacts.find((item) => item.name.endsWith(".tgz")).name;

writeFileSync(join(dir, "RELEASE_NOTES.md"), `${prerelease
  ? `Automatic pre-release build **${version}** of \`main\`. Pre-releases are for testing; they are not stable releases.`
  : `VoxSpindle **${version}**.`}

Built from commit [\`${commit.slice(0, 12)}\`](https://github.com/${repository}/commit/${commit}).

| File | Size | SHA-256 |
|---|---:|---|
${artifacts.map((item) => `| \`${item.name}\` | ${(item.bytes / 1048576).toFixed(1)} MiB | \`${item.sha256}\` |`).join("\n")}

- **Studio** (macOS on Apple silicon): extract the ZIP and open \`VoxSpindle Studio.app\`. The app is not signed with an Apple Developer ID and not notarized; read \`INSTALL.md\` first.
- **Library**: \`npm install https://github.com/${repository}/releases/download/v${version}/${library}\`, or download the file and \`npm install ./${library}\`.
- Check downloads with \`shasum -a 256 -c SHA256SUMS\`. VoxSpindle does not include speech or language models; see the documentation for supported services.

${changes ? `Changes${previous ? ` since ${previous}` : ""}:\n\n${changes}\n` : ""}`);
console.log(readFileSync(join(dir, "RELEASE_NOTES.md"), "utf8"));
