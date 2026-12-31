import { expect, test } from "bun:test";
import {
  genericProviderSourceAllowed,
  providerAddress,
  searchOpenTofuProviders,
} from "../../../../../../dashboard/src/views/workspace/connections/provider-registry.ts";

test("only short sources inherit the OpenTofu registry", () => {
  expect(providerAddress(" Cloudflare/Cloudflare ")).toBe("registry.opentofu.org/cloudflare/cloudflare");
  expect(providerAddress("REGISTRY.example:8443/Cloudflare/Cloudflare")).toBe("registry.example:8443/cloudflare/cloudflare");
  for (const input of [
    "https://example.org/team/name", "terraform.io/builtin/terraform", "team/../name",
    "example..org/team/name", "a:65536/b/c", "a:0/b/c", "user@example.org/team/name",
    "a/b#fragment", "a/b?key=1", "team/☁", "team//name", "aws",
  ]) expect(providerAddress(input)).toBeUndefined();
});

test("a required provider can use generic credentials only for its exact allowed source", () => {
  expect(genericProviderSourceAllowed(undefined, undefined)).toBe(true);
  expect(genericProviderSourceAllowed(undefined, ["hashicorp/aws"])).toBe(false);
  expect(genericProviderSourceAllowed("hashicorp/aws", ["registry.opentofu.org/hashicorp/aws"])).toBe(true);
  expect(genericProviderSourceAllowed("registry.example.com/team/cloud", ["registry.example.com/team/cloud"])).toBe(true);
  expect(genericProviderSourceAllowed("hashicorp/aws", ["registry.terraform.io/hashicorp/aws"])).toBe(false);
  expect(genericProviderSourceAllowed("registry.example.com/team/cloud", ["registry.opentofu.org/team/cloud"])).toBe(false);
  expect(genericProviderSourceAllowed("terraform.io/builtin/tofu", ["*"])).toBe(false);
  expect(genericProviderSourceAllowed("aws", ["*"])).toBe(false);
});

test("a private address or malformed keyword never contacts the public registry", async () => {
  let calls = 0;
  for (const term of ["org/name", "org.example", "private.example/team/pkg", "a&b", "a b", ""]) {
    await expect(searchOpenTofuProviders(term, new AbortController().signal, async () => {
      calls++;
      return Response.json([]);
    })).rejects.toThrow();
  }
  expect(calls).toBe(0);
});

test("public search is anonymous and selects only public package results", async () => {
  const { signal } = new AbortController();
  const results = await searchOpenTofuProviders("aws", signal, async (url, init) => {
    expect(String(url)).toBe("https://api.opentofu.org/registry/docs/search?q=aws");
    expect(init).toEqual({ credentials: "omit", referrerPolicy: "no-referrer", redirect: "error", signal });
    return Response.json([
      { type: "provider", addr: "hashicorp/aws" },
      { type: "provider", addr: "HASHICORP/aws" },
      { type: "provider/resource", addr: "team/name" },
      { type: "provider", addr: "other.example/hashicorp/aws" },
      { type: "provider", addr: "../aws" },
      { type: "provider", addr: 4 }, null,
    ]);
  });
  expect(results).toEqual(["registry.opentofu.org/hashicorp/aws"]);
});

test("search errors stay distinct from zero matches", async () => {
  for (const reply of [new Response(null, { status: 503 }), Response.json({})]) {
    await expect(searchOpenTofuProviders("aws", new AbortController().signal, async () => reply)).rejects.toThrow();
  }
});
