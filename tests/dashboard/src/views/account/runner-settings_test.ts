import { expect, test } from "bun:test";
import type { RunnerRegistration } from "takosumi-contract";
import {
  runnerRegistrationDisplayLabel,
  runnerSettingsReadMatchesScope,
} from "../../../../../dashboard/src/views/account/components/runner-settings-helpers.ts";

test("a confirmed account destination survives a Workspace picker change, while Workspace reads do not", () => {
  expect(runnerSettingsReadMatchesScope("account", "account", "ws_a", "ws_b", true)).toBe(true);
  expect(runnerSettingsReadMatchesScope("workspace", "workspace", "ws_a", "ws_b", false)).toBe(false);
  expect(runnerSettingsReadMatchesScope("account", "other-account", "ws_a", "ws_b", true)).toBe(false);
});

test("registration removal distinguishes only names that collide in the selected scope", () => {
  const row = (id: string, destinationLabel: string): RunnerRegistration => ({
    id, destinationLabel, profileId: id, connectionId: id, hostOptionId: id,
    imageDigest: `sha256:${"a".repeat(64)}`, revision: 1, status: "active",
  });
  const first = row("registration_first1234", "Cloudflare Containers");
  const second = row("registration_other5678", "Cloudflare Containers");
  const unique = row("registration_unique9999", "Docker");
  expect(runnerRegistrationDisplayLabel(unique, [first, second, unique])).toBe("Docker");
  expect(runnerRegistrationDisplayLabel(first, [first, second])).toBe("Cloudflare Containers · irst1234");
  expect(runnerRegistrationDisplayLabel(second, [first, second])).toBe("Cloudflare Containers · ther5678");
  const sharedConnection = { ...second, connectionId: first.connectionId };
  expect(runnerRegistrationDisplayLabel(sharedConnection, [first, sharedConnection])).toBe(
    "Cloudflare Containers · ther5678",
  );
  const offers = [first, second].map((item, i) => ({
    hostOptionId: item.hostOptionId, connectionId: item.connectionId, connectionName: i ? "Production" : "Preview",
    destinationLabel: item.destinationLabel, providerSource: "cloudflare/cloudflare",
    standardImageDigest: item.imageDigest, expectedConnectionRevision: item.imageDigest, costOwner: "customer" as const,
  }));
  expect(runnerRegistrationDisplayLabel(second, [first, second], offers)).toBe("Cloudflare Containers · Production");
  const collision = row("alternate_first1234", "Cloudflare Containers");
  expect(runnerRegistrationDisplayLabel(first, [first, collision])).toBe(
    "Cloudflare Containers · registra",
  );
});
