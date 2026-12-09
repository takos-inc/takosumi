import type { ConnectionOAuthDescriptor } from "../types.ts";
import { GuidedConnectionSetupError } from "../types.ts";

const PROVIDER_SOURCE = "registry.opentofu.org/integrations/github";
const DEFAULT_AUTHORIZATION_URL = "https://github.com/login/oauth/authorize";
const DEFAULT_TOKEN_URL = "https://github.com/login/oauth/access_token";
const DEFAULT_SCOPES = ["repo"] as const;

export function githubOAuthDescriptorFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): ConnectionOAuthDescriptor | undefined {
  const clientId = env.TAKOSUMI_GITHUB_OAUTH_CLIENT_ID?.trim();
  const redirectUri = env.TAKOSUMI_GITHUB_OAUTH_REDIRECT_URI?.trim();
  if (!clientId || !redirectUri) return undefined;
  const clientSecret = env.TAKOSUMI_GITHUB_OAUTH_CLIENT_SECRET?.trim();
  const authorizationUrl =
    env.TAKOSUMI_GITHUB_OAUTH_AUTHORIZATION_URL?.trim() ||
    DEFAULT_AUTHORIZATION_URL;
  const tokenUrl =
    env.TAKOSUMI_GITHUB_OAUTH_TOKEN_URL?.trim() || DEFAULT_TOKEN_URL;
  const scopes =
    env.TAKOSUMI_GITHUB_OAUTH_SCOPES === undefined
      ? [...DEFAULT_SCOPES]
      : splitScopes(env.TAKOSUMI_GITHUB_OAUTH_SCOPES);

  return {
    id: "github",
    providerSource: PROVIDER_SOURCE,
    credentialRecipe: {
      id: "github",
      authMode: "token",
      secretPartition: "provider-credentials",
    },
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
    authorizationUrl,
    tokenUrl,
    redirectUri,
    pkce: true,
    browserBindingRequired: true,
    scopes,
    mapTokenResponse: ({ tokenResponse, helperId }) => {
      // GitHub returns HTTP 200 with `{ error, error_description }` on OAuth
      // token exchange errors when `Accept: application/json` is sent.
      if (
        typeof tokenResponse.error === "string" &&
        tokenResponse.error.trim().length > 0
      ) {
        throw new GuidedConnectionSetupError(
          `OAuth token exchange failed for helper ${helperId}: ${tokenResponse.error.trim()}`,
        );
      }
      const accessToken = tokenResponse.access_token;
      if (typeof accessToken !== "string" || accessToken.trim().length === 0) {
        throw new GuidedConnectionSetupError(
          `OAuth token response for helper ${helperId} did not include access_token`,
        );
      }
      return { GITHUB_TOKEN: accessToken };
    },
  };
}

function splitScopes(value: string): readonly string[] {
  return value
    .split(/[\s,]+/u)
    .map((scope) => scope.trim())
    .filter(Boolean);
}
