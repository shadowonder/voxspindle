# Building from source

For people who want to build, test or package VoxSpindle themselves. Using the released Studio app or Library package does not require any of this.

## Repository layout

| Path | Contents |
|---|---|
| `library/` | `@voxspindle/library`: the SDK (TypeScript, no runtime dependencies) and its tests |
| `studio/` | VoxSpindle Studio: an Electrobun desktop app (Bun host, React renderer) that uses the Library's public API only |
| `examples/` | End-to-end SDK programs, also run as checks of the packed Library |
| `docs/` | Public documentation |
| `scripts/` | Toolchain bootstrap, packed-consumer check, packaging and release scripts |
| `.github/workflows/` | Continuous integration and automated releases |

## Toolchain

The project pins Node.js **26.14.0** (`.node-version`) and pnpm **10.34.9** (`packageManager` in `package.json`). Studio builds for macOS require macOS on Apple silicon; Studio builds for Windows require Windows x64. The native end-to-end smoke (`pnpm studio:smoke`) runs only on macOS with a graphical session.

On macOS ARM64, `./dev.sh` finds the pinned tools, or downloads them into `.local/toolchain/` with checksum verification (`scripts/bootstrap-macos.sh`). It then installs dependencies from the lockfile and starts Studio in development mode. The bootstrap changes no system configuration. On other platforms, install the pinned versions with your version manager.

With the pinned Node and pnpm on `PATH`:

```sh
pnpm install --frozen-lockfile
pnpm build              # Library, then Studio
pnpm typecheck
pnpm test               # offline: Library, Studio host/bridge, against local fixture servers
pnpm test:consumer      # packs the Library, installs the tarball into a separate project, type-checks and runs the examples
pnpm studio:build       # native Studio build
pnpm studio:smoke       # drives the native Studio end to end against local fixture servers
pnpm package:local      # release files under dist/releases/<version>/ (see docs/distribution.md)
```

`pnpm package:local` builds the Library tarball and the Studio ZIP for the platform it runs on: macOS ARM64 or Windows x64. On Windows, `pnpm package:local <folder> --studio-only` builds only the Studio ZIP. `node scripts/verify-release.mjs <folder>` checks the files it can on the current platform; on Windows, `--launch` also starts the extracted app for 30 seconds and stops it.

`pnpm test`, `pnpm test:consumer` and `pnpm studio:smoke` need no inference service, network access or credentials.

## Checks against real services

These optional checks use services you run yourself and report SKIPPED when a service is unreachable. They never start services or load models.

| Command | Uses |
|---|---|
| `pnpm test:live` | TTS at `http://localhost:8000/v1` and an OpenAI-compatible LLM at `http://localhost:11434/v1` |
| `pnpm test:live:qwen` | A Qwen3-TTS server (CustomVoice and Base models) |
| `pnpm test:live:kokoro` | The MLX Audio server at `http://127.0.0.1:8001/v1` with `mlx-community/Kokoro-82M-bf16` loaded |
| `pnpm test:live:director` | The LLM and TTS servers above, for Director |
| `pnpm test:consumer:live`, `test:consumer:providers`, `test:consumer:workspace`, `test:consumer:director`, `test:consumer:scripts` | The packed Library examples against the running servers |
| `pnpm studio:smoke:live` | The native Studio scenario against the running TTS and LLM servers |

Environment variables override the endpoints and output folders:

- `VOXSPINDLE_LIVE_TTS_ENDPOINT`, `VOXSPINDLE_LIVE_MLX_AUDIO`, `VOXSPINDLE_LIVE_LLM_ENDPOINT`, `VOXSPINDLE_LIVE_LLM_MODEL`, `VOXSPINDLE_LIVE_OUTPUT`;
- `VOXSPINDLE_CONSUMER_TTS`, `VOXSPINDLE_CONSUMER_QWEN`, `VOXSPINDLE_CONSUMER_MLX_AUDIO`, `VOXSPINDLE_CONSUMER_LLM`, `VOXSPINDLE_CONSUMER_LLM_MODEL`, `VOXSPINDLE_EXAMPLE_OUTPUT`;
- `VOXSPINDLE_STUDIO_SMOKE_TTS`, `VOXSPINDLE_STUDIO_SMOKE_LLM`, `VOXSPINDLE_STUDIO_SMOKE_MLX_AUDIO`, `VOXSPINDLE_STUDIO_SMOKE_DIR`.

Generated output goes to the ignored `workspace/` folder by default. Live checks against paid services incur charges; the default endpoints are local.

## Example programs

| Example | Shows |
|---|---|
| [`headless.ts`](../examples/headless.ts) | A complete configuration built in code, a protected save and reopen, migration of an early file format, a reference voice through a custom implementation |
| [`custom-provider.ts`](../examples/custom-provider.ts) | A minimal custom TTS provider |
| [`voice-identity.ts`](../examples/voice-identity.ts) | Built-in and reference voices against a live Qwen3-TTS server |
| [`providers.ts`](../examples/providers.ts) | Qwen3-TTS and MLX Audio services in one configuration |
| [`workspace.ts`](../examples/workspace.ts) | Workspaces, Characters, typed attributes and saved speech |
| [`director.ts`](../examples/director.ts) | Director, long single-voice speech, runs, regeneration and cache |
| [`scripts.ts`](../examples/scripts.ts) | Scripts, transient runtime, Director Context and first save |

`headless`, `custom-provider`, `workspace`, `director` and `scripts` run offline with in-process stand-ins (a scripted LLM and a tone-generating TTS registered through the public extension API), and optionally against live servers; `voice-identity` and `providers` need running servers. `pnpm test:consumer` runs them from the packed Library. The programs in the [SDK guide](sdk.md) are shorter and meant for reading.

## Continuous integration and releases

GitHub Actions runs on GitHub-hosted runners with the pinned Node.js and pnpm: macOS ARM64 (`macos-15`, via `scripts/bootstrap-macos.sh`) and Windows x64 (`windows-2025`). The workflows use only the built-in `GITHUB_TOKEN`, and no credentials, inference services or models.

| Workflow | Started by | Does |
|---|---|---|
| [`ci.yml`](../.github/workflows/ci.yml) | Every push to `main`, every pull request, or by hand | Runs `build.yml`. Publishes nothing. |
| [`build.yml`](../.github/workflows/build.yml) | `ci.yml` and `release.yml` only | macOS: `typecheck`, `test`, `test:consumer`, then builds the Library and the macOS Studio and verifies them, including the signatures. Windows: `test`, then builds the Windows Studio, verifies it and starts it for 30 seconds. Then combines both into one release folder with `artifacts.json`, `SHA256SUMS`, `INSTALL.md` and release notes (`scripts/release-assemble.mjs`, `scripts/release-notes.mjs`). |
| [`release.yml`](../.github/workflows/release.yml) | Pushing a tag `v<version>`, or `create-release.yml` | Checks the tag and commit, runs `build.yml` for that commit and, only if every job succeeds, publishes the GitHub Release (`scripts/publish-release.mjs`). Only this publishing job can write to the repository. |
| [`create-release.yml`](../.github/workflows/create-release.yml) | By hand (**Actions › Create Release › Run workflow**) on `main` | Releases the current `main` commit as `v<package version>`, through `release.yml`. |

The macOS app is signed ad hoc during the build (`studio/scripts/standalone.mjs`), after every change to it, including the bundled Bun. It is not signed with a Developer ID and not notarized. The Windows executables are not code-signed. `artifacts.json` records this for each file.

### Versions

- The version is the `version` in the root `package.json`; the Library and Studio `package.json` must have the same one. `node scripts/release-version.mjs check` checks this.
- A release of version `<version>` has the tag `v<version>`, and every release file carries the version in its name.
- A stable version is `X.Y.Z` (semantic versioning). A version with a label, such as `0.2.0-rc.1`, is published as a GitHub pre-release; use one only when a test release is actually wanted. Nothing is published automatically.
- Releases are made from commits on `main`.

### Making a release

1. Set the new version in all three `package.json` files: `node scripts/release-version.mjs set 0.1.1`. Update the documentation the change affects, commit, and push to `main`. Wait for CI to pass.
2. Start the release in one of two ways. Both run the same `release.yml` and produce the same files.
   - **With Git:** tag the commit and push the tag.
     ```sh
     git tag -a v0.1.1 -m "VoxSpindle 0.1.1"
     git push origin v0.1.1
     ```
     The tag must be `v` plus the package version, on a commit that is on `main`.
   - **On GitHub:** open **Actions › Create Release**, choose **Run workflow** on `main`. It reads the version from `package.json`, stops if its tag already exists, and releases the current `main` commit. The tag is created at that commit when the release is published. (A tag created by a workflow does not start other workflows, so Create Release calls `release.yml` itself.)
3. Check the published release: its tag, the six files and their checksums.

### How a release is protected

- Every job builds the same commit. The publishing job checks that `artifacts.json` names this version and commit.
- `release.yml` stops before building if the tag does not match the package version or the commit is not on `main`.
- Publication first uploads everything to a draft release and checks each file's size and checksum. Only then does it create the tag (if needed) and make the release public. A failed or cancelled run never shows a release.
- An existing tag that identifies another commit stops publication. A release that is already published is never changed, and a rerun of its workflow changes nothing. Two runs for the same tag never publish at the same time.

### If a release fails

- **The build or checks failed for a temporary reason:** rerun the failed jobs from the workflow run page. A draft left by an interrupted run is replaced; nothing public changes.
- **The code needs a fix:** fix it on `main`, set a new patch version and release that. If the release was started by a pushed tag and nothing was published for it, you may instead delete the unpublished tag (`git push origin --delete v<version>`) and tag the fixed commit. Never delete or move a tag that has a published release.
- **Create Release reports that the tag exists:** that version was already released or tagged. Set a new version.

## Studio data during development

Studio keeps its recent-project list in `~/Library/Application Support/VoxSpindle Studio/` on macOS or `%LOCALAPPDATA%\VoxSpindle Studio\` on Windows (override with `VOXSPINDLE_STUDIO_DATA`), and keys in the macOS Keychain or Windows Credential Manager. The native smoke uses its own isolated data folder and credential-service name.

## Licensing

VoxSpindle is licensed under the Apache License, Version 2.0 ([LICENSE](../LICENSE)). Third-party components redistributed in Studio are listed in [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md); update it when Studio's bundled runtime or dependencies change.
