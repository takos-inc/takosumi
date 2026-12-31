/**
 * Wave 4 regressions for App Management subsections and App Page layout:
 * 1. AppSettingsSection: no nested <form> around <ConnectionCreateForm>,
 *    direct-target onSubmit guard, and removed undeclared "Other settings"
 *    rows remain hidden after Plan creation (until an unapplied close reloads).
 * 2. AppLinkedSection: keyed store reconciliation keeps <ul>/<li> DOM identity
 *    across props.app polls, per-choose AbortController lets Cancel unlock
 *    immediately and drop late rejections, and candidateError renders error +
 *    Retry instead of falsely claiming no compatible apps exist.
 * 3. AppReAdoptionInputs: deferred scope-change effect clears stale operation,
 *    canReplace, completedPlanId, error, and in-flight reading state; reactive
 *    completedPlanId signal updates canRead() and submit disabled independently
 *    of external props.busy.
 * 4. App Page layout (app-ui.tsx + app-page.css): #sharing grid/wrap guards
 *    against horizontal blowout, OpenAppButton .ap-open-cta nowrap + bounded
 *    .ap-open-name/.ap-header balance, and 2-row narrow .ap-menu-row layout
 *    preventing mid-word Japanese breaks.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { CapsuleAppLink } from "takosumi-contract";
import { ControlApiError } from "../../../../../dashboard/src/lib/control-api-error.ts";
import {
  buildReAdoptionInputs,
  buildReAdoptionModuleSecrets,
  prepareSecretRevisionInputs,
  initialReAdoptionDrafts,
  reAdoptionRevisionFromError,
} from "../../../../../dashboard/src/lib/re-adoption-inputs.ts";
import { createReAdoptionPlanSubmission } from "../../../../../dashboard/src/lib/re-adoption-plan.ts";
import { getCapsuleInstallConfigReAdoptionContext } from "../../../../../dashboard/src/lib/control-api.ts";
import { reAdoptionContext } from "../../../fixtures/re-adoption-context.ts";

const root = resolve(import.meta.dir, "../../../../../dashboard/src");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

type SolidModule = typeof import("solid-js");

async function loadSolid(): Promise<SolidModule> {
  return (await import(
    resolve(import.meta.dir, "../../../../../dashboard/node_modules/solid-js/dist/solid.js")
  )) as unknown as SolidModule;
}

function between(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  if (from < 0 || to < 0) throw new Error(`boundary not found: ${start} -> ${end}`);
  return source.slice(from, to);
}

const transpile = (source: string) =>
  new Bun.Transpiler({ loader: "ts", target: "bun" }).transformSync(source);

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

if (Bun.env.TAKOSUMI_WAVE4_LINK_RECONCILE_CLIENT === "1") {
  test("LinkRows store reconciliation keeps item identity across polled props.app objects", async () => {
    const dashboardDir = resolve(import.meta.dir, "../../../../../dashboard");
    const { createRoot, createSignal, createRenderEffect, createEffect, mapArray, untrack } =
      (await import(resolve(dashboardDir, "node_modules/solid-js/dist/solid.js"))) as unknown as typeof import("solid-js");
    const { createStore, reconcile } =
      (await import(resolve(dashboardDir, "node_modules/solid-js/store/dist/store.js"))) as unknown as typeof import("solid-js/store");

    type KeyedLink = CapsuleAppLink & { readonly key: string };
    const rowKey = (row: CapsuleAppLink) => `${row.consumerCapsuleId}:${row.requirementKey}`;
    const toKeyed = (list: readonly CapsuleAppLink[]): KeyedLink[] =>
      list.map((item) => ({ ...item, key: rowKey(item) }));

    const makeLink = (overrides: Partial<CapsuleAppLink> = {}): CapsuleAppLink => ({
      consumerCapsuleId: "cap_consumer",
      requirementKey: "calendar",
      interfaceType: "calendar.v1",
      interfaceVersion: "1.0",
      permissions: ["read"],
      state: "unset",
      health: "ok",
      generation: 1,
      canManage: true,
      ...overrides,
    });

    let liCreationCount = 0;
    const renderedStates: string[] = [];

    const harness = createRoot((dispose) => {
      const [app, setApp] = createSignal<{
        readonly links?: { readonly uses: readonly CapsuleAppLink[] };
      }>({
        links: {
          uses: [
            makeLink({ requirementKey: "calendar", state: "active", generation: 1, otherApp: { capsuleId: "cap_cal", name: "Calendar" } }),
            makeLink({ requirementKey: "mail", state: "unset", generation: 1 }),
          ],
        },
      });
      const values = () => (app().links ? app().links!.uses : []);
      const [store, setStore] = createStore<{ items: KeyedLink[] }>({
        items: untrack(() => toKeyed(values())),
      });
      createRenderEffect(() => {
        setStore("items", reconcile(toKeyed(values()), { key: "key" }));
      });
      const nodes = mapArray(
        () => store.items,
        (row) => {
          liCreationCount += 1;
          const li = { id: liCreationCount, key: row.key, selectNode: { value: "" } };
          createEffect(() => {
            renderedStates.push(`${row.key}:${row.state}:g${row.generation}:${row.otherApp?.name ?? "none"}`);
          });
          return li;
        },
      );
      createEffect(() => {
        nodes();
      });
      return { setApp, nodes, store, dispose };
    });

    try {
      const before = harness.nodes();
      expect(liCreationCount).toBe(2);
      before[0]!.selectNode.value = "iface_selected";

      // Simulate a background poll returning brand-new app & row objects for the same keys.
      harness.setApp({
        links: {
          uses: [
            makeLink({ requirementKey: "calendar", state: "pending_approval", generation: 2, otherApp: { capsuleId: "cap_cal_2", name: "Team Calendar" } }),
            makeLink({ requirementKey: "mail", state: "active", generation: 2, otherApp: { capsuleId: "cap_mail", name: "Mail" } }),
          ],
        },
      });

      const after = harness.nodes();
      expect(liCreationCount).toBe(2);
      expect(after[0]).toBe(before[0]);
      expect(after[1]).toBe(before[1]);
      expect(after[0]!.selectNode.value).toBe("iface_selected");
      expect(renderedStates).toEqual([
        "cap_consumer:calendar:active:g1:Calendar",
        "cap_consumer:mail:unset:g1:none",
        "cap_consumer:calendar:pending_approval:g2:Team Calendar",
        "cap_consumer:mail:active:g2:Mail",
      ]);

      // Clearing otherApp on revoke also reconciles cleanly without recreating the row.
      harness.setApp({
        links: {
          uses: [
            makeLink({ requirementKey: "calendar", state: "revoked", generation: 3 }),
            makeLink({ requirementKey: "mail", state: "active", generation: 2, otherApp: { capsuleId: "cap_mail", name: "Mail" } }),
          ],
        },
      });
      expect(liCreationCount).toBe(2);
      expect(harness.nodes()[0]).toBe(before[0]);
      expect(harness.store.items[0]!.otherApp).toBeUndefined();
    } finally {
      harness.dispose();
    }
  });
} else {
  describe("Wave 4.1: AppSettingsSection nested <form> & undeclared row removal", () => {
    const settingsSource = read("views/app/AppSettingsSection.tsx");

    test("ConnectionCreateForm and app-connections fieldset live outside <form class='ap-settings-form'>", () => {
      const formOpen = settingsSource.indexOf('<form\n        class="ap-settings-form"');
      const formClose = settingsSource.indexOf("</form>", formOpen);
      expect(formOpen).toBeGreaterThan(0);
      expect(formClose).toBeGreaterThan(formOpen);

      const formMarkup = settingsSource.slice(formOpen, formClose);
      expect(formMarkup).not.toContain("<ConnectionCreateForm");
      expect(formMarkup).not.toContain('data-testid="app-connections"');
      expect(formMarkup).toContain("if (event.target !== event.currentTarget) return;");

      // Connections fieldset remains a sibling before the form and keeps disabled={... || props.starting}.
      const connectionsStart = settingsSource.indexOf('data-testid="app-connections"');
      expect(connectionsStart).toBeGreaterThan(0);
      expect(connectionsStart).toBeLessThan(formOpen);
      const connectionsMarkup = settingsSource.slice(
        settingsSource.lastIndexOf("<fieldset", connectionsStart),
        formOpen,
      );
      expect(connectionsMarkup).toContain("<ConnectionCreateForm");
      expect(connectionsMarkup).toContain("props.starting");
      expect(formMarkup).toContain("props.starting");
    });

    test("onSubmit defense-in-depth ignores bubbled submit events from non-self targets", () => {
      let submitted = 0;
      let prevented = 0;
      const formEl = { tagName: "FORM" };
      const innerFormEl = { tagName: "FORM" };
      const handleSubmit = (event: { target: unknown; currentTarget: unknown; preventDefault: () => void }) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        submitted += 1;
      };

      handleSubmit({ target: innerFormEl, currentTarget: formEl, preventDefault: () => { prevented += 1; } });
      expect(submitted).toBe(0);
      expect(prevented).toBe(0);

      handleSubmit({ target: formEl, currentTarget: formEl, preventDefault: () => { prevented += 1; } });
      expect(submitted).toBe(1);
      expect(prevented).toBe(1);
    });

    test("removed undeclared 'Other settings' rows stay hidden after Plan creation and reappear only on unapplied reload", async () => {
      const solid = await loadSolid();

      type Row = {
        readonly id: string;
        readonly name: string;
        readonly storeField: boolean;
        readonly dirty: boolean;
        readonly deleted?: boolean;
        readonly resetToDefault: boolean;
      };

      const serverRows: readonly Row[] = [
        { id: "declared:region", name: "region", storeField: true, dirty: false, resetToDefault: false },
        { id: "other:legacy_flag", name: "legacy_flag", storeField: false, dirty: false, resetToDefault: false },
      ];

      const harness = solid.createRoot((dispose) => {
        const [variableRows, setVariableRows] = solid.createSignal<Row[]>([...serverRows]);
        const [seed, setSeed] = solid.createSignal(0);
        const visibleRows = solid.createMemo(() => variableRows().filter((row) => !row.deleted));
        const otherRows = solid.createMemo(() => visibleRows().filter((row) => !row.storeField));
        const dirty = () =>
          variableRows().some((row) => row.dirty || row.deleted === true || row.resetToDefault);

        const removeOrReset = (id: string) =>
          setVariableRows((prev) =>
            prev.map((row) => {
              if (row.id !== id) return row;
              if (!row.storeField) return { ...row, deleted: true };
              return { ...row, dirty: false, resetToDefault: true };
            }),
          );

        const markPlanCreated = () =>
          setVariableRows((current) =>
            current
              .filter((row) => !row.deleted)
              .map((row) => ({ ...row, dirty: false, resetToDefault: false })),
          );

        solid.createEffect(
          solid.on(seed, () => {
            setVariableRows([...serverRows]);
          }, { defer: true }),
        );

        return { visibleRows, otherRows, dirty, removeOrReset, markPlanCreated, setSeed, dispose };
      });

      try {
        expect(harness.otherRows().map((row) => row.name)).toEqual(["legacy_flag"]);
        expect(harness.dirty()).toBe(false);

        // User removes undeclared variable and resets a declared one.
        harness.removeOrReset("other:legacy_flag");
        harness.removeOrReset("declared:region");
        expect(harness.otherRows()).toEqual([]);
        expect(harness.dirty()).toBe(true);

        // Plan creation succeeds: form is clean and the removed row stays hidden above the open Plan.
        harness.markPlanCreated();
        expect(harness.dirty()).toBe(false);
        expect(harness.otherRows()).toEqual([]);
        expect(harness.visibleRows().map((row) => row.name)).toEqual(["region"]);

        // Closing the review unapplied bumps seed, reloading the server's undeclared variable.
        harness.setSeed(1);
        expect(harness.otherRows().map((row) => row.name)).toEqual(["legacy_flag"]);
        expect(harness.dirty()).toBe(false);
      } finally {
        harness.dispose();
      }
    });
  });

  describe("Wave 4.2: AppLinkedSection polling survival, Cancel abort, and error-vs-empty state", () => {
    const linkedSource = read("views/app/AppLinkedSection.tsx");

    test("LinkRows uses a reactive accessor inside a static <ul> reconciled by key (never recreating <ul> on poll)", () => {
      expect(linkedSource).toContain("const usesLinks = () => (props.app.links ? props.app.links.uses : []);");
      expect(linkedSource).toContain("const usedByLinks = () => (props.app.links ? props.app.links.usedBy : []);");
      expect(linkedSource).toContain("<LinkRows values={usesLinks} incoming={false} />");
      expect(linkedSource).toContain("<LinkRows values={usedByLinks} incoming={true} />");
      expect(linkedSource).toContain('setStore("items", reconcile(toKeyed(rowProps.values()), { key: "key" }));');
      expect(linkedSource).not.toContain("{rows(props.app.links.uses");
      expect(linkedSource).not.toContain("{rows(props.app.links.usedBy");
      // candidateError renders error + Retry before the noCandidates fallback.
      const errorIndex = linkedSource.indexOf('data-testid="app-link-candidates-error"');
      const retryIndex = linkedSource.indexOf('{t("common.retry")}', errorIndex);
      const noCandidatesIndex = linkedSource.indexOf('t("app.links.noCandidates")');
      expect(errorIndex).toBeGreaterThan(0);
      expect(retryIndex).toBeGreaterThan(errorIndex);
      expect(noCandidatesIndex).toBeGreaterThan(retryIndex);
    });

    test("LinkRows store reconciliation keeps item identity across polled props.app objects (browser SolidJS)", async () => {
      const child = Bun.spawn(
        [process.execPath, "test", "--conditions=browser", import.meta.path],
        {
          cwd: resolve(import.meta.dir, "../../../../../dashboard"),
          env: { ...process.env, TAKOSUMI_WAVE4_LINK_RECONCILE_CLIENT: "1" },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 10_000,
          killSignal: "SIGKILL",
        },
      );
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect({ code, stdout, stderr }).toMatchObject({ code: 0 });
      expect(stderr).toContain("1 pass");
    });

    test("actual AppLinkedSection controller separates candidateError from empty and unlocks immediately on Cancel", async () => {
      const solid = await loadSolid();
      const controllerSource = between(
        linkedSource,
        "  const { confirm } = useConfirmDialog();",
        "\n  const stateText = ",
      );

      type CandidateResponse = {
        readonly candidates: readonly {
          readonly interfaceId: string;
          readonly providerCapsuleId: string;
          readonly providerCapsuleName: string;
          readonly interfaceName: string;
        }[];
        readonly generation: number;
      };

      const pendingFetches: Array<{
        readonly requirementKey: string;
        readonly isCurrent: () => boolean;
        readonly resolve: (value: CandidateResponse) => void;
        readonly reject: (reason: unknown) => void;
      }> = [];

      const mockGetCandidates = (
        _capsuleId: string,
        requirementKey: string,
        options: { readonly isCurrent?: () => boolean },
      ) =>
        new Promise<CandidateResponse>((resolvePromise, rejectPromise) => {
          pendingFetches.push({
            requirementKey,
            isCurrent: options.isCurrent ?? (() => true),
            resolve: resolvePromise,
            reject: rejectPromise,
          });
        });

      const harness = solid.createRoot((dispose) => {
        const [active, setActive] = solid.createSignal(true);
        const props = {
          app: { capsuleId: "cap_consumer" },
          get active() { return active(); },
          isAppCurrent: () => true,
          onChanged: async () => {},
        };
        const api = new Function(
          "props",
          "useConfirmDialog",
          "createEffect",
          "createSignal",
          "on",
          "onCleanup",
          "currentSessionCheck",
          "locale",
          "t",
          "getInterfaceLinkCandidates",
          "friendlyError",
          "setInterfaceLink",
          "revokeInterfaceLink",
          "decideInterfaceLink",
          "interfacePermissionList",
          `${transpile(controllerSource)}; return { editing, candidates, candidateError, choice, loading, busy, error, startChoosing, cancelChoosing };`,
        )(
          props,
          () => ({ confirm: async () => true }),
          solid.createEffect,
          solid.createSignal,
          solid.on,
          solid.onCleanup,
          () => () => true,
          () => "en",
          (key: string) => key,
          mockGetCandidates,
          (cause: unknown) => ({ message: cause instanceof Error ? cause.message : "error.generic" }),
          async () => {},
          async () => {},
          async () => {},
          () => "",
        );
        return { api, setActive, dispose };
      });

      const calRow = {
        consumerCapsuleId: "cap_consumer",
        requirementKey: "calendar",
        providerInterfaceId: undefined,
      } as unknown as CapsuleAppLink;
      const mailRow = {
        consumerCapsuleId: "cap_consumer",
        requirementKey: "mail",
        providerInterfaceId: undefined,
      } as unknown as CapsuleAppLink;

      try {
        // 1. Failed fetch sets candidateError (not empty noCandidates) and leaves editing open for Retry.
        const firstChoose = harness.api.startChoosing(calRow);
        expect(harness.api.loading()).toBe(true);
        expect(harness.api.editing()).toBe("cap_consumer:calendar");
        pendingFetches[0]!.reject(new Error("Backend unavailable"));
        await firstChoose;
        expect(harness.api.loading()).toBe(false);
        expect(harness.api.editing()).toBe("cap_consumer:calendar");
        expect(harness.api.candidateError()).toBe("Backend unavailable");
        expect(harness.api.candidates()).toEqual([]);
        expect(harness.api.error()).toBeUndefined();

        // 2. Retry clears candidateError and populates candidates on success.
        const retryChoose = harness.api.startChoosing(calRow);
        expect(harness.api.candidateError()).toBeUndefined();
        expect(harness.api.loading()).toBe(true);
        pendingFetches[1]!.resolve({
          candidates: [
            {
              interfaceId: "iface_cal_1",
              providerCapsuleId: "cap_cal",
              providerCapsuleName: "Calendar",
              interfaceName: "Primary",
            },
          ],
          generation: 3,
        });
        await retryChoose;
        expect(harness.api.loading()).toBe(false);
        expect(harness.api.candidateError()).toBeUndefined();
        expect(harness.api.candidates()).toHaveLength(1);
        expect(harness.api.choice()).toBe("iface_cal_1");

        // 3. Clicking Cancel during a slow fetch unlocks immediately and drops late rejection.
        const slowChoose = harness.api.startChoosing(calRow);
        expect(harness.api.loading()).toBe(true);
        expect(pendingFetches[2]!.isCurrent()).toBe(true);
        harness.api.cancelChoosing();
        expect(harness.api.editing()).toBeUndefined();
        expect(harness.api.loading()).toBe(false);
        expect(harness.api.candidateError()).toBeUndefined();
        expect(pendingFetches[2]!.isCurrent()).toBe(false);

        // Immediately start choosing a second row before the cancelled fetch settles.
        const secondChoose = harness.api.startChoosing(mailRow);
        expect(harness.api.editing()).toBe("cap_consumer:mail");
        expect(harness.api.loading()).toBe(true);
        expect(pendingFetches[3]!.isCurrent()).toBe(true);

        // Late rejection from the cancelled first fetch must NOT show an alert or clear row 2's loading.
        pendingFetches[2]!.reject(new Error("Stale timeout"));
        await slowChoose;
        expect(harness.api.loading()).toBe(true);
        expect(harness.api.candidateError()).toBeUndefined();
        expect(harness.api.error()).toBeUndefined();
        expect(harness.api.editing()).toBe("cap_consumer:mail");

        // Second row resolves cleanly.
        pendingFetches[3]!.resolve({ candidates: [], generation: 4 });
        await secondChoose;
        expect(harness.api.loading()).toBe(false);
        expect(harness.api.candidateError()).toBeUndefined();
        expect(harness.api.candidates()).toEqual([]);

        // 4. Starting another choose while one is in flight aborts the prior attempt.
        const overlapFirst = harness.api.startChoosing(calRow);
        expect(pendingFetches[4]!.isCurrent()).toBe(true);
        const overlapSecond = harness.api.startChoosing(mailRow);
        expect(pendingFetches[4]!.isCurrent()).toBe(false);
        expect(pendingFetches[5]!.isCurrent()).toBe(true);
        pendingFetches[4]!.reject(new Error("Superseded"));
        await overlapFirst;
        expect(harness.api.loading()).toBe(true);
        expect(harness.api.candidateError()).toBeUndefined();
        pendingFetches[5]!.resolve({ candidates: [], generation: 5 });
        await overlapSecond;
        expect(harness.api.loading()).toBe(false);
      } finally {
        harness.dispose();
      }
    });
  });

  describe("Wave 4.3: AppReAdoptionInputs scope reset and reactive completedPlanId", () => {
    const formSource = between(
      read("views/app/AppReAdoptionInputs.tsx"),
      "  const [context, setContext]",
      "\n  const renderVariable =",
    );

    async function createReactiveController(solid: SolidModule) {
      let dispose!: () => void;
      const harness = solid.createRoot((cleanup) => {
        dispose = cleanup;
        const [capsuleId, setCapsuleId] = solid.createSignal("capsule_a");
        const [revisionPlanId, setRevisionPlanId] = solid.createSignal("revision_1");
        const [principalId, setPrincipalId] = solid.createSignal<string | undefined>("person_a");
        const [busy, setBusy] = solid.createSignal(false);
        let onChangedCount = 0;
        let reviewError: string | undefined;

        const props = {
          get capsuleId() { return capsuleId(); },
          get revisionPlanId() { return revisionPlanId(); },
          get principalId() { return principalId(); },
          get busy() { return busy(); },
          // Deliberately keep props.busy constant false to prove reactivity does not rely on props.busy.
          onReview: async (create: (isCurrent: () => boolean) => Promise<string>) => {
            reviewError = undefined;
            try {
              await create(() => true);
            } catch (cause) {
              // Caller (AppManageWorkspace) owns submission errors in one place.
              reviewError = cause instanceof Error ? cause.message : "fixture error";
            }
          },
          onChanged: () => { onChangedCount += 1; },
        };

        const controller = new Function(
          "props",
          "createEffect",
          "createSignal",
          "on",
          "onCleanup",
          "getCapsuleInstallConfigReAdoptionContext",
          "friendlyError",
          "t",
          "buildReAdoptionInputs",
          "buildReAdoptionModuleSecrets",
          "prepareSecretRevisionInputs",
          "randomUuid",
          "initialReAdoptionDrafts",
          "createReAdoptionPlanSubmission",
          "ControlApiError",
          "reAdoptionRevisionFromError",
          `${transpile(formSource)}; return { read, submit, edit, context, currentContext, drafts, operation, canReplace, completedPlanId, error, reading, locked, canRead };`,
        )(
          props,
          solid.createEffect,
          solid.createSignal,
          solid.on,
          solid.onCleanup,
          getCapsuleInstallConfigReAdoptionContext,
          (cause: unknown) => ({ message: cause instanceof Error ? cause.message : "fixture error" }),
          (key: string) => key,
          buildReAdoptionInputs,
          buildReAdoptionModuleSecrets,
          prepareSecretRevisionInputs,
          () => crypto.randomUUID(),
          initialReAdoptionDrafts,
          createReAdoptionPlanSubmission,
          ControlApiError,
          reAdoptionRevisionFromError,
        );

        const canReadHistory: boolean[] = [];
        const submitDisabledHistory: boolean[] = [];
        solid.createEffect(() => {
          canReadHistory.push(Boolean(controller.canRead()));
        });
        solid.createEffect(() => {
          submitDisabledHistory.push(
            Boolean(props.busy || controller.reading() || controller.completedPlanId()),
          );
        });

        return {
          controller,
          setCapsuleId,
          setRevisionPlanId,
          setPrincipalId,
          setBusy,
          canReadHistory,
          submitDisabledHistory,
          onChangedCount: () => onChangedCount,
          reviewError: () => reviewError,
        };
      });
      return { ...harness, dispose };
    }

    test("changing revisionPlanId, capsuleId, or principalId clears stale operation, canReplace, completedPlanId, and error", async () => {
      const solid = await loadSolid();
      const state = await createReactiveController(solid);

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "GET") {
          const url = new URL(String(input), "http://localhost");
          const capsuleMatch = url.pathname.match(/\/capsules\/([^/]+)\//u);
          const capsuleId = capsuleMatch?.[1] ?? "capsule_a";
          const revisionPlanId = url.searchParams.get("revisionPlanId") ?? "revision_1";
          return json({
            installConfigReAdoptionContext: {
              ...reAdoptionContext(),
              capsuleId,
              revisionPlanId,
            },
          });
        }
        // Uncertain 500 failure locks operation with canReplace=false and sets error.
        return json({ error: { code: "internal", message: "Uncertain write failure" } }, 500);
      }) as typeof fetch;

      try {
        await state.controller.read();
        state.controller.edit("release_note", { mode: "set", text: "v2-note" });
        await state.controller.submit();

        expect(state.controller.operation()).toBeDefined();
        expect(state.controller.canReplace()).toBe(false);
        expect(state.controller.error()).toBeUndefined();
        expect(state.reviewError()).toBeDefined();
        expect(state.controller.canRead()).toBe(false);

        // Changing revisionPlanId resets stale state and immediately re-enables Read.
        state.setRevisionPlanId("revision_2");
        expect(state.controller.operation()).toBeUndefined();
        expect(state.controller.canReplace()).toBe(false);
        expect(state.controller.completedPlanId()).toBeUndefined();
        expect(state.controller.error()).toBeUndefined();
        expect(state.controller.canRead()).toBe(true);

        // Repeat with capsuleId change.
        await state.controller.read();
        state.controller.edit("release_note", { mode: "set", text: "v2-note" });
        await state.controller.submit();
        expect(state.controller.canRead()).toBe(false);
        state.setCapsuleId("capsule_b");
        expect(state.controller.operation()).toBeUndefined();
        expect(state.controller.error()).toBeUndefined();
        expect(state.controller.canRead()).toBe(true);

        // Repeat with principalId change.
        await state.controller.read();
        state.controller.edit("release_note", { mode: "set", text: "v2-note" });
        await state.controller.submit();
        expect(state.controller.canRead()).toBe(false);
        state.setPrincipalId("person_b");
        expect(state.controller.operation()).toBeUndefined();
        expect(state.controller.error()).toBeUndefined();
        expect(state.controller.canRead()).toBe(true);
      } finally {
        state.dispose();
      }
    });

    test("completedPlanId signal updates canRead() and submit disabled reactively without external props.busy toggles", async () => {
      const solid = await loadSolid();
      const state = await createReactiveController(solid);

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = String(input);
        if ((init?.method ?? "GET") === "GET") {
          const url = new URL(path, "http://localhost");
          return json({
            installConfigReAdoptionContext: {
              ...reAdoptionContext(),
              revisionPlanId: url.searchParams.get("revisionPlanId") ?? "revision_1",
            },
          });
        }
        if (path.endsWith("/install-config-re-adoptions")) {
          return json({
            capsule: {
              id: "capsule_a",
              installConfigId: "config_target",
              currentStateGeneration: 4,
              currentStateVersionId: "state_four",
            },
            installConfigReAdoption: {
              sourceSnapshotId: "snapshot_two",
              targetInstallConfigId: "config_target",
            },
          });
        }
        if (path.endsWith("/revision-plans")) {
          return json(
            {
              nextAction: "review_run",
              revisionPlan: {
                id: "revision_new",
                operation: "revision",
                capsuleId: "capsule_a",
                sourceId: "source_a",
                phase: "review_ready",
                planRunId: "plan_target_42",
                sourceSnapshotId: "snapshot_two",
                revision: {
                  targetRef: "release/v2",
                  base: {
                    installConfigId: "config_target",
                    capsuleStateGeneration: 4,
                    capsuleStateVersionId: "state_four",
                  },
                },
              },
            },
            201,
          );
        }
        throw new Error(`unexpected fetch: ${path}`);
      }) as typeof fetch;

      try {
        await state.controller.read();
        state.controller.edit("release_note", { mode: "set", text: "ready" });
        expect(state.controller.completedPlanId()).toBeUndefined();

        // props.busy stays false throughout; reactive observers must still fire on completion.
        await state.controller.submit();
        expect(state.controller.completedPlanId()).toBe("plan_target_42");
        expect(state.controller.canRead()).toBe(true);
        expect(state.canReadHistory.at(-1)).toBe(true);
        expect(state.submitDisabledHistory.at(-1)).toBe(true);
        expect(state.onChangedCount()).toBe(1);

        // Explicit reread in the same scope clears completedPlanId so submit is re-enabled.
        await state.controller.read();
        expect(state.controller.completedPlanId()).toBeUndefined();
        expect(state.submitDisabledHistory.at(-1)).toBe(false);
      } finally {
        state.dispose();
      }
    });
  });

  describe("Wave 4.4: App Page real-browser layout guards (app-ui.tsx & app-page.css)", () => {
    const uiSource = read("views/app/app-ui.tsx");
    const cssSource = read("views/app/app-page.css");
    const panesCssSource = read("views/app/app-page-panes.css");

    test("OpenAppButton wraps primary CTA text in .ap-open-cta with nowrap and caps .ap-open-name and .ap-header", () => {
      expect(uiSource).toContain('<span class="ap-open-cta">');
      expect(uiSource).toContain('<span class="ap-open-name">');
      expect(cssSource).toMatch(
        /\.ap-open-cta\s*\{[^}]*flex:\s*none;[^}]*white-space:\s*nowrap;[^}]*max-width:\s*calc\(100%\s*-\s*16px\s*-\s*var\(--tg-s-2\)\);[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/u,
      );
      expect(cssSource).toMatch(
        /\.ap-open-name\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*14rem;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/u,
      );
      expect(cssSource).toMatch(/\.ap-open\s*\{[^}]*max-width:\s*min\(100%,\s*20rem\);/u);
      expect(cssSource).toMatch(/\.ap-header\s*\{[^}]*fit-content\(min\(44%,\s*20rem\)\)/u);
    });

    test("#sharing grids, member rows, and section form controls prevent horizontal blowout", () => {
      expect(cssSource).toMatch(/\.ap-page\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/u);
      expect(cssSource).toMatch(/\.ap-section\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/u);
      expect(panesCssSource).toMatch(
        /\.ap-section\s+:is\([^)]*input[^)]*select[^)]*textarea[^)]*\)\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/u,
      );
      expect(panesCssSource).toMatch(/\.ap-sharing-form\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);[^}]*min-width:\s*0;/u);
      expect(panesCssSource).toMatch(
        /\.ap-sharing-members\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);[^}]*min-width:\s*0;[^}]*overflow-wrap:\s*anywhere;/u,
      );
      expect(panesCssSource).toMatch(/\.ap-sharing-members li\s*\{[^}]*min-width:\s*0;[^}]*overflow-wrap:\s*anywhere;/u);
      expect(panesCssSource).toMatch(/\.ap-sharing-members li > span\s*\{[^}]*min-width:\s*0;[^}]*overflow-wrap:\s*anywhere;/u);
    });

    test("overview menu rows keep .ap-menu-label unbroken on desktop and stack .ap-menu-detail cleanly on narrow widths", () => {
      expect(cssSource).toMatch(/\.ap-menu-label\s*\{[^}]*flex:\s*1 0 auto;[^}]*min-width:\s*max-content;/u);
      const narrowBlock = cssSource.slice(
        cssSource.indexOf("@media (max-width: 39.99rem)"),
        cssSource.indexOf("@container dashboard-shell"),
      );
      const containerBlock = cssSource.slice(cssSource.indexOf("@container dashboard-shell"));
      for (const block of [narrowBlock, containerBlock]) {
        expect(block).toMatch(/\.ap-menu-row\s*\{[^}]*display:\s*grid;[^}]*minmax\(0,\s*1fr\)/u);
        expect(block).toMatch(/\.ap-menu-label\s*\{[^}]*grid-column:\s*2;[^}]*grid-row:\s*1;/u);
        expect(block).toMatch(/\.ap-menu-detail\s*\{[^}]*grid-column:\s*2;[^}]*grid-row:\s*2;[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;/u);
      }
    });
  });
}
