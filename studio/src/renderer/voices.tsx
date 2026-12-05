import { useDraftSave } from "./save.ts";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { PreviewTarget, Snapshot, VoiceCatalogView } from "../bridge/protocol.ts";
import { CapabilityLine, ErrorBox, Field, IconButton, IssueList, ReadinessList, RowsEditor, capabilitiesOf, issuesFor, message, useDeletion,
  useForm, useReadiness } from "./common.tsx";
import type { Call, Problem, Section } from "./common.tsx";
import { rowsToObject, suggestedVoiceAttributes, toRows, voiceDraft, voiceForm, voiceSource } from "./forms.ts";
import type { Draft, Row, VoiceForm } from "./forms.ts";
import { PlayButton, QuickPreview, TakeRow } from "./preview.tsx";
import type { Generate, Player } from "./preview.tsx";

type Navigate = (section: Section, id?: string) => void;

/** Voice attribute names worth suggesting: common ones plus those character attributes map to (M3 `voiceAttribute`). */
function attributeSuggestions(snapshot: Snapshot): string[] {
  const mapped = snapshot.project!.document.characterAttributes.map((item) => item.voiceAttribute).filter((item): item is string => typeof item === "string");
  return [...new Set([...mapped, ...suggestedVoiceAttributes])];
}

const sourceOf = (voice: Draft) => (voice.source ?? {}) as Record<string, unknown>;
/**
 * Select values that switch a model or speaker field to manual entry, or keep a speaker the catalog does not list.
 * Plain text (snapshots and accessibility read them); the spaces and colons keep them apart from real identifiers.
 */
const other = ":: other ::";
const unlisted = ":: unlisted ::";

/** Short words describing a native voice from its catalog attributes ("Chinese · female"). */
const facts = (attributes: Record<string, string>) => Object.values(attributes).slice(0, 2).join(" · ");

// -------------------------------------------------------------------------------------------------
// Voices
// -------------------------------------------------------------------------------------------------

export function VoicesPanel({ snapshot, call, selected, select, generate, player, navigate }: {
  snapshot: Snapshot; call: Call; selected: string | undefined; select: (id: string | undefined) => void; generate: Generate; player: Player;
  navigate: Navigate;
}) {
  const project = snapshot.project!;
  const voices = project.document.voices;
  const tts = project.document.services.filter((item) => item.kind === "tts");
  const current = selected === "new" ? undefined : voices.find((item) => item.id === selected) ?? voices[0];
  const creating = selected === "new" || !current;
  const missing = voices.filter((voice) => !tts.some((service) => service.id === voice.serviceId));
  // List order (grouped by service, then voices whose service is missing): the neighbour of a deleted item comes next.
  const order = [...tts.flatMap((service) => voices.filter((voice) => voice.serviceId === service.id)), ...missing].map((voice) => String(voice.id));
  const [dirtyId, setDirtyId] = useState<string>();
  const deletion = useDeletion({ order, shownId: creating ? undefined : String(current!.id), dirtyId, select,
    remove: (id) => call("deleteVoice", { id }) });
  const row = (voice: Draft) => {
    const id = String(voice.id);
    const source = sourceOf(voice);
    const ready = project.readiness.voices[id]?.ready !== false;
    const used = project.usage.voices[id] ?? [];
    return <div key={id} className="item-row">
      <button className={`item ${!creating && current?.id === voice.id ? "selected" : ""}`} data-testid={`voice-item-${id}`} onClick={() => select(id)}>
        <strong>{String(voice.name)}</strong>
        <span className="muted"><span className={`tag ${source.type === "reference" ? "accent" : ""}`}>{source.type === "reference" ? "Reference" : "Speaker"}</span>
          {source.type === "reference" ? "" : String(source.speaker)}{used.length ? ` · ${used.length} preset${used.length === 1 ? "" : "s"}` : ""}</span>
        {!ready && <span className="badge warn">!</span>}
      </button>
      <IconButton icon="trash" label={`Delete ${String(voice.name)}`} testid={`voice-item-delete-${id}`} danger
        hint={used.length ? `used by ${used.join(", ")}; reassign or delete those presets first` : undefined}
        armed={deletion.armed === id ? "Delete?" : undefined} onClick={() => void deletion.run(id)} />
    </div>;
  };
  return <section className="split" aria-label="Voices">
    <nav className="list">
      <div className="list-head"><h2>Voices <span className="count">{voices.length}</span></h2>
        <div className="head-actions">
          <IconButton icon="speaker" label="Add built-in speaker" testid="voice-add" accent disabled={tts.length === 0} onClick={() => select("new")} />
          <IconButton icon="recording" label="Create voice from recording" testid="voice-lab" onClick={() => navigate("lab")} />
        </div></div>
      {tts.length === 0 ? <p className="empty">Add a TTS service first; a voice belongs to a service and model.</p>
        : voices.length === 0 && <p className="empty">No voices yet. Import a model's speakers on the AI Services page (Discover), add one here,
          or build a reference voice in the Voice Lab.</p>}
      <ErrorBox error={deletion.error} />
      <div className="list-scroll" data-testid="voice-list">{tts.map((service) => {
        const own = voices.filter((voice) => voice.serviceId === service.id);
        if (!own.length) return null;
        return <div key={String(service.id)}><div className="list-group">{String(service.name)}</div>{own.map(row)}</div>;
      })}
      {missing.length > 0 && <div><div className="list-group">Missing service</div>{missing.map(row)}</div>}
      </div>
    </nav>
    <VoiceEditor key={creating ? "new" : String(current!.id)} snapshot={snapshot} call={call} voice={creating ? undefined : current}
      onSaved={(id) => select(id)} generate={generate} player={player} navigate={navigate}
      onDirty={(dirty) => setDirtyId(dirty && !creating ? String(current!.id) : undefined)}
      deleteArmed={!creating && deletion.armed === String(current!.id)} onDelete={() => void deletion.run(String(current!.id))} />
  </section>;
}

function VoiceEditor({ snapshot, call, voice, onSaved, onDirty, onDelete, deleteArmed, generate, player, navigate }: {
  snapshot: Snapshot; call: Call; voice: Draft | undefined; onSaved: (id: string) => void; onDirty: (dirty: boolean) => void;
  onDelete: () => void; deleteArmed: boolean; generate: Generate; player: Player; navigate: Navigate;
}) {
  const creating = !voice;
  const project = snapshot.project!;
  const tts = project.document.services.filter((item) => item.kind === "tts");
  const { form, setForm, dirty, reset } = useForm<VoiceForm>(voice, () => voiceForm(voice, String(project.document.defaults.ttsServiceId ?? tts[0]?.id ?? "")),
    creating ? "new" : String(voice.id));
  const [error, setError] = useState<Problem>();
  const [confirming, setConfirming] = useState(false);
  const set = (change: Partial<VoiceForm>) => { setConfirming(false); setForm({ ...form, ...change }); };
  const service = tts.find((item) => item.id === form.serviceId);
  const models = project.models[form.serviceId] ?? [];
  const capabilities = capabilitiesOf(snapshot, form.serviceId, form.model.trim() || undefined);
  const effectiveModel = form.model.trim() || String(service?.model ?? "");
  const modelView = models.find((item) => item.model === effectiveModel);
  const catalog = modelView?.voiceCatalog;
  const listedModels = models.filter((item) => item.listed === true).map((item) => item.model);
  // Manual entry: chosen explicitly, or a model / speaker the known lists do not contain.
  const [manualModel, setManualModel] = useState(() => !!form.model.trim() && !models.some((item) => item.model === form.model.trim()));
  const [manualSpeaker, setManualSpeaker] = useState(false);
  const [previousModel, setPreviousModel] = useState<string>();
  const speakers = capabilities?.native !== "unsupported" ? capabilities?.voices ?? [] : [];
  const listedSpeaker = speakers.find((item) => item.voice.toLowerCase() === form.speaker.trim().toLowerCase());

  // The models a service offers are learned through the shared, cached discovery (nothing is changed by it).
  useEffect(() => { call("ensureDiscovery", { refresh: false }).catch(() => { /* reported per service in the snapshot */ }); }, [form.serviceId]); // eslint-disable-line react-hooks/exhaustive-deps
  // The selected model's own voice catalog, when the service can list one and lists the model (one request, cached).
  useEffect(() => {
    if (form.type === "native" && catalog?.state === "unqueried" && catalog.canList && modelView?.listed === true) {
      call("discoverVoices", { serviceId: form.serviceId, model: effectiveModel, refresh: false }).catch(() => { /* kept as the catalog state */ });
    }
  }, [form.serviceId, effectiveModel, catalog?.state, modelView?.listed]); // eslint-disable-line react-hooks/exhaustive-deps
  // A new voice on a service without a default model takes the only model the service lists.
  useEffect(() => {
    if (creating && !form.model.trim() && !service?.model && listedModels.length === 1) set({ model: listedModels[0]! });
  }, [creating, form.serviceId, listedModels.join("\n")]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Another service: its own models decide; a model of the previous service is kept only if this service knows it. */
  function changeService(serviceId: string) {
    const known = project.models[serviceId] ?? [];
    const model = form.model.trim();
    const keep = !model || known.some((item) => item.model === model);
    setPreviousModel(keep ? undefined : model);
    setManualModel(false);
    set({ serviceId, ...(!keep && { model: "" }) });
  }
  function changeModel(value: string) {
    if (value === other) { setManualModel(true); return; }
    setManualModel(false);
    setPreviousModel(undefined);
    set({ model: value });
  }
  function changeSpeaker(value: string) {
    if (value === other) { setManualSpeaker(true); return; }
    if (value === unlisted) return;
    setManualSpeaker(false);
    chooseSpeaker(value);
  }
  const profile = capabilities?.voices?.find((item) => item.voice.toLowerCase() === form.speaker.trim().toLowerCase());
  const asset = form.type === "reference" ? project.document.assets.find((item) => item.id === form.assetId) : undefined;
  const audio = (asset?.audio ?? {}) as Record<string, number>;
  const used = voice ? project.usage.voices[String(voice.id)] ?? [] : [];
  const problems = voice ? issuesFor(snapshot, `voices/${String(voice.id)}`) : [];
  const label = `${form.name || "Voice"} (voice editor)`;
  const target: PreviewTarget | null = form.serviceId && (form.type === "native" ? form.speaker.trim() : form.assetId)
    ? { voice: { serviceId: form.serviceId, ...(form.model.trim() && { model: form.model.trim() }), source: voiceSource(form) } } : null;
  const { readiness } = useReadiness(call, target, snapshot.revision);

  // What the saved voice actually is: changing it on an existing voice is confirmed first (presets speak with it).
  const saved = voice ? voiceForm(voice, "") : undefined;
  const identityChanges = saved ? [
    saved.serviceId !== form.serviceId && `service ${tts.find((item) => item.id === saved.serviceId)?.name ?? saved.serviceId} → ${String(service?.name ?? form.serviceId)}`,
    saved.model.trim() !== form.model.trim() && `model ${saved.model.trim() || "service default"} → ${form.model.trim() || "service default"}`,
    saved.type === "native" && form.type === "native" && saved.speaker.trim() !== form.speaker.trim() && `speaker ${saved.speaker.trim()} → ${form.speaker.trim()}`,
  ].filter((item): item is string => !!item) : [];

  useDraftSave("configuration", dirty, async () => !!await save());
  async function save(confirmed = false) {
    const { draft, error: invalid } = voiceDraft(form, creating);
    if (invalid) { setError({ text: invalid, issues: [] }); return false; }
    if (identityChanges.length && !confirmed) { setConfirming(true); return false; }
    setConfirming(false);
    try {
      const { result } = await call("saveVoice", { voice: draft, originalId: creating ? null : String(voice.id) });
      setError(undefined);
      if (creating) onSaved(String(result.id)); else reset();
      return true;
    } catch (cause) { setError(message(cause)); return false; }
  }
  async function duplicate() {
    try {
      const { result } = await call("duplicateVoice", { id: String(voice!.id) });
      setError(undefined);
      onSaved(String(result.id));
    } catch (cause) { setError(message(cause)); }
  }
  useEffect(() => { onDirty(dirty); }, [dirty]); // eslint-disable-line react-hooks/exhaustive-deps
  function chooseSpeaker(speaker: string) {
    const known = capabilities?.voices?.find((item) => item.voice === speaker);
    // Documented metadata fills an empty form; nothing the user entered is overwritten.
    set({ speaker, ...(known && !form.name.trim() && { name: known.label }), ...(known && !form.description.trim() && { description: known.description }),
      ...(known && !form.attributes.some((row) => row.key.trim()) && { attributes: toRows(known.attributes) }) });
  }

  if (creating && tts.length === 0) return <div className="editor"><h2>New voice</h2><p className="empty">Add a TTS service first.</p></div>;
  return <form className="editor" aria-label="Voice editor" onSubmit={(event) => { event.preventDefault(); void save(); }}>
    <div className="editor-head">
      <h2 data-testid="voice-title">{creating ? "New built-in speaker voice" : form.name || "Voice"}{dirty && <span className="dirty"> •</span>}</h2>
      {!creating && <div className="head-actions">
        <IconButton icon="copy" label="Duplicate this voice" testid="voice-duplicate" onClick={() => void duplicate()} />
        <IconButton icon="trash" label="Delete this voice" testid="voice-delete" danger armed={deleteArmed ? "Discard edits and delete?" : undefined}
          hint={used.length ? `used by ${used.join(", ")}; reassign or delete those presets first` : undefined} onClick={onDelete} />
      </div>}
    </div>
    <IssueList issues={problems} />
    <div className="grid">
      <Field label="Name"><input required value={form.name} data-testid="voice-name" onChange={(event) => set({ name: event.target.value })} /></Field>
      <Field label="ID" hint={creating ? "Leave empty to derive it from the name." : "Presets refer to this ID; it never changes."}>
        <input value={form.id} disabled={!creating} data-testid="voice-id" onChange={(event) => set({ id: event.target.value })} /></Field>
      <Field label="TTS service">
        <select value={form.serviceId} data-testid="voice-service" onChange={(event) => changeService(event.target.value)}>
          {tts.map((item) => <option key={String(item.id)} value={String(item.id)}>{String(item.name)}</option>)}
          {!service && <option value={form.serviceId}>{form.serviceId} (missing)</option>}
        </select></Field>
      <Field label="Model" hint={previousModel ? `${previousModel} belongs to the previous service; choose a model of this one.`
        : manualModel ? "Enter the model ID the service expects." : models.length ? undefined
        : service?.model ? `Empty uses the service default: ${String(service.model)}` : "Required unless the service has a default model."}>
        <select value={manualModel ? other : form.model.trim()} data-testid="voice-model" onChange={(event) => changeModel(event.target.value)}>
          <option value="">{service?.model ? `Service default (${String(service.model)})` : "Choose a model…"}</option>
          {models.map((item) => <option key={item.model} value={item.model}>
            {item.model}{item.listed === false ? " (not listed by the service)" : ""}</option>)}
          <option value={other}>Other model ID…</option>
        </select>
        {manualModel && <input value={form.model} data-testid="voice-model-manual" placeholder="Model ID" autoFocus
          onChange={(event) => set({ model: event.target.value })} />}
      </Field>
    </div>
    <div className="voice-card"><span className="muted small">{effectiveModel || "No model"}:</span> <CapabilityLine capabilities={capabilities} testid="voice-capabilities" /></div>
    <fieldset className="group"><legend>Voice source</legend>
      <div className="segmented" role="radiogroup">
        <label className={capabilities?.native === "unsupported" ? "disabled" : ""}>
          <input type="radio" name="source" checked={form.type === "native"} data-testid="voice-type-native"
            disabled={capabilities?.native === "unsupported" && form.type !== "native"} onChange={() => set({ type: "native" })} /> Built-in speaker</label>
        <label className={capabilities?.reference === "unsupported" || (creating && form.type !== "reference") ? "disabled" : ""}>
          <input type="radio" name="source" checked={form.type === "reference"} data-testid="voice-type-reference"
            disabled={!form.assetId} onChange={() => set({ type: "reference" })} /> Reference recording</label>
      </div>
      {capabilities?.native === "unsupported" && form.type === "native" &&
        <p className="hint-warn">{capabilities.label ?? "This model"} has no built-in speakers. Choose another model, or build a reference voice in the Voice Lab.</p>}
      {form.type === "native" ? <>
        <Field label="Speaker" hint={speakers.length ? modelView?.remoteVoices ? `${speakers.length} voices listed by the service for this model:`
          : "Speakers this model is documented to provide:" : undefined}>
          {speakers.length > 0 ? <>
            <select value={manualSpeaker ? other : listedSpeaker ? listedSpeaker.voice : form.speaker.trim() ? unlisted : ""} data-testid="voice-speaker"
              onChange={(event) => changeSpeaker(event.target.value)}>
              <option value="">Choose a speaker…</option>
              {!listedSpeaker && form.speaker.trim() && !manualSpeaker && <option value={unlisted}>{form.speaker.trim()} (not listed for this model)</option>}
              {speakers.map((item) => <option key={item.voice} value={item.voice} title={item.description}>
                {item.label}{facts(item.attributes) ? ` — ${facts(item.attributes)}` : ""}</option>)}
              <option value={other}>Other speaker ID…</option>
            </select>
            {manualSpeaker && <input required value={form.speaker} data-testid="voice-speaker-manual" placeholder="Speaker ID" autoFocus
              onChange={(event) => set({ speaker: event.target.value })} />}
          </> : <input required value={form.speaker} data-testid="voice-speaker" disabled={capabilities?.native === "unsupported"}
            placeholder="Speaker ID" onChange={(event) => set({ speaker: event.target.value })} />}
          <CatalogState catalog={catalog} listed={modelView?.listed ?? null} speakerUnlisted={!!form.speaker.trim() && speakers.length > 0 && !listedSpeaker}
            retry={() => void call("discoverVoices", { serviceId: form.serviceId, model: effectiveModel, refresh: true }).catch(() => {})} />
        </Field>
        {profile && <p className="muted small" data-testid="voice-profile">Documented: {profile.description}</p>}
        {creating && <p className="muted small">Reference voices are made from a recording in the <button type="button" className="link" onClick={() => navigate("lab")}>Voice Lab</button>.</p>}
      </> : <>
        <div className="voice-card" data-testid="voice-reference">
          <strong>{String(asset?.name ?? form.assetId)}</strong> <span className="muted">{audio.durationSeconds ?? "?"} s · {audio.sampleRate ?? "?"} Hz ·
            {audio.channels === 1 ? " mono" : ` ${audio.channels ?? "?"} ch`} · {Math.round(Number(asset?.bytes ?? 0) / 1024)} KiB, embedded in the project</span>
          {asset && <PlayButton player={player} audioKey={`voice:${String(voice?.id)}:${form.assetId}:${String(asset.sha256)}`} label="Reference"
            testid="voice-play-reference" disabled={creating} load={async () => (await call("voiceAudio", { id: String(voice!.id) })).result} />}
          {!creating && <button type="button" className="quiet small" data-testid="voice-replace-audio" onClick={async () => {
            try { await call("labUseVoice", { id: String(voice!.id) }); navigate("lab"); } catch (cause) { setError(message(cause)); }
          }}>Replace or trim in the Voice Lab…</button>}
        </div>
        <Field label="Reference transcript" hint="Exactly what is said in the reference audio. It is not the text that gets spoken."
          ><textarea rows={2} value={form.transcript} data-testid="voice-transcript" onChange={(event) => set({ transcript: event.target.value })} /></Field>
      </>}
    </fieldset>
    <Field label="Voice attributes" hint="Describe how the voice sounds (gender, apparent age, accent, pitch, timbre …) for people and future voice selection. Optional; unknown stays empty. Never sent to the TTS service.">
      <RowsEditor rows={form.attributes} onChange={(attributes) => set({ attributes })} testid="voice-attr" keyLabel="Attribute" valueLabel="Value"
        suggestions={attributeSuggestions(snapshot)} /></Field>
    <Field label="Description"><input value={form.description} data-testid="voice-description" onChange={(event) => set({ description: event.target.value })} /></Field>
    <ReadinessList readiness={readiness} testid="voice-reasons" basis={form.type !== "native" ? undefined
      : modelView?.listed === true ? catalog?.source === "remote" && listedSpeaker ? "the service lists this model and speaker" : "the service lists this model"
      : "the configuration is valid; the service's models have not been checked in this session"} />
    <ErrorBox error={error} />
    {confirming && <div className="confirm-box" role="alertdialog" data-testid="voice-confirm">
      <p>This changes what “{String(voice?.name ?? form.name)}” is: {identityChanges.join("; ")}.
        {used.length ? ` ${used.length} preset${used.length === 1 ? "" : "s"} (${used.join(", ")}) will speak with the changed voice.` : ""}</p>
      <div className="actions">
        <button type="button" data-testid="voice-confirm-save" onClick={() => void save(true)}>Change and save</button>
        <button type="button" className="secondary" data-testid="voice-confirm-cancel" onClick={() => setConfirming(false)}>Keep editing</button>
      </div>
    </div>}
    <div className="actions">
      <button type="submit" data-testid="voice-save" disabled={(!dirty && !creating) || confirming}>{creating ? "Create voice" : "Save voice"}</button>
    </div>
    {used.length > 0 && <p className="muted small" data-testid="voice-used">Used by presets: {used.join(", ")}. Changes to this voice apply to them;
      a change they cannot use is refused. Delete or reassign them before deleting the voice.</p>}
    <QuickPreview snapshot={snapshot} target={target} readiness={readiness} label={label} generate={generate} player={player} testid="voice-try"
      match={(take) => take.label === label} />
  </form>;
}

/** Where the selected model's speaker list stands; an unknown list is said so only when no list can be obtained. */
function CatalogState({ catalog, listed, speakerUnlisted, retry }: { catalog: VoiceCatalogView | undefined; listed: boolean | null;
  speakerUnlisted: boolean; retry: () => void }) {
  const line = (state: string, text: ReactNode, className = "muted small") =>
    <p className={className} data-testid="voice-catalog-state" data-state={state}>{text}</p>;
  if (!catalog || catalog.state === "none") return null;
  if (catalog.state === "discovering") return line("discovering", "Listing the voices of this model…");
  if (catalog.state === "failed") return line("failed", <>The service could not list this model's voices: {catalog.diagnostics.join(" ")} Enter the
    speaker ID, or <button type="button" className="link" data-testid="voice-catalog-retry" onClick={retry}>try again</button>.</>, "hint-warn");
  if (catalog.state === "empty") return line("empty", "The service lists no voices for this model.", "hint-warn");
  if (catalog.state === "unqueried") return line("unqueried", listed === false
    ? "The service does not list this model, so its voices are not requested." : "This model's voices have not been listed yet.");
  if (catalog.state === "unknown") return line("unknown", "This model's speaker list is not known: enter the speaker ID your service expects.");
  return speakerUnlisted ? line("available", "The current speaker is not in this model's list; choose a listed speaker or keep it deliberately.", "hint-warn") : null;
}

// -------------------------------------------------------------------------------------------------
// Voice Lab
// -------------------------------------------------------------------------------------------------

const describe = (info: { format: string; codec: string | null; sampleRate: number | null; channels: number | null; durationSeconds: number | null; bytes: number }) =>
  `${info.format.toUpperCase()}${info.codec ? ` (${info.codec})` : ""} · ${info.sampleRate ?? "?"} Hz · ${info.channels === 1 ? "mono" : info.channels === 2 ? "stereo" : `${info.channels ?? "?"} ch`}` +
  ` · ${info.durationSeconds?.toFixed(2) ?? "?"} s · ${Math.round(info.bytes / 1024)} KiB`;

function Waveform({ waveform, start, end, onChange }: { waveform: { durationSeconds: number; min: number[]; max: number[] };
  start: number; end: number; onChange: (start: number, end: number) => void }) {
  const ref = useRef<SVGSVGElement>(null);
  const total = waveform.durationSeconds || 1;
  const width = waveform.min.length;
  const x = (time: number) => (time / total) * width;
  const at = (event: { clientX: number }) => {
    const box = ref.current!.getBoundingClientRect();
    return Math.max(0, Math.min(total, ((event.clientX - box.left) / box.width) * total));
  };
  return <svg ref={ref} className="waveform" viewBox={`0 0 ${width} 100`} preserveAspectRatio="none" data-testid="lab-waveform"
    onClick={(event) => {
      const time = at(event);
      if (Math.abs(time - start) <= Math.abs(time - end)) onChange(Math.min(time, end - 0.05), end); else onChange(start, Math.max(time, start + 0.05));
    }}>
    {waveform.min.map((low, index) => <line key={index} x1={index + 0.5} x2={index + 0.5} y1={50 - waveform.max[index]! * 48} y2={50 - low * 48}
      className={index < x(start) || index > x(end) ? "out" : "in"} />)}
    <rect x={0} y={0} width={x(start)} height={100} className="trimmed" />
    <rect x={x(end)} y={0} width={Math.max(0, width - x(end))} height={100} className="trimmed" />
    <line x1={x(start)} x2={x(start)} y1={0} y2={100} className="handle" />
    <line x1={x(end)} x2={x(end)} y1={0} y2={100} className="handle" />
  </svg>;
}

export function VoiceLabPanel({ snapshot, call, generate, player, navigate }: {
  snapshot: Snapshot; call: Call; generate: Generate; player: Player; navigate: Navigate;
}) {
  const project = snapshot.project!;
  const lab = project.lab;
  const tts = project.document.services.filter((item) => item.kind === "tts");
  // Ask the Host to discover every TTS service through the Library (once per connection; the Host shares and caches
  // requests), so models that clone appear here without a visit to AI Services. Discovery never changes the project.
  const servicesKey = JSON.stringify(tts);
  useEffect(() => {
    if (tts.length) call("ensureDiscovery", { refresh: false }).catch(() => { /* reported per service in the snapshot */ });
  }, [project.session, servicesKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const discovering = tts.filter((service) => project.discovering.includes(String(service.id)));
  const unreachable = tts.filter((service) => { const found = project.discovery[String(service.id)]; return found && found.listing && !found.reachable; });
  // Models that may clone, as the Library reports them, including non-default models. Unknown support is offered but labelled.
  const candidates = tts.flatMap((service) => (project.models[String(service.id)] ?? [])
    .filter((item) => item.capabilities.reference !== "unsupported").map((item) => ({ service, item, key: `${String(service.id)}|${item.model}` })));
  const supported = candidates.filter((candidate) => candidate.item.capabilities.reference === "supported");
  const [choice, setChoice] = useState("");
  const valid = candidates.some((candidate) => candidate.key === choice);
  // Keep a valid choice; pick the only model known to clone; otherwise let the user choose. A choice survives a
  // running discovery, which may only briefly hide its model.
  useEffect(() => {
    if (valid) return;
    if (supported.length === 1) setChoice(supported[0]!.key);
    else if (choice && !discovering.length) setChoice("");
  }, [valid, supported.map((candidate) => candidate.key).join(","), discovering.length]); // eslint-disable-line react-hooks/exhaustive-deps
  const [serviceId, model] = valid ? choice.split("|") as [string, string] : ["", ""];
  const chosen = candidates.find((candidate) => candidate.key === choice);
  const capabilities = chosen?.item.capabilities;
  const duration = lab?.source.durationSeconds ?? 0;
  const [trim, setTrim] = useState({ start: 0, end: duration });
  const [normalize, setNormalize] = useState(true);
  const [transcript, setTranscript] = useState("");
  // What the transcript was written against: a changed source or selection asks the user to check it.
  const [written, setWritten] = useState<{ sourceId: string; start: number; end: number } | null>(null);
  const [language, setLanguage] = useState("Auto");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [attributes, setAttributes] = useState<Row[]>([]);
  const [error, setError] = useState<Problem>();
  const [busy, setBusy] = useState<string>();
  useEffect(() => {
    if (!lab) return;
    setTrim({ start: 0, end: lab.source.durationSeconds ?? 0 });
    if (!name.trim()) setName(lab.name.replace(/\.[^.]*$/, ""));
  }, [lab?.sourceId]); // eslint-disable-line react-hooks/exhaustive-deps
  // Prepare automatically for the chosen model (its requirements come from the Library) whenever the source, selection,
  // options or model change. Only a preparation made for exactly this request counts; older ones show as in progress.
  const wanted = { trimStart: Number(trim.start.toFixed(3)), normalize, serviceId: serviceId || null, model: model || null };
  useEffect(() => {
    if (!lab || lab.source.decoder === "unavailable") return;
    const timer = setTimeout(() => {
      const end = trim.end >= duration - 0.005 ? null : Number(trim.end.toFixed(3));
      call("labPrepare", { ...wanted, trimEnd: end })
        .then(() => setError(undefined), (cause) => setError(message(cause)));
    }, 350);
    return () => clearTimeout(timer);
  }, [lab?.sourceId, trim.start, trim.end, normalize, serviceId, model]); // eslint-disable-line react-hooks/exhaustive-deps

  const languages = capabilities?.languages;
  const parameters = capabilities?.parameters?.includes("language") && languages?.includes(language) ? { language } : undefined;
  const prepared = lab?.prepared;
  const fresh = !!prepared && prepared.serviceId === wanted.serviceId && prepared.model === wanted.model && prepared.normalize === normalize &&
    Math.abs(prepared.trimStart - wanted.trimStart) < 0.001 &&
    Math.abs((prepared.trimEnd ?? duration) - (trim.end >= duration - 0.005 ? duration : trim.end)) < 0.001;
  const compatible = fresh && prepared.valid && prepared.checked === "requirements";
  const target: PreviewTarget | null = lab && serviceId && fresh && prepared.valid ? { lab: { serviceId, model: model || null, transcript },
    ...(parameters && { parameters }) } : null;
  const { readiness, current: checked } = useReadiness(call, target, snapshot.revision);
  const review = !!transcript.trim() && !!lab && !!written && (written.sourceId !== lab.sourceId ||
    Math.abs(written.start - trim.start) > 0.01 || Math.abs(written.end - trim.end) > 0.01);
  const modelName = capabilities?.label ?? model;
  const transcriptMissing = !!readiness?.issues.some((issue) => issue.code === "reference.transcript.missing");
  const decoders = snapshot.decoders;
  const fromVoice = lab?.fromVoiceId ? project.document.voices.find((voice) => voice.id === lab.fromVoiceId) : undefined;

  async function run(op: string, args: Record<string, unknown> = {}) {
    setBusy(op);
    try { await call(op, args); setError(undefined); } catch (cause) { setError(message(cause)); } finally { setBusy(undefined); }
  }
  async function save(replace: boolean) {
    const parsed = rowsToObject(attributes, false);
    if (parsed.error) { setError({ text: `Attributes: ${parsed.error}`, issues: [] }); return; }
    setBusy("save");
    try {
      const { result } = await call("labSave", { voice: { name: name.trim() || lab!.name, description, attributes: parsed.value, serviceId,
        model: model || null, transcript }, replaceVoiceId: replace ? lab!.fromVoiceId : null });
      setError(undefined);
      setTranscript(""); setWritten(null); setAttributes([]); setDescription(""); setName("");
      navigate("voices", String(result.id));
    } catch (cause) { setError(message(cause)); } finally { setBusy(undefined); }
  }

  return <section className="panel lab" aria-label="Voice Lab" data-testid="lab">
    <h2>Voice Lab</h2>
    <p className="muted">Prepare a reference recording, test it, and save it as a voice. Everything here stays out of the project until you save.</p>
    <div className="lab-columns">
      <div className="lab-column">
        <h3>Reference audio</h3>
        <div className="actions">
          <button type="button" data-testid="lab-open" disabled={!!busy} onClick={() => void run("labOpen")}>{lab ? "Replace audio file…" : "Choose audio file…"}</button>
          {project.document.voices.some((voice) => sourceOf(voice).type === "reference") &&
            <select value="" aria-label="Use a project voice's audio" data-testid="lab-use-voice" onChange={(event) => event.target.value && void run("labUseVoice", { id: event.target.value })}>
              <option value="">Use a voice's reference audio…</option>
              {project.document.voices.filter((voice) => sourceOf(voice).type === "reference").map((voice) =>
                <option key={String(voice.id)} value={String(voice.id)}>{String(voice.name)}</option>)}
            </select>}
          {lab && <button type="button" className="quiet" data-testid="lab-discard" onClick={() => { setTranscript(""); setWritten(null); void run("labClear"); }}>Discard</button>}
        </div>
        {decoders?.external && <p className="muted small" data-testid="lab-decoders">WAV opens directly. {decoders.external.available
          ? `MP3, FLAC, OGG/Opus, M4A and AIFF open through ${decoders.external.name} ${decoders.external.version ?? ""}.`
          : `MP3, FLAC, OGG/Opus, M4A and AIFF need ${decoders.external.name}, which was not found${decoders.external.reason ? ` (${decoders.external.reason})` : ""}. ` +
            "Install it (for example “brew install ffmpeg”) and restart Studio, or use WAV files."}</p>}
        {!lab ? <p className="empty">Choose a recording of one speaker: WAV, MP3, FLAC, OGG/Opus or M4A. A few clean seconds work best.</p> : <>
          {fromVoice && <p className="muted small" data-testid="lab-from-voice">Audio of the voice “{String(fromVoice.name)}”.</p>}
          <p data-testid="lab-source"><strong>{lab.name}</strong><br /><span className="muted small">{describe(lab.source)}</span></p>
          {lab.source.decoder === "unavailable" && <p className="hint-warn" data-testid="lab-undecodable">{lab.source.problem}</p>}
          {lab.waveform && <>
            <Waveform waveform={lab.waveform} start={trim.start} end={trim.end} onChange={(start, end) => setTrim({ start, end })} />
            <div className="trim">
              <Field label="Start (s)"><input type="number" min={0} max={duration} step={0.01} value={Number(trim.start.toFixed(2))} data-testid="lab-trim-start"
                onChange={(event) => setTrim({ ...trim, start: Math.max(0, Math.min(Number(event.target.value) || 0, trim.end - 0.05)) })} /></Field>
              <Field label="End (s)"><input type="number" min={0} max={duration} step={0.01} value={Number(trim.end.toFixed(2))} data-testid="lab-trim-end"
                onChange={(event) => setTrim({ ...trim, end: Math.min(duration, Math.max(Number(event.target.value) || 0, trim.start + 0.05)) })} /></Field>
              <span className="muted small">Selection {(trim.end - trim.start).toFixed(2)} s of {duration.toFixed(2)} s</span>
            </div>
          </>}
          <label className="check"><input type="checkbox" checked={normalize} data-testid="lab-normalize" onChange={(event) => setNormalize(event.target.checked)} />
            Normalize loudness (peak −1 dBFS)</label>
          <div className="actions">
            <PlayButton player={player} audioKey={`lab:source:${lab.sourceId}`} label="Original" testid="lab-play-source"
              disabled={lab.source.decoder === "unavailable"} load={async () => (await call("labAudio", { which: "source" })).result} />
            <PlayButton player={player} audioKey={`lab:prepared:${lab.sourceId}:${JSON.stringify(prepared ?? null)}`} label="Prepared selection"
              testid="lab-play-prepared" disabled={!prepared} load={async () => (await call("labAudio", { which: "prepared" })).result} />
          </div>
          {lab.source.decoder !== "unavailable" && <LabAudioState prepared={fresh ? prepared : undefined} model={valid ? modelName : undefined}
            selection={trim.end - trim.start} whole={duration} />}
          <Field label="Reference transcript" hint="Exactly what is said in the selected audio. It is different from the demo text you want spoken.">
            <textarea rows={3} value={transcript} data-testid="lab-transcript" onChange={(event) => {
              setTranscript(event.target.value);
              if (lab) setWritten({ sourceId: lab.sourceId, start: trim.start, end: trim.end });
            }} /></Field>
          {transcriptMissing && compatible && <p className="muted small" data-testid="lab-transcript-missing">This model needs the transcript of the
            selected audio before it can clone the voice.</p>}
          {review && <p className="hint-warn" data-testid="lab-transcript-review">The audio or selection changed after the transcript was written. Check that it still
            matches exactly what is said. <button type="button" className="link" data-testid="lab-transcript-confirm"
              onClick={() => setWritten({ sourceId: lab.sourceId, start: trim.start, end: trim.end })}>It matches</button></p>}
        </>}
      </div>
      <div className="lab-column">
        <h3>Demo</h3>
        <Field label="Model" hint={candidates.length ? "Models that clone from reference audio, as the Library reports them." : undefined}>
          <div className="inline">
            <select value={valid ? choice : ""} data-testid="lab-model" disabled={!candidates.length} onChange={(event) => setChoice(event.target.value)}>
              {!valid && <option value="">{candidates.length ? "Choose a model…" : discovering.length ? "Looking for models…" : "No model that clones voices"}</option>}
              {candidates.map(({ service, item, key }) => <option key={key} value={key}>
                {String(service.name)} › {item.capabilities.label ?? item.model}{item.capabilities.reference === "unknown" ? " (support unknown)" : ""}</option>)}
            </select>
            {tts.length > 0 && <button type="button" className="quiet small" data-testid="lab-model-refresh" disabled={discovering.length > 0}
              title="Ask the TTS services again which models they offer" onClick={() => void call("ensureDiscovery", { refresh: true }).catch(() => {})}>
              {discovering.length ? "Checking…" : "Refresh"}</button>}
          </div></Field>
        <LabModelState services={tts.length} candidates={candidates.length} discovering={discovering.length > 0}
          unreachable={unreachable.map((service) => `${String(service.name)}: ${project.discovery[String(service.id)]!.diagnostics.join(" ")}`)}
          chosen={valid} unknown={capabilities?.reference === "unknown"} navigate={navigate} />
        {capabilities && <CapabilityLine capabilities={capabilities} testid="lab-capabilities" />}
        {languages && capabilities?.parameters?.includes("language") && <Field label="Language of the demo text">
          <select value={language} data-testid="lab-language" onChange={(event) => setLanguage(event.target.value)}>
            {languages.map((item) => <option key={item} value={item}>{item}</option>)}</select></Field>}
        {target && checked && readiness?.ready && <p className="ready" data-testid="lab-ready">✓ Ready to generate a demo with {modelName}.</p>}
        <QuickPreview snapshot={snapshot} target={target} readiness={readiness} label={`Voice Lab: ${lab?.name ?? ""}`} generate={generate} player={player}
          testid="lab-demo" title="Generate a demo" hint="Speaks your demo text with the prepared selection and transcript. Nothing is saved."
          match={(take) => take.kind === "lab"} />
        {snapshot.takes.filter((take) => take.kind === "lab").length > 1 && <details className="compare" open>
          <summary>Earlier demos (compare)</summary>
          {snapshot.takes.filter((take) => take.kind === "lab").slice(1).map((take) => <TakeRow key={take.id} take={take} player={player} />)}
        </details>}
        <h3>Save as a voice</h3>
        <div className="grid">
          <Field label="Voice name"><input value={name} data-testid="lab-name" onChange={(event) => setName(event.target.value)} /></Field>
          <Field label="Description"><input value={description} data-testid="lab-description" onChange={(event) => setDescription(event.target.value)} /></Field>
        </div>
        <Field label="Voice attributes" hint="Optional: how it sounds. Leave unknown values out.">
          <RowsEditor rows={attributes} onChange={setAttributes} testid="lab-attr" keyLabel="Attribute" valueLabel="Value" suggestions={attributeSuggestions(snapshot)} /></Field>
        <ErrorBox error={error} />
        <div className="actions">
          <button type="button" data-testid="lab-save" disabled={!!busy || !target || !checked || readiness?.ready !== true}
            title={readiness && !readiness.ready ? readiness.issues.map((issue) => issue.message).join("\n") : ""}
            onClick={() => void save(false)}>Save voice</button>
          {fromVoice && <button type="button" className="secondary" data-testid="lab-save-replace" disabled={!!busy || !target || !checked || readiness?.ready !== true}
            onClick={() => void save(true)}>Replace audio of “{String(fromVoice.name)}”</button>}
        </div>
        {lab && !(target && checked && readiness?.ready) && <p className="muted small" data-testid="lab-save-hint">Saving needs a ready demo setup: a model
          that clones, audio that meets its requirements, and a transcript where the model needs one.</p>}
      </div>
    </div>
  </section>;
}

/** Where model selection stands, in one short line (Library facts only; Studio decides nothing about capability). */
function LabModelState({ services, candidates, discovering, unreachable, chosen, unknown, navigate }: { services: number; candidates: number;
  discovering: boolean; unreachable: string[]; chosen: boolean; unknown: boolean; navigate: Navigate }) {
  const line = (state: string, text: ReactNode, warn = false) =>
    <p className={warn ? "hint-warn" : "muted small"} data-testid="lab-model-state" data-state={state}>{text}</p>;
  const failed = unreachable.length > 0 && <p className="muted small" data-testid="lab-unreachable">Could not reach {unreachable.join("; ")}</p>;
  if (!services) return line("no-service", <>Add a TTS service first. <button type="button" className="link" onClick={() => navigate("services")}>AI Services</button></>, true);
  if (!candidates && discovering) return line("discovering", "Looking for models that clone voices…");
  if (!candidates) return <>{line(unreachable.length ? "unavailable" : "none", unreachable.length
    ? "No model that clones voices is known, and a TTS service could not be reached. Check that it is running, then refresh."
    : "None of your TTS services offers a model that clones from reference audio.", true)}{failed}</>;
  return <>
    {!chosen ? line("choose", "Several models can clone voices. Choose one to check the audio against it.")
      : unknown ? line("unknown", "Whether this model clones from reference audio is unknown; a demo shows whether it works.", true)
      : discovering ? line("discovering", "Checking the services for more models…") : null}
    {failed}
  </>;
}

/** The audio's state: decoded only, being prepared, compatible or not with the chosen model (from the Library's checks). */
function LabAudioState({ prepared, model, selection, whole }: { prepared: NonNullable<NonNullable<Snapshot["project"]>["lab"]>["prepared"] | undefined;
  model: string | undefined; selection: number; whole: number }) {
  if (!prepared) return <div className="result" data-testid="lab-prepared" data-state="preparing">
    <span className="muted">{model ? `Preparing the audio for ${model}…` : "Decoding the audio…"}</span></div>;
  const details = <span className="muted small"> {describe(prepared.info)} · {prepared.converted ? prepared.steps.join(" → ") : "used unchanged"}</span>;
  const issues = prepared.issues.length > 0 && <ul>{prepared.issues.map((issue) => <li key={issue.code}>{issue.message}</li>)}</ul>;
  if (prepared.checked === "audio") {
    // Only generic checks ran: decoding success says nothing about any model.
    if (!prepared.valid) return <div className="result fail" data-testid="lab-prepared" data-state="unusable"><strong>✗ This audio cannot be used</strong>{details}{issues}</div>;
    return <div className="result" data-testid="lab-prepared" data-state={model ? "unchecked" : "decoded"}>
      <strong>{model ? "Audio decoded. This model's reference audio requirements are unknown, so it was not checked."
        : "Audio decoded successfully. Select a compatible model to validate the reference audio."}</strong>{details}</div>;
  }
  if (prepared.valid) return <div className="result ok" data-testid="lab-prepared" data-state="compatible"><strong>✓ Meets the requirements of {model}</strong>{details}</div>;
  const short = prepared.issues.some((issue) => issue.code === "audio.tooShort");
  return <div className="result fail" data-testid="lab-prepared" data-state="incompatible"><strong>✗ Not usable with {model}</strong>{details}{issues}
    {short && <p className="small">{selection < whole - 0.01 ? "Widen the selection or choose a longer recording." : "Choose a longer recording."} Studio never pads or repeats audio.</p>}
  </div>;
}
