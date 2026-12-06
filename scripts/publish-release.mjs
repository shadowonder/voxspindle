// Publish checked release files as one GitHub Release, using the GitHub CLI (`gh`) and GITHUB_TOKEN.
//   node scripts/publish-release.mjs <dir>
// <dir> holds artifacts.json, the two artifacts, SHA256SUMS, INSTALL.md and RELEASE_NOTES.md.
// The release is assembled as a draft, its uploaded assets are checked, then the tag is created at the
// built commit and the release is made public. A rerun never replaces a published tag, release or asset.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const dir = resolve(process.argv[2] ?? "");
const repo = process.env.GITHUB_REPOSITORY;
if (!repo) throw new Error("GITHUB_REPOSITORY is not set");
const gh = (...args) => execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const tryGh = (...args) => { try { return gh(...args); } catch { return undefined; } };
const fail = (message) => { throw new Error(`Publication stopped: ${message}`); };

const { version, commit, artifacts } = JSON.parse(readFileSync(join(dir, "artifacts.json"), "utf8"));
const expected = process.env.RELEASE_COMMIT ?? process.env.GITHUB_SHA;
if (expected && expected !== commit) fail(`artifacts were built from ${commit}, not ${expected}`);
const tag = `v${version}`;
const prerelease = version.includes("-");
const files = [...artifacts.map((item) => item.name), "SHA256SUMS", "INSTALL.md", "artifacts.json"];

const tagCommit = () => {
  const ref = tryGh("api", `repos/${repo}/git/ref/tags/${tag}`);
  if (!ref) return undefined;
  const object = JSON.parse(ref).object;
  return object.type === "commit" ? object.sha : JSON.parse(gh("api", `repos/${repo}/git/tags/${object.sha}`)).object.sha;
};
const release = () => {
  const text = tryGh("release", "view", tag, "--repo", repo, "--json", "isDraft,isPrerelease,assets,url");
  return text ? JSON.parse(text) : undefined;
};

const existingTag = tagCommit();
if (existingTag && existingTag !== commit) fail(`${tag} already identifies ${existingTag}, not ${commit}`);
const existing = release();
if (existing && !existing.isDraft) {
  const names = existing.assets.map((asset) => asset.name);
  const missing = files.filter((name) => !names.includes(name));
  if (missing.length) fail(`${tag} is already published without ${missing.join(", ")}; it is left unchanged`);
  console.log(`${tag} is already published from ${commit}: ${existing.url}. Nothing was changed.`);
  process.exit(0);
}
// A draft from an interrupted run was never public; replace it completely.
if (existing) gh("release", "delete", tag, "--repo", repo, "--yes");

gh("release", "create", tag, ...files.map((name) => join(dir, name)), "--repo", repo, "--draft", "--target", commit,
  "--title", `VoxSpindle ${version}`, "--notes-file", join(dir, "RELEASE_NOTES.md"),
  ...(prerelease ? ["--prerelease", "--latest=false"] : ["--latest"]));

// Every asset arrived complete before anything becomes visible.
const draft = release() ?? fail("the draft release was not created");
for (const item of artifacts) {
  const asset = draft.assets.find((candidate) => candidate.name === item.name) ?? fail(`${item.name} was not uploaded`);
  if (asset.size !== item.bytes) fail(`${item.name} uploaded with ${asset.size} bytes, expected ${item.bytes}`);
  if (asset.digest && asset.digest !== `sha256:${item.sha256}`) fail(`${item.name} uploaded with digest ${asset.digest}`);
}
for (const name of files) if (!draft.assets.some((asset) => asset.name === name)) fail(`${name} was not uploaded`);

if (!existingTag) gh("api", "-X", "POST", `repos/${repo}/git/refs`, "-f", `ref=refs/tags/${tag}`, "-f", `sha=${commit}`);
if (tagCommit() !== commit) fail(`${tag} does not identify ${commit}`);
gh("release", "edit", tag, "--repo", repo, "--draft=false");
const published = release();
if (!published || published.isDraft || published.isPrerelease !== prerelease) fail(`${tag} was not published as expected`);
console.log(`Published ${tag} (${prerelease ? "pre-release" : "release"}) from ${commit}: ${published.url}`);
