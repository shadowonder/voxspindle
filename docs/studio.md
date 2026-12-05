# VoxSpindle Studio user guide

VoxSpindle Studio is a desktop app for turning text into speech with several voices. You set up voices once in a **Project**, paste or write a **Script**, choose which voice reads each part, and generate audio. An optional **Director** can read the text for you and suggest who speaks each line.

Studio does not include speech or language models. It connects to speech (TTS) and language-model (LLM) services that you run yourself or use online; see [What you need](#what-you-need).

- [Get started](#get-started)
- [Set up voices](#set-up-voices)
- [Write and voice a Script](#write-and-voice-a-script)
- [Use Director](#use-director)
- [Workspaces, saved audio and Characters](#workspaces-saved-audio-and-characters)
- [Saving and keyboard shortcuts](#saving-and-keyboard-shortcuts)
- [Credentials and moving Projects](#credentials-and-moving-projects)

## Get started

### What you need

- A Mac with Apple silicon (macOS ARM64), or a Windows 11 x64 PC (Windows support is a preview; see [platform status](distribution.md#platform-status)).
- At least one running **TTS service** that VoxSpindle supports, for example a local Qwen3-TTS server or the MLX Audio server with Kokoro. See [Providers and capabilities](providers.md) for supported services and what each model can do.
- Optional: an **LLM service** for Director, such as OpenAI or a local OpenAI-compatible server. Writing, choosing voices and generating speech work without it.
- Optional: [FFmpeg](https://ffmpeg.org/) if you want to use MP3, FLAC, OGG/Opus, M4A or AIFF recordings for reference voices. WAV recordings need nothing extra.

### Install and open Studio

1. From the [Releases page](https://github.com/shadowonder/voxspindle/releases), download the Studio ZIP for your computer (and `SHA256SUMS`): `VoxSpindle-Studio-<version>-macos-arm64.zip` for a Mac, `VoxSpindle-Studio-<version>-windows-x64.zip` for Windows. You do not need the Library package to use Studio.
2. Check the download as described in [Check a download](distribution.md#check-a-download).
3. **macOS:** double-click the ZIP to extract `VoxSpindle Studio.app`, move it to a folder of your choice (for example Applications) and open it.
   **Windows:** right-click the ZIP, choose **Extract All…**, then run `VoxSpindle Studio\bin\launcher.exe` from the extracted folder. Keep the folder together.

There is no installer, setup wizard or automatic update. To update later, replace the app or folder with a newer one. Your Projects and Workspaces are separate files and folders and are not affected. To remove Studio, delete the app or folder.

The macOS app is not signed with an Apple Developer ID and not notarized, and the Windows executables are not code-signed, so the system asks you to confirm the first start. See [macOS security](distribution.md#macos-security) and [Windows security](distribution.md#windows-security); do not turn off system security features.

### Projects and Workspaces

Studio keeps two kinds of things apart:

| | **Project** (Configuration) | **Workspace** |
|---|---|---|
| What it holds | Services, Voices, Presets (actors), Director settings | Scripts, Characters and their Casting, Director Context, saved audio |
| Stored as | One `.vox` file you can copy and share | A folder you choose |
| Saving | **Save** (⌘S) | Changes are written to the folder at once; Scripts are saved with **Save** |
| Needed for | Everything | Keeping Scripts and audio between sessions |

One Project can be used by many Workspaces. A Workspace only reads the Project; it never changes it.

Studio opens in the **Project Manager**:

- **New Project…**: enter a name and description, then choose a folder; `.vox` is added to the file name.
- **Open Project…**: open an existing `.vox` file.
- **Import Project…**: copy a Project from an older VoxSpindle version into a new file in the current format.
- **Recent projects**: reopen, show in Finder, copy the path, or remove from the list (the file is never deleted).

When a Project is open, the left side shows two groups:

- **Configuration**: **Services**, **Voices**, **Director** and **Settings**.
- **Workspace runtime**: **Script** (where you start) and **Workspace**.

The bar at the top shows the Project's name and saved state and lets you switch Projects.

## Set up voices

### Services

Open **Services** and choose **+ Add service**.

1. **Family**: *Text to speech (TTS)* for voices, *Language model (LLM)* for Director.
2. **Implementation**: the API the service speaks. **Detect** looks at the endpoint (read-only) and recommends one; choose **Use** to accept it.
3. **Endpoint URL**: for example `http://localhost:8000/v1` for a local Qwen3-TTS server.
4. **Default model**: for example `Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice`.
5. **Authentication**: *None (local service)*, *API key / bearer token*, *Custom header* or *User name and password*. For keys, choose where to keep them under **Keep the credential** (see [Credentials](#credentials-and-moving-projects)).
6. **Save service**, or **Save & test connection**.

**Test connection** checks that the service answers. **Discover** lists the models it offers and what each can do: built-in speakers, reference voices, Voice Prompt support. **List voices** asks the service for a model's voices where it can. Nothing is generated by these checks. Under **Advanced** you find the service ID, the **Timeout (seconds)** (default 300; long texts on slow hardware can take minutes) and **Provider options**.

### Voices

Open **Voices**. Its tabs are **Voices**, **Presets** and **Voice Lab**.

A **Voice** is *who* speaks: a service, a model and either a built-in speaker or a reference recording.

- **Add built-in speaker**: pick a TTS service, a model and one of its speakers. Studio lists the speakers the model is known to have or that the service listed; you can also type a speaker ID.
- **Create voice from recording**: opens the Voice Lab (below).
- Voice attributes (gender, apparent age, accent, timbre…) are optional descriptions for you and for Director's voice matching. They are never sent to the speech service.
- Each editor has a quick preview: type text and choose **Generate demo**. Nothing is saved by a demo.

### Presets (actors)

A **Preset** is *how* a Voice is used: it is the "actor" you assign to text.

- **New preset (automatic)** creates a complete preset from a voice that has none yet, without generating audio. **Add a preset manually** opens an empty one.
- **Speaks with**: the Voice. Its service, model and speaker are shown read-only; change them on the Voice.
- **Voice Prompt**: a delivery instruction such as "Calm, warm storytelling voice." It is available only when the model accepts instructions (for example Qwen3-TTS 1.7B CustomVoice) and greyed out otherwise.
- **Generation parameters**: for example `language` (Qwen3-TTS) or `speed` (Kokoro). Settings the model does not accept are refused with an explanation.
- **Advanced · Director**: "Director may add emotional instructions" and "Director may change speaking speed". Both are on by default and only matter when the model supports that control. Turn one off to keep this preset's delivery fixed.

### Voice Lab: reference voices

Use the Voice Lab to clone a voice from a recording with a model that supports it, such as Qwen3-TTS Base. Use only recordings you have the right to use.

1. **Choose audio file…** with one speaker and little background noise. A few clean seconds work best.
2. Set **Start (s)** and **End (s)** to select the part to use, and optionally normalize the level. Studio prepares the selection for the chosen model (for Qwen3-TTS Base: 24 kHz mono WAV, 3–30 seconds).
3. Choose the TTS service and the cloning model. Studio looks for models that clone voices on your services.
4. Enter the **Reference transcript**: exactly what is said in the selected audio. This is not the text you want spoken.
5. Type demo text and **Generate demo**. Compare earlier demos under **Earlier demos (compare)**.
6. **Save as a voice**. The prepared recording is stored inside the Project file, so the voice travels with it.

Nothing from the Voice Lab enters the Project until you save the voice.

### Settings

**Settings** has the Project's name and description, **Save**, **Save As…**, **Duplicate…**, **Export…** and **Close Project**, and a list of **Problems** (for example a preset whose voice no longer exists). Under **Advanced** you find the file format, the **TTS service for New Preset**, and **Password protection** (see below).

## Write and voice a Script

Open **Script**. The Script Workbench is one editable text area with colored highlights that show who speaks each part.

### Write

- Paste or type text. Line breaks and blank lines are kept exactly. Copy, paste, undo and redo work as in any Mac text field.
- You can write before you have a Workspace: the header shows **Unsaved · in memory** until the Script is saved.
- The status line under the actor bar shows either how much text is selected or the **Active sentence** (the sentence containing the cursor). Moving the pointer over the text highlights the sentence under it; the active sentence keeps an outline.

### Choose voices

The **actor bar** across the top lists your Presets as colored actors, with a **Narrator** selector at the left.

- **Narrator**: the actor for all text that has no other actor. It is needed before generating if any text is unassigned.
- **Assign an actor to a sentence**: click in the sentence, then click an actor in the bar.
- **Assign an actor to any text**: select the text (a word, half a sentence or several paragraphs), then click an actor in the bar.
- **Right-click** the text for the actor menu. It applies to the selection under the pointer, or otherwise to the sentence under the pointer. The menu shows the **Current** actor and offers:
  - the other actors;
  - **Default narration**, which removes the assignment;
  - **Omit** (the text stays but is not spoken) and **Restore speech**;
  - **Generate selection** and **Regenerate selection**;
  - a pause after the text in milliseconds (**Pause after**);
  - **Copy** and **Cut**.
  
  Shift-right-click opens the normal text-editing menu instead. Option-Enter opens the actor menu for the selection or active sentence.
- Assigned text gets the actor's color. Omitted text is struck through. A wavy underline marks text whose Character has no actor yet.
- To change an assignment, assign another actor to the same text. Only the text you select changes.
- **↶** and **↷** undo and redo actor changes (text undo stays in the text area).

### Generate and play

- **Generate** creates audio for the whole Script. Progress is shown; **Cancel** stops it.
- **▶ Play** plays the result; **Export…** saves it as a WAV file.
- **Regenerate** makes a new take of the current audio; **Regenerate selection** (right-click) redoes only the selected part.
- **Pacing** sets the pauses: Sentence (default 0 ms), Speaker change (400 ms), Paragraph (700 ms) and Technical join (120 ms). **Restore defaults** clears your values. **Boundary overrides** lists pauses you set on specific places.
- Parts that were generated before with the same text and settings are reused, so generating again after a small change is quick.
- Text with no letters or digits (for example "……") is never sent to the speech service.

If some parts fail, Studio keeps the finished ones and shows "N of M parts generated". **Retry failed parts** generates only the missing parts. **Details** lists each failed part and why. **Preview finished parts** plays what exists so far.

### Scripts panel and first save

**Scripts** opens a panel with **+ New Script**, the Scripts and **Saved audio runs** of the current Workspace, and **Open Workspace…**.

**Save** (⌘S) on an unsaved Script asks where to keep it: **Choose existing Workspace…** or **Create Workspace in folder…**. The Script, its Characters and Director Context, and the audio you already generated are saved there without generating again. If the Workspace already contains a conflicting Script, Character or Context, Studio asks first and then saves copies of the conflicting Script and Characters and keeps the Workspace's existing Context; nothing is overwritten. If you cancel, your draft and audio stay open. After the first save, **Save** saves the Script and its current audio to that Workspace.

## Use Director

Director is optional. It reads the Script with a language model, finds who speaks each line, proposes Characters and actors, and adds emotion and pacing where the voices support it.

### Turn it on

Open **Director** in the Configuration group:

1. Switch **Director is on**.
2. Choose the **LLM service** and optionally a **Model** (empty uses the service's default model).
3. When it shows **✓ Ready**, you are done. If it shows what is missing, follow the links.

**Advanced** has Temperature, Maximum tokens, Top P, Reasoning, **Directing Instructions** (your guidance for the whole work, for example "Keep the narration unhurried"), **Restore defaults**, **Processing steps** (alternative implementations for individual steps) and **Character attributes** (the attributes Characters can have in this Project, such as gender or age). Ordinary use needs none of these.

Analysis sends several requests to the LLM service. Online services charge for them.

### Analyse a Script

The **Director** button in the Script header shows its state: **Off**, **Not configured**, **Ready**, **Analysing…** or **Failed**. When it is ready, one click analyses the Script; otherwise it opens Director settings.

- You do not need a narrator to analyse.
- Your own actor choices are kept. Director only fills in the rest.
- Director never leaves text out unless you allow it under **▾ › Analysis options**.

The **▾** button opens the Director panel:

- **New Characters**: each one shows the proposed actor. Change the actor or match the Character to an existing one if needed, then **Apply** it, or **Apply all**. Applying adds the Characters to Casting and voices their lines. **Dismiss proposals** discards them. Generation waits until proposals are applied or dismissed.
- **Proposed Director Context**: notes about the work that Director suggests remembering. **Accept** or **Reject**; nothing is stored without your approval.
- **Analysis options**: **Replace my manual actor choices**, and **Allow reversible omissions (only where Directing Instructions ask)**. Then **Analyse with these options**.
- **Casting**: the actor of each Character. Changing it affects every Script in the Workspace.
- **Director Context**: shared notes about the work (text or JSON) that Director reads in later analyses. **Update Context** or **Clear**.
- **Diagnostics**: what each step did.

### After analysis

- **Choose a narrator** if Studio highlights the Narrator selector with "Needed to generate". The analysis is kept; choosing one needs no new analysis.
- **Change actors freely.** Use the actor bar, right-click or Casting. Director's performance notes stay with the text and are applied to whichever actor speaks it. No new analysis or LLM request is needed.
- **Generate** as usual.

Different speech models support different performance controls:

| | Emotion and delivery instructions | Speaking speed |
|---|---|---|
| Qwen3-TTS 1.7B CustomVoice | Yes | No |
| Qwen3-TTS Base (reference voices) | No | No |
| Kokoro (MLX Audio) | No | Yes |

Director adds only what the current actor's model supports and its Preset allows. Anything else is skipped silently and never blocks generation. Settings you entered yourself (a Voice Prompt or parameter) are checked strictly and reported if the model cannot use them. No model performs every instruction exactly as written.

If analysis fails, the message starts with "Director analysis failed:". Your text, actors and Context are unchanged; you can continue manually or try again. Errors when generating start with "Could not generate:". See [Troubleshooting](troubleshooting.md).

## Workspaces, saved audio and Characters

Open **Workspace**. Its tabs are **Workspace** and **Characters & Casting**.

**Workspace tab**

- **Create workspace in a folder…** or **Open workspace…**. When one is open: **Open another…** and **Close workspace**.
- **Speech runs**: the saved audio of your Scripts with status, number of parts and duration. **Play**, **Open** (back into the Script page), **Show in folder** and delete.
- Opening an older run plays the audio as it was generated. If the Script or Project changed since, Studio says so; **Generate** creates audio for the current Script, while **Regenerate saved run** redoes the old one.
- **Speech cache**: how much generated audio is kept for reuse. It is bounded automatically.
- **Saved speech**: single-character previews you kept (below).
- If the Workspace was last used with another Project, Studio warns you to check the Characters' voices.

**Characters & Casting tab**

- Add, edit and delete Characters: name, aliases, description and the attributes defined for the Project.
- **Speaks with**: the Character's Voice or Preset. Nothing is chosen automatically.
- **Speak**: type a line and generate it with the Character's voice. Keep a preview with **Save to workspace**; otherwise it is discarded.

Deleting a Script keeps its saved audio. Removing a Workspace from Studio never deletes its folder.

## Saving and keyboard shortcuts

| Shortcut | Action |
|---|---|
| ⌘S or Control-S on macOS; Ctrl+S on Windows | Save what you are working on: the Project on Services, Voices, Director and Settings pages; the Script on the Script page (first save asks for a Workspace); open Character edits on Workspace pages. Voice Lab audio is saved only with **Save as a voice**. |
| Option-Enter | In the Script text: open the actor menu for the selection or active sentence. |
| ⌘Z / ⇧⌘Z (Windows: Ctrl+Z / Ctrl+Shift+Z) outside the text area | Undo / redo actor changes. In the text area, they undo text edits. |
| Escape | Close the actor menu or a dialog. |
| ⌘C, ⌘X, ⌘V, ⌘A (Windows: Ctrl+C, Ctrl+X, Ctrl+V, Ctrl+A) | Standard editing. |

Pressing Save again while a save or dialog is open does nothing. Changes made in a Workspace (Characters, Casting, Context, runs) are written immediately; the Project needs Save.

Studio asks before closing or switching with unsaved changes (**Save**, **Discard** or **Cancel**).

## Credentials and moving Projects

When a service needs a key, choose under **Keep the credential**:

| Option | Where the key is | Moving the Project to another computer |
|---|---|---|
| **Securely on this computer (recommended)** | The macOS Keychain, or Windows Credential Manager. The Project file stores only a reference. | Enter the key again on the other computer. |
| **In the project file, encrypted with a project password** | Inside the `.vox` file, encrypted. | Works anywhere with the password. Anyone with the file and password can use the key. |
| **From an environment variable** | Not stored; Studio reads the variable you name (for example `OPENAI_API_KEY`) when it calls the service. | Set the variable on the other computer. Apps opened from the Finder or File Explorer may not see variables defined only in a terminal session or profile. |

Password protection is optional. A Project without keys stored in its file opens and saves without a password. Set or change the password in **Settings › Advanced › Password protection**. Never type keys into the endpoint URL.

To move or share a Project, copy its `.vox` file: Services, Voices, Presets and reference recordings go with it. Workspace folders can be moved too. Open them with **Open workspace…** and the matching Project. More details: [Files and portability](files-and-portability.md).

Studio remembers recent Projects (file locations and names only) in `~/Library/Application Support/VoxSpindle Studio/` on macOS and `%LOCALAPPDATA%\VoxSpindle Studio\` on Windows.
