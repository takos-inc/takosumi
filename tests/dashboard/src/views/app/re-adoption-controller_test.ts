import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { chunkLoadErrorMessage, isChunkLoadError } from "../../../../../dashboard/src/lib/chunk-error.ts";
import { ControlApiError, getCapsuleApp, getCapsuleInstallConfigReAdoptionContext, isRevisionAlreadyCurrent } from "../../../../../dashboard/src/lib/control-api.ts";
import { buildReAdoptionInputs, buildReAdoptionModuleSecrets, initialReAdoptionDrafts, prepareSecretRevisionInputs, reAdoptionRevisionFromError } from "../../../../../dashboard/src/lib/re-adoption-inputs.ts";
import { createReAdoptionPlanSubmission } from "../../../../../dashboard/src/lib/re-adoption-plan.ts";
import { AppExecutionReviewCancelled } from "../../../../../dashboard/src/lib/app-execution-review.ts";
import { reAdoptionContext } from "../../../fixtures/re-adoption-context.ts";
import { randomUuid } from "../../../../../dashboard/src/lib/random-uuid.ts";

const root = new URL("../../../../../", import.meta.url);
// Resolve the UI's declared dependency from its own package, not root deps.
const { createEffect, createRoot, createSignal, on, onCleanup } = createRequire(new URL("dashboard/package.json", root))("solid-js");
const page = readFileSync(new URL("dashboard/src/views/app/AppManageWorkspace.tsx", root), "utf8");
const form = readFileSync(new URL("dashboard/src/views/app/AppReAdoptionInputs.tsx", root), "utf8");
function between(source: string, start: string, end: string) {
  const from = source.indexOf(start), to = source.indexOf(end, from);
  if (from < 0 || to < 0) throw new Error("actual controller boundary changed");
  return source.slice(from, to);
}
const transpile = (source: string) => new Bun.Transpiler({ loader: "ts", target: "bun" }).transformSync(source);
const startSource = between(page, "  const startReview = async (", "\n  // After a review ends");
const pageOwnership = between(page, "  const ownsPage = ", "\n  const capsuleId = ");
const formSource = between(form, "  const [context, setContext]", "\n  type ReAdoptionVariable");
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function controllers() {
  let target: string | undefined, review: { planRunId: string } | undefined;
  let starting: unknown;
  const scope = { capsuleId: "capsule_a", revisionPlanId: "revision_failed" as string | undefined, target: undefined as "current" | undefined, principalId: "person_a", busy: false };
  const startReview = new Function("capsuleId", "capsule", "props", "reviewBusy", "appRole", "isOwner", "setStarting", "setSectionError", "setNotice", "setReview", "setReAdoptionRevisionId", "reAdoptionRevisionFromError", "isRevisionAlreadyCurrent", "isChunkLoadError", "chunkLoadErrorMessage", "friendlyError", "t", "queueMicrotask", "disposed", "ControlApiError", "refetchApp", "reviewScopeEpoch", "starting", "review", "setReservedReviewCheck", "setPendingRevision", "setRevisionReadback", "AppExecutionReviewCancelled", `${transpile(pageOwnership + startSource)}; return startReview;`)(
    () => scope.capsuleId, () => ({ sourceId: "source_a" }), scope, () => scope.busy, () => "owner", () => true,
    (value: unknown) => { starting = value; scope.busy = value !== undefined; }, () => {}, () => {},
    (value: { planRunId: string }) => { review = value; }, (value: string) => { target = value; },
    reAdoptionRevisionFromError, isRevisionAlreadyCurrent, isChunkLoadError, chunkLoadErrorMessage, () => ({ message: "fixture error" }), (key: string) => key, () => {},
    false, ControlApiError, () => getCapsuleApp(scope.capsuleId), 0, () => starting, () => review,
    () => {}, () => {}, (value: unknown) => expect(value).toBeUndefined(), AppExecutionReviewCancelled,
  ) as (section: string, purpose: string, create: () => Promise<string>) => Promise<void>;
  let dispose!: () => void;
  const formProps = {
    get capsuleId() { return scope.capsuleId; }, get revisionPlanId() { return scope.revisionPlanId; }, get target() { return scope.target; },
    get principalId() { return scope.principalId; }, get busy() { return scope.busy; },
    onReview: (create: () => Promise<string>) => startReview("version", "update", create), onChanged() {},
  };
  const controller = createRoot((cleanup: () => void) => {
    dispose = cleanup;
    return new Function("props", "createEffect", "createSignal", "on", "onCleanup", "getCapsuleInstallConfigReAdoptionContext", "friendlyError", "t", "buildReAdoptionInputs", "buildReAdoptionModuleSecrets", "initialReAdoptionDrafts", "prepareSecretRevisionInputs", "randomUuid", "createReAdoptionPlanSubmission", "ControlApiError", "reAdoptionRevisionFromError", `${transpile(formSource)}; return { read, submit, edit, editModuleSecret, toggleModuleSecretReplacement, context, currentContext, drafts, moduleSecretDrafts, replaceModuleSecrets, setReplaceModuleSecrets, operation, canRead };`)(
      formProps, createEffect, createSignal, on, onCleanup, getCapsuleInstallConfigReAdoptionContext, () => ({ message: "fixture error" }), (key: string) => key,
      buildReAdoptionInputs, buildReAdoptionModuleSecrets, initialReAdoptionDrafts, prepareSecretRevisionInputs, randomUuid, createReAdoptionPlanSubmission, ControlApiError, reAdoptionRevisionFromError,
    );
  });
  return { scope, startReview, controller, target: () => target, review: () => review, dispose };
}

function failedTarget() {
  return { nextAction: "failed", revisionPlan: { id: "revision_failed", operation: "revision", capsuleId: "capsule_a", sourceId: "source_a",
    phase: "failed", sourceSnapshotId: "snapshot_two", revision: { targetRef: "release/v2" } } };
}
function adoption() {
  return { capsule: { id: "capsule_a", installConfigId: "config_target", currentStateGeneration: 4, currentStateVersionId: "state_four" },
    installConfigReAdoption: { sourceSnapshotId: "snapshot_two", targetInstallConfigId: "config_target" } };
}
function planned() {
  return { nextAction: "review_run", revisionPlan: { id: "revision_new", operation: "revision", capsuleId: "capsule_a", sourceId: "source_a",
    phase: "review_ready", planRunId: "plan_target", sourceSnapshotId: "snapshot_two", revision: { targetRef: "release/v2",
      base: { installConfigId: "config_target", capsuleStateGeneration: 4, capsuleStateVersionId: "state_four" } } } };
}

test("actual page failure opens target inputs and explicit form submission reaches only the matching Plan review", async () => {
  const state = controllers();
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input), method = init?.method ?? "GET";
    calls.push({ path, method, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (method === "GET") return json({ installConfigReAdoptionContext: reAdoptionContext() });
    if (path.endsWith("/install-config-re-adoptions")) return json(adoption());
    if (path.endsWith("/revision-plans")) return json(planned(), 201);
    throw new Error("unexpected request");
  }) as typeof fetch;
  try {
    await state.startReview("version", "update", async () => { throw new ControlApiError(409, "plan_run_failed", "fixture", failedTarget()); });
    expect(state.target()).toBe("revision_failed");
    expect(state.review()).toBeUndefined();
    expect(page).toContain("const target = reAdoptionRevisionFromError(cause, forCapsule, capsule()?.sourceId)");
    expect(page).toContain("<AppReAdoptionInputs");
    expect(page).toContain('onReview={(create, privateInput) => startReview("version", "update", create, {');
    expect(page).toContain('when={isOwner() && view().hasModuleSecrets === true}');
    await state.controller.read();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.path).toBe("/api/v1/capsules/capsule_a/install-config-re-adoption-context?revisionPlanId=revision_failed");
    await state.controller.submit();
    expect(calls).toHaveLength(1); // required field is still unanswered
    state.controller.edit("release_note", { mode: "set", text: "fixture-note" });
    await state.controller.submit();
    expect(state.review()?.planRunId).toBe("plan_target");
    expect(calls[1]!.body).toEqual({ revisionPlanId: "revision_failed", baseInstallConfigId: "generic_service", sourceSnapshotId: "snapshot_two", reason: "Review declared target user inputs",
      reviewedUserVariables: { release_note: "fixture-note", optional_flag: false, empty_value: "", json_value: null }, expected: { authorityGuard: "fixture-current-guard" } });
    expect(calls[2]!.body).toEqual({ ref: "release/v2" });
    expect(calls).toHaveLength(3);
    expect(calls.some(call => /\/(apply|approve)$/.test(call.path))).toBe(false);
  } finally { state.dispose(); }
});

test("actual form drops a late context for another person and never automatically sends an answer", async () => {
  const state = controllers();
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  globalThis.fetch = (async () => { calls++; await ready; return json({ installConfigReAdoptionContext: reAdoptionContext() }); }) as typeof fetch;
  try {
    const read = state.controller.read();
    state.scope.principalId = "person_b";
    release(); await read;
    expect(state.controller.context()).toBeUndefined();
    expect(state.controller.canRead()).toBe(true);
    await state.controller.submit();
    expect(calls).toBe(1);
  } finally { state.dispose(); }
});

test("only a structured failed same-app source revision can open the input context", () => {
  const body = failedTarget();
  expect(reAdoptionRevisionFromError(new ControlApiError(409, "plan_run_failed", "fixture", body), "capsule_a", "source_a")).toBe("revision_failed");
  for (const bad of [
    { ...body, revisionPlan: { ...body.revisionPlan, operation: "install" } },
    { ...body, revisionPlan: { ...body.revisionPlan, capsuleId: "capsule_b" } },
    { ...body, revisionPlan: { ...body.revisionPlan, sourceId: "source_b" } },
    { ...body, revisionPlan: { ...body.revisionPlan, sourceSnapshotId: undefined } },
    { ...body, revisionPlan: { ...body.revisionPlan, id: "" } },
    { ...body, revisionPlan: { ...body.revisionPlan, phase: "planning" } },
    { message: "revision_failed" },
  ]) expect(reAdoptionRevisionFromError(new ControlApiError(409, "plan_run_failed", "fixture", bad), "capsule_a", "source_a")).toBeUndefined();
  expect(reAdoptionRevisionFromError(new Error("revision_failed"), "capsule_a", "source_a")).toBeUndefined();
  const protectedInputs = { nextAction: "none", revisionPlan: { ...body.revisionPlan, phase: "failed",
    diagnostic: { code: "revision_protected_input_required" } } };
  expect(reAdoptionRevisionFromError(new ControlApiError(409, "revision_protected_input_required", "fixture", protectedInputs),
    "capsule_a", "source_a")).toBe("revision_failed");
  for (const nextAction of ["review_run", "reconcile", undefined]) {
    const malformed = { ...protectedInputs, nextAction };
    expect(reAdoptionRevisionFromError(new ControlApiError(409, "revision_protected_input_required", "fixture", malformed),
      "capsule_a", "source_a")).toBeUndefined();
  }
  for (const code of ["revision_protected_input_changed", "capsule_update_held"]) {
    expect(reAdoptionRevisionFromError(new ControlApiError(409, code, "fixture", protectedInputs),
      "capsule_a", "source_a")).toBeUndefined();
  }
});

test("an up-to-date notice opens target inputs only with retained compatibility evidence", () => {
  const body = { ...failedTarget(), nextAction: "none" };
  const error = (compatibilityReportId?: string) => new ControlApiError(
    409, "revision_already_current", "fixture",
    { ...body, revisionPlan: { ...body.revisionPlan, compatibilityReportId } },
  );
  expect(reAdoptionRevisionFromError(error(), "capsule_a", "source_a")).toBeUndefined();
  expect(reAdoptionRevisionFromError(error("report_applied"), "capsule_a", "source_a")).toBe("revision_failed");
});

test("actual form permits reread only for closed no-rebind outcomes and retains uncertain answers", async () => {
  for (const reason of ["capsule_install_config_rebind_conflict", "capsule_install_config_rebind_busy", "activity_failed", undefined]) {
    const state = controllers();
    const posts: Array<{ key: string | null; body: string }> = [];
    let reads = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "GET") {
        reads++;
        return json({ installConfigReAdoptionContext: reAdoptionContext() });
      }
      posts.push({ key: new Headers(init?.headers).get("idempotency-key"), body: String(init?.body) });
      return json({ error: { code: "failed_precondition", message: "fixture rejected", details: { ...(reason ? { reason } : {}) } } }, 409);
    }) as typeof fetch;
    try {
      await state.controller.read();
      state.controller.edit("release_note", { mode: "set", text: "fixture-note" });
      await state.controller.submit();
      const closed = reason === "capsule_install_config_rebind_conflict" || reason === "capsule_install_config_rebind_busy";
      expect(Boolean(state.controller.canRead())).toBe(closed);
      const original = state.controller.operation();
      await state.controller.read();
      expect(reads).toBe(closed ? 2 : 1);
      if (closed) expect(state.controller.operation()).toBeUndefined();
      else {
        expect(state.controller.operation()).toBe(original);
        state.controller.edit("release_note", { mode: "set", text: "must-not-replace" });
        await state.controller.submit();
        expect(posts).toHaveLength(2);
        expect(posts[1]).toEqual(posts[0]);
      }
    } finally { state.dispose(); }
  }
});

test("a moved named ref never opens its different Plan and needs an explicit target reread", async () => {
  const state = controllers();
  let calls = 0;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls++;
    if ((init?.method ?? "GET") === "GET") {
      const context = reAdoptionContext();
      if (calls > 3) { context.revisionPlanId = "revision_new"; context.sourceSnapshotId = "snapshot_moved"; }
      return json({ installConfigReAdoptionContext: context });
    }
    if (calls === 2) return json(adoption());
    const result = planned();
    result.revisionPlan.sourceSnapshotId = "snapshot_moved";
    return json(result);
  }) as typeof fetch;
  try {
    await state.controller.read();
    state.controller.edit("release_note", { mode: "set", text: "fixture-note" });
    await state.controller.submit();
    expect(state.review()).toBeUndefined();
    expect(state.target()).toBe("revision_new");
    expect(state.controller.operation().adoptionAcknowledged()).toBe(true);
    expect(Boolean(state.controller.canRead())).toBe(true);
    expect(calls).toBe(3);
    state.scope.revisionPlanId = state.target()!;
    await state.controller.read();
    expect(state.controller.context().sourceSnapshotId).toBe("snapshot_moved");
    expect(state.controller.operation()).toBeUndefined();
    expect(calls).toBe(4);
  } finally { state.dispose(); }
});

test("a read context cannot supply another person's explicit answer", async () => {
  const state = controllers();
  let calls = 0;
  globalThis.fetch = (async () => { calls++; return json({ installConfigReAdoptionContext: reAdoptionContext() }); }) as typeof fetch;
  try {
    await state.controller.read();
    state.controller.edit("release_note", { mode: "set", text: "fixture-note" });
    state.scope.principalId = "person_b";
    expect(state.controller.currentContext()).toBeUndefined();
    await state.controller.submit();
    expect(calls).toBe(1);
  } finally { state.dispose(); }
});

type SolidModule = typeof import("solid-js");

async function reactiveControllers(
  overrides: {
    readonly createSubmission?: typeof createReAdoptionPlanSubmission;
  } = {},
) {
  const solid = (await import(
    new URL("dashboard/node_modules/solid-js/dist/solid.js", root).href
  )) as unknown as SolidModule;
  let dispose!: () => void;
  let changedCount = 0;
  let reviewError: string | undefined;
  const harness = solid.createRoot((cleanup) => {
    dispose = cleanup;
    const [capsuleId, setCapsuleId] = solid.createSignal("capsule_a");
    const [revisionPlanId, setRevisionPlanId] = solid.createSignal<string | undefined>("revision_failed");
    const [target, setTarget] = solid.createSignal<"current" | undefined>();
    const [principalId, setPrincipalId] = solid.createSignal<string | undefined>("person_a");
    const [busy, setBusy] = solid.createSignal(false);
    let reviewEpoch = 0;
    const formProps = {
      get capsuleId() { return capsuleId(); },
      get revisionPlanId() { return revisionPlanId(); },
      get target() { return target(); },
      get principalId() { return principalId(); },
      get busy() { return busy(); },
      onReview: async (create: (isCurrent: () => boolean) => Promise<string>) => {
        const epoch = ++reviewEpoch;
        const forCapsule = capsuleId();
        const forRevision = revisionPlanId();
        const forTarget = target();
        const forPrincipal = principalId();
        const isCurrent = () =>
          reviewEpoch === epoch &&
          capsuleId() === forCapsule &&
          revisionPlanId() === forRevision &&
          target() === forTarget &&
          principalId() === forPrincipal;
        reviewError = undefined;
        try {
          await create(isCurrent);
        } catch (cause) {
          if (isCurrent()) reviewError = cause instanceof Error ? cause.message : "fixture error";
        }
      },
      onChanged() { changedCount += 1; },
    };
    const controller = new Function(
      "props", "createEffect", "createSignal", "on", "onCleanup",
      "getCapsuleInstallConfigReAdoptionContext", "friendlyError", "t",
      "buildReAdoptionInputs", "buildReAdoptionModuleSecrets", "initialReAdoptionDrafts", "prepareSecretRevisionInputs", "randomUuid", "createReAdoptionPlanSubmission",
      "ControlApiError", "reAdoptionRevisionFromError",
      `${transpile(formSource)}; return { read, submit, edit, editModuleSecret, toggleModuleSecretReplacement, context, currentContext, drafts, moduleSecretDrafts, replaceModuleSecrets, setReplaceModuleSecrets, operation, canRead, canReplace, completedPlanId, error, reading };`,
    )(
      formProps, solid.createEffect, solid.createSignal, solid.on, solid.onCleanup,
      getCapsuleInstallConfigReAdoptionContext,
      (cause: unknown) => ({ message: cause instanceof Error ? cause.message : "fixture error" }),
      (key: string) => key,
      buildReAdoptionInputs, buildReAdoptionModuleSecrets, initialReAdoptionDrafts, prepareSecretRevisionInputs, randomUuid,
      overrides.createSubmission ?? createReAdoptionPlanSubmission,
      ControlApiError, reAdoptionRevisionFromError,
    );
    return { controller, setCapsuleId, setRevisionPlanId, setTarget, setPrincipalId, setBusy, changedCount: () => changedCount, reviewError: () => reviewError };
  });
  return { ...harness, dispose };
}

test("scope round-trip A -> B -> A clears stale context/drafts and fences slow reads from before the switch", async () => {
  const state = await reactiveControllers();
  const posts: string[] = [];
  let getCount = 0;
  let releaseSlowSuccess!: () => void;
  const slowSuccessReady = new Promise<void>((resolve) => { releaseSlowSuccess = resolve; });
  let releaseSlowWhilePending!: () => void;
  const slowWhilePendingReady = new Promise<void>((resolve) => { releaseSlowWhilePending = resolve; });
  let releasePendingRead2!: () => void;
  const pendingRead2Ready = new Promise<void>((resolve) => { releasePendingRead2 = resolve; });
  let releaseSlowFailure!: () => void;
  const slowFailureReady = new Promise<void>((resolve) => { releaseSlowFailure = resolve; });

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      posts.push(String(input));
      return json({ error: { code: "internal", message: "uncertain write failure" } }, 500);
    }
    getCount += 1;
    if (getCount === 1) {
      return json({ installConfigReAdoptionContext: { ...reAdoptionContext(), authorityGuard: "guard_stale_a" } });
    }
    if (getCount === 2) {
      await slowSuccessReady;
      return json({ installConfigReAdoptionContext: { ...reAdoptionContext(), authorityGuard: "guard_late_read1", resolvedCommit: "commit_stale" } });
    }
    if (getCount === 3) {
      return json({ installConfigReAdoptionContext: { ...reAdoptionContext(), authorityGuard: "guard_fresh_read2", resolvedCommit: "commit_fresh" } });
    }
    if (getCount === 4) {
      await slowWhilePendingReady;
      return json({ installConfigReAdoptionContext: { ...reAdoptionContext(), authorityGuard: "guard_late_overlap" } });
    }
    if (getCount === 5) {
      await pendingRead2Ready;
      return json({ installConfigReAdoptionContext: { ...reAdoptionContext(), authorityGuard: "guard_overlap_winner" } });
    }
    if (getCount === 6) {
      await slowFailureReady;
      return json({ error: { code: "internal", message: "stale read1 failure" } }, 500);
    }
    return json({ installConfigReAdoptionContext: { ...reAdoptionContext(), authorityGuard: "guard_after_failure" } });
  }) as typeof fetch;

  try {
    // 1. Read & edit in scope A, lock operation via an uncertain 500 failure, then round-trip A -> B -> A.
    await state.controller.read();
    state.controller.edit("release_note", { mode: "set", text: "stale-note" });
    await state.controller.submit();
    expect(posts).toHaveLength(1);
    expect(state.controller.operation()).toBeDefined();
    expect(state.controller.currentContext()?.authorityGuard).toBe("guard_stale_a");

    state.setRevisionPlanId("revision_b");
    state.setRevisionPlanId("revision_failed");
    expect(state.controller.context()).toBeUndefined();
    expect(state.controller.currentContext()).toBeUndefined();
    expect(state.controller.drafts()).toEqual({});
    expect(state.controller.operation()).toBeUndefined();
    expect(state.controller.error()).toBeUndefined();
    expect(state.controller.canRead()).toBe(true);

    // Returning to A must not resurrect stale context/authorityGuard for a fresh unlocked submit.
    await state.controller.submit();
    expect(posts).toHaveLength(1);

    // 2. Slow Read #1 started before A -> B -> A settling AFTER Read #2 completes cannot overwrite Read #2's state or drafts.
    const slowRead1 = state.controller.read();
    state.setRevisionPlanId("revision_b");
    state.setRevisionPlanId("revision_failed");
    expect(state.controller.reading()).toBe(false);
    expect(state.controller.canRead()).toBe(true);

    await state.controller.read();
    expect(state.controller.currentContext()?.authorityGuard).toBe("guard_fresh_read2");
    expect(state.controller.currentContext()?.resolvedCommit).toBe("commit_fresh");
    state.controller.edit("release_note", { mode: "set", text: "fresh-note" });

    releaseSlowSuccess();
    await slowRead1;
    expect(state.controller.currentContext()?.authorityGuard).toBe("guard_fresh_read2");
    expect(state.controller.currentContext()?.resolvedCommit).toBe("commit_fresh");
    expect(state.controller.drafts().release_note?.text).toBe("fresh-note");
    expect(state.controller.error()).toBeUndefined();
    expect(state.controller.reading()).toBe(false);

    // 3. Slow Read #1 settling while Read #2 is still in flight must not clear reading() or inject stale context.
    const overlappingRead1 = state.controller.read();
    state.setRevisionPlanId("revision_b");
    state.setRevisionPlanId("revision_failed");
    const pendingRead2 = state.controller.read();
    expect(state.controller.reading()).toBe(true);
    releaseSlowWhilePending();
    await overlappingRead1;
    expect(state.controller.reading()).toBe(true);
    expect(state.controller.context()).toBeUndefined();
    releasePendingRead2();
    await pendingRead2;
    expect(state.controller.reading()).toBe(false);
    expect(state.controller.currentContext()?.authorityGuard).toBe("guard_overlap_winner");

    // 4. Slow failing Read #1 from before A -> B -> A cannot overwrite Read #2's healthy state with an error.
    const failingRead1 = state.controller.read();
    state.setRevisionPlanId("revision_b");
    state.setRevisionPlanId("revision_failed");
    await state.controller.read();
    expect(state.controller.currentContext()?.authorityGuard).toBe("guard_after_failure");
    expect(state.controller.error()).toBeUndefined();

    releaseSlowFailure();
    await failingRead1;
    expect(state.controller.error()).toBeUndefined();
    expect(state.controller.currentContext()?.authorityGuard).toBe("guard_after_failure");
    expect(state.controller.reading()).toBe(false);
  } finally {
    state.dispose();
  }
});

test("current owner secret rotation reads only on request and sends the complete secret set only with protected adoption", async () => {
  const state = await reactiveControllers();
  state.setRevisionPlanId(undefined);
  state.setTarget("current");
  const calls: Array<{ path: string; method: string; body?: unknown }> = [];
  const current = {
    ...reAdoptionContext(),
    target: "current" as const,
    revisionPlanId: undefined,
    variables: reAdoptionContext().variables.map(variable => ({
      ...variable,
      currentValue: { status: "present" as const,
        value: variable.name === "optional_flag" ? false : variable.name === "empty_value" ? "" :
          variable.name === "json_value" ? null : "saved-release-note" },
    })).concat([{ name: "private_inputs_version", type: "string" as const, required: false, sensitive: false as const,
      userEditable: true as const, advanced: true, format: "secret_revision",
      currentValue: { status: "present" as const, value: "generation-one" } }]),
    moduleSecretInputs: [
      { name: "admin_passcode", label: { en: "Admin passcode" } },
      { name: "service_token", label: { en: "Service token" } },
    ],
    moduleSecretInputRequired: false,
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input), method = init?.method ?? "GET";
    const call = { path, method, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) };
    calls.push(call);
    if (method === "GET") return json({ installConfigReAdoptionContext: current });
    if (path.endsWith("/install-config-re-adoptions")) return json(adoption());
    if (path.endsWith("/revision-plans")) return json(planned(), 201);
    throw new Error("unexpected request");
  }) as typeof fetch;
  try {
    expect(calls).toHaveLength(0); // No background request for a settings entry.
    await state.controller.read();
    expect(calls[0]!.path).toBe("/api/v1/capsules/capsule_a/install-config-re-adoption-context?target=current");
    await state.controller.submit();
    expect(calls).toHaveLength(1); // Keeping the sealed generation is the default.
    state.controller.toggleModuleSecretReplacement();
    state.controller.editModuleSecret("admin_passcode", "fixture-admin-passcode");
    state.controller.editModuleSecret("service_token", "fixture-service-token");
    const generatedRevision = state.controller.drafts().private_inputs_version?.text;
    expect(generatedRevision).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    await state.controller.submit();
    expect(state.reviewError()).toBeUndefined();
    expect(calls).toHaveLength(3);
    expect(calls[1]!.body).toMatchObject({
      reviewedUserVariables: { release_note: "saved-release-note", optional_flag: false, empty_value: "", json_value: null },
      moduleSecretValues: { admin_passcode: "fixture-admin-passcode", service_token: "fixture-service-token" },
    });
    expect((calls[1]!.body as { reviewedUserVariables: Record<string, unknown> }).reviewedUserVariables.private_inputs_version).toBe(generatedRevision);
    expect(JSON.stringify(calls[2]!.body)).not.toContain("fixture-admin-passcode");
    expect(state.controller.moduleSecretDrafts()).toEqual({});
  } finally { state.dispose(); }
});

test("private setting inputs are owner gated, masked, browser-memory-only, and reviewed without automatic Apply", () => {
  expect(page).toContain('when={isOwner() && view().hasModuleSecrets === true}');
  expect(page).toContain('target="current"');
  expect(form).toContain('type="password" autocomplete="new-password"');
  expect(form).not.toContain("localStorage");
  expect(form).not.toContain("sessionStorage");
  expect(form).toContain("moduleSecretValues: moduleSecrets.values");
  expect(form).toContain("props.onReview(async");
  expect(form).not.toContain("applyGitRevisionPlan");
});

test("scope round-trip A -> B -> A fences in-flight submit rejections and resolutions from before the switch", async () => {
  const defer = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    return { promise, resolve };
  };

  const state = await reactiveControllers();
  let adoptionPostCount = 0;
  let planPostCount = 0;
  const staleConflictStarted = defer();
  const staleConflictRelease = defer();
  const staleAbortStarted = defer();
  const staleAbortRelease = defer();
  const staleAdoptionStarted = defer();
  const staleAdoptionRelease = defer();

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    if (method === "GET") {
      return json({ installConfigReAdoptionContext: reAdoptionContext() });
    }
    if (path.endsWith("/install-config-re-adoptions")) {
      adoptionPostCount += 1;
      if (adoptionPostCount === 1) {
        staleConflictStarted.resolve();
        await staleConflictRelease.promise;
        return json({
          error: {
            code: "failed_precondition",
            message: "stale conflict error",
            details: { reason: "capsule_install_config_rebind_conflict" },
          },
        }, 409);
      }
      if (adoptionPostCount === 2) {
        return json({ error: { code: "internal", message: "fresh uncertain failure" } }, 500);
      }
      if (adoptionPostCount === 3) {
        staleAbortStarted.resolve();
        await staleAbortRelease.promise;
        throw Object.assign(new Error("stale abort"), { name: "AbortError" });
      }
      if (adoptionPostCount === 4) {
        return json(adoption());
      }
      if (adoptionPostCount === 5) {
        staleAdoptionStarted.resolve();
        await staleAdoptionRelease.promise;
        return json(adoption());
      }
      throw new Error(`unexpected adoption post #${adoptionPostCount}`);
    }
    if (path.endsWith("/revision-plans")) {
      planPostCount += 1;
      const result = planned();
      result.revisionPlan.planRunId = "plan_fresh";
      return json(result, 201);
    }
    throw new Error(`unexpected request: ${method} ${path}`);
  }) as typeof fetch;

  try {
    // 1. Stale submit rejecting with 409 capsule_install_config_rebind_conflict after A -> B -> A
    // must not unlock canReplace/canRead or overwrite the fresh Scope A error/state.
    await state.controller.read();
    state.controller.edit("release_note", { mode: "set", text: "stale-conflict-note" });
    const staleConflictSubmit = state.controller.submit();
    await staleConflictStarted.promise;

    state.setRevisionPlanId("revision_b");
    state.setRevisionPlanId("revision_failed");
    await state.controller.read();
    state.controller.edit("release_note", { mode: "set", text: "fresh-locked-note" });
    await state.controller.submit();
    const freshLockedOperation = state.controller.operation();
    expect(freshLockedOperation).toBeDefined();
    expect(state.controller.canReplace()).toBe(false);
    expect(state.controller.canRead()).toBe(false);
    expect(state.controller.error()).toBeUndefined();
    expect(state.reviewError()).toBe("fresh uncertain failure");
    expect(state.controller.completedPlanId()).toBeUndefined();
    expect(state.changedCount()).toBe(0);

    staleConflictRelease.resolve();
    await staleConflictSubmit;
    expect(state.controller.operation()).toBe(freshLockedOperation);
    expect(state.controller.canReplace()).toBe(false);
    expect(state.controller.canRead()).toBe(false);
    expect(state.controller.error()).toBeUndefined();
    expect(state.reviewError()).toBe("fresh uncertain failure");
    expect(state.controller.completedPlanId()).toBeUndefined();
    expect(state.changedCount()).toBe(0);

    // 2. Stale submit rejecting with AbortError after A -> B -> A must not clobber fresh completedPlanId,
    // unlock canReplace, stamp a stale error, or invoke onChanged.
    state.setRevisionPlanId("revision_b");
    state.setRevisionPlanId("revision_failed");
    await state.controller.read();
    state.controller.edit("release_note", { mode: "set", text: "stale-abort-note" });
    const staleAbortSubmit = state.controller.submit();
    await staleAbortStarted.promise;

    state.setRevisionPlanId("revision_b");
    state.setRevisionPlanId("revision_failed");
    await state.controller.read();
    state.controller.edit("release_note", { mode: "set", text: "fresh-completed-note" });
    await state.controller.submit();
    expect(state.controller.completedPlanId()).toBe("plan_fresh");
    expect(state.controller.canReplace()).toBe(false);
    expect(state.controller.error()).toBeUndefined();
    expect(state.changedCount()).toBe(1);

    staleAbortRelease.resolve();
    await staleAbortSubmit;
    expect(state.controller.completedPlanId()).toBe("plan_fresh");
    expect(state.controller.canReplace()).toBe(false);
    expect(state.controller.error()).toBeUndefined();
    expect(state.changedCount()).toBe(1);

    // 3. Stale submit whose adoption response arrives after A -> B -> A must stop before creating a
    // revision plan (via isCurrentSubmit in createReAdoptionPlanSubmission) and leave fresh Scope A untouched.
    state.setRevisionPlanId("revision_b");
    state.setRevisionPlanId("revision_failed");
    await state.controller.read();
    state.controller.edit("release_note", { mode: "set", text: "stale-adoption-note" });
    const staleAdoptionSubmit = state.controller.submit();
    await staleAdoptionStarted.promise;

    state.setRevisionPlanId("revision_b");
    state.setRevisionPlanId("revision_failed");
    await state.controller.read();
    expect(state.controller.completedPlanId()).toBeUndefined();
    expect(state.controller.canReplace()).toBe(false);
    expect(state.controller.error()).toBeUndefined();

    staleAdoptionRelease.resolve();
    await staleAdoptionSubmit;
    expect(planPostCount).toBe(1);
    expect(state.controller.completedPlanId()).toBeUndefined();
    expect(state.controller.canReplace()).toBe(false);
    expect(state.controller.error()).toBeUndefined();
    expect(state.changedCount()).toBe(1);
  } finally {
    state.dispose();
  }

  // 4. Stale submit whose pending.submit() resolves after A -> B -> A must not clobber fresh
  // completedPlanId, clear fresh error, or invoke onChanged.
  let submissionIndex = 0;
  let capturedStaleIsCurrent: (() => boolean) | undefined;
  const staleResolveStarted = defer();
  const staleResolveRelease = defer();
  const resolveState = await reactiveControllers({
    createSubmission: (_selection, isCurrent) => {
      submissionIndex += 1;
      if (submissionIndex === 1) {
        capturedStaleIsCurrent = isCurrent;
        return {
          adoptionAcknowledged: () => true,
          completedPlanId: () => "plan_stale",
          async submit() {
            staleResolveStarted.resolve();
            await staleResolveRelease.promise;
            return "plan_stale";
          },
        };
      }
      return {
        adoptionAcknowledged: () => true,
        completedPlanId: () => "plan_fresh_two",
        async submit() {
          return "plan_fresh_two";
        },
      };
    },
  });

  globalThis.fetch = (async () => json({ installConfigReAdoptionContext: reAdoptionContext() })) as typeof fetch;

  try {
    await resolveState.controller.read();
    resolveState.controller.edit("release_note", { mode: "set", text: "stale-resolve-note" });
    const staleResolveSubmit = resolveState.controller.submit();
    await staleResolveStarted.promise;
    expect(capturedStaleIsCurrent?.()).toBe(true);

    resolveState.setRevisionPlanId("revision_b");
    resolveState.setRevisionPlanId("revision_failed");
    expect(capturedStaleIsCurrent?.()).toBe(false);

    await resolveState.controller.read();
    expect(capturedStaleIsCurrent?.()).toBe(false);
    resolveState.controller.edit("release_note", { mode: "set", text: "fresh-resolve-note" });
    await resolveState.controller.submit();
    expect(resolveState.controller.completedPlanId()).toBe("plan_fresh_two");
    expect(resolveState.controller.error()).toBeUndefined();
    expect(resolveState.changedCount()).toBe(1);

    staleResolveRelease.resolve();
    await staleResolveSubmit;
    expect(resolveState.controller.completedPlanId()).toBe("plan_fresh_two");
    expect(resolveState.controller.canReplace()).toBe(false);
    expect(resolveState.controller.error()).toBeUndefined();
    expect(resolveState.changedCount()).toBe(1);
  } finally {
    resolveState.dispose();
  }
});
