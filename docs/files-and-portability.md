# Files and portability

What VoxSpindle stores, where, and what to expect when you move, share, reopen or upgrade it. This applies to Studio and the SDK alike.

## Projects (`.vox` Configuration files)

A Project file holds one Configuration:

- services;
- Voices and Voice Presets;
- Director settings and Directing Instructions;
- Character attribute definitions;
- processing-step overrides;
- the reference recordings of reference voices.

It is a single file: copy it anywhere and the voices go with it.

- **Reference recordings** are embedded as prepared WAV audio, stored once per content hash and checked for integrity when the file is read. They are *not* encrypted: anyone with the file can extract them. Do not share a Project that contains recordings you may not share.
- **Credentials** are never stored in plain text. A service stores a *reference* (see [Credentials](#credentials)); only keys you explicitly keep "in the project file" are stored, encrypted with the project password (scrypt-derived key, AES-256-GCM).
- **Saving is atomic.** VoxSpindle refuses to overwrite a file that another program changed since it was opened, so concurrent edits are not silently lost.
- The binary layout of the file is an internal detail. Use Studio or the SDK (`vox.configurations.open`, `configuration.toJSON()`) to read it.

### Schema versions

| Schema | Written when | Notes |
|---|---|---|
| 3 | Ordinarily | The common format. Existing schema 3 Projects keep working without any upgrade. |
| 4 | The Project sets Directing Instructions | Adds only `director.instructions`. |
| 5 | A Preset turns off a Director permission | Adds only `presets[].director`. |

A Project is written in the lowest version that holds its content: remove the Directing Instructions and the disabled permissions and it is saved as schema 3 again. An older VoxSpindle that does not know schema 4 or 5 refuses such a file rather than misreading it (`VERSION`). You never need to upgrade a schema 3 Project for ordinary use.

Files from early development formats (a JSON file, or an older container) still open. They are upgraded in memory; saving over the original asks first (Studio) or needs `save(undefined, { upgrade: true })` (SDK). **Import Project…** in Studio or `vox.configurations.migrate(source, target)` writes an upgraded copy and leaves the original untouched.

### Retired Prompt Templates

Earlier versions let you edit Director's prompts as "Prompt Templates". That feature is retired: Director always uses its built-in prompts plus your Directing Instructions. An older Project that contains templates keeps them unchanged when saved, and they are never run. If a Director step was bound to a template, that step cannot run until the templates are removed: use **Remove retired templates** in **Director › Advanced** (SDK: `configuration.retirePromptTemplates()`), which makes the step use its built-in prompt.

## Credentials

| Kind | Reference | Where the value is | On another computer |
|---|---|---|---|
| On this computer (Studio default) | `local:NAME` | The operating-system credential store (macOS Keychain, Windows Credential Manager) of the computer where it was entered | Not available: enter the key again in **Services**. SDK applications cannot read these unless they implement their own resolver. |
| Environment variable | `env:NAME` | Not stored; read from the environment when a request is sent (Studio: its own environment; SDK: your `secretResolver`) | Define the same variable there |
| In the project file | `stored:NAME` | Encrypted inside the `.vox` file | Works with the project password |
| Your own scheme (SDK) | `scheme:name` | Wherever your `secretResolver` looks | Your application decides |

A Project whose keys are all `local:` or `env:` opens and saves without a password. A missing key is reported on the service and as a Director issue, not by silently skipping requests.

## Workspaces

A Workspace is a folder you choose:

```text
my-workspace/
├── workspace.json   Workspace identity, Characters and Casting, the last Project used
├── scripts/         one JSON file per saved Script
├── context.json     Director Context (when set)
├── runs/<id>/       saved audio runs: run.json, one WAV per part, output.wav
├── audio/           saved single-character speech
└── cache/speech/    reusable generated audio (safe to clear)
```

- Changes are written atomically when they happen. A damaged or newer `workspace.json` is refused, never reset.
- Any other file you put in the folder is left alone.
- Paths inside are relative, so you can move or copy the folder.
- A Workspace records which Project it was last used with, only for diagnostics. You can open it with another Project; VoxSpindle then reports every Character whose Voice or Preset that Project does not have and never substitutes one.
- **Transient Workspaces** (Studio's unsaved Script; `vox.workspaces.transient` in the SDK) live in memory. Their Characters, Context and audio are kept only if you save them into a Workspace.

### Scripts

Saved Scripts are JSON (`format: "voxspindle.script"`). A Script is version 1, or version 2 while a range carries Director direction. A revision number detects stale writes: saving an outdated copy of a Script is refused instead of overwriting newer work.

### Runs and historical audio

A run is a record of one generation: the plan it executed (text, actors, settings), each part's audio and status, and the assembled `output.wav` once every part finished. Runs are historical:

- Editing the Script or a Preset later does not change saved runs. Opening an old run plays the audio as it was generated, and Studio labels it when it no longer matches the current Script or Project.
- Regenerating a run creates a new take from that run's own plan.
- A partial run keeps its finished parts. Retrying generates only the missing ones.
- Deleting a Script keeps its runs; deleting a run removes its audio files.

The speech cache only speeds up generation. Clearing it loses no work.

## Moving a Project and its Workspaces to another computer

1. Copy the `.vox` file and the Workspace folders.
2. On the new computer, make sure the same TTS (and LLM) services are reachable at the endpoints the Project names, or update the endpoints in **Services**.
3. Re-enter keys that were kept "on this computer", or define the environment variables. Keys kept in the project file need only the password.
4. Open the Project, then **Open workspace…** for each folder.
5. Check **Settings › Problems** and the Workspace's warnings. For example, a model the new service does not have makes its Voices not ready.

Generated audio is ordinary WAV and plays anywhere.
