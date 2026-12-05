# Troubleshooting

Common problems in Studio and the SDK, what the messages mean, and what to do. Messages are quoted as VoxSpindle shows them. SDK error codes are in brackets.

A **failure** stops an operation: nothing is generated, or a run is incomplete. A **diagnostic** or **warning** is information that does not block anything, for example a Director detail a voice cannot express. Readiness checks (Studio's ready labels and problem lists; `speech.check`, `scripts.check` and `director.readiness` in the SDK) report problems before anything is sent.

## Services

**"Cannot reach http://… (…)"** [`UNAVAILABLE`]

The TTS or LLM service is not running, or the endpoint is wrong.

1. Start the service. VoxSpindle never starts or installs it.
2. Check the **Endpoint URL**. OpenAI-style servers usually end in `/v1`; CosyVoice uses the server root.
3. Use **Test connection** in Services (SDK: `configuration.services.test(id)`). It only checks connectivity.

**"… did not finish within N s. The remote outcome is unknown; the request was not retried."** [`TIMEOUT`]

Long text on slow hardware can exceed the timeout. Raise **Timeout (seconds)** under the service's **Advanced** (SDK: `timeoutMs`, up to one hour). The service may still have finished the work. VoxSpindle does not retry, to avoid duplicate billing.

**HTTP 401 or 403, "Check the service credential."** [`PROVIDER`]

The key is wrong, expired or missing permissions. Enter it again in **Services**.

**HTTP 404, "Check the endpoint URL" or "Check the model name."** [`PROVIDER`]

The path or model does not exist on that server. Use **Discover** to see the models it lists.

**"Credential reference "env:NAME" did not resolve to a value"** [`DEPENDENCY`]

- **Studio:** the environment variable is not visible to the app. Apps opened from the Finder usually do not see variables set in a terminal profile. Choose **Securely on this computer** instead.
- **SDK:** pass a `secretResolver` that handles the reference. See [Credentials](sdk.md#credentials-in-your-own-application).

**A key "kept on this computer" is missing after moving a Project**

Keys kept on this computer stay in that computer's Keychain. Enter the key again in **Services** on the new computer. See [Files and portability](files-and-portability.md#credentials).

**"… is not loaded on the MLX Audio server"** [`DEPENDENCY`]

VoxSpindle never asks MLX Audio to load or download a model. Load the model in the MLX Audio server yourself, then try again.

## Voices and Presets

**A setting is refused, for example "Unsupported generation parameter "speed" for Qwen3-TTS 1.7B CustomVoice"** [`VALIDATION`]

You set a Voice Prompt or parameter the model does not accept. Remove it, or use a voice on a model that supports it. Settings you choose are always checked strictly. See the capability table in [Providers](providers.md#model-capabilities).

**The Voice Prompt field is greyed out**

The model does not accept instructions; Qwen3-TTS Base and Kokoro are examples. This is a model limit, not an error.

**A recording cannot be used: "This audio cannot be used", too short, too long, or silent**

Select a part that meets the model's limits (Qwen3-TTS Base: 3–30 seconds of one speaker). MP3, FLAC, OGG/Opus, M4A and AIFF need FFmpeg: install it (for example `brew install ffmpeg`) and restart Studio, or convert the recording to WAV.

**A cloned voice sounds wrong**

The **Reference transcript** must be exactly what the selected audio says. Re-check it after trimming.

## Director

**Director shows *Not configured***

Open **Director**. It lists what is missing, usually an LLM service or a model. In the SDK, read `configuration.director.readiness().issues`. Readiness uses local facts only, so a service that is down still shows as *Ready* until analysis runs.

**"Director analysis failed: …"**

Analysis stopped at the step named in the message. Common causes:

- the LLM service is unreachable, or the key is wrong (see [Services](#services));
- the answer was cut off; raise **Maximum tokens** under **Director › Advanced**;
- the model returned something that does not match the required structure: segments that do not cover the text, unknown references, or a missing direction for a line.

VoxSpindle does not silently retry, and your Script, actors, Casting and Context are unchanged. Try again, try a more capable model, or continue manually. Small details the model gets wrong (for example an unknown pace value) are dropped with a diagnostic and do not fail the analysis. No model identifies every speaker correctly; review the result.

**Generation waits for Director's proposals: "Resolve and apply the Director's Characters, or explicitly dismiss its unapplied proposals before generating."**

Open the Director panel (**▾**), then either **Apply** the new Characters or choose **Dismiss proposals**.

## Generating speech

**"Could not generate: The plan is not ready: No default narration target; choose a Voice Preset or Voice for the Script — part 1 "…", and N more parts"** [`VALIDATION`]

Some text has no actor and the Script has no narrator. Choose a **Narrator** in the actor bar; Studio highlights it with "Needed to generate". After a Director analysis, this needs no new analysis. In the SDK: `vox.scripts.update(script, { narrator: { presetId } })`.

**A Character's lines are underlined in wavy lines / "unresolved Casting"**

That Character has no actor. Assign one under **▾ › Casting** or in **Workspace › Characters & Casting**. SDK: `workspace.characters.assign(id, { presetId })`.

**A Preset or Voice is "unavailable"**

The Script or Casting refers to an actor that is not in the open Project, for example after opening a Workspace with another Project. Assign an existing actor. VoxSpindle never substitutes one silently.

**"There is nothing to speak in this text" or "The Script has nothing to speak"** [`VALIDATION`]

The text, or everything that is not omitted, has no letters or digits. Punctuation such as "……" on its own is never sent to a speech service.

**"N of M parts generated. One part could not be completed."**

This is a partial failure. Finished parts are kept. **Details** shows why each part failed, usually a service error or timeout. Fix the cause, then use **Retry failed parts**, which generates only the missing parts. **Preview finished parts** plays what exists so far. SDK: `workspace.director.execute({ run })`. If the Script changed in the meantime, Studio offers **Generate again**, which reuses every unchanged part.

**Director's emotion or pacing is not audible**

The actor's model may not support that control. Qwen3-TTS CustomVoice takes instructions but not speed; Kokoro takes speed but not instructions; Qwen3-TTS Base takes neither. The Preset may also have the Director permission turned off. Such details are skipped as diagnostics, not errors. Even supported instructions are guidance; models do not follow every one.

## Saving

**The Project "changed on disk"** [`CONFLICT`]

Another program (or another copy of the Project opened elsewhere) changed the `.vox` file after you opened it. VoxSpindle will not overwrite it. Use **Save As…** to keep your version in a new file, or reopen the file.

**A Script cannot be saved because of a newer revision** [`CONFLICT`]

The Script was saved elsewhere in the meantime. Reopen it from **Scripts**, or save your version as a new Script.

**"A password is required" / "The password is incorrect…"** [`LOCKED`]

The Project keeps keys inside the file. Enter its password. Passwords are 8 to 1,024 characters. A forgotten password cannot be recovered by VoxSpindle.

**A Workspace or Script file is listed with a problem**

The file is damaged or was written by a newer VoxSpindle. It is never deleted or reset automatically. Restore it from a backup, or use a newer version.

## Installing and launching

**macOS does not open VoxSpindle Studio**

The app is not signed with an Apple Developer ID or notarized, so macOS blocks the first start until you approve it. See [macOS security](distribution.md#macos-security). Do not disable Gatekeeper or other macOS protections.

**macOS says "VoxSpindle Studio" is damaged and can't be opened**

Pre-releases up to `0.1.0-dev.2` lack the app-level signature. Delete that app and download a newer release. If a newer release shows this, check the download's checksum; the file may be incomplete.

**Windows shows "Windows protected your PC"**

The executables are not code-signed. See [Windows security](distribution.md#windows-security).

**Nothing happens, or an error appears, when starting `launcher.exe` on Windows**

- Extract the whole ZIP first, and start `launcher.exe` from the extracted `VoxSpindle Studio\bin` folder. It needs the other files in `bin` and the `Resources` folder.
- Studio needs Microsoft Edge WebView2, which is part of Windows 11. On other Windows versions, install the WebView2 Runtime from Microsoft.
- Windows support is a preview and has not yet been tested by people on a Windows desktop. Please report what you see.

**The app does not start on an Intel Mac, Windows on ARM or Linux**

Studio is provided for macOS on Apple silicon and Windows x64 only.

**`npm install` warns about an unsupported engine, or the import fails**

The Library needs Node.js 26.14 or newer in the 26.x series. Check with `node --version`.

**`ERR_REQUIRE_ESM`, or "Cannot use import statement outside a module"**

The package is ES modules only. Use `import`, and `"type": "module"` in your `package.json` or `.mts` files.

**TypeScript cannot find the types**

Use `"module": "NodeNext"` and `"moduleResolution": "NodeNext"` (or `"Bundler"`), and import only `@voxspindle/library`.

**`npm install` of the Library tarball fails**

Check the path and the checksum (`shasum -a 256 -c SHA256SUMS`). The package has no dependencies, so it installs offline.

## Still stuck

In the SDK, log the error's `code`, `operation`, `message`, `issues` and `status`. These fields never contain credential values. When reporting a problem, include them along with your OS, Node.js and VoxSpindle versions and the provider and model. Do not include keys or private recordings.
