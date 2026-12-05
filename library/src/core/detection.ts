// Provider detection: each registered implementation judges the same read-only evidence with its own small,
// deterministic `recognize` function; this file only combines the verdicts. No scores, no network.
import type { ProviderCandidate, ProviderDetection, ProviderRegistration, ProviderInstance, ServiceEvidence,
  ServiceKind } from "../contracts/index.js";

export function combineRecognitions(kind: ServiceKind, evidence: ServiceEvidence,
  registrations: readonly ProviderRegistration<ProviderInstance>[], options: { configured?: string; elapsedMs: number }): ProviderDetection {
  const candidates: ProviderCandidate[] = [];
  const diagnostics = [...evidence.diagnostics];
  for (const registration of registrations) {
    if (typeof registration.recognize !== "function") continue;
    let verdict;
    try { verdict = registration.recognize(structuredClone(evidence)); } catch {
      diagnostics.push(`Implementation "${registration.implementationId}" failed to judge the evidence.`);
      continue;
    }
    if (!verdict || (verdict.match !== "recognized" && verdict.match !== "compatible")) continue;
    candidates.push({ implementationId: registration.implementationId,
      ...(registration.label !== undefined && { label: registration.label }), match: verdict.match,
      reasons: Array.isArray(verdict.reasons) ? verdict.reasons.filter((item) => typeof item === "string").slice(0, 8) : [] });
  }
  candidates.sort((a, b) => Number(b.match === "recognized") - Number(a.match === "recognized"));
  const recognized = candidates.filter((item) => item.match === "recognized");
  const compatible = candidates.filter((item) => item.match === "compatible");
  const status: ProviderDetection["status"] = recognized.length === 1 ? "recognized"
    : recognized.length > 1 ? "uncertain"
      : compatible.length === 1 ? "compatible" : compatible.length > 1 ? "uncertain" : "unknown";
  const recommended = status === "recognized" ? recognized[0] : status === "compatible" ? compatible[0] : undefined;
  return {
    endpoint: evidence.endpoint, kind, status, ...(recommended && { recommended: recommended.implementationId }), candidates,
    ...(options.configured && { configured: options.configured }),
    models: [...(evidence.models ?? [])], reachable: evidence.models !== undefined || evidence.openapi !== undefined,
    diagnostics, elapsedMs: options.elapsedMs,
  };
}
