import { flushSaves, saveKeyOwner } from "./save.ts";
import { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Electroview } from "electrobun/view";
import { createStudioClient, StudioError } from "../bridge/client.ts";
import type { PreviewTarget, Request, Snapshot, StudioRpc, Take } from "../bridge/protocol.ts";
import { ErrorBox, Field, FileNameDialog, Modal, PasswordDialog, blobUrl, message } from "./common.tsx";
import type { Call, FormDraft, Problem, Section } from "./common.tsx";
import type { CharacterForm } from "./workspace.tsx";
import { DirectorPanel, directorLabel } from "./director.tsx";
import { PresetsPanel, ServicesPanel } from "./editors.tsx";
import { TakeRow } from "./preview.tsx";
import { CharactersPanel, WorkspacePanel } from "./workspace.tsx";
import { WorkbenchPanel } from "./workbench.tsx";
import type { Player } from "./preview.tsx";
import { VoiceLabPanel, VoicesPanel } from "./voices.tsx";
import { ProjectBar, ProjectManager, SettingsPanel } from "./projects.tsx";
import type { ProjectActions } from "./projects.tsx";
import { runWorkbenchSmoke } from "./workbench-smoke.ts";
import "./studio.css";

const saveListeners = new Set<() => void>();
const listeners = new Set<(value: unknown) => void>();
const rpc = Electroview.defineRPC<StudioRpc>({
  // Native dialogs wait for the user. Generation and prompt tests run in the Host; generation reports by notice.
  maxRequestTime: 30 * 60_000,
  handlers: { messages: { save: () => { for (const save of saveListeners) save(); }, changed: (value) => { for (const listen of listeners) listen(value); } } },
});
new Electroview({ rpc });
const query = new URLSearchParams(location.search);

type Dialog =
  | { kind: "unsaved"; label: string; retry: (discard: boolean) => Promise<void> }
  | { kind: "newProject" }
  | { kind: "file"; purpose: "saveAs" | "export" | "duplicate"; done?: (saved: boolean) => void }
  | { kind: "exportAudio"; take: Take }
  | { kind: "unlock"; fileName: string }
  | { kind: "password"; then?: () => void; cancel?: () => void }
  | { kind: "upgrade"; done: (saved: boolean) => void };

/** One shared audio element. Audio bytes are fetched from the Host on first play and kept as blob URLs. */
function usePlayer(call: Call, session: string | undefined) {
  const element = useRef<HTMLAudioElement | null>(null);
  const urls = useRef(new Map<string, string>());
  const [current, setCurrent] = useState<string>();
  const ownership = useRef(session); ownership.current = session;
  const playback = useRef(0);
  // Audio belongs to its project: switching projects stops playback and releases every blob.
  useEffect(() => () => {
    playback.current++;
    element.current?.pause();
    element.current?.removeAttribute("src");
    element.current?.load();
    for (const url of urls.current.values()) URL.revokeObjectURL(url);
    urls.current.clear();
    setCurrent(undefined);
  }, [session]);
  /** Play Host audio by key; bytes are fetched once and kept as a blob URL for this project. */
  async function playAudio(key: string, load: () => Promise<{ mimeType: string; data: string }>) {
    const owner = ownership.current;
    const request = ++playback.current;
    const audio = element.current!;
    let url = urls.current.get(key);
    if (!url) {
      const data = await load();
      if (owner !== ownership.current || request !== playback.current) return;
      url = blobUrl(data);
      urls.current.set(key, url);
    }
    if (audio.src !== url) audio.src = url;
    setCurrent(key);
    try { await audio.play(); } catch (cause) {
      // A later Play, Pause or session cleanup owns the element now. Its interruption is not a playback failure.
      if (owner !== ownership.current || request !== playback.current) return;
      throw cause;
    }
  }
  const play = (take: Take) => playAudio(take.id, async () => (await call("audioData", { take: take.id })).result);
  return { element, current, play, playAudio, pause: () => { playback.current++; element.current?.pause(); } };
}

/**
 * M10 navigation: product functions, not SDK components. Each entry owns related views (`Section` values) that open
 * inside it as tabs; older view names still route to their owner.
 */
const groups: { label: string; testid: string; entries: [Section, string][] }[] = [
  { label: "Configuration", testid: "nav-configuration", entries: [["services", "Services"], ["voices", "Voices"], ["director", "Director"], ["settings", "Settings"]] },
  { label: "Workspace runtime", testid: "nav-runtime", entries: [["script", "Script"], ["workspace", "Workspace"]] },
];
const ownerOf = (view: Section): Section => ({ presets: "voices", lab: "voices", attributes: "director", modules: "director", prompts: "director",
  overview: "settings", characters: "workspace", speech: "script", preview: "script" } as Partial<Record<Section, Section>>)[view] ?? view;
const tabs: Partial<Record<Section, [Section, string][]>> = {
  voices: [["voices", "Voices"], ["presets", "Presets"], ["lab", "Voice Lab"]],
  workspace: [["workspace", "Workspace"], ["characters", "Characters & Casting"]],
};

function NewProjectDialog({ onSubmit, onCancel }: { onSubmit: (input: { name: string; description: string; fileName: string }) => Promise<void>; onCancel: () => void }) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [fileName, setFileName] = useState("");
  const [touched, setTouched] = useState(false);
  const [error, setError] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  const suggested = name.trim().replace(/[/\\:]/g, "-").replace(/^\.+/, "") || "project";
  return <Modal title="New project" testid="new-project-dialog" onCancel={onCancel}>
    <form onSubmit={async (event) => {
      event.preventDefault();
      setBusy(true);
      try { await onSubmit({ name: name.trim(), description, fileName: (touched ? fileName : suggested).trim() }); }
      catch (cause) { setError(message(cause)); } finally { setBusy(false); }
    }}>
      <Field label="Project name"><input value={name} data-testid="new-name" onChange={(event) => setName(event.target.value)} /></Field>
      <Field label="Description"><textarea rows={2} value={description} data-testid="new-description" onChange={(event) => setDescription(event.target.value)} /></Field>
      <Field label="File name" hint="You choose the folder next. “.vox” is added. Director starts disabled.">
        <input value={touched ? fileName : suggested} data-testid="new-filename" onChange={(event) => { setTouched(true); setFileName(event.target.value); }} /></Field>
      <ErrorBox error={error} />
      <div className="actions">
        <button type="submit" data-testid="new-submit" disabled={busy || !name.trim()}>{busy ? "Waiting for folder…" : "Choose folder and create"}</button>
        <button type="button" className="secondary" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  </Modal>;
}

function Studio() {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [section, setSection] = useState<Section>("script");
  const [selection, setSelection] = useState<Partial<Record<Section, string | undefined>>>({});
  const [managerOpen, setManagerOpen] = useState(false);
  const [dialog, setDialog] = useState<Dialog>();
  const [banner, setBanner] = useState<{ kind: "info" | "error"; text: string; issues: StudioError["issues"] }>();
  const [connectionError, setConnectionError] = useState<string>();
  const [client] = useState(() => createStudioClient((request: Request) => rpc.request.studio(request), setSnapshot));
  const call: Call = (op, args) => client.call(op as never, args) as Promise<any>;
  const [playing, setPlaying] = useState(false);
  const session = snapshot?.project?.session;
  // Drafts belong only to this opening of this workspace, and survive page/record navigation.
  const characterDrafts = useMemo(() => new Map<string, FormDraft<CharacterForm>>(), [session, snapshot?.project?.workspace?.opening]);
  const hasCharacterDrafts = () => [...characterDrafts.values()].some(({ form, pristine }) => JSON.stringify(form) !== pristine);
  const reportCharacterDrafts = () => {
    const opening = snapshot?.project?.workspace?.opening;
    if (opening) rpc.send.characterDrafts({ opening, dirty: hasCharacterDrafts() });
  };
  const player = usePlayer(call, snapshot?.workbench ? `${snapshot.workbench.opening}:${snapshot.workbench.script.source.sha256}:${snapshot.workbench.run?.id ?? ""}` : undefined);
  const info = (text: string) => setBanner({ kind: "info", text, issues: [] });
  const fail = (cause: unknown) => {
    if (cause instanceof StudioError && cause.code === "STALE") return; // a result for a project that is no longer open
    const { text, issues } = message(cause);
    setBanner({ kind: "error", text, issues });
  };
  const playerState: Player = {
    current: player.current, playing, pause: player.pause,
    play: async (take) => { try { await player.play(take); } catch (cause) { fail(cause); } },
    playAudio: async (key, load) => { try { await player.playAudio(key, load); } catch (cause) { fail(cause); } },
    exportTake: (take) => setDialog({ kind: "exportAudio", take }),
    saveTake: async (take) => {
      try { await call("saveTake", { take: take.id }); info("Saved to the workspace."); } catch (cause) { fail(cause); }
    },
  };

  // A different project (or a new opening of one) starts with fresh selections and messages.
  useEffect(() => { setSelection({}); setSection("script"); setBanner(undefined); }, [session]);

  useEffect(() => {
    const listener = (value: unknown) => { void client.notice(value).catch(fail); };
    listeners.add(listener);
    void client.connect().then(() => {
      if (query.has("smoke")) void runWorkbenchSmoke({ call, rpc, tts: query.get("tts") ?? "" });
    }).catch((cause) => {
      setConnectionError(message(cause).text);
      if (query.has("smoke")) rpc.send.smokeComplete({ passed: false, detail: `connect failed: ${message(cause).text}` });
    });
    const unload = () => { void client.disconnect().catch(() => {}); };
    window.addEventListener("pagehide", unload);
    return () => { listeners.delete(listener); window.removeEventListener("pagehide", unload); unload(); };
  }, [client]);

  /** Run a project-replacing operation; ask about unsaved changes and passwords as needed. */
  async function guarded(op: string, args: Record<string, unknown> = {}, discard = false): Promise<void> {
    try {
      const { result } = await call(op, { ...args, discard });
      if (result.kind !== "cancelled") { setManagerOpen(false); if (result.kind === "saved") info(`Created ${result.label}.`); }
    } catch (cause) {
      if (cause instanceof StudioError && cause.code === "UNSAVED") {
        setDialog({ kind: "unsaved", label: cause.message, retry: (again) => guarded(op, args, again) });
      } else if (cause instanceof StudioError && cause.code === "LOCKED") {
        const latest = (await call("snapshot")).snapshot;
        setDialog({ kind: "unlock", fileName: latest.pendingUnlock?.fileName ?? "This project" });
      } else fail(cause);
    }
  }

  /** Save the active project; resolves false if the user cancelled. */
  async function save(): Promise<boolean> {
    if (!await flushSaves("configuration")) return false;
    const project = (await call("snapshot")).snapshot.project;
    if (!project) return false;
    if (project.protection.storedCredentials > 0 && !project.protection.passwordSet) {
      return new Promise((done) => setDialog({ kind: "password", cancel: () => done(false), then: () => void write().then(done) }));
    }
    return write();
  }

  /** The save request itself, asking before upgrading an M2 file in place. */
  async function write(): Promise<boolean> {
    try {
      const { result } = await call("saveProject", { upgrade: false });
      if (result.kind === "saved") info(`Saved ${result.label}.`);
      return result.kind === "saved";
    } catch (cause) {
      if (cause instanceof StudioError && cause.code === "VERSION") return new Promise((done) => setDialog({ kind: "upgrade", done }));
      fail(cause);
      return false;
    }
  }

  const saving = useRef(false);
  const currentSave = useRef<() => Promise<void>>(async () => {});
  currentSave.current = async () => {
    if (saving.current || !snapshot?.project || managerOpen || dialog || document.querySelector('[role="dialog"]')) return;
    saving.current = true;
    try {
      if (section === "script") await flushSaves("script");
      else if (section === "workspace" || section === "characters") await flushSaves("workspace");
      else await save();
    } catch (cause) { fail(cause); } finally { saving.current = false; }
  };
  useEffect(() => {
    const invoke = () => { void currentSave.current(); };
    const key = (event: KeyboardEvent) => {
      if (saveKeyOwner(event, navigator.platform) !== "renderer") return;
      event.preventDefault();
      if (!event.repeat) invoke();
    };
    saveListeners.add(invoke); window.addEventListener("keydown", key, true);
    return () => { saveListeners.delete(invoke); window.removeEventListener("keydown", key, true); };
  }, []);

  const actions: ProjectActions = {
    newProject: () => setDialog({ kind: "newProject" }),
    open: () => void guarded("openProject"),
    importProject: () => void guarded("importProject"),
    openRecent: (id) => void guarded("openRecent", { id }),
    closeProject: () => void guarded("closeProject"),
    save,
    saveAs: () => setDialog({ kind: "file", purpose: "saveAs" }),
    exportProject: () => setDialog({ kind: "file", purpose: "export" }),
    duplicate: () => setDialog({ kind: "file", purpose: "duplicate" }),
    setPassword: () => setDialog({ kind: "password" }),
    fail, info,
  };

  if (!snapshot) {
    return <main className="connecting"><p role="status">{connectionError ? "Studio disconnected" : "Starting Studio…"}</p>
      {connectionError && <><p role="alert">{connectionError}</p>
        <button onClick={() => void client.connect().then(() => setConnectionError(undefined)).catch((cause) => setConnectionError(message(cause).text))}>Reconnect</button></>}
    </main>;
  }
  const project = snapshot.project;
  const latest = snapshot.takes[0];
  const select = (target: Section) => (id: string | undefined) => setSelection((all) => ({ ...all, [target]: id }));
  const navigate = (target: Section, id?: string) => {
    const owner = ownerOf(target);
    setSection(owner === "director" || owner === "settings" || owner === "script" ? owner : target);
    if (id) select(target)(id);
  };
  const generate = async (target: PreviewTarget, text: string, label: string) => { await call("generate", { target, text, label }); };
  const badge = (id: Section): { text: string | number; kind?: string } | undefined => {
    if (!project) return undefined;
    const document = project.document;
    switch (id) {
      case "services": return document.services.length ? { text: document.services.length } : undefined;
      case "voices": return document.presets.length ? { text: document.presets.length } : undefined;
      case "director": return { text: directorLabel(project.director.state), kind: project.director.state === "ready" ? "accent" : project.director.state === "unavailable" ? "warn" : "" };
      case "settings": return project.issues.some((issue) => issue.severity === "error") ? { text: "!", kind: "warn" } : undefined;
      case "workspace": return project.workspace ? { text: "Open", kind: "accent" } : undefined;
      default: return undefined;
    }
  };
  const owner = ownerOf(section);
  const tabStrip = tabs[owner] && <div className="tabs" role="tablist">{tabs[owner]!.map(([id, label]) =>
    <button key={id} role="tab" aria-selected={section === id} className={section === id ? "selected" : ""} data-testid={`tab-${id}`} onClick={() => setSection(id)}>{label}</button>)}</div>;
  const fileDialog = dialog?.kind === "file" ? dialog : undefined;

  return <div className="app">
    {project && <ProjectBar snapshot={snapshot} call={call} actions={actions} showManager={() => setManagerOpen(true)} />}
    {banner && <div className={`banner ${banner.kind}`} role={banner.kind === "error" ? "alert" : "status"} data-testid={`banner-${banner.kind}`}>
      <span>{banner.text}</span>
      {banner.issues.length > 0 && <ul>{banner.issues.map((issue) => <li key={issue.path + issue.code}>{issue.message}</li>)}</ul>}
      <button className="quiet" aria-label="Dismiss" onClick={() => setBanner(undefined)}>✕</button>
    </div>}
    {(!project || managerOpen) && <div className="manager-shell">
      {project && <div className="manager-back"><button className="secondary" data-testid="manager-back" onClick={() => setManagerOpen(false)}>
        ← Back to {project.name}</button></div>}
      <ProjectManager snapshot={snapshot} call={call} actions={actions} />
    </div>}
    {project && <div className="body" key={project.session} hidden={managerOpen}>
      <nav className="sidebar" aria-label="Sections">
        {groups.map((group) => <div key={group.label}><div className="nav-group" data-testid={group.testid}>{group.label}</div>
          {group.entries.map(([id, label]) => {
            const value = badge(id);
            return <button key={id} className={owner === id ? "selected" : ""} data-testid={`nav-${id}`} onClick={() => setSection(id)}>
              {label}{value !== undefined && <span className={`badge ${value.kind ?? ""}`}>{value.text}</span>}</button>;
          })}</div>)}
      </nav>
      <main className={`content ${section === "script" ? "script-content" : ""}`}>
        <div className="script-page" hidden={section !== "script"}><WorkbenchPanel key={project.session} snapshot={snapshot} call={call} player={playerState}
          navigate={navigate} reportDraft={(opening, dirty) => rpc.send.workbenchDrafts({ opening, dirty })} /></div>
        {tabStrip}
        {section === "services" && <ServicesPanel snapshot={snapshot} call={call} selected={selection.services} select={select("services")} />}
        {section === "voices" && <VoicesPanel snapshot={snapshot} call={call} selected={selection.voices} select={select("voices")}
          generate={generate} player={playerState} navigate={navigate} />}
        {section === "lab" && <VoiceLabPanel snapshot={snapshot} call={call} generate={generate} player={playerState} navigate={navigate} />}
        {section === "presets" && <PresetsPanel snapshot={snapshot} call={call} selected={selection.presets} select={select("presets")}
          generate={generate} player={playerState} navigate={navigate} />}
        {section === "director" && <DirectorPanel snapshot={snapshot} call={call} navigate={navigate} />}
        {section === "settings" && <SettingsPanel snapshot={snapshot} call={call} actions={actions} navigate={navigate} />}
        {section === "workspace" && <WorkspacePanel snapshot={snapshot} call={call} player={playerState} navigate={navigate} />}
        {section === "characters" && <CharactersPanel key={project.workspace?.opening ?? "none"} snapshot={snapshot} call={call} selected={selection.characters} select={select("characters")}
          generate={generate} player={playerState} navigate={navigate} drafts={characterDrafts} draftsChanged={reportCharacterDrafts} />}
      </main>
    </div>}
    <footer className={`player ${section === "script" ? "script-player" : ""}`} aria-label="Player" hidden={!project}>
      {section !== "script" && (latest ? <TakeRow take={latest} player={playerState} /> : <span className="muted">Generated speech appears here.</span>)}
      <audio ref={player.element} controls data-testid="audio" onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)} />
    </footer>

    {dialog?.kind === "unsaved" && <Modal title="Unsaved changes" testid="unsaved-dialog" onCancel={() => setDialog(undefined)}>
      <p data-testid="unsaved-message">{dialog.label} {snapshot.workbench.dirty ? "Cancel to return and save your Script." : hasCharacterDrafts() ? "Cancel to return and save your Character edits." : "Save them before continuing?"}</p>
      <div className="actions">
        {!hasCharacterDrafts() && !snapshot.workbench.dirty && <button data-testid="unsaved-save" onClick={async () => { const { retry } = dialog; setDialog(undefined); if (await save()) await retry(false); }}>Save</button>}
        <button className="danger" data-testid="unsaved-discard" onClick={() => { const { retry } = dialog; setDialog(undefined); void retry(true); }}>Discard changes</button>
        <button className="secondary" data-testid="unsaved-cancel" onClick={() => setDialog(undefined)}>Cancel</button>
      </div>
    </Modal>}
    {dialog?.kind === "newProject" && <NewProjectDialog onCancel={() => setDialog(undefined)} onSubmit={async (input) => {
      setDialog(undefined);
      await guarded("newProject", input);
    }} />}
    {fileDialog && <FileNameDialog title={fileDialog.purpose === "saveAs" ? "Save project as" : fileDialog.purpose === "export" ? "Export project" : "Duplicate project"}
      extension="vox" action="Choose folder and save" onCancel={() => { fileDialog.done?.(false); setDialog(undefined); }}
      initial={`${(project?.name ?? "project").replace(/[/\\:]/g, "-").replace(/^\.+/, "")}${fileDialog.purpose === "saveAs" ? "" : fileDialog.purpose === "export" ? "-export" : "-copy"}`}
      {...(fileDialog.purpose === "duplicate" && { nameField: `${project?.name ?? "Project"} (copy)` })}
      onSubmit={async (fileName, name) => {
        const op = fileDialog.purpose === "saveAs" ? "saveProjectAs" : fileDialog.purpose === "export" ? "exportProject" : "duplicateProject";
        const { result } = await call(op, fileDialog.purpose === "duplicate" ? { fileName, name } : { fileName });
        if (result.kind !== "saved") return;
        info(`${fileDialog.purpose === "saveAs" ? "Saved" : fileDialog.purpose === "export" ? "Exported" : "Duplicated to"} ${result.label}.`);
        setDialog(undefined);
        fileDialog.done?.(true);
      }} />}
    {dialog?.kind === "exportAudio" && <FileNameDialog title="Export audio" extension={dialog.take.audio?.format ?? "wav"} action="Choose folder and export"
      initial={`${(dialog.take.sourceId ?? dialog.take.kind).replace(/[/\\:]/g, "-")}-${new Date(dialog.take.startedAt).toISOString().slice(0, 19).replace(/[:T]/g, "")}`}
      onCancel={() => setDialog(undefined)}
      onSubmit={async (fileName) => {
        const { result } = await call("exportAudio", { take: dialog.take.id, fileName });
        if (result.kind !== "saved") return;
        info(`Exported ${result.label}.`);
        setDialog(undefined);
      }} />}
    {dialog?.kind === "unlock" && <PasswordDialog title="Unlock project" action="Open" confirmField={false}
      explanation={<>{dialog.fileName} stores encrypted credentials. Enter its password to open it.</>}
      onCancel={() => setDialog(undefined)}
      onSubmit={async (password) => { await call("unlockProject", { password }); setDialog(undefined); setManagerOpen(false); }} />}
    {dialog?.kind === "password" && <PasswordDialog title={project?.protection.passwordSet ? "Change project password" : "Set project password"}
      action="Set password" confirmField
      explanation="Stored credentials are encrypted in the project file with this password (at least 8 characters). Studio does not keep it after you close the project; you need it to open the project again."
      onCancel={() => { dialog.cancel?.(); setDialog(undefined); }}
      onSubmit={async (password) => {
        const then = dialog.then;
        await call("setPassword", { password });
        setDialog(undefined);
        info("Project password set. It is used for the next save.");
        then?.();
      }} />}
    {dialog?.kind === "upgrade" && <Modal title="Upgrade this project file?" testid="upgrade-dialog"
      onCancel={() => { dialog.done(false); setDialog(undefined); }}>
      <p>{project?.fileName} was saved by VoxSpindle {project?.migratedFrom === 2 ? "M3" : "M2"}. Saving it replaces the file with the current
        project format (schema {project?.schemaVersion}), which that version cannot open.</p>
      <div className="actions">
        <button data-testid="upgrade-confirm" onClick={async () => {
          const { done } = dialog;
          setDialog(undefined);
          try { const { result } = await call("saveProject", { upgrade: true }); info(`Saved and upgraded ${result.label}.`); done(true); }
          catch (cause) { fail(cause); done(false); }
        }}>Upgrade and save</button>
        <button className="secondary" onClick={() => { const { done } = dialog; setDialog({ kind: "file", purpose: "saveAs", done }); }}>Save as a new file…</button>
        <button className="secondary" onClick={() => { dialog.done(false); setDialog(undefined); }}>Cancel</button>
      </div>
    </Modal>}
  </div>;
}

const root = document.getElementById("root");
if (!root) throw new Error("Studio renderer root is missing");
createRoot(root).render(<Studio />);
