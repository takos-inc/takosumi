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
  if (!body || !url || Object.keys(body).some((key) => key !== "url")) {
    return errorJson(
      "invalid_request",
      "body must contain only a non-empty url",
      400,
      ctx.request,
    );
  }
  return json(
    await ctx.operations.resolveStableSourceTag(url, {
      accountId: ctx.session.subject,
    }),
  );
}
