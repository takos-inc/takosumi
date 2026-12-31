import { expect, test } from "bun:test";
import {
  createSignInIssuerUpdateHold,
  issuerBindingReleases,
} from "../../../deploy/platform/sign_in_issuer_update_hold.ts";
import { stableInstallReleases } from "../../../deploy/platform/reviewed-store-installations.ts";
import type { CapsuleVersionChange } from "../../../core/domains/deploy-control/capsule_update_hold.ts";
import type { InstallConfig } from "../../../contract/install-configs.ts";

const YURUCOMMU = "https://github.com/takos-inc/yurucommu";
const V255 = "8513ad78a68121133497050c492db1e0f8457985";
const V256 = "2f82d1cc218198ecba5c205c24d8997d8bc3ed59";
const V254 = "745e47d45839f6860de061ac8872c11280f4d59b";
const UNLISTED = "a".repeat(40);

const signIn = { runtimeBindingMaterialization: {
  contract: "takosumi.runtime-binding-profile/v2",
  oidcClient: { issuerBinding: "TAKOSUMI_ACCOUNTS_ISSUER_URL", clientIdBinding: "TAKOSUMI_ACCOUNTS_CLIENT_ID",
    ownerSubjectBinding: "TAKOSUMI_ACCOUNTS_OWNER_SUB", redirectUriBinding: "TAKOSUMI_ACCOUNTS_REDIRECT_URI",
    callbackPath: "/api/auth/callback/takos" },
}, variableMapping: {} };

function held(input: {
  url?: string; current?: string | undefined; target?: string;
  config?: unknown; registered?: boolean;
}): Promise<boolean> {
  return createSignInIssuerUpdateHold({
    accounts: { findOidcClientForCapsule: async (id) =>
      input.registered && id === "cap_app" ? { issuerUrl: "https://issuer.example.test" } : undefined },
  })({
    capsule: { id: "cap_app", currentStateVersionId: "sv_one" } as CapsuleVersionChange["capsule"],
    installConfig: (input.config ?? signIn) as InstallConfig,
    sourceUrl: input.url ?? YURUCOMMU,
    targetCommit: input.target ?? V256,
    currentCommit: async () => "current" in input ? input.current : V255,
  });
}

test("every listed Yurucommu and Yurumeet release is known to bind its issuer", () => {
  const listed = stableInstallReleases.filter(({ git }) => /\/(?:yurucommu|yurumeet)$/u.test(git));
  expect(listed).toHaveLength(2);
  for (const release of listed) expect(issuerBindingReleases.has(release.commit)).toBe(true);
});

test("an update from a version without the binding waits, whatever name the repository has", async () => {
  for (const url of [YURUCOMMU, YURUCOMMU + ".git", "https://github.com/tako0614/yurucommu/",
    "https://GitHub.com/Takos-Inc/Yurumeet.git", "git@github.com:takos-inc/yurumeet.git"]) {
    expect(await held({ url })).toBe(true);
  }
  // A version nobody listed is not evidence of a binding on either side.
  expect(await held({ current: UNLISTED })).toBe(true);
  expect(await held({ target: UNLISTED })).toBe(true);
  expect(await held({ current: undefined })).toBe(true);
});

test("changes that cannot lock Takosumi accounts out go ahead", async () => {
  expect(await held({ current: V256, target: UNLISTED })).toBe(false);
  expect(await held({ current: V254, target: V255 })).toBe(false);
  expect(await held({ current: V255, target: V255.toUpperCase() })).toBe(false);
  expect(await held({ current: UNLISTED, target: UNLISTED })).toBe(false);
  for (const url of ["https://github.com/takos-inc/takos", "https://github.com/someone/yurucommu",
    "https://notgithub.com/takos-inc/yurucommu", "https://github.com/takos-inc/yurucommu-core"]) {
    expect(await held({ url })).toBe(false);
  }
});

test("an app without Takosumi sign-in is unaffected until any sign-in evidence exists", async () => {
  const password = { variableMapping: { auth_password_hash: "configured", takosumi_accounts_issuer_url: "" } };
  expect(await held({ config: password })).toBe(false);
  expect(await held({ config: password, registered: true })).toBe(true);
  expect(await held({ config: { variableMapping: { takosumi_accounts_issuer_url: "https://issuer.example.test" } } }))
    .toBe(true);
  expect(await held({ config: { variableMapping: {}, installExperience: { projections: [{
    kind: "oidc_client", callbackPath: "/api/auth/callback/takos",
    variables: { issuerUrl: "takosumi_accounts_issuer_url" },
  }] } } })).toBe(true);
});
