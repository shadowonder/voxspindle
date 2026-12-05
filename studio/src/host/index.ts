import Electrobun, { ApplicationMenu, BrowserView, BrowserWindow, Utils } from "electrobun/main";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createVoxSpindle } from "@voxspindle/library";
import { createEditorHost } from "./editor.ts";
import type { HostPlatform } from "./editor.ts";
import { createProjectIndex } from "./projects.ts";
import type { StudioRpc } from "../bridge/protocol.ts";

const smoke = process.env.VOXSPINDLE_STUDIO_SMOKE === "1";

// Machine-local credentials (M10): API keys entered in Studio are kept in the operating system's credential store (macOS
// Keychain, Windows Credential Manager, libsecret) through Bun's built-in `secrets`, never in the project file. The
// project stores only the reference `local:NAME`, which resolves on this computer alone. The smoke uses its own store name.
const credentialService = process.env.VOXSPINDLE_CREDENTIAL_SERVICE || (smoke ? "VoxSpindle Studio Smoke" : "VoxSpindle Studio");
const credentials: NonNullable<HostPlatform["credentials"]> = {
  async get(name) { return (await Bun.secrets.get({ service: credentialService, name })) ?? undefined; },
  async set(name, value) { await Bun.secrets.set({ service: credentialService, name, value }); },
  async delete(name) { await Bun.secrets.delete({ service: credentialService, name }); },
};

// Studio resolves `env:NAME` references from its own process environment and `local:NAME` from the credential store.
// Configurations only ever store the reference.
const secretResolver = {
  async resolve(ref: string) {
    const env = /^env:([A-Za-z_][A-Za-z0-9_]*)$/.exec(ref);
    if (env) return process.env[env[1]!] || undefined;
    const local = /^local:([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/.exec(ref);
    return local ? credentials.get(local[1]!) : undefined;
  },
};

const nativePlatform: HostPlatform = {
  async chooseConfigurationFile() {
    const [path] = await Utils.openFileDialog({ canChooseFiles: true, canChooseDirectory: false,
      allowsMultipleSelection: false, allowedFileTypes: "vox,json" });
    return path || undefined;
  },
  async chooseAudioFile() {
    const [path] = await Utils.openFileDialog({ canChooseFiles: true, canChooseDirectory: false,
      allowsMultipleSelection: false, allowedFileTypes: "wav,mp3,flac,ogg,opus,m4a,aac,aif,aiff,webm" });
    return path || undefined;
  },
  reveal(path) { Utils.showItemInFolder(path); },
  copyText(text) { Utils.clipboardWriteText(text); },
  credentials,
  async chooseFolder() {
    const [path] = await Utils.openFileDialog({ canChooseFiles: false, canChooseDirectory: true,
      allowsMultipleSelection: false });
    return path || undefined;
  },
  async confirm({ message, detail, confirm }) {
    const { response } = await Utils.showMessageBox({ type: "question", title: "VoxSpindle Studio", message, detail,
      buttons: [confirm, "Cancel"], defaultId: 1, cancelId: 1 });
    return response === 0;
  },
};

// The native smoke replaces OS dialogs with fixed answers so the renderer can drive the real UI unattended:
// folders resolve to the smoke folder (or a named subfolder) and file choices to the name the smoke announced.
const smokeFolder = smoke ? process.env.VOXSPINDLE_STUDIO_SMOKE_DIR || await mkdtemp(join(tmpdir(), "vox-studio-smoke-")) : "";
let smokeChoice = "";
const smokePlatform: HostPlatform = {
  async chooseConfigurationFile() { return smokeChoice ? join(smokeFolder, smokeChoice) : undefined; },
  async chooseAudioFile() { return smokeChoice ? join(smokeFolder, smokeChoice) : undefined; },
  async chooseFolder(purpose) {
    // Workspaces (M5): the folder the smoke announced, inside the smoke folder.
    if (purpose === "new-workspace" || purpose === "open-workspace") return join(smokeFolder, smokeChoice || "workspace");
    return purpose === "export-project" || purpose === "duplicate-project" ? join(smokeFolder, "shared") : smokeFolder;
  },
  async confirm() { return true; },
  reveal(path) { console.log(`Studio smoke: reveal requested for ${basename(path)}`); },
  copyText() { console.log("Studio smoke: copy path requested"); },
  credentials,
};

// The recent-project index lives in Studio's application data folder; the smoke uses a private one.
const dataFolder = smoke ? join(smokeFolder, ".studio-data")
  : process.env.VOXSPINDLE_STUDIO_DATA || join(Utils.paths.appData, "VoxSpindle Studio");
const host = createEditorHost({
  createLibrary: () => createVoxSpindle({ secretResolver }),
  platform: smoke ? smokePlatform : nativePlatform,
  send: (notice) => rpc.send.changed(notice),
  index: createProjectIndex(join(dataFolder, "projects.json")),
});
if (smoke) await mkdir(join(smokeFolder, "shared"), { recursive: true });

const captures = new Set<Promise<unknown>>();
let shutdown: Promise<void> | undefined;
let allowQuit = false;
function finish(exitCode = 0) {
  return shutdown ??= Promise.allSettled(captures).then(() => host.dispose()).then((released) => {
    allowQuit = true;
    if (smoke && released && exitCode === 0) console.log("VoxSpindle Studio editor smoke passed");
    Utils.quit(released ? exitCode : 1);
  }, () => {
    allowQuit = true;
    Utils.quit(1);
  });
}

/** Ask before discarding unsaved configuration edits. Resolves true when it is fine to close. */
let asking: Promise<boolean> | undefined;
function confirmDiscard(): Promise<boolean> {
  const label = host.unsavedLabel();
  if (!label || smoke) return Promise.resolve(true);
  return asking ??= nativePlatform.confirm({ message: `${label} has unsaved changes.`,
    detail: "Closing Studio discards them.", confirm: "Discard and close" }).finally(() => { asking = undefined; });
}

const rpc = BrowserView.defineRPC<StudioRpc>({
  // Native dialogs wait for the user; generation itself runs in the background and reports by notice.
  maxRequestTime: 30 * 60_000,
  handlers: {
    requests: { studio: (request) => host.dispatch(request) },
    messages: { workbenchDrafts: (value) => host.reportWorkbenchDrafts(value), characterDrafts: (value) => host.reportCharacterDrafts(value), smokeStep: (payload) => {
      if (smoke) console.log(`Studio smoke step: ${String(payload?.step).slice(0, 500)}`);
    }, smokeChoose: (payload) => {
      // A name relative to the smoke folder, never an absolute path or a parent reference.
      if (smoke && typeof payload?.fileName === "string" && !payload.fileName.startsWith("/") &&
        !payload.fileName.split(/[/\\]/).includes("..")) smokeChoice = payload.fileName;
    }, smokeCapture: (payload) => {
      // DOM snapshots (SVG) of representative screens, written next to the smoke's other output.
      if (!smoke || typeof payload?.name !== "string" || !/^[a-z0-9-]{1,64}$/.test(payload.name) || typeof payload.svg !== "string") return;
      const write = mkdir(join(smokeFolder, "screens"), { recursive: true })
        .then(() => writeFile(join(smokeFolder, "screens", `${payload.name}.svg`), payload.svg.slice(0, 20_000_000)));
      captures.add(write);
      void write.catch(() => {}).finally(() => captures.delete(write));
    }, smokeComplete: (payload) => {
      if (!smoke) return;
      console.log(`Studio smoke: ${payload?.detail ?? "no detail"}`);
      void finish(payload?.passed === true ? 0 : 1);
    } },
  },
});

const smokeQuery = smoke ? `?smoke=1&tts=${encodeURIComponent(process.env.VOXSPINDLE_STUDIO_SMOKE_TTS ?? "")}` +
  `&llm=${encodeURIComponent(process.env.VOXSPINDLE_STUDIO_SMOKE_LLM ?? "")}&secret=${encodeURIComponent(process.env.VOXSPINDLE_STUDIO_SMOKE_SECRET ?? "")}` +
  `&reference=${encodeURIComponent(process.env.VOXSPINDLE_STUDIO_SMOKE_REFERENCE ?? "")}` +
  `&shortReference=${encodeURIComponent(process.env.VOXSPINDLE_STUDIO_SMOKE_SHORT_REFERENCE ?? "")}` +
  `&mlxAudio=${encodeURIComponent(process.env.VOXSPINDLE_STUDIO_SMOKE_MLX_AUDIO ?? "")}` +
  `&referenceText=${encodeURIComponent(process.env.VOXSPINDLE_STUDIO_SMOKE_REFERENCE_TEXT ?? "")}` : "";
// The native application menu. On macOS, Command shortcuts reach the WebView's text controls only through menu items
// whose roles map to the standard responder actions (copy:, paste:, undo: …); without an Edit menu, ⌘C, ⌘V, ⌘X, ⌘A, ⌘Z
// and ⇧⌘Z do nothing. Roles keep editing native: clipboard, selection, undo history and input methods stay the
// system's. Quit goes through the existing unsaved-changes check (before-quit).
ApplicationMenu.setApplicationMenu([
  { submenu: [{ role: "about" }, { type: "divider" }, { role: "hide" }, { role: "hideOthers" }, { role: "showAll" }, { type: "divider" },
    { role: "quit" }] },
  { label: "File", submenu: [{ label: "Save", action: "save", accelerator: "s" }] },
  { label: "Edit", submenu: [{ role: "undo" }, { role: "redo" }, { type: "divider" }, { role: "cut" }, { role: "copy" }, { role: "paste" },
    { role: "pasteAndMatchStyle" }, { role: "delete" }, { role: "selectAll" }] },
  { label: "Window", submenu: [{ role: "minimize" }, { role: "zoom" }, { role: "toggleFullScreen" }, { type: "divider" }, { role: "bringAllToFront" }] },
]);

ApplicationMenu.on("application-menu-clicked", (event) => {
  if ((event as { data?: { action?: string } }).data?.action === "save") rpc.send.save({});
});

const window = new BrowserWindow({
  title: "VoxSpindle Studio",
  url: `views://studio/index.html${smokeQuery}`,
  frame: { x: 120, y: 80, width: 1280, height: 860 },
  navigationRules: JSON.stringify(["^*", "views://studio/index.html*"]),
  rpc,
});
let closingApproved = false;
window.on("will-close", (event) => {
  if (closingApproved || !host.unsavedLabel() || smoke) return;
  (event as { response?: { allow: boolean } }).response = { allow: false };
  void confirmDiscard().then((discard) => {
    if (!discard) return;
    closingApproved = true;
    window.close();
  });
});
window.on("close", () => { void finish(smoke ? 1 : 0); });
Electrobun.events.on("before-quit", (event) => {
  if (allowQuit) return;
  event.response = { allow: false };
  void confirmDiscard().then((discard) => { if (discard) void finish(smoke ? 1 : 0); });
});
