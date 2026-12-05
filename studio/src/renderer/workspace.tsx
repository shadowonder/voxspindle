import { useDraftSave } from "./save.ts";
import { useEffect, useState } from "react";
import type { CharacterView, PreviewTarget, Snapshot } from "../bridge/protocol.ts";
import { ErrorBox, Field, IconButton, IssueList, ReadinessList, message, useDeletion, useForm } from "./common.tsx";
import type { Call, FormDraft, Problem, Section } from "./common.tsx";
import type { Draft } from "./forms.ts";
import { PlayButton, QuickPreview } from "./preview.tsx";
import type { Generate, Player } from "./preview.tsx";

type Navigate = (section: Section, id?: string) => void;
type Definition = { id: string; name: string; description: string; type: "text" | "number" | "boolean" | "select" | "multiselect";
  options: string[]; required: boolean; default?: unknown; minimum?: number; maximum?: number };

/** Shown on runtime pages while no workspace is open. Configuration editing never needs one. */
function NoWorkspace({ navigate }: { navigate: Navigate }) {
  return <section className="panel" aria-label="Characters">
    <h2>Characters</h2>
    <p className="empty" data-testid="characters-no-workspace">Characters live in a workspace: a folder for runtime work with this configuration.
      Create or open one on the <button type="button" className="link" onClick={() => navigate("workspace")}>Workspace</button> page.</p>
  </section>;
}

// -------------------------------------------------------------------------------------------------
// Workspace
// -------------------------------------------------------------------------------------------------

export function WorkspacePanel({ snapshot, call, player, navigate }: { snapshot: Snapshot; call: Call; player: Player; navigate: Navigate }) {
  const project = snapshot.project!;
  const workspace = project.workspace;
  const [name, setName] = useState("");
  const [error, setError] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  async function run(op: "workspaceCreate" | "workspaceOpen" | "workspaceClose", args: Record<string, unknown> = {}) {
    setBusy(true);
    try { await call(op, args); setError(undefined); } catch (cause) { setError(message(cause)); } finally { setBusy(false); }
  }
  const remove = async (id: string) => { try { await call("deleteGeneration", { id }); setError(undefined); } catch (cause) { setError(message(cause)); } };
  if (!workspace) {
    return <section className="panel" aria-label="Workspace">
      <h2>Workspace</h2>
      <p className="muted">A workspace is a folder you choose for runtime work with this configuration: characters, the voices assigned to them and
        the speech you decide to keep. Several workspaces can use one configuration; the configuration is only read, never changed by them.
        Editing the configuration never needs a workspace.</p>
      <div className="grid">
        <Field label="New workspace name" hint="Optional; the folder name is used otherwise.">
          <input value={name} data-testid="workspace-name" onChange={(event) => setName(event.target.value)} /></Field>
      </div>
      <div className="actions">
        <button data-testid="workspace-create" disabled={busy} onClick={() => void run("workspaceCreate", { name })}>Create workspace in a folder…</button>
        <button className="secondary" data-testid="workspace-open" disabled={busy} onClick={() => void run("workspaceOpen")}>Open workspace…</button>
      </div>
      <ErrorBox error={error} />
    </section>;
  }
  return <section className="panel wide" aria-label="Workspace">
    <div className="editor-head">
      <h2 data-testid="workspace-title">{workspace.name}</h2>
      <div className="head-actions">
        <button className="secondary small" data-testid="workspace-switch" disabled={busy} onClick={() => void run("workspaceOpen")}>Open another…</button>
        <button className="secondary small" data-testid="workspace-close" disabled={busy} onClick={() => void run("workspaceClose")}>Close workspace</button>
      </div>
    </div>
    <p className="muted" data-testid="workspace-location">Folder: <span className="file-path"><span className="folder">{workspace.location}/</span>
      <b>{workspace.folderName}</b></span></p>
    <p className="muted" data-testid="workspace-configuration">Uses this project configuration ({workspace.association.current}). Changes in the workspace
      are saved to its folder automatically; the configuration keeps its own Save.</p>
    {workspace.association.changed && <p className="hint-warn" data-testid="workspace-changed">Last used with {workspace.association.recorded}; check the
      characters' voices below.</p>}
    <IssueList issues={workspace.issues} testid="workspace-issues" />
    <p><button type="button" className="secondary" data-testid="workspace-characters" onClick={() => navigate("characters")}>
      Characters ({workspace.characters.length})</button></p>
    <h3>Speech runs <span className="count">{workspace.runs.length}</span></h3>
    {workspace.runs.length === 0 ? <p className="empty">No saved runs. Generate speech for a Script in <button type="button" className="link"
      onClick={() => navigate("script")}>Script</button>, then save it to this Workspace.</p>
      : <ul className="generations" data-testid="run-list">{workspace.runs.map((item) => <li key={item.id} className="generation" data-testid={`run-${item.id}`}>
        <div className="generation-main">
          <strong>{item.name}</strong> <span className={`tag ${item.status === "completed" ? "" : "warn"}`}>{item.status}</span>
          <span className="muted"> {item.completed}/{item.segments} segments{item.durationSeconds !== null ? ` · ${item.durationSeconds.toFixed(1)} s` : ""}</span>
          <div className="take-text">{item.text}</div>
          <span className="muted small">{new Date(item.updatedAt).toLocaleString()}{item.problem ? ` · ${item.problem}` : ""}</span>
        </div>
        {!item.problem && <div className="head-actions">
          {item.status === "completed" && <PlayButton player={player} audioKey={`run:${item.id}:${item.updatedAt}`} label="Play" testid={`run-play-${item.id}`}
            load={async () => (await call("runAudio", { id: item.id })).result} />}
          <button type="button" className="secondary small" data-testid={`run-open-${item.id}`} disabled={!!snapshot.workbench.job}
            onClick={() => void call("runOpen", { id: item.id }).then(() => navigate("script"), (cause) => setError(message(cause)))}>Open</button>
          {item.status === "completed" && <button type="button" className="quiet small" data-testid={`run-reveal-${item.id}`}
            onClick={() => void call("runReveal", { id: item.id }).catch((cause) => setError(message(cause)))}>Show in folder</button>}
          <IconButton icon="trash" label={`Delete run ${item.name}`} testid={`run-delete-${item.id}`} danger
            onClick={() => void call("runDelete", { id: item.id }).catch((cause) => setError(message(cause)))} />
        </div>}
      </li>)}</ul>}
    {workspace.cache && <p className="muted small" data-testid="workspace-cache">Speech cache: {workspace.cache.entries} entries,
      {" "}{(workspace.cache.bytes / 1024 / 1024).toFixed(1)} MiB (reused when the same text is spoken with the same settings).</p>}
    <h3>Saved speech <span className="count">{workspace.generations.length}</span></h3>
    {workspace.generations.length === 0 ? <p className="empty">Nothing saved yet. Preview a character's speech, then choose Save to workspace.</p>
      : <ul className="generations" data-testid="generation-list">{workspace.generations.map((item) => <li key={item.id} className="generation"
        data-testid={`generation-${item.id}`}>
        <div className="generation-main">
          <strong>{item.characterName}</strong> <span className="muted">{item.assignment} · {item.voice} · {item.model}</span>
          <div className="take-text">{item.text}</div>
          <span className="muted small">{new Date(item.createdAt).toLocaleString()} · {item.durationSeconds !== null ? `${item.durationSeconds.toFixed(2)} s` : item.format}
            {" · "}{item.path}</span>
        </div>
        <div className="head-actions">
          <PlayButton player={player} audioKey={`generation:${item.id}`} label="Play" testid={`generation-play-${item.id}`}
            load={async () => (await call("generationAudio", { id: item.id })).result} />
          <button type="button" className="quiet small" data-testid={`generation-reveal-${item.id}`}
            onClick={() => void call("revealGeneration", { id: item.id }).catch((cause) => setError(message(cause)))}>Show in folder</button>
          <IconButton icon="trash" label={`Delete saved speech of ${item.characterName}`} testid={`generation-delete-${item.id}`} danger
            onClick={() => void remove(item.id)} />
        </div>
      </li>)}</ul>}
    <ErrorBox error={error} />
  </section>;
}

// -------------------------------------------------------------------------------------------------
// Characters
// -------------------------------------------------------------------------------------------------

export function CharactersPanel({ snapshot, call, selected, select, generate, player, navigate, drafts, draftsChanged }: {
  snapshot: Snapshot; call: Call; selected: string | undefined; select: (id: string | undefined) => void; generate: Generate; player: Player;
  navigate: Navigate;
  drafts: Map<string, FormDraft<CharacterForm>>;
  draftsChanged: () => void;
}) {
  const workspace = snapshot.project!.workspace;
  const [dirtyId, setDirtyId] = useState<string>();
  const characters = workspace?.characters ?? [];
  const current = selected === "new" ? undefined : characters.find((item) => item.id === selected) ?? characters[0];
  const creating = selected === "new" || !current;
  const deletion = useDeletion({ order: characters.map((item) => item.id), shownId: creating ? undefined : current!.id, dirtyId, select,
    remove: async (id) => { const result = await call("deleteCharacter", { id }); drafts.delete(id); draftsChanged(); return result; } });
  if (!workspace) return <NoWorkspace navigate={navigate} />;
  return <section className="split" aria-label="Characters">
    <nav className="list">
      <div className="list-head"><h2>Characters <span className="count">{characters.length}</span></h2>
        <div className="head-actions"><IconButton icon="plus" label="Add a character" testid="character-add" accent onClick={() => select("new")} /></div></div>
      {characters.length === 0 && <p className="empty">No characters yet. Add one; a voice can be assigned later.</p>}
      <ErrorBox error={deletion.error} />
      <div className="list-scroll" data-testid="character-list">{characters.map((character) => <div key={character.id} className="item-row">
        <button className={`item ${!creating && current?.id === character.id ? "selected" : ""}`} data-testid={`character-item-${character.id}`}
          onClick={() => select(character.id)}>
          <strong>{character.name}</strong>
          <span className="muted">{character.voice ? character.speaks : "No voice"}</span>
          {(!character.readiness.ready || character.issues.some((issue) => issue.severity === "error")) && <span className="badge warn">!</span>}
        </button>
        <IconButton icon="trash" label={`Delete ${character.name}`} testid={`character-item-delete-${character.id}`} danger
          armed={deletion.armed === character.id ? "Delete?" : undefined} onClick={() => void deletion.run(character.id)} />
      </div>)}</div>
    </nav>
    <CharacterEditor key={creating ? "new" : current!.id} snapshot={snapshot} call={call} character={creating ? undefined : current}
      drafts={drafts} onSaved={(id) => { drafts.delete("new"); draftsChanged(); select(id); }} onDirty={(dirty) => { setDirtyId(dirty && !creating ? current!.id : undefined); draftsChanged(); }}
      deleteArmed={!creating && deletion.armed === current!.id} onDelete={() => void deletion.run(current!.id)}
      generate={generate} player={player} navigate={navigate} />
  </section>;
}

export interface CharacterForm {
  id: string; name: string; description: string; aliases: string;
  /** UI values by definition ID: text for text/number/select/boolean ("" = not set), a list for multiselect. */
  attributes: Record<string, string | string[]>;
  /** Stored values whose definition is gone; kept unless removed here. */
  removed: string[];
  voice: string;
}

const toUi = (definition: Definition, value: unknown): string | string[] => definition.type === "multiselect"
  ? (Array.isArray(value) ? value.map(String) : []) : value === undefined || value === null ? "" : String(value);
function fromUi(definition: Definition, value: string | string[] | undefined): unknown {
  if (definition.type === "multiselect") return Array.isArray(value) && value.length ? value : null;
  if (value === undefined || value === "") return null;
  if (definition.type === "number") return Number.isFinite(Number(value)) ? Number(value) : value; // the Library refuses non-numbers
  if (definition.type === "boolean") return value === "true";
  return value;
}
const voiceKey = (voice: CharacterView["voice"]) => !voice ? "" : voice.type === "voice" ? `voice:${voice.voiceId}` : `preset:${voice.presetId}`;

function CharacterEditor({ snapshot, call, character, onSaved, onDirty, onDelete, deleteArmed, generate, player, navigate, drafts }: {
  snapshot: Snapshot; call: Call; character: CharacterView | undefined; onSaved: (id: string) => void; onDirty: (dirty: boolean) => void;
  onDelete: () => void; deleteArmed: boolean; generate: Generate; player: Player; navigate: Navigate;
  drafts: Map<string, FormDraft<CharacterForm>>;
}) {
  const creating = !character;
  const project = snapshot.project!;
  const definitions = project.document.characterAttributes as unknown as Definition[];
  const voices = project.document.voices;
  const presets = project.document.presets;
  const { form, setForm, dirty, reset } = useForm<CharacterForm>(character as unknown as Draft | undefined, () => ({
    id: character?.id ?? "", name: character?.name ?? "", description: character?.description ?? "", aliases: (character?.aliases ?? []).join(", "),
    attributes: Object.fromEntries(definitions.map((definition) => [definition.id, toUi(definition, character?.attributes[definition.id])])),
    removed: [], voice: voiceKey(character?.voice ?? null),
  }), creating ? "new" : character.id, drafts);
  const [error, setError] = useState<Problem>();
  const set = (change: Partial<CharacterForm>) => setForm({ ...form, ...change });
  const setValue = (id: string, value: string | string[]) => set({ attributes: { ...form.attributes, [id]: value } });
  useEffect(() => { onDirty(dirty); }, [dirty]); // eslint-disable-line react-hooks/exhaustive-deps
  const orphans = Object.keys(character?.attributes ?? {}).filter((id) => !definitions.some((item) => item.id === id) && !form.removed.includes(id));
  const target: PreviewTarget | null = character && !dirty ? { characterId: character.id } : null;
  const label = `${character?.name ?? "Character"} (character)`;

  useDraftSave("workspace", dirty, async () => !!await save());
  async function save() {
    const attributes: Record<string, unknown> = Object.fromEntries(definitions.map((definition) =>
      [definition.id, fromUi(definition, form.attributes[definition.id])]).filter(([, value]) => !creating || value !== null));
    for (const id of form.removed) attributes[id] = null;
    const [type, id] = form.voice ? form.voice.split(/:(.*)/s) as [string, string] : ["", ""];
    const draft = { ...(creating && form.id.trim() && { id: form.id.trim() }), name: form.name, description: form.description,
      aliases: form.aliases.split(/[,，]/).map((item) => item.trim()).filter(Boolean), attributes,
      voice: type === "voice" ? { voiceId: id } : type === "preset" ? { presetId: id } : null };
    try {
      const { result } = await call("saveCharacter", { character: draft, originalId: creating ? null : character.id });
      setError(undefined);
      if (creating) onSaved(String(result.id)); else reset();
      return true;
    } catch (cause) { setError(message(cause)); return false; }
  }

  const selected = form.voice;
  return <form className="editor" aria-label="Character editor" onSubmit={(event) => { event.preventDefault(); void save(); }}>
    <div className="editor-head">
      <h2 data-testid="character-title">{creating ? "New character" : form.name || "Character"}{dirty && <span className="dirty"> •</span>}</h2>
      {!creating && <div className="head-actions">
        <IconButton icon="trash" label="Delete this character" testid="character-delete" danger armed={deleteArmed ? "Discard edits and delete?" : undefined}
          onClick={onDelete} /></div>}
    </div>
    <IssueList issues={character?.issues ?? []} testid="character-issues" />
    <div className="grid">
      <Field label="Name"><input required value={form.name} data-testid="character-name" onChange={(event) => set({ name: event.target.value })} /></Field>
      <Field label="ID" hint={creating ? "Leave empty to derive it from the name." : "Apps refer to this ID; it never changes."}>
        <input value={form.id} disabled={!creating} data-testid="character-id" onChange={(event) => set({ id: event.target.value })} /></Field>
      <Field label="Aliases" hint="Other names, separated by commas. Descriptive only.">
        <input value={form.aliases} data-testid="character-aliases" onChange={(event) => set({ aliases: event.target.value })} /></Field>
      <Field label="Description"><input value={form.description} data-testid="character-description" onChange={(event) => set({ description: event.target.value })} /></Field>
    </div>
    <fieldset className="group"><legend>Character attributes</legend>
      {definitions.length === 0 ? <p className="muted small">This configuration defines no character attributes (Character Attributes page).</p>
        : <div className="grid">{definitions.map((definition) => {
          const value = form.attributes[definition.id];
          const fallback = definition.default !== undefined ? `Default: ${Array.isArray(definition.default) ? definition.default.join(", ") : String(definition.default)}` : undefined;
          const hint = [definition.required ? "Required" : undefined, fallback, definition.type === "number" && (definition.minimum !== undefined || definition.maximum !== undefined)
            ? `${definition.minimum ?? "…"} to ${definition.maximum ?? "…"}` : undefined, definition.description || undefined].filter(Boolean).join(" · ") || undefined;
          const testid = `character-attr-${definition.id}`;
          return <Field key={definition.id} label={definition.name} hint={hint}>
            {definition.type === "text" && <input value={String(value ?? "")} data-testid={testid} onChange={(event) => setValue(definition.id, event.target.value)} />}
            {definition.type === "number" && <input inputMode="decimal" value={String(value ?? "")} data-testid={testid}
              onChange={(event) => setValue(definition.id, event.target.value)} />}
            {definition.type === "boolean" && <select value={String(value ?? "")} data-testid={testid} onChange={(event) => setValue(definition.id, event.target.value)}>
              <option value="">Not set</option><option value="true">Yes</option><option value="false">No</option></select>}
            {definition.type === "select" && <select value={String(value ?? "")} data-testid={testid} onChange={(event) => setValue(definition.id, event.target.value)}>
              <option value="">Not set</option>{definition.options.map((option) => <option key={option} value={option}>{option}</option>)}</select>}
            {definition.type === "multiselect" && <div className="chips" data-testid={testid}>{definition.options.map((option) => {
              const list = Array.isArray(value) ? value : [];
              const on = list.includes(option);
              return <label key={option} className={`chip${on ? " active" : ""}`}><input type="checkbox" checked={on} data-testid={`${testid}-${option}`}
                onChange={() => setValue(definition.id, on ? list.filter((item) => item !== option) : [...list, option])} /> {option}</label>;
            })}</div>}
          </Field>;
        })}</div>}
      {orphans.length > 0 && <div className="hint-warn" data-testid="character-orphans">Kept values the configuration no longer defines:{" "}
        {orphans.map((id) => <span key={id}>{id} = {JSON.stringify(character!.attributes[id])}{" "}
          <button type="button" className="link" onClick={() => set({ removed: [...form.removed, id] })}>remove</button>{" "}</span>)}</div>}
    </fieldset>
    <fieldset className="group"><legend>Voice</legend>
      <Field label="Speaks with" hint="An existing voice or voice preset of this configuration. Nothing is chosen or created automatically.">
        <select value={selected} data-testid="character-voice" onChange={(event) => set({ voice: event.target.value })}>
          <option value="">No voice</option>
          {voices.length > 0 && <optgroup label="Voices">{voices.map((voice) => <option key={String(voice.id)} value={`voice:${String(voice.id)}`}>
            {String(voice.name)}</option>)}</optgroup>}
          {presets.length > 0 && <optgroup label="Voice presets">{presets.map((preset) => <option key={String(preset.id)} value={`preset:${String(preset.id)}`}>
            {String(preset.name)}</option>)}</optgroup>}
          {selected && !voices.some((voice) => `voice:${String(voice.id)}` === selected) && !presets.some((preset) => `preset:${String(preset.id)}` === selected) &&
            <option value={selected}>{selected.replace(":", " ")} (missing)</option>}
        </select></Field>
      {character && !dirty && character.speaks && <p className="voice-card" data-testid="character-speaks">{character.speaks}{" "}
        {character.voice && <button type="button" className="quiet small" onClick={() => character.voice!.type === "voice"
          ? navigate("voices", character.voice!.voiceId) : navigate("presets", (character.voice as { presetId: string }).presetId)}>Open</button>}</p>}
      {character && !dirty && <ReadinessList readiness={character.readiness} testid="character-readiness" basis="the assigned voice is configured" />}
      {dirty && !creating && <p className="muted small">Save the character to preview it with these settings.</p>}
    </fieldset>
    <ErrorBox error={error} />
    <div className="actions">
      <button type="submit" data-testid="character-save" disabled={!dirty && !creating}>{creating ? "Create character" : "Save character"}</button>
      <span className="muted small">Saved to the workspace folder at once.</span>
    </div>
    {character && <QuickPreview snapshot={snapshot} target={target} readiness={dirty ? null : character.readiness} label={label} generate={generate}
      player={player} testid="character-try" match={(take) => take.kind === "character" && take.sourceId === character.id} title="Speak"
      hint="Generates with the character's saved voice. A preview is kept only if you save it to the workspace." />}
  </form>;
}
