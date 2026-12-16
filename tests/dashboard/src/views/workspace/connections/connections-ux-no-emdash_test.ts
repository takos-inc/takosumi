import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { en } from "../../../../../../dashboard/src/i18n/en.ts";
import { ja } from "../../../../../../dashboard/src/i18n/ja.ts";
import {
  formatDateTime,
  formatEpochDateTime,
  setDocumentTitle,
} from "../../../../../../dashboard/src/i18n/runtime.ts";
import {
  groupProviderSetupOptions,
  providerSetupOptionsFromCredentialRecipes,
} from "../../../../../../dashboard/src/views/account/lib/connections.ts";
import { REFERENCE_CREDENTIAL_RECIPES } from "../../../../../../providers/credential-recipes.generated.ts";

const dashboardDir = resolve(import.meta.dir, "../../../../../../dashboard");
const dashboardSrcDir = resolve(dashboardDir, "src");

function walkDashboardFiles(dir: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(dir)) {
    const fullPath = join(dir, name);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      files.push(...walkDashboardFiles(fullPath));
    } else if (/\.(ts|tsx|html)$/u.test(name)) {
      files.push(fullPath);
    }
  }
  return files;
}

function stripComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === "\\") {
          out += source.slice(i, i + 2);
          i += 2;
          continue;
        }
        out += source[i]!;
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

describe("Em-dash removal across titles and visible dashboard UI", () => {
  test("setDocumentTitle formats page titles with pipe separator and zero em-dashes", () => {
    const previousDocument = globalThis.document;
    const fakeDoc = { title: "" };
    Object.defineProperty(globalThis, "document", {
      value: fakeDoc,
      configurable: true,
      writable: true,
    });
    try {
      setDocumentTitle("接続");
      expect(fakeDoc.title).toContain(" | ");
      expect(fakeDoc.title).toStartWith("接続 | ");
      expect(fakeDoc.title).not.toContain("\u2014");

      setDocumentTitle("");
      expect(fakeDoc.title.length).toBeGreaterThan(0);
      expect(fakeDoc.title).not.toContain("\u2014");
    } finally {
      Object.defineProperty(globalThis, "document", {
        value: previousDocument,
        configurable: true,
        writable: true,
      });
    }
  });

  test("auth Page.tsx title, date fallbacks, and all JA/EN i18n copy contain zero em-dashes", () => {
    const authPage = readFileSync(
      resolve(dashboardSrcDir, "views/account/components/auth/Page.tsx"),
      "utf8",
    );
    expect(authPage).toContain("${props.title} | ${dashboardProductName()}");
    expect(stripComments(authPage)).not.toContain("\u2014");

    expect(formatDateTime(undefined)).toBe("-");
    expect(formatDateTime("")).toBe("-");
    expect(formatEpochDateTime(undefined)).toBe("-");
    expect(formatEpochDateTime(Number.NaN)).toBe("-");

    for (const [key, value] of Object.entries(ja)) {
      expect(value, `ja[${key}] must not contain em-dash`).not.toContain("\u2014");
    }
    for (const [key, value] of Object.entries(en)) {
      expect(value, `en[${key}] must not contain em-dash`).not.toContain("\u2014");
    }
  });

  test("no user-visible em-dash remains anywhere in dashboard/src or dashboard/index.html", () => {
    const files = [
      ...walkDashboardFiles(dashboardSrcDir),
      resolve(dashboardDir, "index.html"),
    ];
    const offending: string[] = [];
    for (const file of files) {
      const cleaned = stripComments(readFileSync(file, "utf8"));
      if (cleaned.includes("\u2014")) {
        offending.push(file);
      }
    }
    expect(offending).toEqual([]);
  });
});

describe("Provider-first connection setup and OAuth / Direct Login prioritization", () => {
  test("groupProviderSetupOptions shows each provider once with separate clean provider and method labels", () => {
    for (const loc of ["ja", "en"] as const) {
      const flat = providerSetupOptionsFromCredentialRecipes(
        REFERENCE_CREDENTIAL_RECIPES,
        loc,
      );
      const grouped = groupProviderSetupOptions(flat);
      const ids = grouped.map((group) => group.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(grouped.length).toBeLessThan(flat.length);

      const cloudflare = grouped.find((group) => group.id === "cloudflare");
      expect(cloudflare?.providerLabel).toBe("Cloudflare");
      expect(cloudflare?.options.length).toBeGreaterThanOrEqual(2);
      for (const option of cloudflare?.options ?? []) {
        expect(option.providerLabel).toBe("Cloudflare");
        expect(option.authModeLabel.length).toBeGreaterThan(0);
        expect(option.authModeLabel).not.toContain("Cloudflare");
        expect(option.label).not.toContain("\u2014");
      }

      const aws = grouped.find((group) => group.id === "aws");
      expect(aws?.providerLabel).toBe("AWS");
      expect(aws?.options).toHaveLength(1);
    }
  });

  test("ConnectionCreateForm groups providers first, prioritizes OAuth / Direct Login, and nests method selection inside manual credentials", () => {
    const form = readFileSync(
      resolve(dashboardSrcDir, "views/workspace/connections/ConnectionCreateForm.tsx"),
      "utf8",
    );
    expect(form).toContain("groupProviderSetupOptions(providerOptions())");
    expect(form).toContain("<For each={providerGroups()}>");
    expect(form).toContain("{group.providerLabel}");
    expect(form).toContain('id="connection-auth-method"');
    expect(form).toContain("when={(selectedGroup()?.options.length ?? 0) > 1}");
    expect(form).toContain("{option.authModeLabel}");

    // OAuth and Direct Login primary CTAs render BEFORE the collapsed manual credentials block,
    // and the manual method picker lives INSIDE the manual credentials block.
    const oauthIdx = form.indexOf("when={!isGenericEnvProvider() && oauthHelper()}");
    const directLoginIdx = form.indexOf("when={!isGenericEnvProvider() && directLoginCatalog()}");
    const manualBlockIdx = form.indexOf(
      "hidden={(Boolean(oauthHelper()) || Boolean(directLoginCatalog())) && !manualCredentials()}",
    );
    const methodPickerIdx = form.indexOf('id="connection-auth-method"');
    expect(oauthIdx).toBeGreaterThan(0);
    expect(directLoginIdx).toBeGreaterThan(oauthIdx);
    expect(manualBlockIdx).toBeGreaterThan(directLoginIdx);
    expect(methodPickerIdx).toBeGreaterThan(manualBlockIdx);
  });

  test("ConnectionsTab separates provider name and method metadata without em-dashes", () => {
    const tab = readFileSync(
      resolve(dashboardSrcDir, "views/workspace/tabs/ConnectionsTab.tsx"),
      "utf8",
    );
    const rowDetails = readFileSync(
      resolve(dashboardSrcDir, "views/workspace/connections/ConnectionRowDetails.tsx"),
      "utf8",
    );
    const rowActions = readFileSync(
      resolve(dashboardSrcDir, "views/workspace/connections/connection-row-actions.ts"),
      "utf8",
    );
    expect(tab).toContain("function providerConnectionLabels(");
    expect(rowDetails).toContain('data-testid="conn-method-meta"');
    expect(stripComments(tab)).not.toContain("\u2014");
    expect(stripComments(rowDetails)).not.toContain("\u2014");
    expect(stripComments(rowActions)).not.toContain("\u2014");
  });

  test("ConnectionsTab preloads ConnectionCreateForm on online trigger intent and memoizes visibleConnectionRows", () => {
    const tab = readFileSync(
      resolve(dashboardSrcDir, "views/workspace/tabs/ConnectionsTab.tsx"),
      "utf8",
    );
    expect(tab).toContain('const preloadCreateForm = () => {');
    expect(tab).toContain('if (typeof navigator !== "undefined" && navigator.onLine === false) return;');
    expect(tab).toContain("void ConnectionCreateForm.preload().catch(() => {});");
    expect(tab).toContain("onPointerEnter={preloadCreateForm}");
    expect(tab).toContain("onFocus={preloadCreateForm}");
    expect(tab).toContain("onTouchStart={preloadCreateForm}");
    expect(tab).toContain("const visibleConnectionRows = createMemo(() =>");
  });
});
