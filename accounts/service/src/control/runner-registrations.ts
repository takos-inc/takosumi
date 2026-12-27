import type {
  RegisterRunnerDestinationRequest,
  RunnerRegistrationPort,
} from "takosumi-contract";
import { errorJson, json, methodNotAllowed, readJsonObject } from "../http-helpers.ts";
import type { ControlDispatchContext } from "./shared.ts";
import { requireWorkspaceAccess } from "./shared.ts";
import { personalResourceNamespace } from "./personal-resources.ts";

const id = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const revision = /^sha256:[a-f0-9]{64}$/u;

function port(ctx: ControlDispatchContext): RunnerRegistrationPort | undefined {
  return (ctx.operations as typeof ctx.operations & {
    readonly runnerRegistrations?: RunnerRegistrationPort;
  }).runnerRegistrations;
}

async function access(ctx: ControlDispatchContext, workspaceId?: string): Promise<Response | null> {
  if (ctx.session.credential !== "session" || ctx.session.workspaceId !== undefined ||
    ctx.session.appIds !== undefined) {
    return errorJson("forbidden", "An account session is required for Runner registration.", 403, ctx.request);
  }
  if (ctx.session.reauthorizeBearer && await ctx.session.reauthorizeBearer() !== "current") {
    return errorJson("forbidden", "The account session is no longer current.", 403, ctx.request);
  }
  if (workspaceId) {
    const result = await requireWorkspaceAccess({
      operations: ctx.operations, store: ctx.store, session: ctx.session,
      workspaceId, ...(ctx.assertActive ? { assertActive: ctx.assertActive } : {}),
    });
    if (!result.ok) return result.response;
  }
  return null;
}

function unavailable(ctx: ControlDispatchContext): Response {
  return errorJson("runner_registration_unavailable",
    "Runner registration is unavailable in this environment.", 503, ctx.request);
}

/** Registration changes neither the installation preference nor execution approval. */
export async function handleRunnerRegistrations(
  ctx: ControlDispatchContext, segments: readonly string[], method: string,
): Promise<Response | undefined> {
  if (segments[0] !== "runner-registrations" || segments.length > 2) return undefined;
  const registrationPort = port(ctx);
  if (segments.length === 1 && method === "GET") {
    const values = ctx.url.searchParams.getAll("workspaceId");
    if (values.length > 1 || (values.length === 1 && !id.test(values[0]!)) ||
      [...ctx.url.searchParams.keys()].some((key) => key !== "workspaceId")) {
      return errorJson("invalid_request", "Invalid Workspace scope.", 400, ctx.request);
    }
    const workspaceId = values[0];
    const denied = await access(ctx, workspaceId);
    if (denied) return denied;
    if (!registrationPort) return unavailable(ctx);
    try {
      const result = await registrationPort.list(ctx.session.subject, workspaceId);
      const stale = await access(ctx, workspaceId);
      if (stale) return stale;
      return json(result, 200, { "cache-control": "no-store" });
    } catch { return unavailable(ctx); }
  }
  if (segments.length === 1 && method === "POST") {
    const body = await readJsonObject(ctx.request);
    if (!body || Object.keys(body).some((key) => ![
      "connectionId", "hostOptionId", "expectedConnectionRevision", "workspaceId",
      "acceptedCustomerComputeCost",
    ].includes(key)) || typeof body.connectionId !== "string" || !id.test(body.connectionId) ||
      typeof body.hostOptionId !== "string" || !id.test(body.hostOptionId) ||
      typeof body.expectedConnectionRevision !== "string" ||
      !revision.test(body.expectedConnectionRevision) ||
      (body.workspaceId !== undefined && (typeof body.workspaceId !== "string" ||
        !id.test(body.workspaceId))) ||
      body.acceptedCustomerComputeCost !== true) {
      return errorJson("invalid_request", "Select a reviewed Runner option and current Connection.", 400, ctx.request);
    }
    const request = body as unknown as RegisterRunnerDestinationRequest;
    const denied = await access(ctx, request.workspaceId);
    if (denied) return denied;
    if (!registrationPort) return unavailable(ctx);
    try {
      const catalog = await registrationPort.list(ctx.session.subject, request.workspaceId);
      const option = catalog.options.find((item) => item.hostOptionId === request.hostOptionId &&
        item.connectionId === request.connectionId &&
        item.expectedConnectionRevision === request.expectedConnectionRevision &&
        item.costOwner === "customer");
      if (!option) return errorJson("runner_option_unavailable",
        "Reload the available Runner destinations.", 409, ctx.request);
      const stale = await access(ctx, request.workspaceId);
      if (stale) return stale;
      if (request.workspaceId === undefined) {
        // A personal registration still has a private physical Workspace. Only
        // an authenticated write may ensure that namespace; the D1 port proves
        // its exact identity against the operator-pinned target again.
        const personal = await personalResourceNamespace(ctx.operations, ctx.store, ctx.session);
        if (!personal || personal.type !== "personal" || personal.ownerUserId !== ctx.session.subject)
          return unavailable(ctx);
      }
      const result = await registrationPort.register({ ...request, subject: ctx.session.subject });
      return json(result, 201, { "cache-control": "no-store" });
    } catch { return unavailable(ctx); }
  }
  if (segments.length === 2 && method === "DELETE") {
    const registrationId = segments[1];
    const body = await readJsonObject(ctx.request);
    if (!registrationId || !id.test(registrationId) || !body ||
      Object.keys(body).length !== 1 || !Number.isSafeInteger(body.expectedRevision) ||
      (body.expectedRevision as number) < 1) {
      return errorJson("invalid_request", "Supply the current registration revision.", 400, ctx.request);
    }
    const denied = await access(ctx);
    if (denied) return denied;
    if (!registrationPort) return unavailable(ctx);
    try {
      const current = (await registrationPort.list(ctx.session.subject)).registrations.find(
        (item) => item.id === registrationId,
      );
      if (!current) return errorJson("runner_registration_not_found",
        "Runner registration not found.", 404, ctx.request);
      const stale = await access(ctx, current.workspaceId);
      if (stale) return stale;
      const removed = await registrationPort.remove({ subject: ctx.session.subject,
        id: registrationId, expectedRevision: body.expectedRevision as number });
      if (!removed) return errorJson("runner_registration_conflict",
        "Reload Runner settings before removing this destination.", 409, ctx.request);
      return json({ removed: true }, 200, { "cache-control": "no-store" });
    } catch { return unavailable(ctx); }
  }
  return methodNotAllowed(segments.length === 1 ? "GET, POST" : "DELETE");
}
