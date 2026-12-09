import type { ConnectionOAuthDescriptor } from "../types.ts";
import { GuidedConnectionSetupError } from "../types.ts";

const PROVIDER_SOURCE = "registry.opentofu.org/integrations/github";
const DEFAULT_AUTHORIZATION_URL = "https://github.com/login/oauth/authorize";
const DEFAULT_TOKEN_URL = "https://github.com/login/oauth/access_token";
const DEFAULT_SCOPES = ["repo"] as const;
const SAFE_OAUTH_ERROR_CODE = /^[a-z0-9_.-]{1,64}$/iu;

export function githubOAuthDescriptorFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): ConnectionOAuthDescriptor | undefined {
  const clientId = env.TAKOSUMI_GITHUB_OAUTH_CLIENT_ID?.trim();
  const redirectUri = env.TAKOSUMI_GITHUB_OAUTH_REDIRECT_URI?.trim();
  if (!clientId || !redirectUri) return undefined;
  const clientSecret = env.TAKOSUMI_GITHUB_OAUTH_CLIENT_SECRET?.trim();
  const authorizationUrl = parseHttpsOAuthUrl(
    env.TAKOSUMI_GITHUB_OAUTH_AUTHORIZATION_URL,
    DEFAULT_AUTHORIZATION_URL,
  );
  const tokenUrl = parseHttpsOAuthUrl(
    env.TAKOSUMI_GITHUB_OAUTH_TOKEN_URL,
    DEFAULT_TOKEN_URL,
  );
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
        const rawCode = tokenResponse.error.trim();
        const safeCode = SAFE_OAUTH_ERROR_CODE.test(rawCode)
          ? rawCode
          : undefined;
        throw new GuidedConnectionSetupError(
          safeCode
            ? `OAuth token exchange failed for helper ${helperId}: ${safeCode}`
            : `OAuth token exchange failed for helper ${helperId}`,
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

function parseHttpsOAuthUrl(
  raw: string | undefined,
  fallback: string,
): string {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new GuidedConnectionSetupError(
      "GitHub OAuth endpoint override must be a valid HTTPS URL",
    );
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    throw new GuidedConnectionSetupError(
      "GitHub OAuth endpoint override must use https without credentials",
    );
  }
  return parsed.toString();
}

function splitScopes(value: string): readonly string[] {
  return value
    .split(/[\s,]+/u)
    .map((scope) => scope.trim())
    .filter(Boolean);
}
