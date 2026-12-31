import { expect, test } from "bun:test";
import { assertSharedStagingAuthorize } from "../dashboard/e2e/shared_staging_signed_out_case.ts";

const authorize = new URL("https://auth-staging.takos.jp/oauth/authorize");
authorize.search = new URLSearchParams({
  response_type: "code",
  client_id: "takosumi-hosted-staging-v1",
  redirect_uri: "https://app-staging.takosumi.com/auth/oidc/callback",
  scope: "openid email",
  state: "a".repeat(43),
  nonce: "b".repeat(43),
  code_challenge: "c".repeat(43),
  code_challenge_method: "S256",
}).toString();

test("shared staging public handoff accepts only the pinned OAuth destination and parameters", () => {
  expect(() => assertSharedStagingAuthorize(authorize.href)).not.toThrow();
  for (const [key, value] of [
    ["client_id", "other-client"],
    ["redirect_uri", "https://other.example/callback"],
    ["scope", "openid email offline_access"],
    ["code_challenge_method", "plain"],
    ["extra", "1"],
  ]) {
    const changed = new URL(authorize);
    changed.searchParams.set(key!, value!);
    expect(() => assertSharedStagingAuthorize(changed.href)).toThrow();
  }
  const otherOrigin = new URL(authorize);
  otherOrigin.hostname = "auth-staging.takos.jp.evil.example";
  expect(() => assertSharedStagingAuthorize(otherOrigin.href)).toThrow();
  const duplicate = new URL(authorize);
  duplicate.searchParams.append("state", "another-state");
  expect(() => assertSharedStagingAuthorize(duplicate.href)).toThrow();
});
