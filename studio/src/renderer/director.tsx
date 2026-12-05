import { useDraftSave } from "./save.ts";
import { useEffect, useState } from "react";
import type { DirectorView, ModuleImplementation, Snapshot } from "../bridge/protocol.ts";
import { ErrorBox, Field, IssueList, RowsEditor, issuesFor, message, moduleLabels, useForm } from "./common.tsx";
import type { Call, Problem, Section } from "./common.tsx";
import { attributeDraft, attributeForm, rowsToObject, settingsDraft, toRows } from "./forms.ts";
import type { AttributeForm, Draft, Row } from "./forms.ts";

const directorSlots = ["semanticSegmentation", "characterAnalysis", "voiceSelection", "speechDirection"];
const disabledNote = "Turn on Director to change these. They are kept while it is off.";

// -------------------------------------------------------------------------------------------------
// Character attributes
// -------------------------------------------------------------------------------------------------

export function AttributesPanel({ snapshot, call }: { snapshot: Snapshot; call: Call }) {
  const [selected, select] = useState<string>();
  const attributes = snapshot.project!.document.characterAttributes;
  const current = selected === "new" ? undefined : attributes.find((item) => item.id === selected) ?? attributes[0];
  const creating = selected === "new" || !current;
  const [error, setError] = useState<Problem>();
  async function move(id: string, offset: number) {
    const ids = attributes.map((item) => String(item.id));
    const from = ids.indexOf(id);
    const to = from + offset;
    if (to < 0 || to >= ids.length) return;
    [ids[from], ids[to]] = [ids[to]!, ids[from]!];
    try { await call("reorderAttributes", { ids }); setError(undefined); } catch (cause) { setError(message(cause)); }
  }
  return <section className="split" aria-label="Character attributes">
    <nav className="list">
      <div className="list-head"><h2>Character attributes</h2>
        <button data-testid="attribute-add" onClick={() => select("new")}>+ Add attribute</button></div>
      <p className="muted">This project's character schema. Characters and their values belong to the Workspace.</p>
      {attributes.length === 0 && <p className="empty">No attributes yet. Projects define their own, for example gender, age or occupation.</p>}
      <ErrorBox error={error} />
      <div className="list-scroll" data-testid="attribute-list">{attributes.map((attribute, index) => <div key={String(attribute.id)} className="item-row">
        <button className={`item ${!creating && current?.id === attribute.id ? "selected" : ""}`} data-testid={`attribute-item-${String(attribute.id)}`}
          onClick={() => select(String(attribute.id))}>
          <strong>{String(attribute.name)}{attribute.required === true && <span className="muted"> *</span>}</strong>
          <span className="muted">{String(attribute.type)}{attribute.voiceAttribute ? ` · ↔ voice “${String(attribute.voiceAttribute)}”` : ""}</span>
        </button>
        <div className="order">
          <button className="quiet" aria-label={`Move ${String(attribute.name)} up`} data-testid={`attribute-up-${String(attribute.id)}`}
            disabled={index === 0} onClick={() => void move(String(attribute.id), -1)}>▲</button>
          <button className="quiet" aria-label={`Move ${String(attribute.name)} down`} disabled={index === attributes.length - 1}
            onClick={() => void move(String(attribute.id), 1)}>▼</button>
        </div>
      </div>)}</div>
    </nav>
    <AttributeEditor key={creating ? "new" : String(current!.id)} snapshot={snapshot} call={call} attribute={creating ? undefined : current}
      onSaved={select} onDeleted={() => select(undefined)} />
  </section>;
}

function AttributeEditor({ snapshot, call, attribute, onSaved, onDeleted }: {
  snapshot: Snapshot; call: Call; attribute: Draft | undefined; onSaved: (id: string) => void; onDeleted: () => void;
}) {
  const creating = !attribute;
  const { form, setForm, dirty, reset } = useForm<AttributeForm>(attribute, () => attributeForm(attribute), creating ? "new" : String(attribute.id));
  const [error, setError] = useState<Problem>();
  const set = (change: Partial<AttributeForm>) => setForm({ ...form, ...change });
  const voiceKeys = [...new Set(snapshot.project!.document.presets.flatMap((preset) => Object.keys((preset.attributes ?? {}) as object)))];
  const selectable = form.type === "select" || form.type === "multiselect";
  useDraftSave("configuration", dirty, async () => !!await save());
  async function save() {
    const { draft, error: invalid } = attributeDraft(form, creating);
    if (invalid) { setError({ text: invalid, issues: [] }); return false; }
    try {
      const { result } = await call("saveAttribute", { attribute: draft, originalId: creating ? null : String(attribute.id) });
      setError(undefined);
      if (creating) onSaved(String(result.id)); else reset();
      return true;
    } catch (cause) { setError(message(cause)); return false; }
  }
  return <form className="editor" aria-label="Attribute editor" onSubmit={(event) => { event.preventDefault(); void save(); }}>
    <h2>{creating ? "New character attribute" : form.name || "Attribute"}{dirty && <span className="dirty"> •</span>}</h2>
    <div className="grid">
      <Field label="Name"><input value={form.name} data-testid="attribute-name" onChange={(event) => set({ name: event.target.value })} /></Field>
      <Field label="ID" hint={creating ? "Leave empty to derive it from the name." : "Stable identifier."}>
        <input value={form.id} disabled={!creating} data-testid="attribute-id" onChange={(event) => set({ id: event.target.value })} /></Field>
      <Field label="Type">
        <select value={form.type} data-testid="attribute-type" onChange={(event) => set({ type: event.target.value })}>
          <option value="text">Text</option><option value="number">Number</option><option value="boolean">Yes / no</option>
          <option value="select">Single selection</option><option value="multiselect">Multiple selection</option>
        </select></Field>
      <Field label="Required"><label className="check"><input type="checkbox" checked={form.required} data-testid="attribute-required"
        onChange={(event) => set({ required: event.target.checked })} /> Every character must have a value</label></Field>
    </div>
    <Field label="Description" wide><input value={form.description} data-testid="attribute-description" onChange={(event) => set({ description: event.target.value })} /></Field>
    {selectable && <Field label="Allowed values" hint="One per line.">
      <textarea rows={4} value={form.options} data-testid="attribute-options" onChange={(event) => set({ options: event.target.value })} /></Field>}
    <div className="grid">
      <Field label="Default value" hint={form.type === "multiselect" ? "Comma separated allowed values." : form.type === "boolean" ? "true or false." : "Optional."}>
        <input value={form.defaultValue} data-testid="attribute-default" onChange={(event) => set({ defaultValue: event.target.value })} /></Field>
      {form.type === "number" && <>
        <Field label="Minimum"><input value={form.minimum} inputMode="decimal" onChange={(event) => set({ minimum: event.target.value })} /></Field>
        <Field label="Maximum"><input value={form.maximum} inputMode="decimal" onChange={(event) => set({ maximum: event.target.value })} /></Field>
      </>}
      <Field label="Matches voice attribute" hint="Optional: the voice preset attribute with the same meaning, for future voice matching. Leave empty when there is none (for example occupation).">
        <input value={form.voiceAttribute} list="voice-attribute-keys" data-testid="attribute-voice" onChange={(event) => set({ voiceAttribute: event.target.value })} />
        <datalist id="voice-attribute-keys">{voiceKeys.map((key) => <option key={key} value={key} />)}</datalist></Field>
    </div>
    <ErrorBox error={error} />
    <div className="actions">
      <button type="submit" data-testid="attribute-save" disabled={!dirty && !creating}>{creating ? "Create attribute" : "Save attribute"}</button>
      {!creating && <button type="button" className="danger" onClick={async () => {
        try { await call("deleteAttribute", { id: String(attribute.id) }); onDeleted(); } catch (cause) { setError(message(cause)); }
      }}>Delete</button>}
    </div>
  </form>;
}

// -------------------------------------------------------------------------------------------------
// Module overrides (advanced)
// -------------------------------------------------------------------------------------------------

/** Every slot works with its built-in default; a card only overrides it. */
function ModuleOverrides({ snapshot, call }: { snapshot: Snapshot; call: Call }) {
  const enabled = snapshot.project!.document.director.enabled;
  return <div data-testid="modules">
    <p className="muted">Each step already uses a built-in implementation. Override one only when you need a different implementation or parameters.</p>
    <div className="cards">{[...directorSlots, "technicalSegmentation", "audioProcessing"].map((slot) =>
      <ModuleCard key={slot} slot={slot} snapshot={snapshot} call={call} locked={directorSlots.includes(slot) && !enabled} />)}</div>
  </div>;
}

interface ModuleForm { implementation: string; parameters: Row[]; serviceId: string }

function ModuleCard({ slot, snapshot, call, locked }: { slot: string; snapshot: Snapshot; call: Call; locked: boolean }) {
  const project = snapshot.project!;
  const binding = project.document.modules[slot] as Draft | undefined;
  const choices = snapshot.modules.filter((item) => item.module === slot);
  const builtIn = project.director.modules.find((item) => item.slot === slot)?.implementation
    ?? { technicalSegmentation: "sentence-chunking", audioProcessing: "wav-concatenation" }[slot];
  const { form, setForm, dirty, reset } = useForm<ModuleForm>(binding, () => ({
    implementation: String(binding?.implementation ?? ""), parameters: toRows(binding?.parameters), serviceId: String(binding?.serviceId ?? ""),
  }), slot);
  const [error, setError] = useState<Problem>();
  const registration: ModuleImplementation | undefined = choices.find((item) => item.implementationId === form.implementation);
  const fallback = choices.find((item) => item.implementationId === builtIn);
  const llm = project.document.services.filter((item) => item.kind === "llm");
  const set = (change: Partial<ModuleForm>) => setForm({ ...form, ...change });
  useDraftSave("configuration", dirty && !locked, async () => !!await save());
  async function save(remove = false) {
    const parameters = rowsToObject(form.parameters, true);
    if (parameters.error) { setError({ text: parameters.error, issues: [] }); return false; }
    const next = remove || !form.implementation ? null : {
      implementation: form.implementation, parameters: parameters.value,
      ...(form.serviceId && registration?.service !== "none" && { serviceId: form.serviceId }),
    };
    try { await call("saveModule", { module: slot, binding: next }); setError(undefined); reset(); return true; } catch (cause) { setError(message(cause)); return false; }
  }
  return <fieldset className={`card${locked ? " locked" : ""}`} disabled={locked} data-testid={`module-${slot}`}>
    <legend>{moduleLabels[slot]}</legend>
    <Field label="Implementation">
      <select value={form.implementation} data-testid={`module-${slot}-implementation`} onChange={(event) => set({ implementation: event.target.value })}>
        <option value="">Built-in: {fallback?.label ?? builtIn}</option>
        {choices.map((item) => <option key={item.implementationId} value={item.implementationId}>{item.label} (v{item.version})</option>)}
        {form.implementation && !registration && <option value={form.implementation}>{form.implementation} (not available)</option>}
      </select></Field>
    {registration && <p className="muted small">{registration.description}
      {binding && String(binding.version) !== registration.version && <span className="tag warn">configured for v{String(binding.version)}</span>}</p>}
    {registration && registration.service !== "none" && <Field label="LLM service">
      <select value={form.serviceId} data-testid={`module-${slot}-service`} onChange={(event) => set({ serviceId: event.target.value })}>
        <option value="">{registration.director ? "Director's service" : "None"}</option>
        {llm.map((item) => <option key={String(item.id)} value={String(item.id)}>{String(item.name)}</option>)}
      </select></Field>}
    {registration && <Field label="Parameters"><RowsEditor rows={form.parameters} onChange={(parameters) => set({ parameters })}
      testid={`module-${slot}-param`} keyLabel="Parameter" valueLabel="Value" disabled={locked} /></Field>}
    <IssueList issues={issuesFor(snapshot, `modules/${slot}`)} />
    <ErrorBox error={error} />
    <div className="actions">
      <button type="button" data-testid={`module-${slot}-save`} disabled={!dirty} onClick={() => void save()}>Save</button>
      {binding && <button type="button" className="quiet" onClick={() => void save(true)}>Use built-in</button>}
    </div>
  </fieldset>;
}

// -------------------------------------------------------------------------------------------------
// Director
// -------------------------------------------------------------------------------------------------

/** The Director state as one short label: Off, Not configured, Ready. */
export function directorLabel(state: DirectorView["state"]) {
  return state === "ready" ? "Ready" : state === "unavailable" ? "Not configured" : "Off";
}

export function DirectorPanel({ snapshot, call, navigate }: { snapshot: Snapshot; call: Call; navigate: (section: Section) => void }) {
  const project = snapshot.project!;
  const director = project.document.director as Draft & { enabled: boolean };
  const readiness = project.director;
  const settings = (director.settings ?? {}) as Record<string, number | string>;
  const llm = project.document.services.filter((item) => item.kind === "llm");
  const service = llm.find((item) => item.id === director.serviceId);
  const { form, setForm, dirty, reset } = useForm(director, () => ({
    instructions: String(director.instructions ?? ""),
    temperature: settings.temperature === undefined ? "" : String(settings.temperature),
    maxTokens: settings.maxTokens === undefined ? "" : String(settings.maxTokens), topP: settings.topP === undefined ? "" : String(settings.topP),
    reasoning: typeof settings.reasoning === "string" ? settings.reasoning : "",
  }), "director");
  const [model, setModel] = useState(String(director.model ?? ""));
  useEffect(() => setModel(String(director.model ?? "")), [director.model, director.serviceId]);
  const [error, setError] = useState<Problem>();
  const [models, setModels] = useState<string[]>();
  const enabled = director.enabled;
  const update = async (changes: Record<string, unknown>) => {
    try { await call("updateDirector", { changes }); setError(undefined); return true; } catch (cause) { setError(message(cause)); return false; }
  };
  useDraftSave("configuration", enabled && (dirty || model !== String(director.model ?? "")), async () => {
    if (model !== String(director.model ?? "") && !await update({ model: model.trim() || null })) return false;
    return !!await saveAdvanced();
  });
  async function saveAdvanced() {
    const parsed = settingsDraft({ temperature: form.temperature, maxTokens: form.maxTokens, topP: form.topP, reasoning: form.reasoning });
    if (parsed.error) { setError({ text: parsed.error, issues: [] }); return; }
    if (!await update({ instructions: form.instructions.trim() || null, settings: parsed.value })) return false;
    reset(); return true;
  }
  const legacy = (project.document.prompts?.length ?? 0) > 0 || directorSlots.some((slot) => (project.document.modules[slot] as Draft | undefined)?.promptId);
  return <section className="panel" aria-label="Director" data-testid="director">
    <h2>Director <span className={`tag ${readiness.state === "ready" ? "accent" : readiness.state === "unavailable" ? "warn" : ""}`} data-testid="director-state">{directorLabel(readiness.state)}</span></h2>
    <p className="muted">Optional. Director reads your Script, finds who speaks and arranges actors for you. Writing, choosing actors and generating speech work without it.</p>
    <label className={`toggle${enabled ? " on" : ""}`}>
      <input type="checkbox" role="switch" checked={enabled} data-testid="director-enabled" onChange={(event) => void update({ enabled: event.target.checked })} />
      <span>{enabled ? "Director is on" : "Director is off"}</span>
    </label>
    <fieldset className={`group${enabled ? "" : " locked"}`} disabled={!enabled} data-testid="director-settings">
      <legend>Language model</legend>
      {!enabled && <p className="note" data-testid="director-disabled-note">{disabledNote}</p>}
      {llm.length === 0 ? <p className="note">Director needs a language model service (for example OpenAI or a local server).
        {" "}<button type="button" className="link" onClick={() => navigate("services")}>Add one in Services</button></p>
      : <div className="grid">
        <Field label="LLM service">
          <select value={String(director.serviceId ?? "")} data-testid="director-service" onChange={(event) => void update({ serviceId: event.target.value || null })}>
            <option value="">Choose an LLM service…</option>
            {llm.map((item) => <option key={String(item.id)} value={String(item.id)}>{String(item.name)}</option>)}
          </select></Field>
        <Field label="Model" hint={service?.model ? `Leave empty to use the service default (${String(service.model)}).` : "This service has no default model: enter one."}>
          <div className="inline">
            <input value={model} list="director-models" data-testid="director-model" placeholder={service?.model ? String(service.model) : "model name"}
              onChange={(event) => setModel(event.target.value)}
              onBlur={() => { if (model.trim() !== String(director.model ?? "")) void update({ model: model.trim() || null }); }} />
            <button type="button" className="secondary" disabled={!director.serviceId} onClick={async () => {
              try { setModels((await call("discoverModels", { id: String(director.serviceId) })).result.models); } catch (cause) { setError(message(cause)); }
            }}>Discover</button>
          </div>
          <datalist id="director-models">{(models ?? []).map((item) => <option key={item} value={item} />)}</datalist></Field>
      </div>}
    </fieldset>
    {enabled && readiness.state === "ready" && <p className="ok" data-testid="director-ready">✓ Ready. Click Director in Script to analyse the text.</p>}
    {readiness.issues.length > 0 && (enabled || readiness.issues.some((issue) => issue.code !== "director.service.required")) &&
      <div className="note" data-testid="director-issues">{enabled ? "Director cannot run yet:" : "When you turn it on, Director still needs:"}
        <ul>{readiness.issues.map((issue) => <li key={issue.path + issue.code}>{issue.message}
          {issue.path.startsWith("services") && <> · <button type="button" className="link" onClick={() => navigate("services")}>Open Services</button></>}</li>)}</ul></div>}
    <ErrorBox error={error} />
    <details className="advanced" data-testid="director-advanced"><summary>Advanced</summary>
      <fieldset className={`plain-fieldset${enabled ? "" : " locked"}`} disabled={!enabled}>
        <div className="grid">
          <Field label="Temperature" hint="0–2. Empty uses the service default."><input value={form.temperature} data-testid="director-temperature" inputMode="decimal"
            onChange={(event) => setForm({ ...form, temperature: event.target.value })} /></Field>
          <Field label="Maximum tokens"><input value={form.maxTokens} inputMode="numeric" onChange={(event) => setForm({ ...form, maxTokens: event.target.value })} /></Field>
          <Field label="Top P" hint="0–1"><input value={form.topP} inputMode="decimal" onChange={(event) => setForm({ ...form, topP: event.target.value })} /></Field>
          <Field label="Reasoning" hint="For reasoning models. None answers without thinking first, which is faster.">
            <select value={form.reasoning} data-testid="director-reasoning" onChange={(event) => setForm({ ...form, reasoning: event.target.value })}>
              <option value="">Service default</option>
              {["none", "low", "medium", "high"].map((level) => <option key={level} value={level}>{level[0]!.toUpperCase() + level.slice(1)}</option>)}
            </select></Field>
        </div>
        <Field label="Directing Instructions" hint="Natural-language direction for the whole work (style, pacing, what to leave out). Omissions still need your authorization in Script." wide>
          <textarea rows={4} value={form.instructions} data-testid="director-instructions" onChange={(event) => setForm({ ...form, instructions: event.target.value })} /></Field>
        <div className="actions">
          <button type="button" data-testid="director-save" disabled={!dirty} onClick={() => void saveAdvanced()}>Save</button>
          <button type="button" className="quiet" disabled={!Object.keys(settings).length && !director.instructions}
            onClick={() => void update({ settings: {}, instructions: null }).then(reset)}>Restore defaults</button>
        </div>
      </fieldset>
      {legacy && <div className="note" data-testid="prompts-retired">This project contains Prompt Templates from an earlier version. They are no longer used and stay in the file
        unchanged. A module that refers to one cannot run until they are removed; removing them makes that module use its built-in prompt.
        {" "}<button type="button" className="secondary" disabled={!enabled && directorSlots.some((slot) => (project.document.modules[slot] as Draft | undefined)?.promptId)}
          onClick={() => void call("retirePromptTemplates").catch((cause) => setError(message(cause)))}>Remove retired templates</button></div>}
      <h3>Processing steps</h3>
      <ModuleOverrides snapshot={snapshot} call={call} />
      <h3>Character attributes</h3>
      <AttributesPanel snapshot={snapshot} call={call} />
    </details>
  </section>;
}
