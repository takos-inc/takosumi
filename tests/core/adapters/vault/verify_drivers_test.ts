import { expect, test } from "bun:test";

import type { ProviderConnection } from "takosumi-contract/connections";
import {
  sourceCredentialDriverForKind,
  type VerifyFetch,
} from "../../../../core/adapters/vault/verify_drivers.ts";
import {
  gitHttpsSourceCredentialDriver,
  REFERENCE_SOURCE_CREDENTIAL_DRIVERS,
  verifyGitHttps,
  verifyGitSsh,
} from "../../../../providers/git/source-credential-driver.ts";

function connection(overrides: Partial<ProviderConnection> = {}): ProviderConnection {
  return {
    id: "conn_x",
    provider: "git",
    scope: "workspace",
    workspaceId: "workspace_1",
    authMethod: "static_secret",
    status: "pending",
    envNames: [],
    createdAt: "2026-06-04T00:00:00.000Z",
    updatedAt: "2026-06-04T00:00:00.000Z",
    ...overrides,
  };
}

const noFetch: VerifyFetch = () => {
  throw new Error("fetch must not be called");
};

function statusFetch(status: number): {
  readonly fetch: VerifyFetch;
  readonly calls: { url: string }[];
} {
  const calls: { url: string }[] = [];
  const fetch: VerifyFetch = (url) => {
    calls.push({ url });
    return Promise.resolve(new Response("", { status }));
  };
  return { fetch, calls };
}

// --- git_https ------------------------------------------------------------

test("git_https: live smart-http probe 200 ⇒ verified", async () => {
  const { fetch, calls } = statusFetch(200);
  const result = await verifyGitHttps({
    connection: connection({
      kind: "source_git_https_token",
      scopeHints: {
        providerSettings: {
          repositoryUrl: "https://git.example.com/o/r.git",
        },
      },
    }),
    values: { GIT_HTTPS_TOKEN: "ghp_token" },
    fetch,
  });
  expect(result.ok).toBe(true);
  expect(calls[0]?.url).toBe(
    "https://git.example.com/o/r.git/info/refs?service=git-upload-pack",
  );
});

test("git_https: live smart-http probe 401 ⇒ pending bad credential", async () => {
  const { fetch } = statusFetch(401);
  const result = await verifyGitHttps({
    connection: connection({
      kind: "source_git_https_token",
      scopeHints: {
        providerSettings: {
          repositoryUrl: "https://git.example.com/o/r.git",
        },
      },
    }),
    values: { GIT_HTTPS_TOKEN: "ghp_token" },
    fetch,
  });
  expect(result.ok).toBe(false);
  expect(result.detail).toContain("bad credential");
});

test("git_https: 403 ⇒ pending bad credential", async () => {
  const { fetch } = statusFetch(403);
  const result = await verifyGitHttps({
    connection: connection({
      kind: "source_git_https_token",
      scopeHints: {
        providerSettings: {
          repositoryUrl: "https://git.example.com/o/r.git",
        },
      },
    }),
    values: { GIT_HTTPS_TOKEN: "ghp_token" },
    fetch,
  });
  expect(result.ok).toBe(false);
  expect(result.detail).toContain("bad credential");
});

test("git_https: missing token ⇒ pending (no probe)", async () => {
  const result = await verifyGitHttps({
    connection: connection({ kind: "source_git_https_token" }),
    values: {},
    fetch: noFetch,
  });
  expect(result.ok).toBe(false);
  expect(result.detail).toContain("GIT_HTTPS_TOKEN");
});

test("git_https: token present + no repoUrl ⇒ pending, no probe", async () => {
  // Without a repositoryUrl the token has no host binding, and the minted
  // askpass answers every host, so the connection must not reach verified.
  const result = await verifyGitHttps({
    connection: connection({ kind: "source_git_https_token" }),
    values: { GIT_HTTPS_TOKEN: "ghp_token" },
    fetch: noFetch,
  });
  expect(result.ok).toBe(false);
  expect(result.detail).toContain("repositoryUrl");
});

test("git_https: registration and verify reject SSRF, plaintext HTTP, and URL smuggling payloads", async () => {
  const maliciousUrls = [
    "http://git.example.com/o/r.git",
    "http://169.254.169.254/latest/meta-data/#",
    "https://169.254.169.254/latest/meta-data/",
    "https://127.0.0.1:8443/o/r.git",
    "https://10.0.0.1/o/r.git",
    "https://[::1]/o/r.git",
    "https://localhost/o/r.git",
    "https://git.localhost/o/r.git",
    "https://git.internal/o/r.git",
    "https://git.local/o/r.git",
    "https://git.home.arpa/o/r.git",
    "https://metadata/o/r.git",
    "https://user:pass@git.example.com/o/r.git",
    "https://git.example.com/o/r.git?service=admin",
    "https://git.example.com/o/r.git?",
    "https://git.example.com/o/r.git#truncate",
    "https://git.example.com/o/r.git#",
    "https://git.example.com\\@127.0.0.1/o/r.git",
  ];
  for (const repositoryUrl of maliciousUrls) {
    const registration = gitHttpsSourceCredentialDriver.validateRegistration({
      kind: "source_git_https_token",
      scopeHints: { providerSettings: { repositoryUrl } },
      values: { GIT_HTTPS_TOKEN: "ghp_token" },
    });
    expect(registration.ok, repositoryUrl).toBe(false);

    const verified = await verifyGitHttps({
      connection: connection({
        kind: "source_git_https_token",
        scopeHints: { providerSettings: { repositoryUrl } },
      }),
      values: { GIT_HTTPS_TOKEN: "ghp_token" },
      fetch: noFetch,
    });
    expect(verified.ok, repositoryUrl).toBe(false);
  }
});

test("git_https: verify disables redirects, bounds timeout, cancels response body, and avoids error/status oracles", async () => {
  let capturedInit: RequestInit | undefined;
  let bodyCanceled = false;
  const redirectFetch: VerifyFetch = (_url, init) => {
    capturedInit = init;
    const stream = new ReadableStream({
      cancel() {
        bodyCanceled = true;
      },
    });
    return Promise.resolve(
      new Response(stream, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
      }),
    );
  };
  const redirectResult = await verifyGitHttps({
    connection: connection({
      kind: "source_git_https_token",
      scopeHints: {
        providerSettings: { repositoryUrl: "https://git.example.com/o/r.git/" },
      },
    }),
    values: { GIT_HTTPS_TOKEN: "ghp_token" },
    fetch: redirectFetch,
  });
  expect(redirectResult.ok).toBe(false);
  expect(redirectResult.detail).toContain("redirect");
  expect(capturedInit?.redirect).toBe("manual");
  expect(capturedInit?.signal).toBeInstanceOf(AbortSignal);
  expect(bodyCanceled).toBe(true);

  const errorResult = await verifyGitHttps({
    connection: connection({
      kind: "source_git_https_token",
      scopeHints: {
        providerSettings: { repositoryUrl: "https://git.example.com/o/r.git" },
      },
    }),
    values: { GIT_HTTPS_TOKEN: "ghp_token" },
    fetch: () => Promise.reject(new Error("connect ECONNREFUSED 10.0.0.5:443")),
  });
  expect(errorResult.ok).toBe(false);
  expect(errorResult.detail).toBe("git smart-http probe failed");
  expect(errorResult.detail).not.toContain("ECONNREFUSED");
  expect(errorResult.detail).not.toContain("10.0.0.5");

  const statusResult = await verifyGitHttps({
    connection: connection({
      kind: "source_git_https_token",
      scopeHints: {
        providerSettings: { repositoryUrl: "https://git.example.com/o/r.git" },
      },
    }),
    values: { GIT_HTTPS_TOKEN: "ghp_token" },
    fetch: statusFetch(418).fetch,
  });
  expect(statusResult.ok).toBe(false);
  expect(statusResult.detail).not.toContain("418");
});

// --- git_ssh (reserved/structural) ----------------------------------------

test("git_ssh: with known_hosts ⇒ reserved structural verified, no fetch", async () => {
  const result = await verifyGitSsh({
    connection: connection({
      kind: "source_git_ssh_key",
      scopeHints: {
        providerSettings: {
          knownHostsEntry: "git.example.com ssh-ed25519 AAAA...",
        },
      },
    }),
    values: { GIT_SSH_PRIVATE_KEY: "-----BEGIN-----" },
    fetch: noFetch,
  });
  expect(result.ok).toBe(true);
  expect(result.detail).toContain("reserved structural verify");
});

test("git_ssh: missing known_hosts ⇒ pending", async () => {
  const result = await verifyGitSsh({
    connection: connection({ kind: "source_git_ssh_key" }),
    values: { GIT_SSH_PRIVATE_KEY: "-----BEGIN-----" },
    fetch: noFetch,
  });
  expect(result.ok).toBe(false);
  expect(result.detail).toContain("known_hosts");
});

// --- registry routing -----------------------------------------------------

test("source driver registry routes only explicitly installed transports", () => {
  expect(
    sourceCredentialDriverForKind(
      "source_git_https_token",
      REFERENCE_SOURCE_CREDENTIAL_DRIVERS,
    )?.verify,
  ).toBe(verifyGitHttps);
  expect(
    sourceCredentialDriverForKind(
      "source_git_ssh_key",
      REFERENCE_SOURCE_CREDENTIAL_DRIVERS,
    )?.verify,
  ).toBe(verifyGitSsh);
  expect(
    sourceCredentialDriverForKind(undefined, REFERENCE_SOURCE_CREDENTIAL_DRIVERS),
  ).toBeUndefined();
  expect(
    sourceCredentialDriverForKind("source_git_https_token", {}),
  ).toBeUndefined();
});
