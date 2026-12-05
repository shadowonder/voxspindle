// Form state ↔ plain JSON drafts. Studio holds no domain rules: the Library validates every draft.

export type Row = { key: string; value: string };
export type Draft = Record<string, unknown>;

const text = (value: unknown) => typeof value === "string" ? value : "";

export function toRows(value: unknown): Row[] {
  if (!value || typeof value !== "object") return [];
  return Object.entries(value as Record<string, unknown>)
    .map(([key, item]) => ({ key, value: typeof item === "string" ? item : JSON.stringify(item) }));
}

/** Values that look like JSON numbers, booleans, null, arrays or objects are sent as such; anything else as text. */
export function parseValue(value: string): unknown {
  const trimmed = value.trim();
  if (/^(-?\d+(\.\d+)?([eE][-+]?\d+)?|true|false|null)$/.test(trimmed) || /^[[{]/.test(trimmed)) {
    try { return JSON.parse(trimmed); } catch { /* keep as text */ }
  }
  return value;
}

export function rowsToObject(rows: Row[], parse: boolean): { value: Record<string, unknown>; error?: string } {
  const value: Record<string, unknown> = {};
  for (const row of rows) {
    const key = row.key.trim();
    if (!key && !row.value.trim()) continue;
    if (!key) return { value, error: "Every value needs a name." };
    if (Object.hasOwn(value, key)) return { value, error: `"${key}" is listed twice.` };
    value[key] = parse ? parseValue(row.value) : row.value;
  }
  return { value };
}

const idPart = (creating: boolean, id: string, original: unknown) =>
  creating ? (id.trim() ? { id: id.trim() } : {}) : { id: original };

// ----- Services -----------------------------------------------------------------------------

export interface ServiceForm {
  id: string; name: string; kind: "tts" | "llm"; implementation: string; endpoint: string; model: string;
  /** local (M10 default): saved on this computer · stored: encrypted in the project file (needs a password) · reference: env:NAME. */
  auth: "none" | "bearer" | "header" | "basic"; source: "local" | "stored" | "reference"; credentialRef: string; header: string;
  username: string; secret: string; timeoutSeconds: string; parameters: Row[];
}

export function serviceForm(service: Draft | undefined, defaultImplementation: string): ServiceForm {
  const auth = (service?.authentication ?? { mode: "none" }) as Record<string, unknown>;
  const ref = text(auth.credentialRef);
  const timeout = typeof service?.timeoutMs === "number" ? String(service.timeoutMs / 1000) : "";
  return {
    id: text(service?.id), name: text(service?.name), kind: service?.kind === "llm" ? "llm" : "tts",
    implementation: text(service?.implementation) || defaultImplementation, endpoint: text(service?.endpoint),
    model: text(service?.model), auth: ["bearer", "header", "basic"].includes(String(auth.mode)) ? auth.mode as ServiceForm["auth"] : "none",
    source: ref.startsWith("stored:") ? "stored" : ref && !ref.startsWith("local:") ? "reference" : "local",
    credentialRef: ref.startsWith("stored:") || ref.startsWith("local:") ? "" : ref,
    header: text(auth.header), username: text(auth.username), secret: "", timeoutSeconds: timeout, parameters: toRows(service?.parameters),
  };
}

/** The draft plus a write-only secret. The secret is sent once and never comes back. */
export function serviceDraft(form: ServiceForm, creating: boolean, original?: Draft): { draft: Draft; secret: string | null; error?: string } {
  const parameters = rowsToObject(form.parameters, true);
  if (parameters.error) return { draft: {}, secret: null, error: `Provider options: ${parameters.error}` };
  let timeoutMs: number | null = null;
  if (form.timeoutSeconds.trim()) {
    const seconds = Number(form.timeoutSeconds);
    if (!Number.isFinite(seconds) || seconds <= 0) return { draft: {}, secret: null, error: "Timeout must be a number of seconds." };
    timeoutMs = Math.round(seconds * 1000);
  }
  const credential = form.source === "reference" ? { credentialSource: "reference", credentialRef: form.credentialRef.trim() } : { credentialSource: form.source };
  const authentication = form.auth === "none" ? { mode: "none" }
    : form.auth === "bearer" ? { mode: "bearer", ...credential }
    : form.auth === "basic" ? { mode: "basic", username: form.username.trim(), ...credential }
    : { mode: "header", header: form.header.trim(), ...credential };
  return {
    secret: form.auth !== "none" && form.source !== "reference" && form.secret ? form.secret : null,
    draft: {
      ...idPart(creating, form.id, original?.id),
      name: form.name, kind: form.kind, implementation: form.implementation,
      endpoint: form.endpoint.trim() || null, model: form.model.trim() || null, authentication, timeoutMs,
      parameters: parameters.value,
    },
  };
}

// ----- Presets ------------------------------------------------------------------------------

export interface PresetForm {
  id: string; name: string; description: string; voiceId: string; attributes: Row[]; prompt: string; parameters: Row[];
  /** What Director may change among the controls the model supports (M10 follow-up); both allowed by default. */
  directorInstructions: boolean; directorSpeed: boolean;
}

export function presetForm(preset: Draft | undefined, defaultVoice: string): PresetForm {
  return {
    id: text(preset?.id), name: text(preset?.name), description: text(preset?.description), voiceId: text(preset?.voiceId) || defaultVoice,
    attributes: toRows(preset?.attributes), prompt: text(preset?.prompt), parameters: toRows(preset?.parameters),
    directorInstructions: (preset?.director as { instructions?: boolean } | undefined)?.instructions !== false,
    directorSpeed: (preset?.director as { speed?: boolean } | undefined)?.speed !== false,
  };
}

export function presetDraft(form: PresetForm, creating: boolean): { draft: Draft; error?: string } {
  const attributes = rowsToObject(form.attributes, false);
  if (attributes.error) return { draft: {}, error: `Attributes: ${attributes.error}` };
  const parameters = rowsToObject(form.parameters, true);
  if (parameters.error) return { draft: {}, error: `Generation parameters: ${parameters.error}` };
  return { draft: {
    ...idPart(creating, form.id, form.id),
    name: form.name, description: form.description, voiceId: form.voiceId, attributes: attributes.value, prompt: form.prompt,
    parameters: parameters.value,
    // Only disallowed controls are stored; null restores the default.
    director: form.directorInstructions && form.directorSpeed ? null
      : { ...(!form.directorInstructions && { instructions: false }), ...(!form.directorSpeed && { speed: false }) },
  } };
}

/** The unsaved use part of a preset form, for quick previews. Invalid rows are left out (the editor reports them). */
export function presetUse(form: PresetForm): { prompt: string; parameters: Record<string, unknown> } {
  return { prompt: form.prompt, parameters: rowsToObject(form.parameters, true).value };
}

// ----- Voices -------------------------------------------------------------------------------

export interface VoiceForm {
  id: string; name: string; description: string; serviceId: string; model: string; type: "native" | "reference";
  speaker: string; assetId: string; transcript: string; attributes: Row[];
}

export function voiceForm(voice: Draft | undefined, defaultService: string): VoiceForm {
  const source = (voice?.source ?? { type: "native" }) as Record<string, unknown>;
  return {
    id: text(voice?.id), name: text(voice?.name), description: text(voice?.description), serviceId: text(voice?.serviceId) || defaultService,
    model: text(voice?.model), type: source.type === "reference" ? "reference" : "native", speaker: text(source.speaker),
    assetId: text(source.assetId), transcript: text(source.transcript), attributes: toRows(voice?.attributes),
  };
}

/** The source of a voice form (native speaker, or the existing reference asset; new audio comes from the Voice Lab). */
export function voiceSource(form: VoiceForm): Draft {
  return form.type === "native" ? { type: "native", speaker: form.speaker.trim() }
    : { type: "reference", assetId: form.assetId, transcript: form.transcript };
}

export function voiceDraft(form: VoiceForm, creating: boolean): { draft: Draft; error?: string } {
  const attributes = rowsToObject(form.attributes, false);
  if (attributes.error) return { draft: {}, error: `Attributes: ${attributes.error}` };
  return { draft: {
    ...idPart(creating, form.id, form.id), name: form.name, description: form.description, serviceId: form.serviceId,
    model: form.model.trim() || null, source: voiceSource(form), attributes: attributes.value,
  } };
}

export const suggestedAttributes = ["delivery", "personality", "pace", "usage"];
/** Common descriptive Voice Attributes. Character attribute definitions can add more through their voice mapping. */
export const suggestedVoiceAttributes = ["gender", "age", "accent", "pitch", "timbre", "nativeLanguage"];

// ----- Character attributes ------------------------------------------------------------------

export interface AttributeForm {
  id: string; name: string; description: string; type: string; options: string; required: boolean;
  defaultValue: string; minimum: string; maximum: string; voiceAttribute: string;
}

export function attributeForm(attribute: Draft | undefined): AttributeForm {
  const fallback = attribute?.default;
  return {
    id: text(attribute?.id), name: text(attribute?.name), description: text(attribute?.description), type: text(attribute?.type) || "text",
    options: Array.isArray(attribute?.options) ? (attribute.options as string[]).join("\n") : "", required: attribute?.required === true,
    defaultValue: fallback === undefined ? "" : Array.isArray(fallback) ? fallback.join(", ") : String(fallback),
    minimum: typeof attribute?.minimum === "number" ? String(attribute.minimum) : "",
    maximum: typeof attribute?.maximum === "number" ? String(attribute.maximum) : "", voiceAttribute: text(attribute?.voiceAttribute),
  };
}

export function attributeDraft(form: AttributeForm, creating: boolean): { draft: Draft; error?: string } {
  const options = form.type === "select" || form.type === "multiselect"
    ? form.options.split("\n").map((item) => item.trim()).filter(Boolean) : [];
  const number = (value: string, label: string): number | null | string => {
    if (!value.trim()) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : `${label} must be a number.`;
  };
  const minimum = form.type === "number" ? number(form.minimum, "Minimum") : null;
  const maximum = form.type === "number" ? number(form.maximum, "Maximum") : null;
  if (typeof minimum === "string") return { draft: {}, error: minimum };
  if (typeof maximum === "string") return { draft: {}, error: maximum };
  let fallback: unknown = null;
  const raw = form.defaultValue.trim();
  if (raw) {
    if (form.type === "number") { fallback = Number(raw); if (!Number.isFinite(fallback)) return { draft: {}, error: "Default must be a number." }; }
    else if (form.type === "boolean") { if (raw !== "true" && raw !== "false") return { draft: {}, error: "Default must be true or false." }; fallback = raw === "true"; }
    else if (form.type === "multiselect") fallback = raw.split(",").map((item) => item.trim()).filter(Boolean);
    else fallback = form.defaultValue;
  }
  return { draft: {
    ...idPart(creating, form.id, form.id), name: form.name, description: form.description, type: form.type, options,
    required: form.required, default: fallback, minimum, maximum, voiceAttribute: form.voiceAttribute.trim() || null,
  } };
}

// ----- LLM settings ------------------------------------------------------------------------

/** LLM settings: numbers, and the reasoning effort (empty: the service default). */
export function settingsDraft({ reasoning, ...values }: { temperature: string; maxTokens: string; topP: string; reasoning?: string }): { value: Draft; error?: string } {
  const value: Draft = reasoning ? { reasoning } : {};
  for (const [key, raw] of Object.entries(values)) {
    if (!raw.trim()) continue;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return { value, error: `${key} must be a number.` };
    value[key] = parsed;
  }
  return { value };
}
