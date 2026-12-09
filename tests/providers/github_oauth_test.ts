// takos-secret-scan: synthetic — local test fixtures and fake OAuth tokens only.
import { describe, expect, test } from "bun:test";
import { createConnectionOAuthHelpers } from "../../core/api/connection_oauth_helpers.ts";
import { REFERENCE_CREDENTIAL_RECIPES } from "../../providers/credential-recipes.generated.ts";
import { githubOAuthDescriptorFromEnv } from "../../providers/github/setup.ts";
import { connectionOAuthDescriptorsFromEnv } from "../../providers/registry.ts";

const PRINCIPAL = {
  actor: "acct_github_test",
  workspaceIds: ["ws_github_test"],
  operations: "*",
  runnerProfileIds: "*",
} as const;

describe("githubOAuthDescriptorFromEnv", () => {
  test("is disabled when client id or redirect uri is missing or blank", () => {
    expect(githubOAuthDescriptorFromEnv({})).toBeUndefined();
    expect(
      githubOAuthDescriptorFromEnv({
        TAKOSUMI_GITHUB_OAUTH_CLIENT_ID: "gh-client-only",
      }),
    ).toBeUndefined();
    expect(
      githubOAuthDescriptorFromEnv({
        TAKOSUMI_GITHUB_OAUTH_REDIRECT_URI:
          "https://app.example.test/api/v1/connections/oauth/github/callback",
      }),
    ).toBeUndefined();
    expect(
      githubOAuthDescriptorFromEnv({
        TAKOSUMI_GITHUB_OAUTH_CLIENT_ID: "   ",
        TAKOSUMI_GITHUB_OAUTH_REDIRECT_URI:
          "https://app.example.test/api/v1/connections/oauth/github/callback",
      }),
    ).toBeUndefined();
    expect(connectionOAuthDescriptorsFromEnv({})).toEqual([]);
  });

  test("builds the GitHub OAuth descriptor with defaults and wires into connectionOAuthDescriptorsFromEnv", () => {
    const env = {
      TAKOSUMI_GITHUB_OAUTH_CLIENT_ID: "gh-client-fixture",
      TAKOSUMI_GITHUB_OAUTH_CLIENT_SECRET: "gh-secret-fixture",
      TAKOSUMI_GITHUB_OAUTH_REDIRECT_URI:
        "https://app.example.test/api/v1/connections/oauth/github/callback",
    };

    const descriptor = githubOAuthDescriptorFromEnv(env);
    expect(descriptor).toBeDefined();
    expect(descriptor).toMatchObject({
      id: "github",
      providerSource: "registry.opentofu.org/integrations/github",
      credentialRecipe: {
        id: "github",
        authMode: "token",
        secretPartition: "provider-credentials",
      },
      clientId: "gh-client-fixture",
      clientSecret: "gh-secret-fixture",
      authorizationUrl: "https://github.com/login/oauth/authorize",
      tokenUrl: "https://github.com/login/oauth/access_token",
      redirectUri:
        "https://app.example.test/api/v1/connections/oauth/github/callback",
      pkce: true,
      browserBindingRequired: true,
      scopes: ["repo"],
    });

    // Matches the installed reference GitHub credential recipe exactly.
    const recipe = REFERENCE_CREDENTIAL_RECIPES.find((r) => r.id === "github");
    expect(recipe).toBeDefined();
    expect(recipe?.secretPartition).toBe(
      descriptor!.credentialRecipe.secretPartition,
    );
    expect(recipe?.authModes[descriptor!.credentialRecipe.authMode]).toBeDefined();

    const discovered = connectionOAuthDescriptorsFromEnv(env);
    expect(discovered.map((entry) => entry.id)).toEqual(["github"]);
  });

  test("supports custom URLs and explicit scopes including empty GitHub App scopes", () => {
    const custom = githubOAuthDescriptorFromEnv({
      TAKOSUMI_GITHUB_OAUTH_CLIENT_ID: "gh-enterprise-client",
      TAKOSUMI_GITHUB_OAUTH_REDIRECT_URI:
        "https://app.example.test/api/v1/connections/oauth/github/callback",
      TAKOSUMI_GITHUB_OAUTH_AUTHORIZATION_URL:
        "https://github.internal.example/login/oauth/authorize",
      TAKOSUMI_GITHUB_OAUTH_TOKEN_URL:
        "https://github.internal.example/login/oauth/access_token",
      TAKOSUMI_GITHUB_OAUTH_SCOPES: "repo, read:org workflow",
    });
    expect(custom?.authorizationUrl).toBe(
      "https://github.internal.example/login/oauth/authorize",
    );
    expect(custom?.tokenUrl).toBe(
      "https://github.internal.example/login/oauth/access_token",
    );
    expect(custom?.scopes).toEqual(["repo", "read:org", "workflow"]);
    expect(custom?.clientSecret).toBeUndefined();

    const githubApp = githubOAuthDescriptorFromEnv({
      TAKOSUMI_GITHUB_OAUTH_CLIENT_ID: "gh-app-client",
      TAKOSUMI_GITHUB_OAUTH_REDIRECT_URI:
        "https://app.example.test/api/v1/connections/oauth/github/callback",
      TAKOSUMI_GITHUB_OAUTH_SCOPES: "",
    });
    expect(githubApp?.scopes).toEqual([]);
  });

  test("executes PKCE start + Accept: application/json token exchange and maps access_token to GITHUB_TOKEN", async () => {
    const env = {
      TAKOSUMI_CONNECTION_OAUTH_STATE_SECRET:
        "github-oauth-state-secret-fixture-32bytes",
      TAKOSUMI_GITHUB_OAUTH_CLIENT_ID: "gh-client-fixture",
      TAKOSUMI_GITHUB_OAUTH_CLIENT_SECRET: "gh-secret-fixture",
      TAKOSUMI_GITHUB_OAUTH_REDIRECT_URI:
        "https://app.example.test/api/v1/connections/oauth/github/callback",
      TAKOSUMI_GITHUB_OAUTH_SCOPES: "repo read:org",
    };

    const requests: Array<{
      readonly url: string;
      readonly method: string;
      readonly accept: string | null;
      readonly contentType: string | null;
      readonly form: Record<string, string>;
    }> = [];

    const fetcher: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      const bodyParams = new URLSearchParams(String(init?.body ?? ""));
      requests.push({
        url,
        method: init?.method ?? "GET",
        accept: headers.get("accept"),
        contentType: headers.get("content-type"),
        form: Object.fromEntries(bodyParams.entries()),
      });
      return Response.json({
        access_token: "synthetic_oauth_access_token_value",
        token_type: "bearer",
        scope: "repo,read:org",
      });
    };

    const helpers = createConnectionOAuthHelpers(
      {
        stateSecret: env.TAKOSUMI_CONNECTION_OAUTH_STATE_SECRET,
        descriptors: connectionOAuthDescriptorsFromEnv(env),
      },
      fetcher,
    );
    const helper = helpers?.github;
    expect(helper).toBeDefined();
    expect(helper?.browserBindingRequired).toBe(true);

    const started = await helper!.start({
      helperId: "github",
      request: new Request("https://app.example.test/start"),
      principal: PRINCIPAL,
      body: {
        scope: "personal",
        ownerAccountId: "acct_github_test",
        subject: "acct_github_test",
        displayName: "GitHub Personal",
      },
    });

    const authUrl = new URL(started.authorizationUrl);
    expect(authUrl.origin + authUrl.pathname).toBe(
      "https://github.com/login/oauth/authorize",
    );
    expect(authUrl.searchParams.get("response_type")).toBe("code");
    expect(authUrl.searchParams.get("client_id")).toBe("gh-client-fixture");
    expect(authUrl.searchParams.get("redirect_uri")).toBe(
      "https://app.example.test/api/v1/connections/oauth/github/callback",
    );
    expect(authUrl.searchParams.get("scope")).toBe("repo read:org");
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("code_challenge")).toBeTruthy();
    expect(authUrl.searchParams.get("state")).toBe(started.state);

    const completed = await helper!.complete({
      helperId: "github",
      request: new Request("https://app.example.test/callback"),
      principal: PRINCIPAL,
      code: "oauth-code-fixture",
      state: started.state,
      query: {},
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("https://github.com/login/oauth/access_token");
    expect(requests[0]?.method).toBe("POST");
    expect(requests[0]?.accept).toBe("application/json");
    expect(requests[0]?.contentType).toBe("application/x-www-form-urlencoded");
    expect(requests[0]?.form).toMatchObject({
      grant_type: "authorization_code",
      code: "oauth-code-fixture",
      client_id: "gh-client-fixture",
      client_secret: "gh-secret-fixture",
      redirect_uri:
        "https://app.example.test/api/v1/connections/oauth/github/callback",
    });
    expect(requests[0]?.form.code_verifier).toBeTruthy();

    expect(completed.subject).toBe("acct_github_test");
    expect(completed.request).toMatchObject({
      provider: "registry.opentofu.org/integrations/github",
      credentialRecipe: {
        id: "github",
        authMode: "token",
        secretPartition: "provider-credentials",
      },
      materialization: "oauth",
      scope: "personal",
      ownerAccountId: "acct_github_test",
      displayName: "GitHub Personal",
      values: {
        GITHUB_TOKEN: "synthetic_oauth_access_token_value",
      },
    });
  });

  test("fails closed on GitHub HTTP 200 error payloads and missing access_token", async () => {
    const env = {
      TAKOSUMI_CONNECTION_OAUTH_STATE_SECRET:
        "github-oauth-error-state-secret-32bytes",
      TAKOSUMI_GITHUB_OAUTH_CLIENT_ID: "gh-client-fixture",
      TAKOSUMI_GITHUB_OAUTH_REDIRECT_URI:
        "https://app.example.test/api/v1/connections/oauth/github/callback",
    };

    for (const payload of [
      {
        error: "bad_verification_code",
        error_description: "The code passed is incorrect or expired.",
      },
      { token_type: "bearer" },
      { access_token: "   " },
    ]) {
      const helpers = createConnectionOAuthHelpers(
        {
          stateSecret: env.TAKOSUMI_CONNECTION_OAUTH_STATE_SECRET,
          descriptors: connectionOAuthDescriptorsFromEnv(env),
        },
        (async () => Response.json(payload)) as typeof fetch,
      );
      const helper = helpers!.github!;
      const started = await helper.start({
        helperId: "github",
        request: new Request("https://app.example.test/start"),
        principal: PRINCIPAL,
        body: {
          scope: "personal",
          ownerAccountId: "acct_github_test",
          subject: "acct_github_test",
        },
      });

      await expect(
        helper.complete({
          helperId: "github",
          request: new Request("https://app.example.test/callback"),
          principal: PRINCIPAL,
          code: "bad-code",
          state: started.state,
          query: {},
        }),
      ).rejects.toThrow(/OAuth token/u);
    }
  });

  test("rejects non-HTTPS or credential-bearing custom endpoint overrides and sanitizes unsafe error strings", async () => {
    const base = {
      TAKOSUMI_GITHUB_OAUTH_CLIENT_ID: "gh-client-fixture",
      TAKOSUMI_GITHUB_OAUTH_REDIRECT_URI:
        "https://app.example.test/api/v1/connections/oauth/github/callback",
    };

    for (const badUrl of [
      "http://github.internal.example/login/oauth/authorize",
      "javascript:alert(1)",
      "https://user:pass@github.internal.example/login/oauth/authorize",
      "not-a-url",
    ]) {
      expect(() =>
        githubOAuthDescriptorFromEnv({
          ...base,
          TAKOSUMI_GITHUB_OAUTH_AUTHORIZATION_URL: badUrl,
        }),
      ).toThrow(/https/iu);
      expect(() =>
        githubOAuthDescriptorFromEnv({
          ...base,
          TAKOSUMI_GITHUB_OAUTH_TOKEN_URL: badUrl,
        }),
      ).toThrow(/https/iu);
    }

    const descriptor = githubOAuthDescriptorFromEnv(base)!;
    expect(() =>
      descriptor.mapTokenResponse({
        helperId: "github",
        clientId: "gh-client-fixture",
        tokenResponse: { error: "bad_verification_code" },
      }),
    ).toThrow("OAuth token exchange failed for helper github: bad_verification_code");

    for (const unsafeError of [
      "sensitive payload\nwith newline",
      "a".repeat(80),
      "error with spaces & symbols!",
    ]) {
      let message = "";
      try {
        descriptor.mapTokenResponse({
          helperId: "github",
          clientId: "gh-client-fixture",
          tokenResponse: { error: unsafeError },
        });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toBe("OAuth token exchange failed for helper github");
      expect(message).not.toContain(unsafeError);
    }
  });
});
