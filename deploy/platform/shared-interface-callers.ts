/**
 * The two Bearer callers of the Interface API on the shared sign-in profile.
 *
 * People sign in to this profile in a browser. Two callers have no browser:
 * somebody's own API key, and an installed app that acts for the person who
 * signed in to it. Both may find Interfaces and ask for an Interface token.
 * They reach nothing else with this check: it knows the four routes below and
 * is asked only by the Interface gateway.
 */
import {
  type ControlPlaneOperations,
  D1AccountsStore,
  requireAccountsBearer,
  resolveD1AccountsSchemaMode,
} from "@takosjp/takosumi-accounts-service";
import {
  sharedAuthConfigured,
  sharedAuthUnavailableResponse,
  sharedStagingApiKeysEnabled,
} from "../../worker/src/shared_auth_rpc.ts";
import type { CloudflareWorkerEnv, PlatformExtensionSessionContext } from "./worker.ts";

const INTERFACE_READ = /^\/api\/v1\/interfaces(?:\/[^/]+(?:\/bindings)?)?$/u;
const INTERFACE_TOKEN = /^\/api\/v1\/interfaces\/[^/]+\/token$/u;

/**
 * The verified caller, a refusal with a reason of its own, or `undefined` when
 * this request stays unauthenticated as before.
 */
export async function sharedInterfaceCaller(
  request: Request,
  env: CloudflareWorkerEnv,
  operations: () => Promise<ControlPlaneOperations>,
): Promise<PlatformExtensionSessionContext | Response | undefined> {
  const url = new URL(request.url);
  const read = (request.method === "GET" || request.method === "HEAD") &&
    INTERFACE_READ.test(url.pathname);
  if (!read && !(request.method === "POST" && INTERFACE_TOKEN.test(url.pathname))) return undefined;
  const issuer = env.TAKOSUMI_ACCOUNTS_ISSUER;
  if (!sharedAuthConfigured(env) || url.origin !== env.TAKOSUMI_SHARED_AUTH_ORIGIN ||
    !issuer || !request.headers.has("authorization")) return undefined;
  const sessionHashSalt = env.TAKOSUMI_ACCOUNT_SESSION_HASH_SALT;
  if (typeof sessionHashSalt !== "string" || !sessionHashSalt.trim()) return sharedAuthUnavailableResponse();
  const store = new D1AccountsStore(env.TAKOSUMI_ACCOUNTS_DB, {
    schemaMode: resolveD1AccountsSchemaMode(env.TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE),
    sessionHashSalt,
  });

  // An API key, by the same switch and the same check as the Control routes.
  // It acts only for the app that the request names; the gateway then asks
  // Control whether this key may view that app.
  if (sharedStagingApiKeysEnabled(env)) {
    const scope = read ? "read" : "write";
    const key = await requireAccountsBearer({ request, store, scope, personalAccessTokenOnly: true });
    if (key.ok) {
      const capsuleId = url.searchParams.get("capsuleId");
      return {
        authenticated: true,
        authKind: "personal-access-token",
        sharedApiKey: true,
        subject: key.auth.subject,
        appIds: capsuleId ? [capsuleId] : [],
        scopes: [scope],
      };
    }
    if (key.response.status !== 401) return key.response;
  }

  // An installed app's own token. Its Workspace, when it still has one, is
  // left out: the app reaches only what was granted to it.
  const app = await requireAccountsBearer({
    request, store, scope: "read", operations, installedAppTokenIssuer: issuer,
  });
  if (!app.ok) return app.response.status === 401 ? undefined : app.response;
  const [capsuleId] = app.auth.appIds ?? [];
  if (!capsuleId || !app.auth.principalSubject) return undefined;
  return {
    authenticated: true,
    authKind: "oauth-access-token",
    subject: app.auth.principalSubject,
    capsuleId,
    scopes: ["capsules:read"],
    ...(app.auth.oauthClientId ? { oauthClientId: app.auth.oauthClientId } : {}),
  };
}
