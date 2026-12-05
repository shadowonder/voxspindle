import { useDraftSave } from "./save.ts";
import { useEffect, useRef, useState } from "react";
import type { ProjectView, RecentProject, Snapshot } from "../bridge/protocol.ts";
import { ErrorBox, Field, IssueList, message, timeAgo } from "./common.tsx";
import type { Call, Problem, Section } from "./common.tsx";

export interface ProjectActions {
  newProject(): void;
  open(): void;
  importProject(): void;
  openRecent(id: string): void;
  closeProject(): void;
  save(): Promise<boolean>;
  saveAs(): void;
  exportProject(): void;
  duplicate(): void;
  setPassword(): void;
  fail(cause: unknown): void;
  info(text: string): void;
}

/** A long folder is shortened from its end; the file name always stays visible. Hover shows the full location. */
export function FilePath({ location, fileName, testid }: { location: string; fileName: string; testid?: string }) {
  return <span className="file-path" title={`${location}/${fileName}`} data-testid={testid}>
    <span className="folder">{location}/</span><b>{fileName}</b></span>;
}

function Facts({ project }: { project: RecentProject }) {
  if (project.missing) return <span className="tag warn" data-testid="recent-missing">File missing</span>;
  if (project.problem) return <span className="tag warn" title={project.problem}>Cannot read</span>;
  const facts = project.facts;
  if (!facts) return <span className="muted">…</span>;
  return <span className="facts">
    {facts.encoding === "json" ? <span className="tag warn" title="Saved by M2. Saving upgrades it after you confirm.">M2 file</span>
      : facts.schemaVersion < 3 ? <span className="tag warn" title="Saved by M3. Saving upgrades it after you confirm.">M3 file</span>
      : <span className="tag">Schema v{facts.schemaVersion}</span>}
    {facts.protected && <span className="tag" title="Stored credentials are encrypted; opening asks for the password">🔒 Protected</span>}
    <span className="muted">{facts.counts.services} services · {facts.counts.voices ?? 0} voices · {facts.counts.presets} presets ·
      {" "}Director {facts.directorEnabled ? "on" : "off"}</span>
  </span>;
}

export function ProjectManager({ snapshot, call, actions }: { snapshot: Snapshot; call: Call; actions: ProjectActions }) {
  const projects = snapshot.projects;
  const [error, setError] = useState<Problem>();
  const run = (op: string, id: string) => async () => {
    try { await call(op, { id }); setError(undefined); } catch (cause) { setError(message(cause)); }
  };
  return <main className="manager" aria-label="Project Manager" data-testid="project-manager">
    <section className="manager-start">
      <h1>VoxSpindle Studio</h1>
      <p className="muted">A project is one portable <code>.vox</code> file: AI services, voices (with their reference recordings), voice
        presets and Director settings. Any app using the VoxSpindle Library opens the same file.</p>
      <div className="manager-actions">
        <button data-testid="pm-new" onClick={actions.newProject}>＋ New Project…</button>
        <button className="secondary" data-testid="pm-open" onClick={actions.open}>Open Project…</button>
        <button className="secondary" data-testid="pm-import" onClick={actions.importProject}
          title="Copy a project (including M2 files) into a new file, upgraded to the current format">Import Project…</button>
      </div>
      {snapshot.project && <div className="current-note">
        Current project: <strong>{snapshot.project.name}</strong>
        <div className="actions">
          <button className="secondary" data-testid="pm-duplicate" onClick={actions.duplicate}>Duplicate…</button>
          <button className="secondary" onClick={actions.exportProject}>Export…</button>
        </div>
      </div>}
    </section>
    <section className="manager-recent" aria-label="Recent projects">
      <div className="list-head"><h2>Recent projects</h2>
        <button className="quiet" onClick={() => void call("refreshProjects").catch(actions.fail)}>Refresh</button></div>
      <p className="muted">Studio remembers where your projects are. Removing one from this list never deletes its file.</p>
      <ErrorBox error={error} />
      {projects.length === 0 ? <p className="empty" data-testid="recent-empty">No projects yet. Create one to start.</p>
        : <ul className="recent" data-testid="recent-list">{projects.map((project) => <li key={project.id}
          className={`recent-item${project.current ? " current" : ""}${project.missing ? " missing" : ""}`} data-testid={`recent-${project.fileName}`}>
          <div className="recent-main">
            <strong>{project.name}{project.current && <span className="tag accent">Open</span>}</strong>
            <FilePath location={project.location} fileName={project.fileName} />
            <Facts project={project} />
            <span className="muted">Last used {timeAgo(project.lastOpenedAt)}</span>
          </div>
          <div className="recent-actions">
            {project.missing
              ? <button data-testid="recent-locate" onClick={run("relocateProject", project.id)}>Locate…</button>
              : <button data-testid="recent-open" disabled={project.current} onClick={() => actions.openRecent(project.id)}>Open</button>}
            {!project.missing && <button className="secondary" onClick={run("revealProject", project.id)}>Show in Finder</button>}
            <button className="secondary" onClick={async () => { await run("copyProjectPath", project.id)(); actions.info("Path copied."); }}>Copy path</button>
            <button className="quiet" data-testid="recent-remove" onClick={run("removeRecent", project.id)}
              title="Remove from this list. The file is kept.">Remove from list</button>
          </div>
        </li>)}</ul>}
    </section>
  </main>;
}

/** Persistent application-level project context: identity, location, version, saved state and switching. */
export function ProjectBar({ snapshot, call, actions, showManager }: {
  snapshot: Snapshot; call: Call; actions: ProjectActions; showManager: () => void;
}) {
  const project = snapshot.project!;
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => { if (!menu.current?.contains(event.target as Node)) setOpen(false); };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [open]);
  const others = snapshot.projects.filter((item) => !item.current);
  const copyPath = async () => {
    if (!project.entryId) return;
    try { await call("copyProjectPath", { id: project.entryId }); actions.info(`Copied the path of ${project.fileName}.`); } catch (cause) { actions.fail(cause); }
  };
  return <header className="project-bar" data-testid="project-bar">
    <div className="switcher" ref={menu}>
      <button className="switch-button" data-testid="project-switcher" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="project-name" data-testid="project-name">{project.name}</span>
        {project.dirty && <span className="dirty" data-testid="project-dirty" title="Unsaved changes"> ●</span>} ▾
      </button>
      {open && <div className="menu" role="menu" data-testid="switcher-menu">
        <div className="menu-title">Switch project</div>
        {others.length === 0 && <div className="muted menu-empty">No other recent projects.</div>}
        {others.slice(0, 10).map((item) => <button role="menuitem" key={item.id} disabled={item.missing} data-testid={`switch-${item.fileName}`}
          onClick={() => { setOpen(false); actions.openRecent(item.id); }}>
          <strong>{item.name}</strong><span className="muted">{item.fileName}{item.missing ? " (missing)" : ""}</span></button>)}
        <hr />
        <button role="menuitem" data-testid="switch-manager" onClick={() => { setOpen(false); showManager(); }}>Project Manager…</button>
        <button role="menuitem" onClick={() => { setOpen(false); actions.newProject(); }}>New Project…</button>
        <button role="menuitem" onClick={() => { setOpen(false); actions.open(); }}>Open Project…</button>
        <button role="menuitem" data-testid="switch-close" onClick={() => { setOpen(false); actions.closeProject(); }}>Close Project</button>
      </div>}
    </div>
    <div className="project-file" title={`${project.location}/${project.fileName}`}>
      <FilePath location={project.location} fileName={project.fileName} testid="project-location" />
      <button className="quiet" aria-label="Copy project path" title="Copy the full path" onClick={() => void copyPath()}>⧉</button>
    </div>
    <span className={`tag ${project.origin === "json" ? "warn" : ""}`} data-testid="project-version"
      title={project.origin === "json" ? "This file uses the M2 format. Saving upgrades it after you confirm." : "Project container, schema version 2"}>
      {project.origin === "json" ? `M2 file → v${project.schemaVersion}` : project.migratedFrom
        ? `M${project.migratedFrom + 1} file → v${project.schemaVersion}` : `Schema v${project.schemaVersion}`}</span>
    {project.protection.storedCredentials > 0 && <span className="tag" title="Stored credentials are encrypted with the project password">🔒</span>}
    <span className={`save-state ${project.dirty ? "unsaved" : "saved"}`} data-testid="project-save-state">{project.dirty ? "Unsaved changes" : "Saved"}</span>
    <div className="bar-actions">
      <button data-testid="doc-save" disabled={!project.dirty && project.origin !== "json"} onClick={() => void actions.save()}>Save</button>
      <button className="secondary" data-testid="doc-save-as" onClick={actions.saveAs}>Save As…</button>
      <button className="secondary" data-testid="doc-export" onClick={actions.exportProject}>Export…</button>
    </div>
  </header>;
}

export function SettingsPanel({ snapshot, call, actions, navigate }: { snapshot: Snapshot; call: Call; actions: ProjectActions; navigate: (section: Section, id?: string) => void }) {
  const project: ProjectView = snapshot.project!;
  const document = project.document;
  const tts = document.services.filter((service) => service.kind === "tts");
  const [error, setError] = useState<Problem>();
  const [name, setName] = useState(document.metadata.name);
  const [description, setDescription] = useState(document.metadata.description);
  useEffect(() => { setName(document.metadata.name); setDescription(document.metadata.description); }, [document.metadata.name, document.metadata.description]);
  useDraftSave("configuration", name !== document.metadata.name || description !== document.metadata.description, async () => !!await apply());
  async function apply() {
    if (name === document.metadata.name && description === document.metadata.description) return;
    try { await call("updateMetadata", { name, description }); setError(undefined); return true; } catch (cause) { setError(message(cause)); return false; }
  }
  const defaultTts = String(document.defaults.ttsServiceId ?? "");
  const errors = project.issues.filter((issue) => issue.severity === "error");
  const sectionOf = (path: string): Section => {
    const [head] = path.split("/");
    return head === "services" ? "services" : head === "presets" ? "presets" : head === "voices" || head === "assets" ? "voices"
      : head === "modules" || head === "director" || head === "characterAttributes" || head === "prompts" ? "director" : "settings";
  };
  return <section className="panel" aria-label="Project settings" data-testid="settings">
    <h2>Settings</h2>
    <div className="grid">
      <Field label="Project name"><input value={name} data-testid="config-name" onChange={(event) => setName(event.target.value)} onBlur={() => void apply()} /></Field>
      <Field label="Description"><input value={description} data-testid="config-description" onChange={(event) => setDescription(event.target.value)} onBlur={() => void apply()} /></Field>
    </div>
    <p className="muted"><FilePath location={project.location} fileName={project.fileName} /></p>
    <div className="actions">
      <button className="secondary" disabled={!project.entryId} onClick={() => void call("revealProject", { id: project.entryId }).catch(actions.fail)}>Show in Finder</button>
      <button className="secondary" onClick={actions.duplicate}>Duplicate…</button>
      <button className="secondary" onClick={actions.exportProject}>Export…</button>
      <button className="secondary" onClick={actions.closeProject}>Close project</button>
    </div>
    {project.issues.length > 0 && <><h3>Problems</h3>
      <p className={errors.length ? "error-text" : "muted"} data-testid="validation-summary">{errors.length} error(s), {project.issues.length - errors.length} warning(s)</p>
      <ul className="issues" data-testid="validation-issues">{project.issues.map((issue) => <li key={issue.path + issue.code + issue.message} className={issue.severity}>
        <button className="link" onClick={() => navigate(sectionOf(issue.path), issue.path.split("/")[1])}>{issue.severity === "error" ? "✗" : "⚠"} {issue.message}</button></li>)}</ul></>}
    <details className="advanced" data-testid="settings-advanced"><summary>Advanced</summary>
      <h3>Project file</h3>
      <p className="muted">{project.origin === "json"
        ? "This file uses the M2 format. Saving asks before upgrading it; older VoxSpindle versions cannot open the upgraded file."
        : project.migratedFrom ? `This file uses the M3 format (schema ${project.migratedFrom}). Saving asks before upgrading it to schema ${project.schemaVersion}.`
        : `Project container, schema version ${project.schemaVersion}. Reference audio is embedded in it and travels with the file; it is not encrypted.`}
        {" "}{document.assets.length ? `${document.assets.length} embedded audio file(s).` : ""}</p>
      <Field label="TTS service for New Preset" hint="Used when the project has several TTS services.">
        <select value={defaultTts} data-testid="settings-default-tts" onChange={async (event) => {
          try { await call("updateDefaults", { ttsServiceId: event.target.value || null }); setError(undefined); } catch (cause) { setError(message(cause)); }
        }}>
          <option value="">{tts.length === 1 ? `The only TTS service (${String(tts[0]!.name)})` : "Ask when there are several"}</option>
          {tts.map((service) => <option key={String(service.id)} value={String(service.id)}>{String(service.name)}</option>)}
        </select></Field>
      <h3>Password protection</h3>
      <p data-testid="settings-protection">Optional. Credentials you enter in Services are saved securely on this computer by default, so the project opens and saves
        without a password. A project password is needed only for credentials kept inside the project file.
        {" "}{project.protection.storedCredentials === 0 ? "This project keeps no credentials in its file."
          : `${project.protection.storedCredentials} credential(s) are kept in this file, encrypted with the project password.`}
        {" "}{project.protection.passwordSet ? "A password is set." : ""}</p>
      {project.credentials.length > 0 && <ul className="plain">{project.credentials.map((item) => <li key={item.name}>
        <code>{item.name}</code> — {item.usedBy.length ? `used by ${item.usedBy.join(", ")}` : "unused"} · value hidden</li>)}</ul>}
      <div className="actions">
        <button className="secondary" data-testid="settings-password" onClick={actions.setPassword}>
          {project.protection.passwordSet ? "Change password…" : "Set password…"}</button>
      </div>
    </details>
    <ErrorBox error={error} />
    <IssueList issues={project.issues.filter((issue) => issue.path.startsWith("credentials") || issue.path.startsWith("defaults"))} />
  </section>;
}
