import { validNotice, validResponse, version } from "./protocol.ts";
import type { ErrorCode, Issue, Request, Result, Snapshot } from "./protocol.ts";

export class StudioError extends Error {
  readonly code: ErrorCode | "TRANSPORT";
  readonly issues: Issue[];
  constructor(code: ErrorCode | "TRANSPORT", message: string, issues: Issue[] = []) {
    super(message);
    this.name = "StudioError";
    this.code = code;
    this.issues = issues;
  }
}

type SessionRequest = Exclude<Request, { op: "connect" }>;

export function createStudioClient(invoke: (request: Request) => Promise<unknown>,
  publish: (snapshot: Snapshot) => void) {
  let session: string | undefined;
  let revision = -1;
  let requestedRevision = -1;
  let reconciling = false;

  async function exchange(request: Request) {
    let result: unknown;
    try { result = await invoke(request); } catch (cause) {
      throw new StudioError("TRANSPORT", cause instanceof Error && /timed? ?out/i.test(cause.message)
        ? "Studio did not answer in time." : "Studio could not reach its Host.");
    }
    if (!validResponse(result)) throw new StudioError("TRANSPORT", "Studio received an invalid Host response.");
    if (!result.ok) throw new StudioError(result.error.code, result.error.message, result.error.issues);
    if (request.op !== "connect" && result.session !== request.session) {
      throw new StudioError("TRANSPORT", "Studio received a response for another session.");
    }
    return result;
  }

  function show(snapshot: Snapshot) {
    if (snapshot.revision >= revision) {
      revision = snapshot.revision;
      publish(snapshot);
    }
    return snapshot;
  }

  /** Arguments are checked by the Host's request parser; the renderer only names the operation. */
  async function call(op: SessionRequest["op"], args: Record<string, unknown> = {}):
    Promise<{ snapshot: Snapshot; result: Result }> {
    const owner = session;
    if (!owner) throw new StudioError("UNAVAILABLE", "Studio connection is unavailable.");
    const response = await exchange({ version, op, session: owner, ...args } as Request);
    if (session !== owner) throw new StudioError("UNAVAILABLE", "Studio session changed.");
    return { snapshot: show(response.snapshot), result: response.result };
  }

  return {
    async connect() {
      const result = await exchange({ version, op: "connect" });
      session = result.session;
      revision = requestedRevision = -1;
      show(result.snapshot);
      // Subscribe returns a fresh snapshot, closing the handshake's missed-notice gap.
      return (await call("subscribe")).snapshot;
    },
    call,
    async notice(value: unknown) {
      if (!validNotice(value) || value.session !== session || value.revision <= revision) return;
      requestedRevision = Math.max(requestedRevision, value.revision);
      if (reconciling) return;
      reconciling = true;
      try {
        while (session && requestedRevision > revision) {
          const requested = requestedRevision;
          await call("snapshot");
          if (revision < requested) break;
        }
      } finally { reconciling = false; }
    },
    async disconnect() {
      if (!session) return;
      const owner = session;
      session = undefined;
      await exchange({ version, op: "disconnect", session: owner });
    },
  };
}
