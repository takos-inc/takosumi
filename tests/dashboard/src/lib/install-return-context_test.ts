import { parseInstallPrefillFromInput } from "../../../../dashboard/src/lib/install-link.ts";
import { resolveInstallEntryTarget } from "../../../../dashboard/src/lib/install-route.ts";
import { describe, expect, test } from "bun:test";
import {
  installReturnContext,
  installReturnPathFromContext,
  installReturnPathFromPrefill,
  installReturnPathFromReturnParam,
  providerConnectionsHrefForInstallReturn,
  retainedGitDraft,
} from "../../../../dashboard/src/lib/install-return-context.ts";

describe("installReturnContext", () => {
  test("extracts a safe /new git prefill for the sign-in screen", () => {
    expect(
      installReturnContext(
        "/new?git=https%3A%2F%2Fgithub.com%2Facme%2Fworker.git&ref=main&path=deploy%2Fopentofu",
      ),
    ).toEqual({
      git: "https://github.com/acme/worker.git",
      ref: "main",
      sourcePath: ".",
      path: "deploy/opentofu",
      label: "worker",
      host: "github.com",
      sourceLabel: "github.com/acme/worker",
      displayRef: "main",
    });
  });

  test("pasting a Store link keeps the same reviewed module and listing after connecting", () => {
    const git = "https://github.com/takos-inc/takos-storage";
    const path = "deploy/takoform-edge-v1";
    const query = new URLSearchParams({ git, path, name: "storage" });
    const base = "https://store-staging.takosumi.com";
    const listingId = "tako/takos-storage";
    const fragment = new URLSearchParams({ tcsBase: base, tcsListing: listingId });
    const link = new URL(`https://app-staging.takosumi.com/install?${query}#${fragment}`);
    const pasted = parseInstallPrefillFromInput(link.href)!;
    const target = installReturnPathFromPrefill(pasted)!;
    expect(target).toBe(resolveInstallEntryTarget(link));
    const back = new URL(providerConnectionsHrefForInstallReturn(target), link).searchParams.get("return");
    expect(installReturnContext(back)).toMatchObject({ git, path, store: { base, listingId } });
    for (const hash of [
      fragment + "&auto=1",
      fragment + "&tcsListing=tako%2Fother",
      new URLSearchParams({ tcsBase: base + "/private", tcsListing: listingId }),
      new URLSearchParams({ tcsBase: base, tcsListing: "tako/.." }),
    ]) {
      link.hash = String(hash);
      expect(parseInstallPrefillFromInput(link.href)).toMatchObject({ git, path });
      expect(parseInstallPrefillFromInput(link.href)?.store).toBeUndefined();
      expect(resolveInstallEntryTarget(link)).toBe(`/new?${query}`);
    }
  });

  test("history reconstructs only public source fields and a valid listing", () => {
    const git = "https://github.com/acme/worker.git";
    const origin = "https://app.example.test";
    const params = new URLSearchParams({ git, ref: "v2", path: "deploy/edge" });
    const direct = `${origin}/install?${params}`;
    const handoff = "&product=yurucommu&return_uri=yurucommu%3A%2F%2Fconnect&handoff_nonce=nonce_roundtrip_0123456789";
    expect(retainedGitDraft(direct + handoff + "#unused")).toBe(direct);
    expect(retainedGitDraft(direct.replace("https://", "https://person:private@"))).toBe("");
    expect(retainedGitDraft(direct + "#tcsBase=https://store.example.test&tcsListing=a/b&extra=1")).toBe(direct);
    expect(retainedGitDraft(git)).toBe(git);
    expect(retainedGitDraft(git + "?credential=private")).toBe("");
    const packed = new URLSearchParams({ source: `git::${git}//deploy/edge?ref=v2` });
    expect(retainedGitDraft(`${origin}/install?${packed}`)).toBe(direct);
  });

  test("Store app stays visible through sign-in and the connection round trip", () => {
    const git = "https://github.com/takos-inc/takos-storage";
    const path = "deploy/takoform-edge-v1";
    const store = { base: "https://store-staging.takosumi.com", listingId: "tako/takos-storage" };
    const target = resolveInstallEntryTarget({
      search: "?" + new URLSearchParams({ git, path, name: "storage" }),
      hash: "#" + new URLSearchParams({ tcsBase: store.base, tcsListing: store.listingId }),
    });
    const context = installReturnContext(target);
    expect(context).toMatchObject({ label: "storage", git, path, store });
    const href = providerConnectionsHrefForInstallReturn(target);
    const back = new URL(href, "https://app-staging.takosumi.com").searchParams.get("return");
    expect(back).toBe(target);
    expect(installReturnPathFromContext(installReturnContext(back)!)).toBe(target);
    for (const invalid of [
      target + "&tcsBase=https://other.test",
      target + "&installPlan=gip_1234567890123456",
      target + "&entry=git",
      target.replace("https%3A%2F%2Fstore-", "https%3A%2F%2Fuser%40store-"),
      target.replace("tako%2Ftakos-storage", "tako%2F.."),
      target.replace("github.com", "user%40github.com"),
    ]) expect(installReturnContext(invalid)).toBeUndefined();
  });

  test("supports packed OpenTofu module source links", () => {
    expect(
      installReturnContext(
        "/new?source=" +
          encodeURIComponent(
            "git::https://github.com/acme/app.git//infra?ref=v1.2.3",
          ),
      ),
    ).toMatchObject({
      git: "https://github.com/acme/app.git",
      ref: "v1.2.3",
      path: "infra",
      label: "app",
      host: "github.com",
      sourceLabel: "github.com/acme/app",
      displayRef: "v1.2.3",
    });
  });

  test("keeps sign-in install context readable for pinned commit links", () => {
    expect(
      installReturnContext(
        "/new?git=https%3A%2F%2Fgithub.com%2Facme%2Fworker.git&ref=e343560dc63bb0440614da2589169404d8543efa&path=deploy%2Fopentofu",
      ),
    ).toMatchObject({
      sourceLabel: "github.com/acme/worker",
      ref: "e343560dc63bb0440614da2589169404d8543efa",
      displayRef: "e343560d",
      path: "deploy/opentofu",
    });
  });

  test("rejects non-install returns and unsafe source material", () => {
    for (const value of [
      undefined,
      null,
      "",
      "/",
      "/workloads",
      "/new",
      "https://evil.example/new?git=https://github.com/acme/app.git",
      "//evil.example/new?git=https://github.com/acme/app.git",
      "/new?git=http%3A%2F%2Fexample.com%2Facme%2Fapp.git",
      "/new?git=https%3A%2F%2Fuser%3Asecret%40github.com%2Facme%2Fapp.git",
      "/new?git=https%3A%2F%2Fgithub.com%2Facme%2Fapp.git%0ALocation%3A%20evil",
    ]) {
      expect(installReturnContext(value)).toBeUndefined();
    }
  });

  test("builds a canonical /new return path from current install fields", () => {
    const returnPath = installReturnPathFromPrefill({
      git: "https://github.com/acme/worker.git",
      ref: "main",
      sourcePath: "infra",
      path: "deploy/opentofu",
    });
    expect(returnPath).toEqual(
      "/new?git=https%3A%2F%2Fgithub.com%2Facme%2Fworker.git&ref=main&sourcePath=infra&path=deploy%2Fopentofu",
    );
    expect(installReturnContext(returnPath)).toMatchObject({
      git: "https://github.com/acme/worker.git",
      ref: "main",
      sourcePath: "infra",
      path: "deploy/opentofu",
      label: "worker",
    });
  });

  test("omits ref when the flow uses the Git default branch", () => {
    const returnPath = installReturnPathFromPrefill({
      git: "https://github.com/acme/worker.git",
      ref: "",
      path: "deploy/opentofu",
    });
    expect(returnPath).toEqual(
      "/new?git=https%3A%2F%2Fgithub.com%2Facme%2Fworker.git&path=deploy%2Fopentofu",
    );
    expect(installReturnContext(returnPath)).toMatchObject({
      git: "https://github.com/acme/worker.git",
      ref: "",
      path: "deploy/opentofu",
      label: "worker",
    });
  });

  test("preserves an omitted module path through provider-connection returns", () => {
    const returnPath = installReturnPathFromPrefill({
      git: "https://github.com/acme/worker.git",
      ref: "main",
    });
    expect(returnPath).toEqual(
      "/new?git=https%3A%2F%2Fgithub.com%2Facme%2Fworker.git&ref=main",
    );
    expect(installReturnContext(returnPath)).toMatchObject({
      path: "",
      ref: "main",
    });

    const href = providerConnectionsHrefForInstallReturn(returnPath);
    const url = new URL(href, "https://app.takosumi.test");
    expect(installReturnPathFromReturnParam(url.searchParams.get("return"))).toBe(
      returnPath,
    );
  });

  test("keeps an explicitly selected repository root in provider returns", () => {
    const returnPath = installReturnPathFromPrefill({
      git: "https://github.com/acme/worker.git",
      ref: "main",
      path: ".",
    });
    expect(returnPath).toEqual(
      "/new?git=https%3A%2F%2Fgithub.com%2Facme%2Fworker.git&ref=main&path=.",
    );
    expect(installReturnContext(returnPath)).toMatchObject({ path: "." });
  });

  test("rejects OpenTofu variable side channels in return paths", () => {
    const returnPath = installReturnPathFromReturnParam(
      "/new?git=https%3A%2F%2Fgithub.com%2Facme%2Fworker.git&ref=main&path=deploy%2Fopentofu&varjson.cloudflare=%7B%7D&varjson.enable_cloudflare_resources=true&var.project_name=takos-space",
    );
    expect(returnPath).toBeUndefined();
  });

  test("preserves the typed Capsule name through install return links", () => {
    const returnPath = installReturnPathFromPrefill({
      git: "https://github.com/acme/worker.git",
      ref: "main",
      path: "deploy/opentofu",
      name: "Customer API",
    });
    expect(returnPath).toEqual(
      "/new?git=https%3A%2F%2Fgithub.com%2Facme%2Fworker.git&ref=main&path=deploy%2Fopentofu&name=Customer+API",
    );
    expect(installReturnContext(returnPath)).toMatchObject({
      git: "https://github.com/acme/worker.git",
      ref: "main",
      path: "deploy/opentofu",
      name: "Customer API",
      label: "Customer API",
    });
  });

  test("builds Provider Connections hrefs with a safe /new return parameter", () => {
    const returnPath = installReturnPathFromPrefill({
      git: "https://github.com/acme/worker.git",
      ref: "main",
      path: "deploy/opentofu",
    });
    expect(returnPath).toBeDefined();
    const href = providerConnectionsHrefForInstallReturn(returnPath);
    const url = new URL(href, "https://app.takosumi.test");

    expect(url.pathname).toEqual("/connections");
    expect(url.searchParams.get("return")).toEqual(returnPath);
    expect(
      installReturnPathFromReturnParam(url.searchParams.get("return")),
    ).toEqual(returnPath);
    expect(
      installReturnContext(url.searchParams.get("return")),
    ).not.toHaveProperty("vars");
  });

  test("keeps pinned full commit refs in Provider Connections return hrefs", () => {
    const fullRef = "e343560dc63bb0440614da2589169404d8543efa";
    const returnPath = installReturnPathFromPrefill({
      git: "https://github.com/acme/worker.git",
      ref: fullRef,
      path: "deploy/opentofu",
    });
    expect(returnPath).toContain(fullRef);

    const href = providerConnectionsHrefForInstallReturn(returnPath);
    const url = new URL(href, "https://app.takosumi.test");

    expect(url.pathname).toEqual("/connections");
    expect(url.searchParams.get("return")).toEqual(returnPath);
    expect(installReturnContext(url.searchParams.get("return"))).toMatchObject({
      ref: fullRef,
      displayRef: "e343560d",
    });
  });

  test("preserves App Handoff params including handoff_nonce through Provider Connections and sign-in return hrefs", () => {
    const nonce = "nonce_roundtrip_0123456789";
    const returnPath =
      `/new?git=https%3A%2F%2Fgithub.com%2Facme%2Fworker.git&ref=main&path=deploy%2Fopentofu&product=notes-app&return_uri=notesapp%3A%2F%2Fconnect&handoff_nonce=${nonce}`;
    const href = providerConnectionsHrefForInstallReturn(returnPath);
    const url = new URL(href, "https://app.takosumi.test");

    expect(url.pathname).toEqual("/connections");
    expect(url.searchParams.get("return")).toEqual(returnPath);
    expect(
      installReturnPathFromReturnParam(url.searchParams.get("return")),
    ).toEqual(returnPath);
    const ctx = installReturnContext(url.searchParams.get("return"));
    expect(ctx?.handoff).toEqual({
      product: "notes-app",
      returnUri: "notesapp://connect",
      handoffNonce: nonce,
    });
    expect(installReturnPathFromContext(ctx!)).toEqual(returnPath);

    // Lone or malformed handoff_nonce is rejected cleanly.
    expect(
      installReturnPathFromReturnParam(
        `/new?git=https%3A%2F%2Fgithub.com%2Facme%2Fworker.git&handoff_nonce=${nonce}`,
      ),
    ).toBeUndefined();
    expect(
      installReturnPathFromReturnParam(
        "/new?git=https%3A%2F%2Fgithub.com%2Facme%2Fworker.git&product=notes-app&return_uri=notesapp%3A%2F%2Fconnect&handoff_nonce=bad",
      ),
    ).toBeUndefined();
  });

  test("omits return parameters for unsafe install return material", () => {
    expect(
      installReturnPathFromPrefill({
        git: "https://user:secret@github.com/acme/worker.git",
        ref: "main",
        path: "deploy/opentofu",
      }),
    ).toBeUndefined();
    expect(
      providerConnectionsHrefForInstallReturn(
        "/new?git=http%3A%2F%2Fexample.com%2Facme%2Fworker.git&ref=main&path=deploy",
      ),
    ).toEqual("/connections");
    expect(
      providerConnectionsHrefForInstallReturn(
        "//evil.example/new?git=https://github.com/acme/worker.git",
      ),
    ).toEqual("/connections");
    expect(
      installReturnPathFromReturnParam(
        "/new?git=https%3A%2F%2Fgithub.com%2Facme%2Fworker.git&ref=main&path=deploy&product=notes-app&return_uri=http%3A%2F%2Fexample.com%2Fconnect",
      ),
    ).toBeUndefined();
  });
});
