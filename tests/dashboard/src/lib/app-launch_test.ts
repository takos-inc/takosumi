import { describe, expect, test } from "bun:test";
import type { CapsuleAppView } from "takosumi-contract";
import {
  cleanHomeShortcutName,
  exactAppScreenUrl,
  nativeHomeShortcutHref,
  parseAppLaunchRequest,
} from "../../../../dashboard/src/lib/app-launch.ts";
import { appPathForSignIn } from "../../../../dashboard/src/lib/app-links.ts";

const CAPSULE_ID = "cap_app_launch_fixture";
const SCREEN_ID = "if_home:main";
const app = (patch: Partial<CapsuleAppView> = {}): CapsuleAppView => ({
  kind: "takosumi.capsule-app@v1",
  capsuleId: CAPSULE_ID,
  workspaceId: "ws_launch_fixture",
  projectId: "prj_launch_fixture",
  name: "Launch fixture",
  environment: "production",
  status: "active",
  applied: true,
  state: "installed",
  primaryAction: "open",
  problems: [],
  screens: [{ interfaceId: SCREEN_ID, name: "Home", url: "https://app.example.test/home" }],
  links: { uses: [], usedBy: [] },
  version: { updateAvailable: false, stale: false, autoUpdate: false },
  progress: { revisionPreparing: false },
  uninstall: { mode: "scheduled", graceDays: 7, impact: { usedBy: [] } },
  observedAt: "2026-12-09T00:00:00.000Z",
  ...patch,
});

describe("approved app launch", () => {
  test("accepts one exact interface locator and refuses malformed or duplicated launch values", () => {
    expect(parseAppLaunchRequest(`?launch=${encodeURIComponent(SCREEN_ID)}`)).toEqual({
      kind: "launch", interfaceId: SCREEN_ID,
    });
    expect(parseAppLaunchRequest("?launch=if_first&launch=if_second")).toEqual({ kind: "invalid" });
    expect(parseAppLaunchRequest("?launch=bad%20id")).toEqual({ kind: "invalid" });
    expect(parseAppLaunchRequest("?tab=history")).toBeUndefined();
    expect(appPathForSignIn({
      pathname: `/apps/${CAPSULE_ID}`,
      search: `?launch=${encodeURIComponent(SCREEN_ID)}`,
      hash: "",
    })).toBe(`/apps/${CAPSULE_ID}?launch=${encodeURIComponent(SCREEN_ID)}`);
  });

  test("uses only the exact applied screen and rejects unsafe or ambiguous targets", () => {
    expect(exactAppScreenUrl(app(), CAPSULE_ID, SCREEN_ID)).toBe("https://app.example.test/home");
    expect(exactAppScreenUrl(app(), CAPSULE_ID, "if_missing")).toBeUndefined();
    expect(exactAppScreenUrl(app({ applied: false }), CAPSULE_ID, SCREEN_ID)).toBeUndefined();
    expect(exactAppScreenUrl(app(), "cap_another_app", SCREEN_ID)).toBeUndefined();
    expect(exactAppScreenUrl(app({ screens: [
      { interfaceId: SCREEN_ID, name: "One", url: "https://app.example.test/one" },
      { interfaceId: SCREEN_ID, name: "Two", url: "https://app.example.test/two" },
    ] }), CAPSULE_ID, SCREEN_ID)).toBeUndefined();
    for (const url of [
      "http://app.example.test/home",
      "https://user:pass@app.example.test/home",
      "https://app.example.test/home?access_token=secret",
      "javascript:alert(1)",
    ]) {
      expect(exactAppScreenUrl(app({ screens: [{ interfaceId: SCREEN_ID, name: "Home", url }] }), CAPSULE_ID, SCREEN_ID)).toBeUndefined();
    }
  });

  test("emits the fixed home-shortcut URI only with the advertised capability", () => {
    const href = nativeHomeShortcutHref({
      app: app(), capsuleId: CAPSULE_ID, interfaceId: SCREEN_ID, name: "  Home screen  ",
      userAgent: "Mozilla/5.0 TakosumiHomeShortcut/1 Android",
    });
    expect(href).toBe(`takosumi://pin-app?capsule=${CAPSULE_ID}&screen=${encodeURIComponent(SCREEN_ID)}&name=Home%20screen`);
    expect(nativeHomeShortcutHref({
      app: app(), capsuleId: CAPSULE_ID, interfaceId: SCREEN_ID, name: "Home",
      userAgent: "Mozilla/5.0 Android",
    })).toBeUndefined();
    expect(nativeHomeShortcutHref({
      app: app(), capsuleId: CAPSULE_ID, interfaceId: SCREEN_ID, name: "Home",
      userAgent: "TakosumiHomeShortcut/1",
    })).toBe(`takosumi://pin-app?capsule=${CAPSULE_ID}&screen=${encodeURIComponent(SCREEN_ID)}&name=Home`);
  });

  test("limits names to 80 clean Unicode characters", () => {
    expect(cleanHomeShortcutName(`  ${"界".repeat(80)}  `)).toBe("界".repeat(80));
    expect(cleanHomeShortcutName("界".repeat(81))).toBeUndefined();
    expect(cleanHomeShortcutName("Home\u202e" )).toBeUndefined();
    expect(cleanHomeShortcutName("   ")).toBeUndefined();
  });
});
