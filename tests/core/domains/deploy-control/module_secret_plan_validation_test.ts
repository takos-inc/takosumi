import { expect, test } from "bun:test";
import type { CapsuleRootModuleVariableDeclaration } from "takosumi-contract/capsules";
import { validateModuleSecretDeclarations } from "../../../../core/domains/deploy-control/run-engine/run_engine.ts";

const secret = {
  name: "api_token",
  type: "string",
  hasDefault: false,
  sensitive: true,
  ephemeral: true,
} as const satisfies CapsuleRootModuleVariableDeclaration;

test("an exact defaultless sensitive ephemeral input is eligible only through sealed material", () => {
  expect(() => validateModuleSecretDeclarations(["api_token"], [secret], {})).not.toThrow();
  expect(() => validateModuleSecretDeclarations(["api_token"], [secret], {
    api_token: "plaintext",
  })).toThrow();
});

test.each([
  undefined,
  [{ ...secret, type: "number" as const }],
  [{ ...secret, hasDefault: true }],
  [{ ...secret, sensitive: false }],
  [{ ...secret, ephemeral: null }],
  [secret, secret],
])("secret adoption requires exact proven HCL metadata: %#", (declarations) => {
  expect(() => validateModuleSecretDeclarations(["api_token"], declarations, {})).toThrow();
});

test("a newly sensitive HCL input cannot bypass sealed material as an ordinary variable", () => {
  for (const flags of [{ sensitive: null }, { ephemeral: null }]) {
    expect(() => validateModuleSecretDeclarations(undefined, [
      { name: "maybe", type: "string", hasDefault: false, ...flags },
    ], { maybe: "unverified" })).toThrow();
  }
  expect(() => validateModuleSecretDeclarations(undefined, [secret], {
    api_token: "plaintext",
  })).toThrow();
  expect(() => validateModuleSecretDeclarations(undefined, [{ ...secret, sensitive: false }], {
    api_token: "ordinary",
  })).toThrow();
});

test("secret names must be canonical, sorted and collision free", () => {
  expect(() => validateModuleSecretDeclarations(["z", "api_token"], [secret], {})).toThrow();
  expect(() => validateModuleSecretDeclarations(["api_token", "api_token"], [secret], {})).toThrow();
  expect(() => validateModuleSecretDeclarations(["source"], [secret], {})).toThrow();
});
