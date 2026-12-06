# Installing VoxSpindle

VoxSpindle has two deliverables:

- **VoxSpindle Studio**: the desktop app.
- **`@voxspindle/library`**: the SDK for your own Node.js applications.

You can use either one without the other. This page covers installing and launching them.

> **Where to get it.** Releases are published on the GitHub Releases page: https://github.com/shadowonder/voxspindle/releases. Use the newest stable release, which GitHub marks **Latest**. Every change to the main branch is also published automatically as a pre-release for testing (see "Versions and releases" below). The Library is not published on the npm registry; install it from the release tarball as shown here.

## Release files

| File | What it is |
|---|---|
| `VoxSpindle-Studio-<version>-macos-arm64.zip` | Studio for macOS on Apple silicon: the complete `VoxSpindle Studio.app` |
| `VoxSpindle-Studio-<version>-windows-x64.zip` | Studio for Windows x64: the complete, portable `VoxSpindle Studio` folder |
| `voxspindle-library-<version>.tgz` | The SDK package |
| `SHA256SUMS` | SHA-256 checksums of the three files above |
| `INSTALL.md` | This page |
| `artifacts.json` | Version, source commit, sizes, checksums and signing status of each file |

`<version>` is the release's version, for example `0.1.0-dev.12`. Each release's notes name the source commit it was built from. Download only the files you need: one Studio ZIP for your computer, the Library tarball, or both.

### Check a download

Compare the file's SHA-256 with its line in `SHA256SUMS` (or in the release notes); the two values must be identical.

- macOS, in Terminal, in the download folder: `shasum -a 256 VoxSpindle-Studio-<version>-macos-arm64.zip`
- Windows, in PowerShell, in the download folder: `Get-FileHash .\VoxSpindle-Studio-<version>-windows-x64.zip -Algorithm SHA256`
- If you downloaded every file listed in `SHA256SUMS` into one folder, `shasum -a 256 -c SHA256SUMS` (macOS) checks them all at once; every line must say `OK`.

## Studio

Studio does not include, install or start any speech or language model or server. You need a running speech (TTS) service that VoxSpindle supports; Director additionally needs a language-model (LLM) service.

Each Studio ZIP contains the complete app with its runtime (Bun) included. No installer, setup wizard, development tools or internet connection is needed to start it. Studio has no automatic updates: to update, replace the app or folder with a newer one; to uninstall, delete it. Your Projects (`.vox` files) and Workspace folders are stored wherever you choose and are not affected.

### macOS

**Requirements:** macOS on Apple silicon (ARM64).

1. Double-click `VoxSpindle-Studio-<version>-macos-arm64.zip` in the Finder to extract `VoxSpindle Studio.app`.
2. Move the app to a folder you choose, for example Applications.
3. Open `VoxSpindle Studio.app`.

Studio keeps its recent-project list (file locations and names only) in `~/Library/Application Support/VoxSpindle Studio/`. API keys you keep "Securely on this computer" are stored in the macOS Keychain.

#### macOS security

The app has a complete **ad-hoc signature**: macOS can check that none of its files were changed or damaged. It is **not signed with an Apple Developer ID and not notarized by Apple**, so macOS cannot verify who made it. The first time you open it, macOS blocks it and says it cannot verify the app.

- Open Studio only if you downloaded it from https://github.com/shadowonder/voxspindle/releases and the checksum matched.
- macOS lets you approve a single app you trust in **System Settings › Privacy & Security**, after the first attempt to open it. Apple explains this in [Open a Mac app from an unknown developer](https://support.apple.com/guide/mac-help/open-a-mac-app-from-an-unknown-developer-mh40616/mac). Follow your organization's policy; if it does not allow such apps, wait for a release signed with a Developer ID.
- Do not disable Gatekeeper or other macOS security features, and do not remove quarantine attributes with command-line tools.
- Pre-releases up to `0.1.0-dev.2` lack the app-level signature, and macOS reports them as "damaged". Use a newer release.

Developer ID signing and notarization require an Apple Developer Program membership and signing credentials; neither is currently provided or scheduled.

### Windows

**Requirements:** Windows 11 x64. Studio displays its interface with Microsoft Edge WebView2, which is part of Windows 11; it is not included in the ZIP. Windows 10 and Windows on ARM have not been tested.

1. In File Explorer, right-click `VoxSpindle-Studio-<version>-windows-x64.zip` and choose **Extract All…**. Choose a folder you can write to, for example your user folder; this creates the folder `VoxSpindle Studio`.
2. Open `VoxSpindle Studio\bin` and run `launcher.exe`. You can create a shortcut to it, for example on the desktop.

Keep the extracted `VoxSpindle Studio` folder together: `launcher.exe` needs the other files in `bin` and the `Resources` folder next to it. Do not run it from inside the ZIP without extracting.

Studio keeps its recent-project list (file locations and names only) in `%LOCALAPPDATA%\VoxSpindle Studio\`. API keys you keep "Securely on this computer" are stored in Windows Credential Manager under "VoxSpindle Studio".

#### Windows security

The executables are **not code-signed**. When you start `launcher.exe` the first time, Microsoft Defender SmartScreen may show "Windows protected your PC". Start Studio only if you downloaded it from https://github.com/shadowonder/voxspindle/releases and the checksum matched; SmartScreen then lets you choose **More info › Run anyway** for this app. Follow your organization's policy, and do not turn off SmartScreen or other Windows security features. Windows code signing is not currently provided or scheduled.

### Keyboard shortcuts

Save is **⌘S** or **Control-S** on macOS and **Ctrl+S** on Windows. The [Studio user guide](https://github.com/shadowonder/voxspindle/blob/main/docs/studio.md) lists all shortcuts.

## Library (SDK)

### Library requirements

- Node.js 26.x, version 26.14 or newer.
- An ES module project (`"type": "module"`, or `.mjs`/`.mts` files). The package has no CommonJS entry.
- TypeScript is optional. The package includes its declarations. Use `"module": "NodeNext"` and `"moduleResolution": "NodeNext"`.
- No other npm packages: the Library has no runtime dependencies, so it installs without network access.

### Install from the tarball

Install a release directly from its download URL:

```sh
npm install https://github.com/shadowonder/voxspindle/releases/download/v<version>/voxspindle-library-<version>.tgz
```

For example, for the stable release 0.1.0:

```sh
npm install https://github.com/shadowonder/voxspindle/releases/download/v0.1.0/voxspindle-library-0.1.0.tgz
```

This records the URL in your `package.json`, so later installs download the same release file.

Or put a downloaded `voxspindle-library-<version>.tgz` in your project (or anywhere on disk) and install it:

```sh
npm install ./voxspindle-library-<version>.tgz
```

```sh
pnpm add ./voxspindle-library-<version>.tgz
```

Either command records a `file:` dependency in your `package.json`, for example `"@voxspindle/library": "file:voxspindle-library-<version>.tgz"`. Keep the tarball with your project, or use an absolute path, so later installs find it.

Then import the single public entry point:

```ts
import { createVoxSpindle } from "@voxspindle/library";

const vox = await createVoxSpindle();
console.log(vox.services.list().map((provider) => `${provider.kind}: ${provider.implementationId}`));
await vox.close();
```

The installed package contains its own `README.md` with a quick start. The full SDK guide, API reference and provider documentation are in the `docs/` folder of the VoxSpindle repository: https://github.com/shadowonder/voxspindle/tree/main/docs (`sdk.md`, `api.md`, `providers.md`).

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
| macOS, Apple silicon (ARM64) | Provided. Built, verified and signature-checked automatically for every release; used and tested by people on macOS | Tested |
| Windows 11 x64 | Provided as a preview. Built and verified automatically for every release, and started for 30 seconds on a Windows Server 2025 build machine; not yet tested by people on a Windows desktop | Not tested |
| macOS Intel, Windows on ARM, Linux | Not provided | Not tested. The Library is plain Node.js code without native parts, but only macOS ARM64 has been verified. |

A release's version applies to all of its files, but the platforms have not been tested to the same extent: in a stable release the Windows Studio is still a preview.

## Versions and releases

| Kind | Version and tag | How it is made |
|---|---|---|
| Pre-release | `<base>-dev.<build>`, for example `0.1.0-dev.12`, tag `v0.1.0-dev.12` | Automatically for every change to the main branch, after all checks pass. Marked as a pre-release on GitHub. |
| Stable release | `<base>`, for example `0.1.0`, tag `v0.1.0` | Started explicitly by the maintainers. The first stable release is `0.1.0`. |

The Library package, the Studio app, the file names, the tag and the release all carry the same version. Published releases are never changed or replaced. Under semantic versioning a pre-release such as `0.1.0-dev.12` sorts before the stable `0.1.0`.

## License

VoxSpindle is licensed under the Apache License, Version 2.0. The Library package contains `LICENSE`. Studio contains `LICENSE` and `THIRD_PARTY_NOTICES.md` (the licenses of the Bun runtime, Electrobun and its helper tools, React and the other components it includes, and where to get the source code of the LGPL-licensed parts of Bun): on macOS in `VoxSpindle Studio.app/Contents/Resources/` (Finder shows them with **Show Package Contents**), on Windows in `VoxSpindle Studio\Resources\`. Both files are also in the repository.

## Building the release files yourself

From a source checkout with the pinned toolchain (`docs/development.md` in the repository), on macOS ARM64 or Windows x64:

```sh
pnpm install --frozen-lockfile
pnpm package:local
```

The Library tarball and the Studio ZIP for the computer you build on appear in `dist/releases/<version>/`, together with this page as `INSTALL.md`, a few example programs and `artifacts.json`. Packaging refuses a folder that is not empty; pass another empty folder as an argument for a second build. On macOS the app is ad-hoc signed like the release files.
