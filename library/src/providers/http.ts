import { FrameworkError, isIdentifier, isRecord } from "../contracts/index.js";
import type { Json, SecretResolver } from "../contracts/index.js";

/** Common config shape the Core passes for a service definition. */
export interface HttpServiceConfig {
  endpoint: string;
  model?: string;
  headers: Record<string, string>;
  timeoutMs: number;
  parameters: Record<string, Json>;
  /** Resolved secret values (and their encodings), kept only to redact them from diagnostics. */
  secret?: readonly string[];
}

export const defaultTimeoutMs = 300_000;
const maxErrorBytes = 8 * 1024;
const tokenPattern = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function invalid(operation: string, message: string): FrameworkError {
  return new FrameworkError("VALIDATION", operation, message);
}

/** Validate the generic part of a service config; returns provider-specific parameters. */
export function checkServiceConfig(operation: string, config: unknown, requireEndpoint = true): Record<string, Json> {
  if (!isRecord(config)) throw invalid(operation, "Service configuration must be an object");
  for (const key of Object.keys(config)) {
    if (!["endpoint", "model", "authentication", "timeoutMs", "parameters"].includes(key)) {
      throw invalid(operation, `Unknown service configuration field "${key}"`);
    }
  }
  const { endpoint, model, authentication, timeoutMs, parameters } = config;
  if (endpoint === undefined) {
    if (requireEndpoint) throw invalid(operation, "An endpoint URL is required, for example http://localhost:8000/v1");
  } else {
    let url: URL;
    try { url = new URL(String(endpoint)); } catch { throw invalid(operation, "Endpoint must be an absolute http(s) URL"); }
    if (typeof endpoint !== "string" || !["http:", "https:"].includes(url.protocol)) {
      throw invalid(operation, "Endpoint must be an absolute http(s) URL");
    }
    if (url.username || url.password) {
      throw invalid(operation, "Endpoint must not contain credentials; use an authentication credential reference");
    }
    if (url.search || url.hash) throw invalid(operation, "Endpoint must not contain a query or fragment");
  }
  if (model !== undefined && (typeof model !== "string" || !model.trim() || model.length > 256)) {
    throw invalid(operation, "Model must be a non-empty identifier of at most 256 characters");
  }
  if (!isRecord(authentication)) throw invalid(operation, "Authentication is required");
  if (authentication.mode === "header") {
    if (typeof authentication.header !== "string" || !tokenPattern.test(authentication.header)) {
      throw invalid(operation, "Authentication header name is invalid");
    }
  } else if (authentication.mode === "basic") {
    if (typeof authentication.username !== "string" || !authentication.username || /[:\r\n]/.test(authentication.username)) {
      throw invalid(operation, "Basic authentication needs a user name without a colon");
    }
  } else if (!["none", "bearer"].includes(String(authentication.mode))) {
    throw invalid(operation, "Unsupported authentication mode");
  }
  if (authentication.mode !== "none" && typeof authentication.credentialRef !== "string") {
    throw invalid(operation, "A credential reference is required");
  }
  if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1_000 || timeoutMs > 3_600_000)) {
    throw invalid(operation, "Timeout must be between 1000 and 3600000 milliseconds");
  }
  if (parameters !== undefined && !isRecord(parameters)) throw invalid(operation, "Service parameters must be an object");
  return (parameters ?? {}) as Record<string, Json>;
}

/** Resolve the credential reference and build request headers. Secrets never enter error messages. */
export async function resolveHttpConfig(operation: string, config: Json, secrets: SecretResolver): Promise<HttpServiceConfig> {
  const parameters = checkServiceConfig(operation, config);
  const record = config as Record<string, Json>;
  const authentication = record.authentication as Record<string, string>;
  const headers: Record<string, string> = {};
  let secret: string | undefined;
  let encoded: string | undefined;
  if (authentication.mode !== "none") {
    const ref = authentication.credentialRef!;
    try { secret = await secrets.resolve(ref); } catch (cause) {
      throw new FrameworkError("DEPENDENCY", "credential", `Credential reference "${ref}" could not be resolved`, { cause });
    }
    if (typeof secret !== "string" || !secret) {
      throw new FrameworkError("DEPENDENCY", "credential", `Credential reference "${ref}" did not resolve to a value`);
    }
    if (/[\r\n]/.test(secret)) throw new FrameworkError("DEPENDENCY", "credential", `Credential "${ref}" is malformed`);
    if (authentication.mode === "bearer") headers.authorization = `Bearer ${secret}`;
    else if (authentication.mode === "basic") {
      encoded = base64(`${authentication.username}:${secret}`);
      headers.authorization = `Basic ${encoded}`;
    } else headers[authentication.header!.toLowerCase()] = secret;
  }
  return {
    endpoint: String(record.endpoint).replace(/\/+$/, ""),
    ...(typeof record.model === "string" && { model: record.model }),
    headers,
    timeoutMs: typeof record.timeoutMs === "number" ? record.timeoutMs : defaultTimeoutMs,
    parameters,
    ...(secret !== undefined && { secret: Object.freeze([secret, ...(encoded ? [encoded] : [])]) }),
  };
}

function base64(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function redact(text: string, secrets?: readonly string[]): string {
  let result = text;
  for (const secret of secrets ?? []) if (secret) result = result.split(secret).join("[redacted]");
  return result;
}

function errno(cause: unknown): string | undefined {
  for (let current = cause, depth = 0; current && depth < 5; depth++) {
    if (typeof current === "object" && "code" in current && typeof current.code === "string") return current.code;
    current = current instanceof Error ? current.cause : undefined;
  }
}

const reasons: Record<string, string> = {
  ECONNREFUSED: "connection refused", ENOTFOUND: "host not found", EHOSTUNREACH: "host unreachable",
  ECONNRESET: "connection reset", ETIMEDOUT: "connection timed out", EAI_AGAIN: "DNS lookup failed",
};

export interface Call {
  service: HttpServiceConfig;
  operation: string;
  path: string;
  method?: "GET" | "POST";
  /** A JSON value, or multipart form data (sent as is with its own content type). */
  body?: unknown;
  accept?: string;
  signal?: AbortSignal;
  /** Aborted when the owning instance closes. */
  lifetime: AbortSignal;
  timeoutMs?: number;
  /** A request whose remote effect may already have happened, such as billable generation. */
  sideEffect?: boolean;
}

/**
 * Perform one HTTP request with no retries. Network, timeout, cancellation and close are normalized
 * into FrameworkError codes. The returned response body is still governed by the same signal.
 */
export async function call(input: Call): Promise<{ response: Response; fail: (cause: unknown) => FrameworkError }> {
  const { service, operation } = input;
  const timeoutMs = input.timeoutMs ?? service.timeoutMs;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([timeout, input.lifetime, ...(input.signal ? [input.signal] : [])]);
  const url = `${service.endpoint}${input.path}`;
  const origin = new URL(service.endpoint).origin;
  const fail = (cause: unknown) => classify(cause, { operation, origin, timeoutMs, signal: input.signal,
    lifetime: input.lifetime, timeout, sideEffect: input.sideEffect === true, secret: service.secret });
  const form = input.body instanceof FormData;
  try {
    const response = await fetch(url, {
      method: input.method ?? "GET",
      headers: { ...service.headers, ...(input.body !== undefined && !form && { "content-type": "application/json" }),
        ...(input.accept && { accept: input.accept }) },
      ...(input.body !== undefined && { body: form ? input.body as FormData : JSON.stringify(input.body) }),
      signal,
      redirect: "error",
    });
    return { response, fail };
  } catch (cause) { throw fail(cause); }
}

export function classify(cause: unknown, context: { operation: string; origin: string; timeoutMs: number;
  signal?: AbortSignal | undefined; lifetime: AbortSignal; timeout: AbortSignal; sideEffect: boolean;
  secret?: readonly string[] | undefined }): FrameworkError {
  if (cause instanceof FrameworkError) return cause;
  const { operation, origin } = context;
  if (context.lifetime.aborted) return new FrameworkError("CLOSED", operation, "The service connection was closed", { cause });
  if (context.signal?.aborted) {
    return new FrameworkError("CANCELLED", operation, context.sideEffect
      ? "Request cancelled. The service may still finish the work it already started."
      : "Request cancelled", { cause });
  }
  if (context.timeout.aborted) {
    const seconds = Math.round(context.timeoutMs / 1000);
    return new FrameworkError("TIMEOUT", operation, context.sideEffect
      ? `${origin} did not finish within ${seconds}s. The remote outcome is unknown; the request was not retried.`
      : `${origin} did not respond within ${seconds}s`, { cause });
  }
  const code = errno(cause);
  const reason = (code && reasons[code]) ?? (code ? code : "network error");
  return new FrameworkError("UNAVAILABLE", operation, redact(`Cannot reach ${origin} (${reason})`, context.secret), { cause });
}

/** Read a bounded error body and turn it into a concise, secret-free message detail. */
export async function errorDetail(response: Response, secret?: readonly string[]): Promise<string> {
  let text = "";
  try {
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (reader && size < maxErrorBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
    await reader?.cancel().catch(() => {});
    const joined = new Uint8Array(Math.min(size, maxErrorBytes));
    let offset = 0;
    for (const chunk of chunks) {
      const part = chunk.subarray(0, joined.length - offset);
      joined.set(part, offset);
      offset += part.length;
    }
    text = new TextDecoder().decode(joined);
  } catch { /* The status alone is still meaningful. */ }
  let detail = text.trim();
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) {
      const value = parsed.detail ?? (isRecord(parsed.error) ? parsed.error.message : parsed.error) ?? parsed.message;
      if (typeof value === "string") detail = value;
      else if (isRecord(value) && typeof value.message === "string") detail = value.message;
      else if (Array.isArray(value)) {
        detail = value.map((item) => isRecord(item) && typeof item.msg === "string"
          ? `${Array.isArray(item.loc) ? item.loc.join(".") + ": " : ""}${item.msg}` : JSON.stringify(item)).join("; ");
      }
    }
  } catch { /* Not JSON. */ }
  detail = redact(detail.replace(/\s+/g, " "), secret);
  return detail.length > 400 ? `${detail.slice(0, 400)}…` : detail;
}

export async function rejectStatus(operation: string, label: string, response: Response, secret?: readonly string[]): Promise<never> {
  const detail = (await errorDetail(response, secret)).replace(/[.\s]+$/, "");
  const status = response.status;
  // 400/422: the service rejected the request contents (unsupported voice, parameter, model …).
  const code = [401, 403, 404].includes(status) ? "DEPENDENCY" : [400, 422].includes(status) ? "VALIDATION" : "PROVIDER";
  const hint = status === 401 || status === 403 ? " Check the service credential." :
    status === 404 ? /\bmodel\b/i.test(detail) ? " Check the model name." : " Check the endpoint URL." : "";
  throw new FrameworkError(code, operation, `${label} (HTTP ${status})${detail ? `: ${detail}` : ""}.${hint}`, { status });
}

/** Model discovery through the OpenAI-style `GET /models` list. */
export async function listModels(service: HttpServiceConfig, operation: string, lifetime: AbortSignal,
  signal?: AbortSignal): Promise<string[]> {
  const { response } = await call({ service, operation, path: "/models", accept: "application/json", lifetime,
    timeoutMs: Math.min(service.timeoutMs, 15_000), ...(signal && { signal }) });
  if (!response.ok) await rejectStatus(operation, "Model discovery failed", response, service.secret);
  let body: unknown;
  try { body = await response.json(); } catch (cause) {
    throw new FrameworkError("PROVIDER", operation, "Model discovery returned a response that is not JSON", { cause });
  }
  return modelIds(operation, body);
}

/** Model identifiers of a listing: `{ data | models: [...] }` or a bare array, entries as IDs or `{ id | model_id | name }`. */
export function modelIds(operation: string, body: unknown): string[] {
  const data = Array.isArray(body) ? body : isRecord(body) ? (body.data ?? body.models) : undefined;
  if (!Array.isArray(data)) throw new FrameworkError("PROVIDER", operation, "Model discovery returned an unexpected shape");
  return [...new Set(data.map((item) => isRecord(item) ? item.id ?? item.model_id ?? item.name : item)
    .filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 256))];
}

/** Read at most `limit` bytes of a response body; undefined when it is larger. */
export async function readLimited(response: Response, limit: number, fail: (cause: unknown) => FrameworkError): Promise<Uint8Array | undefined> {
  const declared = Number(response.headers.get("content-length"));
  if (declared > limit) { await response.body?.cancel().catch(() => {}); return undefined; }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    const reader = response.body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) { await reader.cancel().catch(() => {}); return undefined; }
      chunks.push(value);
    }
  } catch (cause) { throw fail(cause); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

/** Explicit connectivity test: discovery doubles as an authenticated reachability probe. */
export async function testService(service: HttpServiceConfig, operation: string, lifetime: AbortSignal,
  signal?: AbortSignal): Promise<{ available: boolean; diagnostics: string[] }> {
  try {
    const models = await listModels(service, operation, lifetime, signal);
    const diagnostics = [`Connected to ${new URL(service.endpoint).origin}; ${models.length} model(s) listed.`];
    if (service.model) {
      diagnostics.push(models.includes(service.model)
        ? `Model "${service.model}" is available.`
        : `Model "${service.model}" is not in the listed models: ${models.slice(0, 10).join(", ") || "none"}.`);
    }
    return { available: true, diagnostics };
  } catch (cause) {
    if (cause instanceof FrameworkError && (cause.code === "CANCELLED" || cause.code === "CLOSED")) throw cause;
    return { available: false, diagnostics: [cause instanceof Error ? cause.message : "Connection test failed"] };
  }
}

export function checkKnownKeys(operation: string, label: string, value: Record<string, unknown>, known: readonly string[]) {
  for (const key of Object.keys(value)) {
    if (!known.includes(key)) {
      throw invalid(operation, `Unsupported ${label} "${key}". Supported: ${known.join(", ") || "none"}`);
    }
  }
}

export { isIdentifier };
