/**
 * Which apps use each connection (lib/connection-usage.ts): derived from each
 * app's provider bindings with a bounded fan-out, and honest when a read
 * fails.
 */
import { describe, expect, test } from "bun:test";
import {
  CONNECTION_USAGE_APP_LIMIT,
  CONNECTION_USAGE_CONCURRENCY,
  loadConnectionUsage,
} from "../../../../dashboard/src/lib/connection-usage.ts";
import { locale, setLocale } from "../../../../dashboard/src/i18n/index.ts";
import type {
  AccessibleApp,
  Capsule,
  ProviderBindingSet,
} from "../../../../dashboard/src/lib/control-api.ts";

function capsule(
  id: string,
  name: string,
  status = "active",
  displayName?: Capsule["displayName"],
  slug = id,
): Capsule {
  return { id, name, displayName, slug, status } as unknown as Capsule;
}

function bindings(capsuleId: string, connectionIds: readonly string[]): ProviderBindingSet {
  return {
    id: `pbs_${capsuleId}`,
    workspaceId: "ws_1",
    capsuleId,
    environment: "production",
    bindings: connectionIds.map((connectionId) => ({
      provider: "registry.opentofu.org/cloudflare/cloudflare",
      connectionId,
    })),
    createdAt: "2026-10-27T00:00:00.000Z",
    updatedAt: "2026-10-27T00:00:00.000Z",
  };
}

function accessibleApp(
  capsuleId: string,
  name: string,
  role: AccessibleApp["role"],
  displayName?: AccessibleApp["displayName"],
): AccessibleApp {
  return {
    capsuleId,
    name,
    displayName,
    role,
    ownerDisplayName: "Owner",
    state: "installed",
    primaryAction: "open",
  } as AccessibleApp;
}

describe("loadConnectionUsage", () => {
  test("uses a localized display name instead of a generated app handle", async () => {
    const previousLocale = locale();
    await setLocale("ja");
    try {
      const usage = await loadConnectionUsage("ws_1", {
        listAccessibleApps: async () => [
          accessibleApp("cap_12345678-1234-4234-8234-123456789abc", "app-12345678-1234-4234-8234-123456789abc", "owner", {
            ja: "日本語のアプリ名",
            en: "Localized app name",
          }),
        ],
        listCapsules: async () => [],
        getBindingSet: async (capsuleId) => bindings(capsuleId, ["pc_named"]),
      });
      expect(usage.appsByConnection.get("pc_named")).toEqual([
        { capsuleId: "cap_12345678-1234-4234-8234-123456789abc", name: "日本語のアプリ名" },
      ]);
    } finally {
      await setLocale(previousLocale);
    }
  });

  test("uses a localized legacy app title and makes repeated names distinguishable", async () => {
    const usage = await loadConnectionUsage("ws_legacy", {
      listAccessibleApps: async () => undefined,
      listCapsules: async () => [
        capsule("cap_2", "app-12345678-1234-4234-8234-123456789abc", "active", { en: "Reports", ja: "レポート" }),
        capsule("cap_1", "app-12345678-1234-4234-8234-123456789abd", "active", { en: "Reports", ja: "レポート" }),
      ],
      getBindingSet: async (capsuleId) => bindings(capsuleId, ["pc_legacy"]),
    });
    expect(usage.appsByConnection.get("pc_legacy")).toEqual([
      { capsuleId: "cap_1", name: "Reports (1)" },
      { capsuleId: "cap_2", name: "Reports (2)" },
    ]);
  });

  test("keeps a meaningful legacy slug when the app name is generated", async () => {
    const usage = await loadConnectionUsage("ws_legacy", {
      listAccessibleApps: async () => undefined,
      listCapsules: async () => [
        capsule("cap_1", "app-12345678-1234-4234-8234-123456789abc", "active", undefined, "reports"),
      ],
      getBindingSet: async (capsuleId) => bindings(capsuleId, ["pc_legacy"]),
    });
    expect(usage.appsByConnection.get("pc_legacy")).toEqual([
      { capsuleId: "cap_1", name: "reports" },
    ]);
  });

  test("uses a localized unnamed fallback instead of exposing opaque IDs", async () => {
    const previousLocale = locale();
    await setLocale("ja");
    try {
      const usage = await loadConnectionUsage("ws_1", {
        listAccessibleApps: async () => [
          accessibleApp("cap_1", "app-12345678-1234-4234-8234-123456789abc", "owner"),
          accessibleApp("cap_2", "app-12345678-1234-4234-8234-123456789abd", "owner"),
        ],
        listCapsules: async () => [],
        getBindingSet: async (capsuleId) => bindings(capsuleId, ["pc_unnamed"]),
      });
      expect(usage.appsByConnection.get("pc_unnamed")).toEqual([
        { capsuleId: "cap_1", name: "名前のないアプリ (1)" },
        { capsuleId: "cap_2", name: "名前のないアプリ (2)" },
      ]);
    } finally {
      await setLocale(previousLocale);
    }
  });

  test("keeps source order when duplicate labels sit at the bounded app limit", async () => {
    const apps = Array.from({ length: CONNECTION_USAGE_APP_LIMIT - 1 }, (_, index) =>
      accessibleApp(`cap_${String(index).padStart(3, "0")}`, `App ${index}`, "owner"));
    apps.push(
      accessibleApp("cap_z", "app-12345678-1234-4234-8234-123456789abc", "owner", { en: "Shared" }),
      accessibleApp("cap_a", "app-12345678-1234-4234-8234-123456789abd", "owner", { en: "Shared" }),
    );
    const reads: string[] = [];
    const usage = await loadConnectionUsage("ws_1", {
      listAccessibleApps: async () => apps,
      listCapsules: async () => [],
      getBindingSet: async (capsuleId) => {
        reads.push(capsuleId);
        return bindings(capsuleId, ["pc_bounded"]);
      },
    });
    expect(usage.incomplete).toBe(true);
    expect(reads).toHaveLength(CONNECTION_USAGE_APP_LIMIT);
    expect(reads).toContain("cap_z");
    expect(reads).not.toContain("cap_a");
  });

  test("personal connections inspect only apps owned by the caller", async () => {
    const bindingReads: string[] = [];
    const usage = await loadConnectionUsage(undefined, {
      listAccessibleApps: async () => [
        accessibleApp("cap_owner", "Owned app", "owner"),
        accessibleApp("cap_member", "Member app", "member"),
      ],
      listCapsules: async () => {
        throw new Error("personal app list must not use workspace fallback");
      },
      getBindingSet: async (capsuleId) => {
        bindingReads.push(capsuleId);
        return bindings(capsuleId, ["pc_personal"]);
      },
    });
    expect(bindingReads).toEqual(["cap_owner"]);
    expect(usage.incomplete).toBe(false);
    expect(usage.appsByConnection.get("pc_personal")).toEqual([
      { capsuleId: "cap_owner", name: "Owned app" },
    ]);
  });

  test("apps 404 falls back only to a known legacy workspace", async () => {
    let fallbackWorkspace: string | undefined;
    const withWorkspace = await loadConnectionUsage("ws_legacy", {
      listAccessibleApps: async () => undefined,
      listCapsules: async (workspaceId) => {
        fallbackWorkspace = workspaceId;
        return [capsule("cap_legacy", "Legacy app")];
      },
      getBindingSet: async (capsuleId) => bindings(capsuleId, ["pc_legacy"]),
    });
    expect(fallbackWorkspace).toBe("ws_legacy");
    expect(withWorkspace.incomplete).toBe(false);
    expect(withWorkspace.appsByConnection.get("pc_legacy")).toEqual([
      { capsuleId: "cap_legacy", name: "Legacy app" },
    ]);

    let fallbackCalled = false;
    const withoutWorkspace = await loadConnectionUsage(undefined, {
      listAccessibleApps: async () => undefined,
      listCapsules: async () => {
        fallbackCalled = true;
        return [];
      },
      getBindingSet: async () => null,
    });
    expect(fallbackCalled).toBe(false);
    expect(withoutWorkspace.appsByConnection.size).toBe(0);
    expect(withoutWorkspace.incomplete).toBe(true);
  });

  test("an app-list authorization/service error is not hidden by legacy workspace data", async () => {
    let fallbackCalled = false;
    let thrown: unknown;
    try {
      await loadConnectionUsage("ws_legacy", {
        listAccessibleApps: async () => {
          throw new Error("403");
        },
        listCapsules: async () => {
          fallbackCalled = true;
          return [capsule("cap_legacy", "Legacy app")];
        },
        getBindingSet: async () => bindings("cap_legacy", ["pc_legacy"]),
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toEqual(new Error("403"));
    expect(fallbackCalled).toBe(false);
  });

  test("maps each connection to the apps whose bindings name it, sorted by name", async () => {
    const usage = await loadConnectionUsage("ws_1", {
      listCapsules: async (workspaceId) => {
        expect(workspaceId).toBe("ws_1");
        return [
          capsule("cap_b", "Blog"),
          capsule("cap_a", "Analytics"),
          capsule("cap_gone", "Removed", "destroyed"),
        ];
      },
      getBindingSet: async (capsuleId) => {
        if (capsuleId === "cap_gone") throw new Error("destroyed apps are not read");
        if (capsuleId === "cap_a") return bindings("cap_a", ["pc_cf", "pc_cf", "pc_aws"]);
        return bindings("cap_b", ["pc_cf"]);
      },
    });
    expect(usage.incomplete).toBe(false);
    expect(usage.appsByConnection.get("pc_cf")).toEqual([
      { capsuleId: "cap_a", name: "Analytics" },
      { capsuleId: "cap_b", name: "Blog" },
    ]);
    expect(usage.appsByConnection.get("pc_aws")).toEqual([
      { capsuleId: "cap_a", name: "Analytics" },
    ]);
    expect(usage.appsByConnection.get("pc_unused")).toBeUndefined();
  });

  test("reads a requested owner app first, emits its matching binding before the full fan-out, and reuses that read", async () => {
    const apps = Array.from({ length: 20 }, (_, index) =>
      accessibleApp(`cap_${index}`, `App ${index}`, "owner"));
    const targetId = "cap_19";
    const reads: string[] = [];
    const releaseOtherReads = Promise.withResolvers<void>();
    const priorityRead = Promise.withResolvers<void>();
    let resolved = false;
    const resultPromise = loadConnectionUsage("ws_1", {
      listAccessibleApps: async () => apps,
      listCapsules: async () => [],
      getBindingSet: async (capsuleId) => {
        reads.push(capsuleId);
        if (capsuleId !== targetId) await releaseOtherReads.promise;
        return bindings(capsuleId, capsuleId === targetId ? ["pc_return"] : []);
      },
    }, {
      priority: {
        capsuleId: targetId,
        connectionId: "pc_return",
        onVerified: (app) => {
          expect(app).toEqual({ capsuleId: targetId, name: "App 19" });
          priorityRead.resolve();
        },
      },
    }).then((result) => {
      resolved = true;
      return result;
    });

    await priorityRead.promise;
    expect(reads[0]).toBe(targetId);
    expect(reads.filter((id) => id === targetId)).toHaveLength(1);
    expect(resolved).toBe(false);
    releaseOtherReads.resolve();
    const result = await resultPromise;
    expect(reads).toHaveLength(apps.length);
    expect(new Set(reads).size).toBe(apps.length);
    expect(result.incomplete).toBe(false);
    expect(result.appsByConnection.get("pc_return")).toEqual([
      { capsuleId: targetId, name: "App 19" },
    ]);
  });

  test("does not emit a priority match for non-owner, mismatched, denied, or stale bindings", async () => {
    let callbacks = 0;
    const priority = {
      capsuleId: "cap_target",
      connectionId: "pc_return",
      onVerified: () => { callbacks++; },
    };
    const noTarget = await loadConnectionUsage("ws_1", {
      listAccessibleApps: async () => [
        accessibleApp("cap_target", "Member app", "member"),
        accessibleApp("cap_owner", "Owner app", "owner"),
      ],
      listCapsules: async () => [],
      getBindingSet: async () => bindings("cap_owner", ["pc_return"]),
    }, { priority });
    expect(callbacks).toBe(0);
    expect(noTarget.appsByConnection.get("pc_return")).toEqual([
      { capsuleId: "cap_owner", name: "Owner app" },
    ]);

    const mismatch = await loadConnectionUsage("ws_1", {
      listAccessibleApps: async () => [accessibleApp("cap_target", "Target", "owner")],
      listCapsules: async () => [],
      getBindingSet: async () => bindings("cap_target", ["pc_other"]),
    }, { priority });
    expect(callbacks).toBe(0);
    expect(mismatch.appsByConnection.has("pc_return")).toBe(false);

    const denied = await loadConnectionUsage("ws_1", {
      listAccessibleApps: async () => [accessibleApp("cap_target", "Target", "owner")],
      listCapsules: async () => [],
      getBindingSet: async () => { throw new Error("403"); },
    }, { priority });
    expect(callbacks).toBe(0);
    expect(denied.incomplete).toBe(true);

    let current = true;
    const staleRead = loadConnectionUsage("ws_1", {
      listAccessibleApps: async () => [accessibleApp("cap_target", "Target", "owner")],
      listCapsules: async () => [],
      getBindingSet: async () => {
        current = false;
        return bindings("cap_target", ["pc_return"]);
      },
    }, { isCurrent: () => current, priority });
    await staleRead;
    expect(callbacks).toBe(0);
  });

  test("an unreadable app makes the result incomplete instead of 'unused'", async () => {
    const usage = await loadConnectionUsage("ws_1", {
      listCapsules: async () => [capsule("cap_a", "A"), capsule("cap_b", "B")],
      getBindingSet: async (capsuleId) => {
        if (capsuleId === "cap_b") throw new Error("503");
        return bindings(capsuleId, ["pc_cf"]);
      },
    });
    expect(usage.incomplete).toBe(true);
    expect(usage.appsByConnection.get("pc_cf")).toEqual([
      { capsuleId: "cap_a", name: "A" },
    ]);
  });

  test("apps without a binding set use no connection", async () => {
    const usage = await loadConnectionUsage("ws_1", {
      listCapsules: async () => [capsule("cap_a", "A")],
      getBindingSet: async () => null,
    });
    expect(usage.incomplete).toBe(false);
    expect(usage.appsByConnection.size).toBe(0);
  });

  test("binding reads run a bounded number at a time", async () => {
    let inFlight = 0;
    let peak = 0;
    const apps = Array.from({ length: 12 }, (_, i) => capsule(`cap_${i}`, `App ${i}`));
    await loadConnectionUsage("ws_1", {
      listCapsules: async () => apps,
      getBindingSet: async (capsuleId) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight -= 1;
        return bindings(capsuleId, []);
      },
    });
    expect(peak).toBeLessThanOrEqual(CONNECTION_USAGE_CONCURRENCY);
    expect(peak).toBeGreaterThan(1);
  });
});
