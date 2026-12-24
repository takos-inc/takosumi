import { describe, expect, test } from "bun:test";
import {
  appendTakosumiAppHandoff,
  createTakosumiAppConnectHref,
  createTakosumiAppHandoffUrl,
  createTakosumiAppInstallScheme,
  isSafeLinkHref,
  parseTakosumiAppHandoffNonce,
  parseTakosumiAppInstallScheme,
  parseTakosumiAppProductKey,
  parseTakosumiAppReturnUri,
  takosumiAppHandoffFromSearch,
} from "../../contract/app-handoff.ts";

describe("Takosumi App Handoff contract", () => {
  test("builds OpenTofu-native handoff URLs from plain source coordinates", () => {
    expect(
      createTakosumiAppHandoffUrl({
        baseUrl: "https://operator.example/install",
        product: "notes-app",
        returnUri: "notesapp://connect",
        git: "https://github.com/acme/notes.git",
        ref: "v1.2.3",
        sourcePath: "infra",
        path: "deploy/opentofu",
        name: "Notes",
      }),
    ).toBe(
      "https://operator.example/install?product=notes-app&return_uri=notesapp%3A%2F%2Fconnect&git=https%3A%2F%2Fgithub.com%2Facme%2Fnotes.git&ref=v1.2.3&sourcePath=infra&path=deploy%2Fopentofu&name=Notes",
    );
  });

  test("rejects non-canonical source and module paths", () => {
    for (const input of [
      { sourcePath: "./infra" },
      { sourcePath: "infra/../other" },
      { path: "/deploy/opentofu" },
      { path: "deploy//opentofu" },
    ]) {
      expect(() =>
        createTakosumiAppHandoffUrl({
          baseUrl: "https://operator.example/install",
          git: "https://github.com/acme/notes.git",
          ...input,
        }),
      ).toThrow(/path/iu);
    }
  });

  test("builds ordinary install URLs without client handoff params", () => {
    expect(
      createTakosumiAppHandoffUrl({
        baseUrl: "https://operator.example/install",
        git: "https://github.com/acme/notes.git",
        ref: "main",
        path: "deploy/opentofu",
      }),
    ).toBe(
      "https://operator.example/install?git=https%3A%2F%2Fgithub.com%2Facme%2Fnotes.git&ref=main&path=deploy%2Fopentofu",
    );
  });

  test("never carries a caller-selected service-side InstallConfig", () => {
    const url = createTakosumiAppHandoffUrl({
      baseUrl:
        "https://operator.example/install?installConfigId=cfg_base&var.secret=hidden&varjson.runtime=%7B%7D",
      git: "https://github.com/acme/notes.git",
      installConfigId: "cfg_attacker_selected",
    } as Parameters<typeof createTakosumiAppHandoffUrl>[0] & {
      installConfigId: string;
    });
    expect(new URL(url).searchParams.has("installConfigId")).toBe(false);
    expect(new URL(url).searchParams.has("var.secret")).toBe(false);
    expect(new URL(url).searchParams.has("varjson.runtime")).toBe(false);
  });

  test("rejects product-only URLs because product is not an install target", () => {
    expect(() =>
      createTakosumiAppHandoffUrl({
        baseUrl: "https://operator.example/install",
        product: "notes-app",
      }),
    ).toThrow("App handoff URL requires git or source.");
    expect(() =>
      createTakosumiAppHandoffUrl({
        baseUrl: "https://operator.example/install",
        git: "https://github.com/acme/notes.git",
        product: "notes-app",
      }),
    ).toThrow("App handoff return_uri is invalid.");
    expect(() =>
      createTakosumiAppHandoffUrl({
        baseUrl: "https://operator.example/install",
        git: "https://github.com/acme/notes.git",
        source: "git::https://github.com/acme/other.git//.",
      }),
    ).toThrow("exactly one of git or source");
  });

  test("parses product keys and return URIs with conservative URL rules", () => {
    expect(parseTakosumiAppProductKey("vendor.chat")).toBe("vendor.chat");
    expect(parseTakosumiAppProductKey("Vendor")).toBeUndefined();
    expect(parseTakosumiAppReturnUri("notesapp://connect")).toBe(
      "notesapp://connect",
    );
    expect(parseTakosumiAppReturnUri("https://app.example/connect")).toBe(
      "https://app.example/connect",
    );
    expect(
      parseTakosumiAppReturnUri("http://app.example/connect"),
    ).toBeUndefined();
    expect(
      parseTakosumiAppReturnUri("https://app.example/connect?debug=1"),
    ).toBeUndefined();
  });

  test("rejects script-capable return URI schemes in their authority form", () => {
    // `javascript:alert(1)` was already rejected for lacking `://`, but the
    // authority form parses cleanly and still executes: the connect payload
    // appended by createTakosumiAppConnectHref lands after the `//` comment.
    for (const raw of [
      "javascript://x/%0Aalert(1)//",
      "JavaScript://x/%0Aalert(1)//",
      "vbscript://x/%0Amsgbox(1)//",
      "data://text/html,<script>alert(1)</script>",
      "blob://x/y",
      "file://host/etc/passwd",
    ]) {
      expect(parseTakosumiAppReturnUri(raw)).toBeUndefined();
      expect(isSafeLinkHref(raw)).toBe(false);
    }
    // Ordinary client schemes and in-app paths stay usable.
    expect(isSafeLinkHref("notesapp://connect")).toBe(true);
    expect(isSafeLinkHref("https://app.example/connect")).toBe(true);
    expect(isSafeLinkHref("/runs/run_1")).toBe(true);
    expect(isSafeLinkHref(undefined)).toBe(false);
  });

  test("round-trips dashboard paths and connect payloads", () => {
    const handoff = takosumiAppHandoffFromSearch(
      "?product=notes-app&return_uri=https%3A%2F%2Fapp.example%2Fconnect",
    );

    expect(appendTakosumiAppHandoff("/runs/run_1", handoff)).toBe(
      "/runs/run_1?product=notes-app&return_uri=https%3A%2F%2Fapp.example%2Fconnect",
    );
    expect(
      createTakosumiAppConnectHref({
        handoff: handoff!,
        hostUrl: "https://host.example/path",
        runId: "run_1",
        capsuleId: "cap_1",
      }),
    ).toBe(
      "https://app.example/connect?host_url=https%3A%2F%2Fhost.example&product=notes-app&run_id=run_1&capsule_id=cap_1",
    );
  });

  test("validates, preserves, and echoes optional handoff_nonce across handoff and scheme flows", () => {
    const nonce = "nonce_roundtrip.0123456789-ABCD";
    expect(parseTakosumiAppHandoffNonce(nonce)).toBe(nonce);
    for (const bad of [
      "",
      "short_15_chars!",
      "a".repeat(129),
      ` ${nonce}`,
      `${nonce} `,
      "valid_prefix_1234/slash",
      "valid_prefix_1234\nline",
      12345,
    ]) {
      expect(parseTakosumiAppHandoffNonce(bad)).toBeUndefined();
    }

    const installUrl = createTakosumiAppHandoffUrl({
      baseUrl: "https://operator.example/install?handoff_nonce=stale_nonce_0123456789",
      product: "yurucommu",
      returnUri: "yurucommu://connect",
      handoffNonce: nonce,
      git: "https://github.com/acme/yurucommu.git",
      path: "deploy/takoform-edge-v1",
    });
    const parsedUrl = new URL(installUrl);
    expect(parsedUrl.searchParams.get("handoff_nonce")).toBe(nonce);

    const handoff = takosumiAppHandoffFromSearch(parsedUrl.search);
    expect(handoff).toEqual({
      product: "yurucommu",
      returnUri: "yurucommu://connect",
      handoffNonce: nonce,
    });
    expect(appendTakosumiAppHandoff("/new?git=https%3A%2F%2Fgithub.com%2Facme%2Fyurucommu.git", handoff)).toBe(
      `/new?git=https%3A%2F%2Fgithub.com%2Facme%2Fyurucommu.git&product=yurucommu&return_uri=yurucommu%3A%2F%2Fconnect&handoff_nonce=${nonce}`,
    );
    expect(
      createTakosumiAppConnectHref({
        handoff: handoff!,
        hostUrl: "https://community.example/app",
        runId: "run_42",
        capsuleId: "cap_42",
      }),
    ).toBe(
      `yurucommu://connect?host_url=https%3A%2F%2Fcommunity.example&product=yurucommu&run_id=run_42&capsule_id=cap_42&handoff_nonce=${nonce}`,
    );

    const scheme = createTakosumiAppInstallScheme({
      git: "https://github.com/acme/yurucommu.git",
      product: "yurucommu",
      returnUri: "yurucommu://connect",
      handoffNonce: nonce,
    });
    expect(parseTakosumiAppInstallScheme(scheme)).toEqual({
      git: "https://github.com/acme/yurucommu.git",
      product: "yurucommu",
      returnUri: "yurucommu://connect",
      handoffNonce: nonce,
    });
  });

  test("rejects lone, duplicate, or invalid handoff_nonce cleanly (fail-closed)", () => {
    const nonce = "nonce_roundtrip_0123456789";
    // Lone handoff_nonce without product + return_uri is rejected everywhere.
    expect(() =>
      createTakosumiAppHandoffUrl({
        baseUrl: "https://operator.example/install",
        git: "https://github.com/acme/notes.git",
        handoffNonce: nonce,
      }),
    ).toThrow("App handoff product key is invalid.");
    expect(() =>
      createTakosumiAppHandoffUrl({
        baseUrl: "https://operator.example/install",
        git: "https://github.com/acme/notes.git",
        product: "notes-app",
        returnUri: "notesapp://connect",
        handoffNonce: "too-short",
      }),
    ).toThrow("App handoff handoff_nonce is invalid.");
    expect(() =>
      createTakosumiAppInstallScheme({
        git: "https://github.com/acme/notes.git",
        handoffNonce: nonce,
      }),
    ).toThrow("Install scheme product key is invalid.");

    for (const search of [
      `?handoff_nonce=${nonce}`,
      `?product=notes-app&handoff_nonce=${nonce}`,
      `?return_uri=notesapp%3A%2F%2Fconnect&handoff_nonce=${nonce}`,
      "?product=notes-app&return_uri=notesapp%3A%2F%2Fconnect&handoff_nonce=short",
      `?product=notes-app&return_uri=notesapp%3A%2F%2Fconnect&handoff_nonce=${nonce}&handoff_nonce=${nonce}`,
    ]) {
      expect(takosumiAppHandoffFromSearch(search), search).toBeUndefined();
    }

    expect(
      parseTakosumiAppInstallScheme(
        `web+takosumi:install?git=https%3A%2F%2Fgithub.com%2Facme%2Fnotes.git&handoff_nonce=${nonce}`,
      ),
    ).toBeUndefined();
    expect(
      parseTakosumiAppInstallScheme(
        "web+takosumi:install?git=https%3A%2F%2Fgithub.com%2Facme%2Fnotes.git&product=notes-app&return_uri=notesapp%3A%2F%2Fconnect&handoff_nonce=bad",
      ),
    ).toBeUndefined();
    expect(
      createTakosumiAppConnectHref({
        handoff: {
          product: "notes-app",
          returnUri: "notesapp://connect",
          handoffNonce: "bad",
        },
        hostUrl: "https://host.example",
      }),
    ).toBeUndefined();
    expect(
      appendTakosumiAppHandoff("/new", {
        product: "notes-app",
        returnUri: "notesapp://connect",
        handoffNonce: "bad",
      }),
    ).toBe("/new");
  });

  test("safe-link module stays dependency-free and shares identical isSafeLinkHref and hasCredentialQueryParams with contract root", async () => {
    const safeLink = await import("../../contract/safe-link.ts");
    const root = await import("../../contract/index.ts");
    const interfaceDisplay = await import("../../contract/interface-display.ts");
    const source = await Bun.file(
      new URL("../../contract/safe-link.ts", import.meta.url),
    ).text();

    expect(source).not.toMatch(/^\s*import\s/mu);
    expect(safeLink.isSafeLinkHref).toBe(isSafeLinkHref);
    expect(root.isSafeLinkHref).toBe(safeLink.isSafeLinkHref);
    expect(root.hasCredentialQueryParams).toBe(safeLink.hasCredentialQueryParams);
    expect(interfaceDisplay.hasCredentialQueryParams).toBe(
      safeLink.hasCredentialQueryParams,
    );
    for (const query of [
      "token=abc",
      "client_secret=123",
      "proxy-authorization=x",
      "x_api_key=k",
      "token=   ",
      "view=home&sort=name",
    ]) {
      const params = new URLSearchParams(query);
      expect(safeLink.hasCredentialQueryParams(params)).toBe(
        interfaceDisplay.hasCredentialQueryParams(params),
      );
    }
  });
});
