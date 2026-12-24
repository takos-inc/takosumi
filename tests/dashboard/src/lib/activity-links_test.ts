import { describe, expect, test } from "bun:test";
import type { ActivityEvent } from "../../../../dashboard/src/lib/control-api.ts";
import { activityEventHref } from "../../../../dashboard/src/lib/activity-links.ts";
import { activityServiceName } from "../../../../dashboard/src/lib/activity-copy.ts";

function makeEvent(overrides: Partial<ActivityEvent>): ActivityEvent {
  return {
    id: "act_1",
    workspaceId: "ws_alpha",
    action: "capsule.updated",
    targetType: "capsule",
    targetId: "cap_app",
    metadata: {},
    createdAt: "2026-10-30T00:00:00.000Z",
    ...overrides,
  };
}

describe("activity-links and activity-copy (Wave 7A)", () => {
  test("routes interface_link notifications to the provider app #links pane", () => {
    expect(
      activityEventHref(
        makeEvent({
          action: "interface_link.approval_requested",
          targetType: "interface_link",
          targetId: "lnk_1",
          metadata: { providerCapsuleId: "cap_provider" },
        }),
      ),
    ).toBe("/apps/cap_provider#links");

    expect(
      activityEventHref(
        makeEvent({
          action: "interface_link.approved",
          targetType: "interface_link",
          targetId: "lnk_2",
          metadata: {
            providerCapsuleId: "cap_provider",
            capsuleId: "cap_consumer",
          },
        }),
      ),
    ).toBe("/apps/cap_provider#links");

    expect(
      activityEventHref(
        makeEvent({
          action: "interface_link.revoked",
          targetType: "interface_link",
          targetId: "lnk_3",
          metadata: { capsuleId: "cap_fallback" },
        }),
      ),
    ).toBe("/apps/cap_fallback#links");

    expect(
      activityEventHref(
        makeEvent({
          action: "interface_link.approval_requested",
          targetType: "interface_link",
          targetId: "lnk_4",
          metadata: {},
        }),
      ),
    ).toBeUndefined();
  });

  test("routes app.ownership_transfer_created notifications to #sharing while preserving other capsule links", () => {
    expect(
      activityEventHref(
        makeEvent({
          action: "app.ownership_transfer_created",
          targetType: "capsule",
          targetId: "cap_owned",
        }),
      ),
    ).toBe("/apps/cap_owned#sharing");

    expect(
      activityEventHref(
        makeEvent({
          action: "app.ownership_transfer_created",
          targetType: "ownership_transfer",
          targetId: "tr_1",
          metadata: { capsuleId: "cap_from_meta" },
        }),
      ),
    ).toBe("/apps/cap_from_meta#sharing");

    expect(
      activityEventHref(
        makeEvent({
          action: "capsule.drift_detected",
          targetType: "capsule",
          targetId: "cap_owned",
        }),
      ),
    ).toBe("/apps/cap_owned");
  });

  test("resolves interface_link service names from capsuleName or providerCapsuleId", () => {
    const names = new Map([["cap_provider", "Billing API"]]);
    expect(
      activityServiceName(
        makeEvent({
          action: "interface_link.approval_requested",
          targetType: "interface_link",
          targetId: "lnk_1",
          metadata: { providerCapsuleId: "cap_provider" },
        }),
        names,
      ),
    ).toBe("Billing API");

    expect(
      activityServiceName(
        makeEvent({
          action: "interface_link.approval_requested",
          targetType: "interface_link",
          targetId: "lnk_1",
          metadata: {
            providerCapsuleId: "cap_provider",
            capsuleName: "Projected Billing",
          },
        }),
        names,
      ),
    ).toBe("Projected Billing");
  });
});
