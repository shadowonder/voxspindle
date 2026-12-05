import { useDraftSave } from "./save.ts";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { DetectionView, ModelView, PreviewTarget, Snapshot } from "../bridge/protocol.ts";
import { CapabilityLine, ErrorBox, Field, IconButton, IssueList, ReadinessList, RowsEditor, SupportTag, capabilitiesOf, issuesFor, message,
  useDeletion, useForm, useReadiness, voiceLabel } from "./common.tsx";
import type { Call, Problem, Section } from "./common.tsx";
import { presetDraft, presetForm, presetUse, serviceDraft, serviceForm, suggestedAttributes } from "./forms.ts";
import type { Draft, PresetForm, ServiceForm } from "./forms.ts";
import { PlayButton, QuickPreview } from "./preview.tsx";
import type { Generate, Player } from "./preview.tsx";

// -------------------------------------------------------------------------------------------------
// AI services
// -------------------------------------------------------------------------------------------------

interface ServiceResults { test?: { available: boolean; diagnostics: string[]; elapsedMs: number }; models?: string[] }

export function ServicesPanel({ snapshot, call, selected, select }: {
  snapshot: Snapshot; call: Call; selected: string | undefined; select: (id: string | undefined) => void;
}) {
  const services = snapshot.project!.document.services;
  const current = selected === "new" ? undefined : services.find((item) => item.id === selected) ?? services[0];
  const creating = selected === "new" || !current;
  // Results live here so they survive the editor remount when a new service is first saved.
  const [results, setResults] = useState<Record<string, ServiceResults>>({});
  const update = (id: string, change: ServiceResults) => setResults((all) => ({ ...all, [id]: { ...all[id], ...change } }));
  return <section className="split" aria-label="AI services">
    <nav className="list">
      <div className="list-head"><h2>AI services</h2>
        <button data-testid="service-add" onClick={() => select("new")}>+ Add service</button></div>
      {services.length === 0 && <p className="empty">No services yet. Add a TTS service to make voices, and an LLM service for Director.</p>}
      <div className="list-scroll">{services.map((service) => {
        const problems = issuesFor(snapshot, `services/${String(service.id)}`).length;
        const status = snapshot.project!.serviceStatus[String(service.id)];
        return <button key={String(service.id)} className={`item ${!creating && current?.id === service.id ? "selected" : ""}`}
          data-testid={`service-item-${String(service.id)}`} onClick={() => select(String(service.id))}>
          <strong>{String(service.name)}</strong>
          <span className="muted">{String(service.kind).toUpperCase()} · {String(service.implementation)}
            {status ? status.available ? " · ✓ connected" : " · ✗ unavailable" : ""}</span>
          {problems > 0 && <span className="badge warn">{problems}</span>}
        </button>;
      })}</div>
    </nav>
    <ServiceEditor key={creating ? "new" : String(current!.id)} snapshot={snapshot} call={call} service={creating ? undefined : current}
      onSaved={(id) => select(id)} onDeleted={() => select(undefined)}
      results={creating ? {} : results[String(current!.id)] ?? {}} setResults={update} />
  </section>;
}

function ServiceEditor({ snapshot, call, service, onSaved, onDeleted, results, setResults }: {
  snapshot: Snapshot; call: Call; service: Draft | undefined; onSaved: (id: string) => void; onDeleted: () => void;
  results: ServiceResults; setResults: (id: string, change: ServiceResults) => void;
}) {
  const creating = !service;
  const project = snapshot.project!;
  const defaultImplementation = (kind: string) => snapshot.implementations.find((item) => item.kind === kind)?.id ?? "";
  const { form, setForm, dirty, reset } = useForm<ServiceForm>(service,
    () => serviceForm(service, defaultImplementation("tts")), creating ? "new" : String(service.id));
  const [error, setError] = useState<Problem>();
  const [busy, setBusy] = useState<string>();
  const [editSecret, setEditSecret] = useState(false);
  const [detection, setDetection] = useState<DetectionView>();
  const { test, models } = results;
  const set = (change: Partial<ServiceForm>) => setForm({ ...form, ...change });
  const implementations = snapshot.implementations.filter((item) => item.kind === form.kind);
  const problems = service ? issuesFor(snapshot, `services/${String(service.id)}`) : [];
  const auth = (service?.authentication ?? {}) as Record<string, unknown>;
  const savedRef = typeof auth.credentialRef === "string" ? auth.credentialRef : "";
  // A saved value of the same kind is kept unless the user replaces it (M10: `local` is saved on this computer).
  const hasSaved = form.source !== "reference" && savedRef.startsWith(`${form.source}:`) &&
    project.credentialState[String(service?.id)] !== "missing";
  const askSecret = form.auth !== "none" && form.source !== "reference" && (!hasSaved || editSecret);
  const credentialMissing = !creating && project.credentialState[String(service?.id)] === "missing";

  useDraftSave("configuration", dirty, async () => !!await save());
  async function save(): Promise<string | undefined> {
    const { draft, secret, error: invalid } = serviceDraft(form, creating, service);
    if (invalid) { setError({ text: invalid, issues: [] }); return; }
    const before = new Set(project.document.services.map((item) => String(item.id)));
    try {
      const { snapshot: next } = await call("saveService", { service: draft, originalId: creating ? null : String(service.id), secret });
      setError(undefined);
      setEditSecret(false);
      const id = creating ? String(next.project!.document.services.find((item) => !before.has(String(item.id)))?.id ?? "") : String(service.id);
      if (creating) onSaved(id); else reset();
      return id;
    } catch (cause) { setError(message(cause)); }
  }
  async function run(kind: "test" | "models") {
    setBusy(kind);
    let id: string | undefined;
    try {
      id = dirty || creating ? await save() : String(service!.id);
      if (!id) return;
      if (kind === "test") {
        setResults(id, { test: undefined });
        setResults(id, { test: (await call("testService", { id })).result });
      } else if (form.kind === "tts") await call("discoverService", { id });
      else setResults(id, { models: (await call("discoverModels", { id })).result.models });
      setError(undefined);
    } catch (cause) {
      if (id && kind === "test") setResults(id, { test: { available: false, diagnostics: [message(cause).text], elapsedMs: 0 } });
      else setError(message(cause));
    } finally { setBusy(undefined); }
  }
  /** Ask the Library which provider the endpoint speaks. Read-only; the choice is applied only by saving the service. */
  async function detect() {
    setBusy("detect");
    try {
      const saved = !creating && !dirty;
      const { result } = await call("detectProvider", { id: saved ? String(service!.id) : null, endpoint: form.endpoint, kind: form.kind });
      setDetection(result.detection);
      setError(undefined);
    } catch (cause) { setDetection(undefined); setError(message(cause)); } finally { setBusy(undefined); }
  }
  const labelOf = (id: string) => implementations.find((item) => item.id === id)?.label ?? id;
  const selectedImplementation = implementations.find((item) => item.id === form.implementation);
  async function remove() {
    try { await call("deleteService", { id: String(service!.id) }); onDeleted(); } catch (cause) { setError(message(cause)); }
  }

  return <form className="editor" onSubmit={(event) => { event.preventDefault(); void save(); }} aria-label="Service editor">
    <h2>{creating ? "New service" : form.name || "Service"}{dirty && <span className="dirty" title="Unsaved form changes"> •</span>}</h2>
    <IssueList issues={problems} />
    <div className="grid">
      <Field label="Name"><input required value={form.name} data-testid="service-name" onChange={(event) => set({ name: event.target.value })} /></Field>
      <Field label="Family">
        <select value={form.kind} data-testid="service-kind" onChange={(event) => {
          const kind = event.target.value as "tts" | "llm";
          set({ kind, implementation: defaultImplementation(kind) });
        }}><option value="tts">Text to speech (TTS)</option><option value="llm">Language model (LLM)</option></select></Field>
      <Field label="Implementation" hint={selectedImplementation?.description || "The API this service speaks. Detect can recommend one."}>
        <select value={form.implementation} data-testid="service-implementation" onChange={(event) => set({ implementation: event.target.value })}>
          {implementations.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
          {!implementations.some((item) => item.id === form.implementation) && form.implementation &&
            <option value={form.implementation}>{form.implementation} (not available)</option>}
        </select></Field>
      <Field label="Endpoint URL" hint={form.auth !== "none" && (creating || dirty)
        ? "Base URL of the API. Detect sends no credential until the service is saved."
        : "Base URL of the API, for example http://localhost:8000/v1 (CosyVoice: the server root)."}>
        <div className="inline">
          <input value={form.endpoint} placeholder="http://localhost:8000/v1" data-testid="service-endpoint"
            onChange={(event) => { set({ endpoint: event.target.value }); setDetection(undefined); }} />
          <button type="button" className="secondary" disabled={!!busy || !form.endpoint.trim()} data-testid="service-detect"
            title="Read-only: the model listing and the server's API description. Nothing is generated or changed."
            onClick={() => void detect()}>{busy === "detect" ? "Detecting…" : "Detect"}</button>
        </div>
        {detection && <DetectionResult detection={detection} current={form.implementation} labelOf={labelOf}
          use={(implementation) => set({ implementation })} />}
      </Field>
      <Field label="Default model" hint={models ? models.length ? "Discovered models:" : "The service listed no models."
        : form.kind === "tts" ? "Voices use this model unless they name another. Discover lists the models and what each can do."
        : "Director uses this model unless it names another."}>
        <div className="inline">
          <input value={form.model} list="service-models" data-testid="service-model" onChange={(event) => set({ model: event.target.value })} />
          <button type="button" className="secondary" disabled={!!busy} data-testid="service-discover" onClick={() => void run("models")}>
            {busy === "models" ? "Discovering…" : "Discover"}</button>
        </div>
        {models && models.length > 0 && <div className="chips" data-testid="service-models">
          {models.map((model) => <button type="button" key={model} className="chip" onClick={() => set({ model })}>{model}</button>)}</div>}
        <datalist id="service-models">{(models ?? project.models[String(service?.id)]?.map((item) => item.model) ?? [])
          .map((model) => <option key={model} value={model} />)}</datalist>
      </Field>
    </div>
    <fieldset className="group"><legend>Authentication</legend>
      <div className="grid">
        <Field label="Method">
          <select value={form.auth} data-testid="service-auth" onChange={(event) => set({ auth: event.target.value as ServiceForm["auth"] })}>
            <option value="none">None (local service)</option><option value="bearer">API key / bearer token</option>
            <option value="header">Custom header</option><option value="basic">User name and password</option>
          </select></Field>
        {form.auth === "header" && <Field label="Header name"><input value={form.header} placeholder="x-api-key" data-testid="service-header"
          onChange={(event) => set({ header: event.target.value })} /></Field>}
        {form.auth === "basic" && <Field label="User name"><input value={form.username} data-testid="service-username"
          onChange={(event) => set({ username: event.target.value })} /></Field>}
        {form.auth !== "none" && <Field label="Keep the credential">
          <select value={form.source} data-testid="service-credential-source" onChange={(event) => { set({ source: event.target.value as ServiceForm["source"] }); setEditSecret(false); }}>
            <option value="local">Securely on this computer (recommended)</option>
            <option value="stored">In the project file, encrypted with a project password</option>
            <option value="reference">From an environment variable</option>
          </select></Field>}
      </div>
      {credentialMissing && <p className="note" data-testid="service-credential-missing">This project's credential for this service is not saved on this computer
        (for example after moving the project). Enter it again to use the service here.</p>}
      {form.auth !== "none" && form.source === "reference" && <Field label="Credential reference"
        hint={<>A reference such as <code>env:OPENAI_API_KEY</code>, never the secret itself. Studio reads that environment variable when it calls the service.</>}>
        <input value={form.credentialRef} placeholder="env:OPENAI_API_KEY" data-testid="service-credential"
          onChange={(event) => set({ credentialRef: event.target.value })} /></Field>}
      {form.auth !== "none" && form.source !== "reference" && (askSecret
        ? <Field label={form.auth === "basic" ? "Password" : form.auth === "header" ? "Header value" : "API key or token"}
          hint={form.source === "local" ? "Write-only. Saved in this computer's secure credential store (Keychain); the project file keeps only a reference, so a copy opened elsewhere asks for it again."
            : "Write-only. Encrypted in the project file; saving asks you to set a project password, needed to open the project."}>
          <input type="password" autoComplete="off" value={form.secret} data-testid="service-secret"
            onChange={(event) => set({ secret: event.target.value })} placeholder={hasSaved ? "Enter a new value to replace it" : ""} /></Field>
        : <div className="stored" data-testid="service-secret-stored">{form.source === "local" ? "Saved on this computer" : "Encrypted in this project"}: <code>••••••••</code>
          <button type="button" className="quiet" data-testid="service-secret-replace" onClick={() => setEditSecret(true)}>Replace…</button></div>)}
    </fieldset>
    <details className="advanced" data-testid="service-advanced"><summary>Advanced</summary>
      <div className="grid">
        <Field label="ID" hint={creating ? "Leave empty to derive it from the name. IDs never change later." : "Voices and Director refer to this ID."}>
          <input value={form.id} disabled={!creating} data-testid="service-id" onChange={(event) => set({ id: event.target.value })} /></Field>
        <Field label="Timeout (seconds)" hint="Long text on CPU inference can take minutes. Default 300.">
          <input inputMode="decimal" value={form.timeoutSeconds} placeholder="300" data-testid="service-timeout"
            onChange={(event) => set({ timeoutSeconds: event.target.value })} /></Field>
      </div>
      <Field label="Provider options" hint="Passed to the implementation; unsupported names are reported. Example: maxInputCharacters = 1000.">
        <RowsEditor rows={form.parameters} onChange={(parameters) => set({ parameters })} testid="service-param" keyLabel="Option" valueLabel="Value" /></Field>
    </details>
    <ErrorBox error={error} />
    {service && form.kind === "tts" && <Discovery snapshot={snapshot} call={call} serviceId={String(service.id)}
      useModel={(model) => set({ model })} />}
    {test && <div className={test.available ? "result ok" : "result fail"} role="status" data-testid="service-test-result">
      <strong>{test.available ? "✓ Connected" : "✗ Not available"}</strong> <span className="muted">({test.elapsedMs} ms)</span>
      <ul>{test.diagnostics.map((line, index) => <li key={index}>{line}</li>)}</ul>
    </div>}
    <div className="actions">
      <button type="submit" data-testid="service-save" disabled={!!busy || (!dirty && !creating)}>{creating ? "Create service" : "Save service"}</button>
      <button type="button" className="secondary" data-testid="service-test" disabled={!!busy} onClick={() => void run("test")}>
        {busy === "test" ? "Testing…" : dirty || creating ? "Save & test connection" : "Test connection"}</button>
      {!creating && <button type="button" className="danger" data-testid="service-delete" onClick={() => void remove()}>Delete</button>}
    </div>
  </form>;
}

/** The Library's provider recommendation; the user confirms by choosing it and saving the service. */
function DetectionResult({ detection, current, labelOf, use }: { detection: DetectionView; current: string; labelOf: (id: string) => string;
  use: (implementation: string) => void }) {
  const headline = detection.status === "recognized" ? `Recognized: ${labelOf(detection.recommended!)}`
    : detection.status === "compatible" ? `Probably compatible: ${labelOf(detection.recommended!)} (not confirmed by the server)`
    : detection.status === "uncertain" ? "Several implementations could fit; choose one."
    : detection.reachable ? "No implementation recognized this API. Choose one, or register a custom provider in code."
    : "The endpoint did not answer. Check the URL, or choose an implementation manually.";
  return <div className={`result ${detection.status === "unknown" ? "fail" : "ok"}`} role="status" data-testid="service-detection"
    data-status={detection.status}>
    <strong>{headline}</strong>
    {detection.recommended && detection.recommended !== current && <> <button type="button" className="small" data-testid="detect-use-recommended"
      onClick={() => use(detection.recommended!)}>Use {labelOf(detection.recommended)}</button></>}
    {detection.recommended && detection.recommended === current && <span className="muted"> — already selected</span>}
    <ul>
      {detection.candidates.map((item) => <li key={item.id} data-testid={`detect-candidate-${item.id}`}>
        <strong>{item.label}</strong> <span className={`tag${item.match === "recognized" ? " accent" : ""}`}>{item.match}</span>{" "}
        <span className="muted small">{item.reasons.join(" ")}</span>
        {item.id !== current && item.id !== detection.recommended &&
          <button type="button" className="quiet small" onClick={() => use(item.id)}>Use</button>}
      </li>)}
      {detection.models.length > 0 && <li className="muted small">Models listed: {detection.models.slice(0, 6).join(", ")}
        {detection.models.length > 6 ? ` and ${detection.models.length - 6} more` : ""}</li>}
    </ul>
    {!detection.reachable && <p className="muted small">{detection.diagnostics.join(" ")}</p>}
  </div>;
}

/** Discovered models of a TTS service with their Library capabilities, and native speaker import. */
function Discovery({ snapshot, call, serviceId, useModel }: { snapshot: Snapshot; call: Call; serviceId: string; useModel: (model: string) => void }) {
  const project = snapshot.project!;
  const models = project.models[serviceId] ?? [];
  const discovery = project.discovery[serviceId];
  const [chosen, setChosen] = useState<Record<string, string[]>>({});
  const [error, setError] = useState<Problem>();
  const [note, setNote] = useState<string>();
  const service = project.document.services.find((item) => item.id === serviceId);
  const imported = (model: string, speaker: string) => project.document.voices.some((voice) => voice.serviceId === serviceId &&
    String(voice.model ?? service?.model ?? "") === model && (voice.source as Record<string, unknown>).type === "native" &&
    String((voice.source as Record<string, unknown>).speaker).toLowerCase() === speaker.toLowerCase());
  async function importVoices(model: string, speakers: string[] | null) {
    try {
      const { result } = await call("importVoices", { serviceId, model, speakers });
      setNote(`Imported ${result.created.length} voice${result.created.length === 1 ? "" : "s"}` +
        (result.existing.length ? `; ${result.existing.length} already in the project (unchanged)` : "") + ".");
      setChosen((all) => ({ ...all, [model]: [] }));
      setError(undefined);
    } catch (cause) { setError(message(cause)); }
  }
  if (!models.length && !discovery) return null;
  return <fieldset className="group" data-testid="service-discovery"><legend>Models and voices</legend>
    {discovery && <p className={discovery.reachable ? "muted small" : "error-text"} data-testid="service-discovery-status">
      {discovery.reachable ? `Discovery: ${discovery.diagnostics.join(" ")}` : `Discovery failed: ${discovery.diagnostics.join(" ")} ` +
        "The service and its voices are unchanged; capabilities below come from known profiles and the service options."}</p>}
    {models.map((item) => {
      const capabilities = item.capabilities;
      const speakers = capabilities.voices ?? [];
      const selection = chosen[item.model] ?? [];
      const open = speakers.filter((voice) => !imported(item.model, voice.voice));
      return <div className="model" key={item.model} data-testid={`model-${item.model}`}>
        <div className="model-head"><code>{item.model}</code>
          {item.isDefault && <span className="tag accent">default</span>}
          {item.listed === true && <span className="tag">listed</span>}
          {item.listed === false && <span className="tag warn">not listed</span>}
          {item.remoteVoices && <span className="tag" data-testid={`model-remote-voices-${item.model}`}>voices listed by the service</span>}
          {!item.isDefault && <button type="button" className="quiet small" onClick={() => useModel(item.model)}>Use as default</button>}
        </div>
        <CapabilityLine capabilities={capabilities} testid={`model-capabilities-${item.model}`} />
        {capabilities.description && <p className="muted small">{capabilities.description}</p>}
        {capabilities.native === "unsupported" ? null : speakers.length === 0
          ? <ModelVoices item={item} list={(refresh) => void call("discoverVoices", { serviceId, model: item.model, refresh })
            .catch((cause) => setError(message(cause)))} />
          : <div className="speakers">
            {speakers.map((voice) => {
              const done = imported(item.model, voice.voice);
              return <label key={voice.voice} className={`speaker${done ? " done" : ""}`} title={voice.description}>
                <input type="checkbox" disabled={done} checked={done || selection.includes(voice.voice)} data-testid={`speaker-${voice.voice}`}
                  onChange={(event) => setChosen((all) => ({ ...all, [item.model]: event.target.checked
                    ? [...selection, voice.voice] : selection.filter((name) => name !== voice.voice) }))} />
                <span><strong>{voice.label}</strong> <span className="muted small">{Object.values(voice.attributes).slice(0, 3).join(" · ")}</span>
                  {done && <span className="tag">imported</span>}</span>
              </label>;
            })}
            <div className="actions">
              <button type="button" className="small" data-testid="import-selected" disabled={!selection.length}
                onClick={() => void importVoices(item.model, selection)}>Import selected ({selection.length})</button>
              <button type="button" className="secondary small" data-testid="import-all" disabled={!open.length}
                onClick={() => void importVoices(item.model, null)}>Import all{open.length ? ` (${open.length})` : ""}</button>
            </div>
          </div>}
      </div>;
    })}
    {note && <p className="ok-text" role="status" data-testid="import-result">{note}</p>}
    <ErrorBox error={error} />
  </fieldset>;
}

/** A model's voice catalog when it has no voices to import yet: not listed yet, listing, failed, empty or unknown. */
function ModelVoices({ item, list }: { item: ModelView; list: (refresh: boolean) => void }) {
  const catalog = item.voiceCatalog;
  const line = (text: ReactNode, className = "muted small") =>
    <p className={className} data-testid={`model-voices-${item.model}`} data-state={catalog.state}>{text}</p>;
  switch (catalog.state) {
    case "discovering": return line("Listing this model's voices…");
    case "unqueried": return item.listed === false
      ? line("The service does not list this model, so its voices are not requested.")
      : line(<>The service can list this model's voices. <button type="button" className="quiet small" data-testid={`model-list-voices-${item.model}`}
        onClick={() => list(false)}>List voices</button></>);
    case "failed": return line(<>Voice listing failed: {catalog.diagnostics.join(" ")} <button type="button" className="quiet small"
      data-testid={`model-list-voices-${item.model}`} onClick={() => list(true)}>Try again</button></>, "error-text");
    case "empty": return line("The service listed no voices for this model.");
    case "unknown": return line(item.capabilities.native === "supported"
      ? "The speaker list of this model is not known: create native voices by entering the speaker ID." : "Built-in speaker support is unknown.");
    default: return null;
  }
}

// -------------------------------------------------------------------------------------------------
// Voice presets
// -------------------------------------------------------------------------------------------------

export function PresetsPanel({ snapshot, call, selected, select, generate, player, navigate }: {
  snapshot: Snapshot; call: Call; selected: string | undefined; select: (id: string | undefined) => void;
  generate: Generate; player: Player; navigate: (section: Section, id?: string) => void;
}) {
  const project = snapshot.project!;
  const presets = project.document.presets;
  const tts = project.document.services.filter((item) => item.kind === "tts");
  const current = selected === "new" ? undefined : presets.find((item) => item.id === selected) ?? presets[0];
  const creating = selected === "new" || !current;
  const [error, setError] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  const [dirtyId, setDirtyId] = useState<string>();
  const deletion = useDeletion({ order: presets.map((preset) => String(preset.id)), shownId: creating ? undefined : String(current!.id), dirtyId,
    select, remove: (id) => call("deletePreset", { id }) });
  const defaultTts = String(project.document.defaults.ttsServiceId ?? "");
  const target = defaultTts || (tts.length === 1 ? String(tts[0]!.id) : "");
  async function automatic() {
    setBusy(true);
    try {
      const { result } = await call("generatePreset", { serviceId: target || null });
      setError(undefined);
      select(result.id);
    } catch (cause) { setError(message(cause)); } finally { setBusy(false); }
  }
  return <section className="split" aria-label="Voice presets">
    <nav className="list">
      <div className="list-head"><h2>Voice presets <span className="count">{presets.length}</span></h2>
        <div className="head-actions">
          <IconButton icon="sparkle" label="New preset (automatic)" testid="preset-new" accent disabled={busy || tts.length === 0}
            hint="a complete, distinct preset: an unused voice first, then a delivery style the model supports; no audio is generated"
            onClick={() => void automatic()} />
          <IconButton icon="plus" label="Add a preset manually" testid="preset-add" onClick={() => select("new")} />
        </div></div>
      {tts.length > 1 && <label className="field compact"><span className="label">New presets use</span>
        <select value={defaultTts} data-testid="preset-target" onChange={async (event) => {
          try { await call("updateDefaults", { ttsServiceId: event.target.value || null }); } catch (cause) { setError(message(cause)); }
        }}><option value="">Choose a TTS service…</option>
          {tts.map((item) => <option key={String(item.id)} value={String(item.id)}>{String(item.name)}</option>)}</select></label>}
      {tts.length === 0 && <p className="empty">Add a TTS service first; a preset speaks through one.</p>}
      <ErrorBox error={error ?? deletion.error} />
      <div className="list-scroll" data-testid="preset-list">{presets.map((preset) => {
        const id = String(preset.id);
        const problems = issuesFor(snapshot, `presets/${id}`).length;
        const ready = project.readiness.presets[id]?.ready !== false;
        return <div key={id} className="item-row">
          <button className={`item ${!creating && current?.id === preset.id ? "selected" : ""}`} data-testid={`preset-item-${id}`} onClick={() => select(id)}>
            <strong>{String(preset.name)}</strong>
            <span className="muted">{voiceLabel(snapshot, preset.voiceId)}</span>
            {(problems > 0 || !ready) && <span className="badge warn">{problems || "!"}</span>}
          </button>
          <IconButton icon="trash" label={`Delete ${String(preset.name)}`} testid={`preset-item-delete-${id}`} danger
            armed={deletion.armed === id ? "Delete?" : undefined} onClick={() => void deletion.run(id)} />
        </div>;
      })}</div>
    </nav>
    <PresetEditor key={creating ? "new" : String(current!.id)} snapshot={snapshot} call={call} preset={creating ? undefined : current}
      onSaved={(id) => select(id)} generate={generate} player={player} navigate={navigate}
      onDirty={(dirty) => setDirtyId(dirty && !creating ? String(current!.id) : undefined)}
      deleteArmed={!creating && deletion.armed === String(current!.id)} onDelete={() => void deletion.run(String(current!.id))} />
  </section>;
}

function PresetEditor({ snapshot, call, preset, onSaved, onDirty, onDelete, deleteArmed, generate, player, navigate }: {
  snapshot: Snapshot; call: Call; preset: Draft | undefined; onSaved: (id: string) => void; onDirty: (dirty: boolean) => void;
  onDelete: () => void; deleteArmed: boolean; generate: Generate; player: Player; navigate: (section: Section, id?: string) => void;
}) {
  const creating = !preset;
  const project = snapshot.project!;
  const voices = project.document.voices;
  const { form, setForm, dirty, reset } = useForm<PresetForm>(preset,
    () => presetForm(preset, String(voices[0]?.id ?? "")), creating ? "new" : String(preset.id));
  const [error, setError] = useState<Problem>();
  const set = (change: Partial<PresetForm>) => setForm({ ...form, ...change });
  const voice = voices.find((item) => item.id === form.voiceId);
  const source = (voice?.source ?? {}) as Record<string, unknown>;
  const service = project.document.services.find((item) => item.id === voice?.serviceId);
  const capabilities = voice ? capabilitiesOf(snapshot, String(voice.serviceId), voice.model as string | undefined) : undefined;
  const problems = preset ? issuesFor(snapshot, `presets/${String(preset.id)}`) : [];
  const label = `${form.name || "Preset"} (editor)`;
  const target: PreviewTarget | null = voice ? { voiceId: String(voice.id), ...presetUse(form) } : null;
  const { readiness } = useReadiness(call, target, snapshot.revision);
  const promptUnsupported = capabilities?.instructions === "unsupported";

  useDraftSave("configuration", dirty, async () => !!await save());
  async function save(): Promise<string | undefined> {
    const { draft, error: invalid } = presetDraft(form, creating);
    if (invalid) { setError({ text: invalid, issues: [] }); return; }
    try {
      const { result } = await call("savePreset", { preset: draft, originalId: creating ? null : String(preset.id) });
      setError(undefined);
      const id = creating ? String(result.id) : String(preset.id);
      if (creating) onSaved(id); else reset();
      return id;
    } catch (cause) { setError(message(cause)); }
  }
  useEffect(() => { onDirty(dirty); }, [dirty]); // eslint-disable-line react-hooks/exhaustive-deps
  const voiceAsset = source.type === "reference" ? project.document.assets.find((item) => item.id === source.assetId) : undefined;
  const voiceSeconds = (voiceAsset?.audio as Record<string, number> | undefined)?.durationSeconds;
  const accepted = capabilities?.parameters ?? null;
  const parameterKeys = form.parameters.map((row) => row.key.trim()).filter(Boolean);

  if (voices.length === 0 && creating) {
    return <div className="editor"><h2>New preset</h2>
      <p className="empty">A preset speaks with a Voice Identity. Import a model's speakers on the AI Services page, create a voice, or
        build one from a recording in the Voice Lab.</p>
      <div className="actions"><button className="secondary" onClick={() => navigate("services")}>AI Services</button>
        <button className="secondary" onClick={() => navigate("voices")}>Voices</button>
        <button className="secondary" onClick={() => navigate("lab")}>Voice Lab</button></div></div>;
  }
  return <form className="editor" onSubmit={(event) => { event.preventDefault(); void save(); }} aria-label="Preset editor">
    <div className="editor-head">
      <h2 data-testid="preset-title">{creating ? "New voice preset" : form.name || "Preset"}{dirty && <span className="dirty" title="Unsaved form changes"> •</span>}</h2>
      {!creating && <div className="head-actions">
        <IconButton icon="trash" label="Delete this preset" testid="preset-delete" danger armed={deleteArmed ? "Discard edits and delete?" : undefined}
          onClick={onDelete} /></div>}
    </div>
    <IssueList issues={problems} />
    {/* Who speaks: the Voice Identity owns service, model, speaker or reference audio and its intrinsic attributes. */}
    <fieldset className="group"><legend>Speaks with</legend>
      <Field label="Voice" hint="Service, model, speaker or reference audio and the voice's own attributes belong to the voice; edit them there.">
        <select value={form.voiceId} data-testid="preset-voice" onChange={(event) => set({ voiceId: event.target.value })}>
          {project.document.services.filter((item) => item.kind === "tts").map((item) => {
            const own = voices.filter((candidate) => candidate.serviceId === item.id);
            return own.length ? <optgroup key={String(item.id)} label={String(item.name)}>
              {own.map((candidate) => <option key={String(candidate.id)} value={String(candidate.id)}>{voiceLabel(snapshot, candidate.id)}</option>)}
            </optgroup> : null;
          })}
          {!voice && <option value={form.voiceId}>{form.voiceId || "Choose a voice"} (missing)</option>}
        </select></Field>
      {voice && <div className="voice-card" data-testid="preset-voice-card">
        <div><span className="tag accent">{source.type === "reference" ? "Reference voice" : "Built-in speaker"}</span>
          <strong>{String(voice.name)}</strong>{" "}
          <span className="muted" data-testid="preset-voice-summary">{String(service?.name ?? voice.serviceId)} · {String(voice.model ?? service?.model ?? "service default model")} ·{" "}
            {source.type === "reference" ? `reference recording${voiceSeconds ? ` (${voiceSeconds} s)` : ""}` : `speaker ${String(source.speaker)}`}</span>
          {source.type === "reference" && <PlayButton player={player} audioKey={`voice:${String(voice.id)}:${String(source.assetId)}`} label="Reference"
            testid="preset-voice-play" load={async () => (await call("voiceAudio", { id: String(voice.id) })).result} />}
          <button type="button" className="quiet small" data-testid="preset-open-voice" onClick={() => navigate("voices", String(voice.id))}>Open voice</button></div>
        <CapabilityLine capabilities={capabilities} />
        {Object.keys(voice.attributes as object).length > 0 && <p className="muted small" data-testid="preset-voice-attributes">Voice attributes (from the
          voice, read-only here): {Object.entries(voice.attributes as Record<string, string>).map(([key, value]) => `${key}: ${value}`).join(" · ")}</p>}
      </div>}
    </fieldset>
    {/* How it is used: the preset's own name, description and usage attributes. */}
    <fieldset className="group"><legend>Preset</legend>
      <div className="grid">
        <Field label="Name"><input required value={form.name} data-testid="preset-name" onChange={(event) => set({ name: event.target.value })} /></Field>
        <Field label="ID" hint={creating ? "Leave empty to derive it from the name." : "Apps refer to this ID; it never changes."}>
          <input value={form.id} disabled={!creating} data-testid="preset-id" onChange={(event) => set({ id: event.target.value })} /></Field>
        <Field label="Description"><input value={form.description} data-testid="preset-description" onChange={(event) => set({ description: event.target.value })} /></Field>
        <Field label="Preset attributes" hint="How this preset is used or delivered (usage, delivery, pace …), for people and future selection. The voice keeps its intrinsic attributes. Never sent to the TTS service.">
          <RowsEditor rows={form.attributes} onChange={(attributes) => set({ attributes })} testid="preset-attr"
            keyLabel="Attribute" valueLabel="Value" suggestions={suggestedAttributes} /></Field>
      </div>
    </fieldset>
    {/* How it sounds: what is sent with every generation. */}
    <fieldset className="group"><legend>Delivery</legend>
    <Field label="Voice Prompt" hint={promptUnsupported ? form.prompt.trim()
      ? `${capabilities?.label ?? "This model"} does not accept a Voice Prompt: clear it to use this preset.`
      : `${capabilities?.label ?? "This model"} does not accept a Voice Prompt.`
      : capabilities?.instructions === "unknown" ? "Whether this model follows a Voice Prompt is unknown; it is sent as written."
      : "TTS instruction sent with every generation from this preset (tone, emotion, pace). Not an LLM prompt; it works without Director."}>
      <textarea className="prompt" rows={3} value={form.prompt} data-testid="preset-prompt" disabled={promptUnsupported && !form.prompt.trim()}
        onChange={(event) => set({ prompt: event.target.value })} /></Field>
    <ReadinessList readiness={readiness} testid="preset-prompt-reasons" only={(field) => field === "prompt"} />
      <Field label="Generation parameters" hint={accepted ? `Accepted by this model: ${accepted.join(", ") || "none"}` +
        (capabilities?.languages ? `. Languages: ${capabilities.languages.join(", ")}` : "")
        : "Which parameters this model accepts is not known; they are sent as written (for example language = Chinese)."}>
        <RowsEditor rows={form.parameters} onChange={(parameters) => set({ parameters })} testid="preset-param" keyLabel="Parameter" valueLabel="Value"
          suggestions={accepted ?? []} />
        {parameterKeys.length > 0 && <div className="capabilities" data-testid="preset-param-support">{parameterKeys.map((key) =>
          <SupportTag key={key} label={key} support={accepted === null ? "unknown" : accepted.includes(key) ? "supported" : "unsupported"} />)}</div>}
      </Field>
    </fieldset>
    <ReadinessList readiness={readiness} testid="preset-param-reasons" only={(field) => field.startsWith("parameters")} />
    <details className="advanced" data-testid="preset-director"><summary>Advanced · Director</summary>
      <p className="muted">Director adds a performance only where this model supports it; turn a control off to keep this preset's delivery fixed.</p>
      <label className="check"><input type="checkbox" data-testid="preset-director-instructions" checked={form.directorInstructions}
        disabled={capabilities?.instructions === "unsupported"} onChange={(event) => set({ directorInstructions: event.target.checked })} />
        Director may add emotional instructions{capabilities?.instructions === "unsupported" ? " (not supported by this model)" : ""}</label>
      <label className="check"><input type="checkbox" data-testid="preset-director-speed" checked={form.directorSpeed}
        disabled={!!accepted && !accepted.includes("speed")} onChange={(event) => set({ directorSpeed: event.target.checked })} />
        Director may change speaking speed{accepted && !accepted.includes("speed") ? " (not supported by this model)" : ""}</label>
    </details>
    <ErrorBox error={error} />
    <div className="actions">
      <button type="submit" data-testid="preset-save" disabled={!dirty && !creating}>{creating ? "Create preset" : "Save preset"}</button>
    </div>
    <QuickPreview snapshot={snapshot} target={target} readiness={readiness} label={label} generate={generate} player={player}
      testid="preset-try" match={(take) => take.label === label} />
  </form>;
}
