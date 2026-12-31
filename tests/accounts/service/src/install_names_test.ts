import { expect, test } from "bun:test";
import { installDisplayName, uniqueVerifiedLauncherDisplayName } from "../../../../accounts/service/src/control/install-names.ts";

const sourceUrl = "https://github.com/example/hello-worker.git";

test("launcher display name requires one safe verified title and deduplicates equal launchers", () => {
  expect(uniqueVerifiedLauncherDisplayName([" Hello Worker ", "Hello Worker"]))
    .toEqual({ en: "Hello Worker", ja: "Hello Worker" });
  expect(uniqueVerifiedLauncherDisplayName(["Hello Worker", "Settings"]))
    .toBeUndefined();
  expect(uniqueVerifiedLauncherDisplayName([])).toBeUndefined();
  expect(uniqueVerifiedLauncherDisplayName(["../private/module"]))
    .toBeUndefined();
  expect(uniqueVerifiedLauncherDisplayName(["Hello Worker", "../private/module"]))
    .toBeUndefined();
  expect(uniqueVerifiedLauncherDisplayName(["Bearer abcdefghijklmnop"]))
    .toBeUndefined();
  expect(uniqueVerifiedLauncherDisplayName([" ", "\u0000hidden"]))
    .toBeUndefined();
});

test("install display name prefers Store and preserves explicit names before verified launchers", () => {
  const store = {
    id: "config",
    name: "config",
    sourceSelector: { url: sourceUrl, path: "." },
    variableMapping: {},
    outputAllowlist: {},
    policy: {},
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    store: {
      order: 1,
      surface: "service",
      kind: "worker",
      provider: "fixture",
      suggestedName: "hello-worker",
      badge: { en: "Repository", ja: "Repository" },
      name: { en: "Store title", ja: "Store title" },
      description: { en: "Fixture", ja: "Fixture" },
    },
  } as const;
  expect(installDisplayName("hello-worker", store, sourceUrl, ["Hello Worker"]))
    .toEqual(store.store.name);
  expect(installDisplayName("my-worker", undefined, sourceUrl, ["Hello Worker"]))
    .toBeUndefined();
  expect(installDisplayName("hello-worker", undefined, sourceUrl, ["Hello Worker"]))
    .toEqual({ en: "Hello Worker", ja: "Hello Worker" });
  expect(installDisplayName("app-0123456789ab412389abcdef01234567", undefined, sourceUrl))
    .toEqual({ en: "hello-worker", ja: "hello-worker" });
});
