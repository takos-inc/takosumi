import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { appendAppHandoff, appHandoffFromSearch } from "../../../../../dashboard/src/lib/app-handoff.ts";
import { parseInstallPrefill, parseInstallPrefillFromInput } from "../../../../../dashboard/src/lib/install-link.ts";
import {
  installReturnContext,
  installReturnPathFromPrefill,
  providerConnectionsHrefForInstallReturn,
} from "../../../../../dashboard/src/lib/install-return-context.ts";

const root = resolve(import.meta.dir, "../../../../../");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const sheet = read("dashboard/src/views/new/InstallSheet.tsx");
const view = read("dashboard/src/views/new/AppInstallPage.tsx");
const runner = read("dashboard/src/views/new/InstallAttemptRunner.tsx");
const controller = read("dashboard/src/views/new/use-install-attempt.ts");
const connections = read(
  "dashboard/src/views/workspace/tabs/ConnectionsTab.tsx",
);

describe("/new Provider Connections return context", () => {
  test("the install sheet embeds connection setup without serializing configuration", () => {
    expect(sheet).not.toContain("<ConnectionsTab");
    expect(sheet).toContain("<ConnectionCreateForm");
    expect(sheet).toContain("initialProviderSource={requirement().provider}");
    expect(sheet).toContain(
      "attempt().adoptConnection(requirement, connectionId, isCurrent)",
    );
    for (const source of [sheet, controller]) {
      expect(source).not.toContain("providerConnectionsHrefForInstallReturn");
    }
    for (const source of [sheet, view, runner, controller]) {
      expect(source).not.toContain("sessionStorage");
      expect(source).not.toContain("localStorage");
    }
  });

  test("the Connections screen restores and validates that return target", () => {
    expect(connections).toContain("installReturnContext");
    expect(connections).toContain("installReturnPathFromReturnParam");
    expect(connections).toContain("INSTALL_RETURN_QUERY_PARAM");
    expect(connections).toContain("INSTALL_RETURN_STORAGE_KEY");
    expect(connections).toContain("sessionStorage");
    expect(connections).toContain('t("conn.saved.returnCta")');
  });

  test("provider rows and their candidates come only from the coordinator", () => {
    // The page does no compatibility analysis or connection matching itself:
    // the rows are the coordinator's sheet, with the person's later choices
    // applied on top.
    expect(sheet).toContain("const rows = () => props.attempt.connectionRows();");
    expect(controller).toContain("withConnectionOverrides(retained.connections, overrides())");
    expect(sheet).toContain("requirement().candidates");
    for (const source of [sheet, view, runner, controller]) {
      expect(source).not.toContain("listProviderConnections");
      expect(source).not.toContain("isProviderConnectionCandidate");
      expect(source).not.toContain("rootProviderRequirements");
      expect(source).not.toContain("checkCapsuleCompatibility");
    }
  });

  test("a chosen connection is answered as the exact provider tuple", () => {
    expect(controller).toContain(
      "providerBindings: bindingsWith(current.userAction.connections, requirement, connectionId)",
    );
    // A newly saved connection must still belong to the current attempt and be
    // offered by the coordinator before the sheet chooses it.
    const adopt = controller.slice(
      controller.indexOf("const adoptConnection = async"),
      controller.indexOf("/** The name the install uses now"),
    );
    expect(adopt).toContain("await refresh(epoch, undefined, isCurrent)");
    expect(adopt).toContain(
      'if (!isCurrent() || fresh?.userAction.kind !== "provide_inputs") return "unavailable"',
    );
    expect(adopt).toContain('return "not_offered"');
  });

  test("source credentials reach the attempt by reference only", () => {
    expect(view).toContain("const selected = selectedSourceAuth()");
    expect(view).toContain("authConnectionId: selected.id");
    expect(view).not.toContain("createSource(");
    expect(view).not.toContain("putCapsuleProviderBindingSet(");
  });

  test("private Git to Connections links build canonical return paths for packed source, Store+Git, and handoff URLs", () => {
    const gitConnectionHrefBlock = view.slice(
      view.indexOf("const gitConnectionHref = () => {"),
      view.indexOf("const [connections,"),
    );
    expect(gitConnectionHrefBlock).toContain("installReturnPathFromPrefill({");
    expect(gitConnectionHrefBlock).toContain("appendAppHandoff(path, handoff()) ?? path");
    expect(gitConnectionHrefBlock).toContain("providerConnectionsHrefForInstallReturn(");

    // Packed source=git::...?ref=... preserves ?return= instead of failing duplicate ref checks.
    const packedSearch =
      "?source=" + encodeURIComponent("git::https://github.com/acme/private-app.git//deploy/cf?ref=v1.2.3") +
      "&product=notes-app&return_uri=" + encodeURIComponent("notesapp://connect") +
      "&handoff_nonce=nonce_roundtrip_0123456789";
    const packedPrefill = parseInstallPrefill(packedSearch)!;
    const packedHandoff = appHandoffFromSearch(packedSearch);
    const canonicalPath = installReturnPathFromPrefill({
      git: packedPrefill.git,
      ref: "v2.0.0",
      sourcePath: packedPrefill.sourcePath,
      path: packedPrefill.path,
      name: packedPrefill.name,
    });
    const href = providerConnectionsHrefForInstallReturn(
      appendAppHandoff(canonicalPath, packedHandoff) ?? canonicalPath,
    );
    const parsedUrl = new URL(href, "https://app.takosumi.test");
    expect(parsedUrl.pathname).toBe("/connections");
    expect(parsedUrl.searchParams.get("return")).toBeDefined();
    expect(installReturnContext(parsedUrl.searchParams.get("return"))).toMatchObject({
      git: "https://github.com/acme/private-app.git",
      ref: "v2.0.0",
      path: "deploy/cf",
      handoff: {
        product: "notes-app",
        returnUri: "notesapp://connect",
        handoffNonce: "nonce_roundtrip_0123456789",
      },
    });

    // Standalone Store+Git entry URLs with extra tcsBase/tcsListing params still produce a valid ?return=.
    const storeGitPath = installReturnPathFromPrefill({
      git: "https://github.com/acme/store-private.git",
      ref: "  main  ",
      sourcePath: ".",
      path: "infra",
    });
    const storeGitHref = providerConnectionsHrefForInstallReturn(storeGitPath);
    expect(new URL(storeGitHref, "https://app.takosumi.test").searchParams.get("return")).toBe(
      "/new?git=https%3A%2F%2Fgithub.com%2Facme%2Fstore-private.git&ref=main&path=infra",
    );

    // Pasted full /install?... URLs on GitInstallPage unwrap cleanly before building /new?... paths.
    for (const [input, expected] of [
      [
        "https://app.takosumi.test/install?git=https%3A%2F%2Fgithub.com%2Facme%2Fworker.git&ref=v1.0.0&path=deploy",
        "/new?git=https%3A%2F%2Fgithub.com%2Facme%2Fworker.git&ref=v1.0.0&path=deploy",
      ],
      [
        "https://app.takosumi.test/install?source=" +
          encodeURIComponent("git::https://github.com/acme/worker.git//infra?ref=main"),
        "/new?git=https%3A%2F%2Fgithub.com%2Facme%2Fworker.git&ref=main&path=infra",
      ],
      [
        "https://github.com/acme/worker.git",
        "/new?git=https%3A%2F%2Fgithub.com%2Facme%2Fworker.git",
      ],
    ] as const) {
      const parsed = parseInstallPrefillFromInput(input);
      expect(installReturnPathFromPrefill(parsed ?? { git: input })).toBe(expected);
    }
    expect(
      installReturnPathFromPrefill(
        parseInstallPrefillFromInput("https://app.takosumi.test/install?git=http://evil.example/repo.git") ?? {
          git: "https://app.takosumi.test/install?git=http://evil.example/repo.git",
        },
      ),
    ).toBeUndefined();
  });
});
