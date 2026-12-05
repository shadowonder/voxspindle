# Installing VoxSpindle 0.1.0

VoxSpindle has two deliverables:

- **VoxSpindle Studio**: the desktop app.
- **`@voxspindle/library`**: the SDK for your own Node.js applications.

You can use either one without the other. This page covers installing and launching them.

> **Release status.** Version 0.1.0 is intended to be published as downloadable assets of a GitHub Release. Until that release exists, these files come from a local build (see "Building the release files yourself" below). The Library is not published on the npm registry; install it from the tarball as shown here.

## Release files

| File | What it is |
|---|---|
| `VoxSpindle-Studio-0.1.0-macos-arm64.zip` | The complete Studio app for macOS on Apple silicon |
| `voxspindle-library-0.1.0.tgz` | The SDK package |
| `SHA256SUMS` | SHA-256 checksums of the two files above |

Check the downloads before using them. In the folder that contains all three files:

```sh
shasum -a 256 -c SHA256SUMS
```

Both lines must say `OK`.

## Studio

### Studio requirements

- macOS on Apple silicon (ARM64).
- A running speech (TTS) service that VoxSpindle supports. Director additionally needs a language-model (LLM) service. Studio does not include, install or start any model or server.

### Install and launch

1. Double-click `VoxSpindle-Studio-0.1.0-macos-arm64.zip` in the Finder to extract `VoxSpindle Studio.app`.
2. Move the app to a folder you choose, for example Applications.
3. Open `VoxSpindle Studio.app`.

The ZIP contains the complete app, with its runtime included. No installer, setup wizard, development tools or internet connection is needed to start it. Studio has no automatic updates. To update, replace the app with a newer version. To uninstall, delete the app.

Your data stays outside the app:

- Projects (`.vox` files) and Workspace folders are stored wherever you choose.
- Studio keeps its recent-project list (file locations and names only) in `~/Library/Application Support/VoxSpindle Studio/`.
- API keys you keep "Securely on this computer" are stored in the macOS Keychain.

### macOS security

This version is **not signed with an Apple Developer ID and not notarized by Apple**. When you open it the first time, macOS may say that it cannot verify the app and refuse to open it.

- Open Studio only if you obtained it from the official VoxSpindle release and the checksum matched.
- macOS lets you approve a single app you trust in **System Settings › Privacy & Security**. Apple explains this in [Open a Mac app from an unknown developer](https://support.apple.com/guide/mac-help/open-a-mac-app-from-an-unknown-developer-mh40616/mac). Follow your organization's policy; if it does not allow unsigned apps, wait for a signed release.
- Do not disable Gatekeeper or other macOS security features, and do not remove quarantine attributes with command-line tools.

Signing and notarization are planned for a later release.

## Library (SDK)

### Library requirements

- Node.js 26.x, version 26.14 or newer.
- An ES module project (`"type": "module"`, or `.mjs`/`.mts` files). The package has no CommonJS entry.
- TypeScript is optional. The package includes its declarations. Use `"module": "NodeNext"` and `"moduleResolution": "NodeNext"`.
- No other npm packages: the Library has no runtime dependencies, so it installs without network access.

### Install from the tarball

Put `voxspindle-library-0.1.0.tgz` in your project (or anywhere on disk) and install it:

```sh
npm install ./voxspindle-library-0.1.0.tgz
```

```sh
pnpm add ./voxspindle-library-0.1.0.tgz
```

Either command records a `file:` dependency in your `package.json`, for example `"@voxspindle/library": "file:voxspindle-library-0.1.0.tgz"`. Keep the tarball with your project, or use an absolute path, so later installs find it.

Then import the single public entry point:

```ts
import { createVoxSpindle } from "@voxspindle/library";

const vox = await createVoxSpindle();
console.log(vox.services.list().map((provider) => `${provider.kind}: ${provider.implementationId}`));
await vox.close();
```

The installed package contains its own `README.md` with a quick start. The full SDK guide, API reference and provider documentation are in the `docs/` folder of the VoxSpindle repository (`docs/sdk.md`, `docs/api.md`, `docs/providers.md`).

## External services

VoxSpindle connects to services that you install and run separately:

| You want to | You need |
|---|---|
| Generate speech | A supported TTS service, for example a Qwen3-TTS server with the OpenAI-style speech API, or the MLX Audio server with Kokoro |
| Clone a voice from a recording | A model that supports reference audio, for example Qwen3-TTS Base, and a recording you have the right to use |
| Use MP3, FLAC, OGG/Opus, M4A or AIFF recordings | An `ffmpeg` executable (WAV needs nothing) |
| Use Director | An OpenAI-compatible LLM service, for example OpenAI or a local server |

Writing Scripts, assigning voices manually and generating speech need no LLM. Online services may charge for each request. The repository's `docs/providers.md` lists supported providers, models and their capabilities.

## Platform status

| Platform | Studio | Library |
|---|---|---|
| macOS, Apple silicon (ARM64) | Provided and tested | Tested |
| macOS Intel, Windows, Linux | Not provided | Not tested. The Library is plain Node.js code without native parts, but only macOS ARM64 has been verified. |

## Building the release files yourself

From a source checkout on macOS ARM64 with the pinned toolchain (`docs/development.md` in the repository):

```sh
pnpm install --frozen-lockfile
pnpm package:local
```

The files appear in `dist/releases/0.1.0/`, together with this page as `INSTALL.md`, a few example programs and `artifacts.json`. Packaging refuses a folder that is not empty; pass another empty folder as an argument for a second build. Locally built files are unsigned like the release files.
