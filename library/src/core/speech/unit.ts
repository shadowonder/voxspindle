// One synthesis unit (038): the single path from (target, text) to audio that every speech operation shares. Resolve
// the effective settings and the cache identity, reuse stored audio when allowed, join an equivalent request already
// running, otherwise request it from the service through the context's scheduler, then fill the store.
import { FrameworkError } from "../../contracts/index.js";
import type { CacheMode, EffectiveSpeechSettings, SpeechAudio, SpeechSource, SpeechTarget } from "../../contracts/index.js";
import { wavInfo, wavLayout } from "../audio/wav.js";
import { internalsOf } from "../configuration/project.js";
import type { ProjectConfiguration } from "../configuration/project.js";
import type { SpeechCacheStorage } from "../director/store.js";
import { cacheKey, settingsFingerprint, sha256 } from "../director/voices.js";
import { priorityRank } from "./runtime.js";
import { randomUUID } from "node:crypto";

export interface UnitOptions {
  store?: SpeechCacheStorage | undefined;
  mode?: CacheMode;
  /** Live priority rank (0 realtime, 1 normal, 2 background). */
  rank?: () => number;
  signal?: AbortSignal | undefined;
  /** Refuse when the target no longer resolves to this fingerprint (a stale plan). */
  expected?: string | undefined;
  expectedKey?: string | undefined;
  /** Operation named in errors this pipeline raises itself. */
  operation?: string;
  /** (040) Called when the unit enters the scheduler: its own request (`shared` false) or an equivalent one in flight. */
  onQueued?: (shared: boolean) => void;
  /** Called when the service request receives capacity and starts (also when a shared request is or becomes active). */
  onActive?: () => void;
}

export interface UnitAudio {
  key: string;
  fingerprint: string;
  text: string;
  bytes: Uint8Array;
  format: string;
  mimeType: string;
  durationSeconds?: number;
  sampleRate?: number;
  channels?: number;
  settings: EffectiveSpeechSettings;
  source: SpeechSource;
  queuedMs: number;
  generationMs: number;
  /** The store could not be written; the audio is still valid. */
  storeError?: FrameworkError;
}

/** Duration, rate and channels of audio, from the provider's facts or a WAV header. */
export function audioFacts(audio: { bytes: Uint8Array; format: string; audio?: SpeechAudio["audio"] }) {
  const layout = audio.format === "wav" ? wavLayout(audio.bytes) : undefined;
  const info = layout?.supported ? wavInfo(audio.bytes, layout) : undefined;
  const durationSeconds = audio.audio?.durationSeconds ?? info?.durationSeconds;
  const sampleRate = audio.audio?.sampleRate ?? info?.sampleRate;
  const channels = audio.audio?.channels ?? info?.channels;
  return { ...(durationSeconds !== undefined && { durationSeconds }), ...(sampleRate !== undefined && { sampleRate }),
    ...(channels !== undefined && { channels }) };
}

/** The cache identity of `text` (surrounding whitespace removed) spoken with `target`. No network. */
export function identityOf(configuration: ProjectConfiguration, target: SpeechTarget, text: string) {
  const settings = configuration.speech.resolve(target);
  const fingerprint = settingsFingerprint(configuration, settings);
  const unit = text.trim();
  return { key: identityKey(configuration, settings, fingerprint, unit), fingerprint, text: unit, settings };
}

interface Generated { audio: SpeechAudio; stored: Set<SpeechCacheStorage> }

/** Configurations whose credentials are distinct: in-flight sharing never crosses them for a credentialed service. */
const accounts = new WeakMap<object, string>();
function accountScope(configuration: ProjectConfiguration, serviceId: string): string | undefined {
  const authentication = configuration.services.get(serviceId)?.authentication;
  if (!authentication || authentication.mode === "none") return undefined;
  let account = accounts.get(configuration);
  if (!account) accounts.set(configuration, account = randomUUID());
  // Credential replacement changes the epoch; unrelated Configuration edits do not invalidate cached speech.
  return sha256(`${account}\n${serviceId}\n${JSON.stringify(authentication)}\n${internalsOf(configuration).credentialVersion(authentication.credentialRef)}`);
}

/** Legacy key for unauthenticated speech; session-scoped key for authenticated speech. */
export function identityKey(configuration: ProjectConfiguration, settings: EffectiveSpeechSettings, fingerprint: string, text: string): string {
  const key = cacheKey(fingerprint, text.trim());
  const scope = accountScope(configuration, settings.serviceId);
  return scope ? sha256(`${key}\n${scope}`) : key;
}

/** External resolvers can change the credential without notifying a Configuration; never reuse their stored audio. */
export function externalAuthentication(configuration: ProjectConfiguration, serviceId: string): boolean {
  const authentication = configuration.services.get(serviceId)?.authentication;
  return !!authentication && authentication.mode !== "none" && !authentication.credentialRef.startsWith("stored:");
}
/**
 * (040) The key under which equivalent requests share one service request. The cache key describes the audio; sharing
 * also needs the same service and account: a credentialed service shares only within one configuration (its credential
 * store) and one authentication. In memory only; never shown.
 */
function flightKey(configuration: ProjectConfiguration, key: string, serviceId: string): string {
  return `${key}\n${serviceId}`;
}

export async function speakUnit(configuration: ProjectConfiguration, target: SpeechTarget, text: string, options: UnitOptions = {}): Promise<UnitAudio> {
  const operation = options.operation ?? "speech.generate";
  const requestedMode = options.mode ?? "use";
  const { key, fingerprint, text: unit, settings } = identityOf(configuration, target, text);
  const mode = externalAuthentication(configuration, settings.serviceId) ? "bypass" : requestedMode;
  if (options.expected && options.expected !== fingerprint) {
    throw new FrameworkError("VALIDATION", operation, "The voice settings changed since the plan was made; revise the plan to accept them");
  }
  if (options.expectedKey && options.expectedKey !== key) {
    throw new FrameworkError("VALIDATION", operation, "The authentication context changed since preparation; prepare the operation again");
  }
  if (options.signal?.aborted) throw new FrameworkError("CANCELLED", operation, "Cancelled");
  const internals = internalsOf(configuration);
  const runtime = internals.host.speech;
  const store = options.store;
  if (store && mode === "use") {
    const hit = await store.get(key);
    runtime?.count(hit ? "cacheHits" : "cacheMisses");
    if (hit) {
      return { key, fingerprint, text: unit, bytes: hit.bytes, format: hit.format, mimeType: hit.mimeType,
        ...audioFacts({ bytes: hit.bytes, format: hit.format }), ...(hit.durationSeconds !== undefined && { durationSeconds: hit.durationSeconds }),
        settings: hit.settings, source: "cache", queuedMs: 0, generationMs: 0 };
    }
  }
  const rank = options.rank ?? (() => priorityRank.normal);
  const request = (signal: AbortSignal, schedule: { rank(): number; onActive?: () => void }) =>
    internals.generate({ ...target, text: unit, signal } as never, schedule).then((audio): Generated => ({ audio, stored: new Set() }));
  let generated: Generated;
  let source: SpeechSource = "generated";
  if (runtime) {
    // Equivalent `use` requests share one running request; `refresh` starts its own (others may join it); `bypass` shares nothing.
    const shared = await runtime.share(flightKey(configuration, key, settings.serviceId), { join: mode === "use", register: mode !== "bypass" },
      { rank, ...(options.signal && { signal: options.signal }), ...(options.onQueued && { onJoin: options.onQueued }),
        ...(options.onActive && { onActive: options.onActive }) },
      (signal, schedule) => request(signal, schedule));
    generated = shared.result;
    if (shared.shared) source = "shared";
  } else {
    options.onQueued?.(false);
    generated = await request(options.signal ?? new AbortController().signal, { rank, ...(options.onActive && { onActive: options.onActive }) });
  }
  const audio = generated.audio;
  if (settingsFingerprint(configuration, audio.settings) !== fingerprint) {
    throw new FrameworkError("VALIDATION", operation, "The voice settings changed while generating; revise the plan and generate again");
  }
  if (identityKey(configuration, settings, fingerprint, unit) !== key) {
    throw new FrameworkError("VALIDATION", operation, "The authentication context changed while generating; prepare the operation again");
  }
  const facts = audioFacts(audio);
  let storeError: FrameworkError | undefined;
  if (store && mode !== "bypass" && !generated.stored.has(store)) {
    generated.stored.add(store);
    try {
      await store.put(key, { bytes: audio.bytes, format: audio.format, mimeType: audio.mimeType, ...facts, settings: audio.settings });
    } catch (cause) {
      generated.stored.delete(store);
      storeError = cause instanceof FrameworkError ? cause : new FrameworkError("IO", operation, "The speech store could not be written", { cause });
    }
  }
  return { key, fingerprint, text: unit, bytes: audio.bytes, format: audio.format, mimeType: audio.mimeType, ...facts, settings: audio.settings,
    source, queuedMs: source === "shared" ? 0 : audio.queuedMs ?? 0, generationMs: source === "shared" ? 0 : audio.elapsedMs,
    ...(storeError && { storeError }) };
}
