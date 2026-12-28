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
  readonly probe: NonNullable<Parameters<typeof verifyGitHttps>[0]["gitHttpsProbe"]>;
  readonly calls: { url: string; authorization: string }[];
} {
  const calls: { url: string; authorization: string }[] = [];
  const probe: NonNullable<Parameters<typeof verifyGitHttps>[0]["gitHttpsProbe"]> = ({url,authorization}) => {
    calls.push({ url: url.href, authorization });
    return Promise.resolve(status);
  };
  return { fetch: noFetch, probe, calls };
}

// --- git_https ------------------------------------------------------------

test("git_https: live smart-http probe 200 ⇒ verified", async () => {
  const { fetch, probe, calls } = statusFetch(200);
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
    gitHttpsProbe: probe,
  });
  expect(result.ok).toBe(true);
  expect(calls[0]?.url).toBe(
    "https://git.example.com/o/r.git/info/refs?service=git-upload-pack",
  );
});

test("git_https: live smart-http probe 401 ⇒ pending bad credential", async () => {
  const { fetch, probe } = statusFetch(401);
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
    gitHttpsProbe: probe,
  });
  expect(result.ok).toBe(false);
  expect(result.detail).toContain("bad credential");
});

test("git_https: 403 ⇒ pending bad credential", async () => {
  const { fetch, probe } = statusFetch(403);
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
    gitHttpsProbe: probe,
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

test.each([
  "http://git.example.com/o/r.git",
  "http://169.254.169.254/latest/meta-data/#",
  "https://169.254.169.254/latest/meta-data/",
  "https://127.0.0.1/o/r.git",
  "https://10.0.0.1/o/r.git",
  "https://[::1]/o/r.git",
  "https://git.localhost/o/r.git",
  "https://git.internal/o/r.git",
  "https://git.corp/o/r.git",
  "https://git.home.arpa/o/r.git",
  "https://user:pass@git.example.com/o/r.git",
  "https://git.example.com/o/r.git?next=https://other.example/",
  "https://git.example.com/o/r.git?",
  "https://git.example.com/o/r.git#fragment",
  "https://git.example.com/o/r.git#",
  "https://git.example.com\\@127.0.0.1/o/r.git",
  "https://git.example.com/",
])("git_https: unsafe repository URL is refused before token probe: %s", async (repositoryUrl) => {
  expect(gitHttpsSourceCredentialDriver.validateRegistration({
    kind: "source_git_https_token", scopeHints: { providerSettings: { repositoryUrl } }, values: { GIT_HTTPS_TOKEN: "DUMMY_TOKEN" },
  }).ok).toBe(false);
  const result = await verifyGitHttps({
    connection: connection({kind: "source_git_https_token", scopeHints: {providerSettings: {repositoryUrl}}}),
    values: {GIT_HTTPS_TOKEN: "DUMMY_TOKEN"},
    fetch: noFetch,
    gitHttpsProbe: () => {throw new Error("probe must not be called");},
  });
  expect(result.ok).toBe(false);
});

test("git_https: no trusted probe or a redirect error never verifies and hides raw network details", async () => {
  const input = {
    connection: connection({kind: "source_git_https_token" as const, scopeHints: {providerSettings: {repositoryUrl: "https://git.example.com/o/r.git"}}}),
    values: {GIT_HTTPS_TOKEN: "DUMMY_TOKEN"},
    fetch: noFetch,
  };
  expect((await verifyGitHttps(input)).ok).toBe(false);
  const result = await verifyGitHttps({...input, gitHttpsProbe: () => {throw new Error("SYNTHETIC_SECRET_IN_ERROR");}});
  expect(result.ok).toBe(false);
  expect(result.detail).not.toContain("SYNTHETIC_SECRET_IN_ERROR");
  const status = await verifyGitHttps({...input, gitHttpsProbe: () => Promise.resolve(418)});
  expect(status.ok).toBe(false);
  expect(status.detail).not.toContain("418");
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
