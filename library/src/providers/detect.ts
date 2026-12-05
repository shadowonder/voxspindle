import { FrameworkError, isRecord } from "../contracts/index.js";
import type { Json, SecretResolver, ServiceEvidence } from "../contracts/index.js";
import { call, listModels, readLimited, resolveHttpConfig } from "./http.js";

const probeTimeoutMs = 5_000;
const maxDocumentBytes = 2 * 1024 * 1024;

/** The request body fields of the documented POST …/audio/speech operation, resolving one local `$ref`. */
function speechFields(document: Record<string, unknown>, paths: Record<string, unknown>): string[] | undefined {
  const entry = Object.entries(paths).find(([path]) => /\/audio\/speech$/.test(path))?.[1];
  const post = isRecord(entry) ? entry.post : undefined;
  const content = isRecord(post) && isRecord(post.requestBody) ? post.requestBody.content : undefined;
  let schema: unknown = isRecord(content) ? Object.values(content).find(isRecord)?.schema : undefined;
  if (isRecord(schema) && typeof schema.$ref === "string") {
    const name = schema.$ref.split("/").pop()!;
    const components = isRecord(document.components) && isRecord(document.components.schemas) ? document.components.schemas : {};
    schema = components[name];
  }
  return isRecord(schema) && isRecord(schema.properties) ? Object.keys(schema.properties) : undefined;
}

/**
 * Collect read-only facts about an endpoint for provider detection: the endpoint's OpenAI-style model listing
 * (authenticated like the service) and the server's OpenAPI document at `{origin}/openapi.json` (sent without
 * credentials). Each request is a bounded GET; nothing is generated, uploaded or loaded.
 */
export async function gatherEvidence({ config, secrets, signal }: { config: Json; secrets: SecretResolver; signal?: AbortSignal }):
  Promise<ServiceEvidence> {
  const service = await resolveHttpConfig("provider.detect", config, secrets);
  const lifetime = new AbortController().signal;
  const url = new URL(service.endpoint);
  const evidence: ServiceEvidence = { endpoint: service.endpoint, host: url.hostname.toLowerCase(), diagnostics: [] };
  const cancelled = (cause: unknown) => cause instanceof FrameworkError && (cause.code === "CANCELLED" || cause.code === "CLOSED");
  const probe = { ...service, timeoutMs: Math.min(service.timeoutMs, probeTimeoutMs) };
  try {
    evidence.models = await listModels(probe, "provider.detect", lifetime, signal);
    evidence.diagnostics.push(`The endpoint listed ${evidence.models.length} model(s).`);
  } catch (cause) {
    if (cancelled(cause)) throw cause;
    evidence.diagnostics.push(`Model listing: ${cause instanceof Error ? cause.message : "failed"}`);
  }
  try {
    const { response, fail } = await call({ service: { ...probe, endpoint: url.origin, headers: {} }, operation: "provider.detect",
      path: "/openapi.json", accept: "application/json", lifetime, ...(signal && { signal }) });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      evidence.diagnostics.push(`No OpenAPI document at ${url.origin}/openapi.json (HTTP ${response.status}).`);
    } else {
      const bytes = await readLimited(response, maxDocumentBytes, fail);
      let document: unknown;
      try { document = bytes ? JSON.parse(new TextDecoder().decode(bytes)) : undefined; } catch { document = undefined; }
      if (isRecord(document) && isRecord(document.paths)) {
        const info = isRecord(document.info) ? document.info : {};
        const fields = speechFields(document, document.paths);
        evidence.openapi = { paths: Object.keys(document.paths).slice(0, 500),
          ...(typeof info.title === "string" && { title: info.title.slice(0, 200) }),
          ...(typeof info.version === "string" && { version: info.version.slice(0, 50) }),
          ...(fields && { speechFields: fields.slice(0, 200) }) };
        evidence.diagnostics.push(`OpenAPI document "${evidence.openapi.title ?? "untitled"}" with ${evidence.openapi.paths.length} path(s).`);
      } else evidence.diagnostics.push(`${url.origin}/openapi.json is not an OpenAPI document.`);
    }
  } catch (cause) {
    if (cancelled(cause)) throw cause;
    evidence.diagnostics.push(`OpenAPI document: ${cause instanceof Error ? cause.message : "failed"}`);
  }
  return evidence;
}
