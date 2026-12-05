import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import type { CapabilityView, Issue, PreviewTarget, ReadinessView, Snapshot, Support } from "../bridge/protocol.ts";
import { StudioError } from "../bridge/client.ts";
import type { Draft, Row } from "./forms.ts";

export type Call = (op: string, args?: Record<string, unknown>) => Promise<{ snapshot: Snapshot; result: any }>;
export type Section = "script" | "overview" | "services" | "voices" | "lab" | "presets" | "attributes" | "modules" | "director" | "prompts" |
  "preview" | "settings" | "workspace" | "characters" | "speech";
export type Problem = { text: string; issues: Issue[] };

export function message(cause: unknown): Problem {
  if (cause instanceof StudioError) return { text: cause.message, issues: cause.issues };
  return { text: cause instanceof Error ? cause.message : "Studio could not complete the request.", issues: [] };
}

export function ErrorBox({ error }: { error?: Problem | undefined }) {
  if (!error) return null;
  const extra = error.issues.filter((issue) => issue.message !== error.text);
  return <div className="error" role="alert" data-testid="form-error">
    <p>{error.text}</p>
    {extra.length > 0 && <ul>{extra.map((issue) => <li key={issue.path + issue.code}>{issue.message}</li>)}</ul>}
  </div>;
}

export function Field({ label, hint, children, wide }: { label: string; hint?: ReactNode; children: ReactNode; wide?: boolean }) {
  return <label className={`field${wide ? " wide" : ""}`}><span className="label">{label}</span>{children}{hint && <small>{hint}</small>}</label>;
}

export function IssueList({ issues, testid }: { issues: Issue[]; testid?: string }) {
  if (!issues.length) return null;
  return <ul className="issues" data-testid={testid}>{issues.map((issue) =>
    <li key={issue.path + issue.code + issue.message} className={issue.severity}>{issue.severity === "error" ? "✗" : "⚠"} {issue.message}</li>)}</ul>;
}

export const issuesFor = (snapshot: Snapshot, prefix: string) =>
  (snapshot.project?.issues ?? []).filter((issue) => issue.path === prefix || issue.path.startsWith(`${prefix}/`));

export function RowsEditor({ rows, onChange, testid, keyLabel, valueLabel, suggestions = [], disabled }: {
  rows: Row[]; onChange: (rows: Row[]) => void; testid: string; keyLabel: string; valueLabel: string; suggestions?: string[];
  disabled?: boolean;
}) {
  const set = (index: number, change: Partial<Row>) => onChange(rows.map((row, at) => at === index ? { ...row, ...change } : row));
  const unused = suggestions.filter((name) => !rows.some((row) => row.key === name));
  return <div className="rows">
    {rows.map((row, index) => <div className="row" key={index}>
      <input aria-label={keyLabel} placeholder={keyLabel} value={row.key} data-testid={`${testid}-key-${index}`} disabled={disabled}
        onChange={(event) => set(index, { key: event.target.value })} />
      <input aria-label={valueLabel} placeholder={valueLabel} value={row.value} data-testid={`${testid}-value-${index}`} disabled={disabled}
        onChange={(event) => set(index, { value: event.target.value })} />
      <button type="button" className="quiet" aria-label={`Remove ${row.key || "row"}`} disabled={disabled}
        onClick={() => onChange(rows.filter((_, at) => at !== index))}>✕</button>
    </div>)}
    {!disabled && <div className="row-actions">
      <button type="button" className="quiet" data-testid={`${testid}-add`} onClick={() => onChange([...rows, { key: "", value: "" }])}>+ Add</button>
      {unused.map((name) => <button type="button" className="chip" key={name}
        onClick={() => onChange([...rows, { key: name, value: "" }])}>{name}</button>)}
    </div>}
  </div>;
}

/** Local form state that follows the authoritative snapshot unless the user is editing. */
export type FormDraft<T> = { form: T; pristine: string };
export function useForm<T>(source: Draft | undefined, create: () => T, key: string, drafts?: Map<string, FormDraft<T>>) {
  const baseline = useMemo(() => JSON.stringify(source ?? null), [source]);
  // The form and its saved baseline live in one state, so a reset decides against the latest form (including an edit
  // queued in the same tick), never against an older render's view of it.
  const fresh = () => { const form = create(); return { form, pristine: JSON.stringify(form) }; };
  const restore = () => {
    const kept = drafts?.get(key);
    return kept && JSON.stringify(kept.form) !== kept.pristine ? kept : fresh();
  };
  const [state, setState] = useState(restore);
  const [base, setBase] = useState(baseline);
  const dirty = JSON.stringify(state.form) !== state.pristine;
  useEffect(() => {
    if (baseline !== base) {
      const next = create();
      // Adopt the newly saved values only while the user has not edited the form.
      setState((current) => JSON.stringify(current.form) === current.pristine ? { form: next, pristine: JSON.stringify(next) } : current);
    }
    setBase(baseline);
  }, [baseline]); // eslint-disable-line react-hooks/exhaustive-deps
  // Only when the record changes under the same editor: on mount useState already restored, and replacing the state
  // there again could discard an edit made before this effect ran (an intermittent lost draft in the M6 live smoke).
  const shown = useRef(key);
  useEffect(() => {
    if (shown.current === key) return;
    shown.current = key;
    setState(restore());
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { drafts?.set(key, state); }, [drafts, key, state]);
  const setForm = (value: T) => setState((current) => ({ ...current, form: value }));
  return { form: state.form, setForm, dirty, reset: () => { const next = create(); setState({ form: next, pristine: JSON.stringify(next) }); } };
}

export function Modal({ title, children, testid, onCancel }: { title: string; children: ReactNode; testid?: string; onCancel?: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.querySelector<HTMLElement>("input, textarea, button")?.focus(); }, []);
  // Escape cancels, as the dialog's Cancel button does; never while an input method is composing (it closes the IME first).
  const escape = (event: ReactKeyboardEvent) => {
    if (event.key !== "Escape" || !onCancel || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    onCancel();
  };
  return <div className="backdrop"><div className="modal" role="dialog" aria-modal="true" aria-label={title} ref={ref} data-testid={testid}
    onKeyDown={escape}>
    <h2>{title}</h2>{children}</div></div>;
}

export function FileNameDialog({ title, initial, extension, action, onSubmit, onCancel, nameField }: {
  title: string; initial: string; extension: string; action: string;
  onSubmit: (fileName: string, name: string) => Promise<void>; onCancel: () => void; nameField?: string;
}) {
  const [file, setFile] = useState(initial);
  const [name, setName] = useState(nameField ?? "");
  const [error, setError] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  return <Modal title={title} onCancel={onCancel}>
    <form onSubmit={async (event) => {
      event.preventDefault();
      setBusy(true);
      try { await onSubmit(file.trim(), name.trim()); } catch (cause) { setError(message(cause)); } finally { setBusy(false); }
    }}>
      {nameField !== undefined && <Field label="Project name"><input value={name} data-testid="dialog-name" onChange={(event) => setName(event.target.value)} /></Field>}
      <Field label="File name" hint={`You choose the folder next. “.${extension}” is added when missing.`}>
        <input value={file} data-testid="filename" onChange={(event) => setFile(event.target.value)} /></Field>
      <ErrorBox error={error} />
      <div className="actions">
        <button type="submit" data-testid="filename-submit" disabled={busy || !file.trim()}>{busy ? "Waiting for folder…" : action}</button>
        <button type="button" className="secondary" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  </Modal>;
}

export function PasswordDialog({ title, explanation, confirmField, onSubmit, onCancel, action }: {
  title: string; explanation: ReactNode; confirmField: boolean; action: string;
  onSubmit: (password: string) => Promise<void>; onCancel: () => void;
}) {
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [error, setError] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  const mismatch = confirmField && repeat !== "" && repeat !== password;
  return <Modal title={title} testid="password-dialog" onCancel={onCancel}>
    <form onSubmit={async (event) => {
      event.preventDefault();
      if (confirmField && password !== repeat) { setError({ text: "The passwords do not match.", issues: [] }); return; }
      setBusy(true);
      try { await onSubmit(password); } catch (cause) { setError(message(cause)); setPassword(""); setRepeat(""); } finally { setBusy(false); }
    }}>
      <p className="muted">{explanation}</p>
      <Field label="Password"><input type="password" autoComplete="off" value={password} data-testid="password"
        onChange={(event) => setPassword(event.target.value)} /></Field>
      {confirmField && <Field label="Repeat password"><input type="password" autoComplete="off" value={repeat} data-testid="password-repeat"
        onChange={(event) => setRepeat(event.target.value)} /></Field>}
      {mismatch && <p className="error-text">The passwords do not match.</p>}
      <ErrorBox error={error} />
      <div className="actions">
        <button type="submit" data-testid="password-submit" disabled={busy || !password}>{busy ? "Working…" : action}</button>
        <button type="button" className="secondary" data-testid="password-cancel" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  </Modal>;
}

export function timeAgo(iso: string | number): string {
  const time = typeof iso === "number" ? iso : Date.parse(iso);
  const seconds = Math.round((Date.now() - time) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)} h ago`;
  return new Date(time).toLocaleDateString();
}

export const moduleLabels: Record<string, string> = {
  semanticSegmentation: "Semantic segmentation", characterAnalysis: "Character analysis", voiceSelection: "Voice selection",
  speechDirection: "Speech direction", technicalSegmentation: "Technical segmentation", audioProcessing: "Audio processing",
};

// -------------------------------------------------------------------------------------------------
// M4: capabilities and readiness come from the Library; these components only present them.
// -------------------------------------------------------------------------------------------------

/**
 * Library readiness of an unsaved target, re-checked shortly after it changes. `null` target: nothing to check.
 * Studio never decides readiness itself; it shows what `speech.check` says.
 */
export function useReadiness(call: Call, target: PreviewTarget | null, revision: number) {
  const key = target ? JSON.stringify(target) : "";
  const [state, setState] = useState<{ key: string; readiness: ReadinessView | null; settings: Record<string, unknown> | null }>(
    { key: "", readiness: null, settings: null });
  useEffect(() => {
    if (!target) { setState({ key, readiness: null, settings: null }); return; }
    let live = true;
    const timer = setTimeout(() => {
      call("checkSpeech", { target }).then(({ result }) => {
        if (live) setState({ key, readiness: result.readiness, settings: result.settings });
      }, (cause) => {
        if (live) setState({ key, settings: null, readiness: { ready: false, issues: [{ code: "check.failed", kind: "invalid", field: "voice",
          message: message(cause).text }] } });
      });
    }, 250);
    return () => { live = false; clearTimeout(timer); };
  }, [key, revision]); // eslint-disable-line react-hooks/exhaustive-deps
  return { ...state, current: state.key === key };
}

const kindLabel: Record<string, string> = { unsupported: "Not supported", unknown: "Unknown", missing: "Missing", invalid: "Invalid" };

export function ReadinessList({ readiness, testid, only, basis }: { readiness: ReadinessView | null; testid: string;
  only?: (field: string) => boolean; basis?: string }) {
  if (!readiness) return null;
  const issues = readiness.issues.filter((issue) => !only || only(issue.field));
  if (!issues.length) return readiness.ready ? <p className="ready" data-testid={`${testid}-ready`}>✓ Ready{basis ? `: ${basis}` : ""}</p> : null;
  return <ul className="readiness" data-testid={testid}>{issues.map((issue) => <li key={issue.code + issue.field} className={issue.kind}
    data-code={issue.code}><span className={`tag ${issue.kind === "unknown" ? "" : "warn"}`}>{kindLabel[issue.kind]}</span> {issue.message}</li>)}</ul>;
}

const supportLabel: Record<Support, string> = { supported: "✓", unsupported: "✗", unknown: "?" };
export function SupportTag({ support, label }: { support: Support; label: string }) {
  return <span className={`tag support-${support}`} title={support === "unknown" ? "Not established: declare it in the service options" : support}>
    {supportLabel[support]} {label}</span>;
}

export function CapabilityLine({ capabilities, testid }: { capabilities: CapabilityView | undefined; testid?: string }) {
  if (!capabilities) return <span className="muted" data-testid={testid}>Capabilities unknown for this model.</span>;
  return <span className="capabilities" data-testid={testid}>
    <SupportTag support={capabilities.native} label="Built-in speakers" />
    <SupportTag support={capabilities.reference} label="Reference voice" />
    <SupportTag support={capabilities.instructions} label="Voice Prompt" />
    <span className="muted">{capabilities.profile ? capabilities.label ?? capabilities.profile : capabilities.sources.includes("configured")
      ? "from the service options" : "no known profile"}</span>
  </span>;
}

/** Capabilities of a voice's model, as reported in the snapshot. */
export function capabilitiesOf(snapshot: Snapshot, serviceId: string, model: string | undefined): CapabilityView | undefined {
  const project = snapshot.project!;
  const service = project.document.services.find((item) => item.id === serviceId);
  const effective = model || String(service?.model ?? "");
  return project.models[serviceId]?.find((item) => item.model === effective)?.capabilities;
}

/** "Name — speaker" or "Name — reference" for a voice ID. */
export function voiceLabel(snapshot: Snapshot, voiceId: unknown): string {
  const voice = snapshot.project!.document.voices.find((item) => item.id === voiceId);
  if (!voice) return `${String(voiceId)} (missing)`;
  const source = voice.source as Record<string, unknown>;
  return `${String(voice.name)} — ${source.type === "reference" ? "reference" : String(source.speaker)}`;
}

/** Base64 audio from the Host as a Blob URL. */
export function blobUrl(result: { mimeType: string; data: string }): string {
  const binary = atob(result.data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return URL.createObjectURL(new Blob([bytes], { type: result.mimeType }));
}

// -------------------------------------------------------------------------------------------------
// Icons and entity actions
// -------------------------------------------------------------------------------------------------

/** Line icons drawn inline (24×24, stroke = current colour); no icon library. */
const iconPaths = {
  trash: "M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1-13 M10 11v6 M14 11v6",
  copy: "M9 9h11v11H9z M5 15H4V4h11v1",
  speaker: "M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z M3 20v-1a5 5 0 0 1 5-5h2a5 5 0 0 1 5 5v1 M19 8v6 M16 11h6",
  recording: "M12 3a3 3 0 0 1 3 3v5a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3z M6 11a6 6 0 0 0 12 0 M12 17v4",
  sparkle: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z M19 16v4 M17 18h4",
  plus: "M12 5v14 M5 12h14",
} as const;
export type IconName = keyof typeof iconPaths;
export function Icon({ name }: { name: IconName }) {
  return <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={iconPaths[name]} /></svg>;
}

/**
 * A compact, keyboard-focusable icon button with an accessible label and tooltip. Its click never reaches an enclosing
 * list item. `armed` shows a text confirmation state ("Delete?") for a second, deliberate click.
 */
export function IconButton({ icon, label, onClick, testid, danger, accent, disabled, armed, hint }: {
  icon: IconName; label: string; onClick: () => void; testid?: string; danger?: boolean; accent?: boolean; disabled?: boolean;
  armed?: string; hint?: string;
}) {
  return <button type="button" className={`icon-button${danger ? " danger-hover" : ""}${accent ? " accent" : ""}${armed ? " armed" : ""}`}
    aria-label={armed ?? label} title={hint ? `${label} — ${hint}` : label} data-testid={testid} disabled={disabled}
    onClick={(event) => { event.stopPropagation(); onClick(); }}>
    {armed ? <span className="armed-text">{armed}</span> : <Icon name={icon} />}</button>;
}

/**
 * Quick deletion for a list page: the Library operation decides (it refuses what is still referenced and cleans up what
 * it owns); the page keeps its selection consistent. Deleting the item open in the editor with unsaved edits needs a
 * second click; any other item is deleted at once, and the edited item and its unsaved changes are untouched.
 */
export function useDeletion({ order, shownId, dirtyId, select, remove }: {
  order: string[]; shownId: string | undefined; dirtyId: string | undefined;
  select: (id: string | undefined) => void; remove: (id: string) => Promise<unknown>;
}) {
  const [armed, setArmed] = useState<string>();
  const [error, setError] = useState<Problem>();
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(undefined), 4000);
    return () => clearTimeout(timer);
  }, [armed]);
  async function run(id: string) {
    if (id === shownId && dirtyId === id && armed !== id) { setArmed(id); return; }
    setArmed(undefined);
    try {
      await remove(id);
      setError(undefined);
      if (id === shownId) {
        const index = order.indexOf(id);
        const rest = order.filter((item) => item !== id);
        select(rest[index] ?? rest[index - 1]);
      }
    } catch (cause) { setError(message(cause)); }
  }
  return { run, armed, error, clearError: () => setError(undefined) };
}
