import {
  errorJson,
  json,
  methodNotAllowed,
  readJsonObject,
  stringValue,
} from "../http-helpers.ts";
import type { ControlDispatchContext } from "./shared.ts";

/** Resolve a public Git source's current stable SemVer tag for account callers. */
export async function handleSourceRefResolutions(
  ctx: ControlDispatchContext,
  segments: readonly string[],
  method: string,
): Promise<Response | undefined> {
  if (segments.length !== 1 || segments[0] !== "source-ref-resolutions") return undefined;
  if (method !== "POST") return methodNotAllowed("POST");
  if (ctx.session.workspaceId !== undefined || ctx.session.appIds !== undefined) {
    return errorJson("app_access_denied", "An account credential is required.", 403, ctx.request);
  }
  const body = await readJsonObject(ctx.request);
  const url = body ? stringValue(body.url) : undefined;
  const currentCommit = body?.currentCommit;
  const metadataOnly = body?.metadataOnly === true;
  if (!body || !url || Object.keys(body).some((key) => !["url", "currentCommit", "metadataOnly"].includes(key)) ||
    (currentCommit !== undefined && (typeof currentCommit !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(currentCommit))) ||
    (body.metadataOnly !== undefined && body.metadataOnly !== true) ||
    (metadataOnly && currentCommit === undefined)) {
    return errorJson(
      "invalid_request",
      "body must contain a url and valid options; metadataOnly requires currentCommit",
      400,
      ctx.request,
    );
  }
  if (metadataOnly && !ctx.operations.canReadStableSourceTagWithoutRun?.()) {
    return errorJson("metadata_only_unavailable", "Run-free source tag metadata is unavailable.", 409, ctx.request);
  }
  return json(
    await ctx.operations.resolveStableSourceTag(url, {
      accountId: ctx.session.subject,
      ...(currentCommit ? { currentCommit: currentCommit.toLowerCase() } : {}),
      ...(metadataOnly ? { metadataOnly: true } : {}),
    }),
  );
}
