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

Two GitHub Actions workflows run on GitHub-hosted runners with the pinned Node.js and pnpm: macOS ARM64 (`macos-15`, via `scripts/bootstrap-macos.sh`) and Windows x64 (`windows-2025`). Neither uses credentials, inference services or models.

| Workflow | Runs on | Does |
|---|---|---|
| [`ci.yml`](../.github/workflows/ci.yml) | Pull requests | macOS: `pnpm install --frozen-lockfile`, `typecheck`, `test`, `build`, `test:consumer`. Windows: `test`, then package the Windows Studio, verify it and start it for 30 seconds. Read-only; publishes nothing. |
| [`release.yml`](../.github/workflows/release.yml) | Every push to `main`; by hand for a stable release | One job resolves the version. The macOS job runs the checks, builds the Library and the macOS Studio and verifies them. The Windows job runs the tests, builds the Windows Studio, verifies it and starts it for 30 seconds. Only when both succeed does a separate job, the only one with write access, combine the files (`scripts/release-assemble.mjs`), write the release notes and publish with `scripts/publish-release.mjs`. |

The macOS app is signed ad hoc during the build (`studio/scripts/standalone.mjs`), after every change to it. It is not signed with a Developer ID and not notarized. The Windows executables are not code-signed. `artifacts.json` records this for each file.

Versions:

- The base version is the `version` in the root `package.json` (and the Library and Studio `package.json`, which must match).
- A push to `main` builds `<base>-dev.<run number>` with `scripts/release-version.mjs` and publishes it as a GitHub pre-release tagged `v<version>`. The version is applied only in the build checkout; nothing is committed back.
- A stable release of `<base>` is published by running the **Release** workflow by hand on `main` with **stable** selected. After a stable release, raise the base version in all three `package.json` files so that later pre-releases sort after it.

Publication assembles a draft release, checks the uploaded files' sizes and checksums, creates the tag at the built commit and only then makes the release public. An existing tag that identifies another commit stops publication; a rerun of an already published release changes nothing. Runs are not cancelled by newer pushes.

## Studio data during development

Studio keeps its recent-project list in `~/Library/Application Support/VoxSpindle Studio/` on macOS or `%LOCALAPPDATA%\VoxSpindle Studio\` on Windows (override with `VOXSPINDLE_STUDIO_DATA`), and keys in the macOS Keychain or Windows Credential Manager. The native smoke uses its own isolated data folder and credential-service name.

## Licensing

VoxSpindle is licensed under the Apache License, Version 2.0 ([LICENSE](../LICENSE)). Third-party components redistributed in Studio are listed in [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md); update it when Studio's bundled runtime or dependencies change.
