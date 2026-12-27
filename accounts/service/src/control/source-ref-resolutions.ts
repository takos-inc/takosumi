import { errorJson, json, methodNotAllowed, stringValue } from "../http-helpers.ts";
import type { ControlDispatchContext } from "./shared.ts";

/** Resolve a public Git source's current stable SemVer tag for account callers. */
export async function handleSourceRefResolutions(
  ctx: ControlDispatchContext,
  segments: readonly string[],
  method: string,
): Promise<Response | undefined> {
  if (segments.length !== 1 || segments[0] !== "source-ref-resolutions") return undefined;
  if (method !== "GET") return methodNotAllowed("GET");
  if (ctx.session.workspaceId !== undefined || ctx.session.appIds !== undefined) {
    return errorJson("app_access_denied", "An account credential is required.", 403, ctx.request);
  }
  const query = ctx.url.searchParams;
  const url = stringValue(query.get("url") ?? undefined);
  const currentCommit = query.get("currentCommit") ?? undefined;
  const metadataOnly = query.get("metadataOnly") === "1";
  if (!url || [...query.keys()].some((key) =>
    !["url", "currentCommit", "metadataOnly"].includes(key) || query.getAll(key).length !== 1
  ) || (query.has("metadataOnly") && !metadataOnly) ||
    (metadataOnly && currentCommit === undefined) ||
    (currentCommit !== undefined && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(currentCommit))) {
    return errorJson("invalid_request", "Send one url and valid query parameters; metadataOnly=1 requires currentCommit.", 400, ctx.request);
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
