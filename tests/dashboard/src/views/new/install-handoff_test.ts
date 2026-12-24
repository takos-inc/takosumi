import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  appendAppHandoff,
  appHandoffFromSearch,
  createAppHandoffConnectHref,
} from "../../../../../dashboard/src/lib/app-handoff.ts";
import { parseInstallPrefill } from "../../../../../dashboard/src/lib/install-link.ts";
import {
  installReturnContext,
  installReturnPathFromPrefill,
  providerConnectionsHrefForInstallReturn,
} from "../../../../../dashboard/src/lib/install-return-context.ts";

const root = resolve(import.meta.dir, "../../../../../");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

describe("TASK-0146 M-14: mobile App Handoff preservation across install flow", () => {
  const executionSource = read("dashboard/src/views/new/InstallExecution.tsx");
  const sheetSource = read("dashboard/src/views/new/InstallSheet.tsx");
  const pageSource = read("dashboard/src/views/new/AppInstallPage.tsx");
  const runnerSource = read("dashboard/src/views/new/InstallAttemptRunner.tsx");
  const viewSource = read("dashboard/src/views/new/InstallView.tsx");
  const installLinkDoc = read("docs/getting-started/install-link.md");

  test("M-14(1): every /runs/<id> link in InstallExecution, InstallSheet, InstallAttemptRunner, AppInstallPage, and InstallView preserves App Handoff", () => {
    // No bare `/runs/...` href templates bypass appendAppHandoff anywhere under views/new.
    for (const [name, source] of [
      ["InstallExecution.tsx", executionSource],
      ["InstallSheet.tsx", sheetSource],
      ["AppInstallPage.tsx", pageSource],
      ["InstallAttemptRunner.tsx", runnerSource],
      ["InstallView.tsx", viewSource],
    ] as const) {
      expect(
        source.match(/href=\{[^}]*`\/runs\//gu),
        `${name} must not construct a bare /runs/ href without appendAppHandoff`,
      ).toBeNull();
    }

    // InstallExecution funnels every /runs/ link through runDetailsHref -> appendAppHandoff.
    expect(executionSource).toContain("readonly handoff?: AppHandoff;");
    expect(executionSource).toContain("appendAppHandoff(path, props.handoff)");
    expect(executionSource.match(/runDetailsHref\(/gu)?.length).toBeGreaterThanOrEqual(5);

    // InstallSheet propagates handoff to ProgressLine, PlanReview, recovery-unverified link, and InstallExecution.
    expect(sheetSource).toContain("appendAppHandoff(path, handoff)");
    expect(sheetSource).toContain("handoff={props.handoff}");
    expect(sheetSource).toContain("<ProgressLine attempt={props.attempt} hidden={!!runnerReview() || progressOwned() || holdInitialReview()} handoff={props.handoff} />");
    expect(sheetSource).toContain("href={runDetailsHref(runId(), props.handoff)}");
    expect(sheetSource).toContain("href={runDetailsHref(id(), props.handoff)}");

    // AppInstallPage forwards handoff into the lazy runner; the runner preserves it through the screen and problem link.
    expect(pageSource).toContain("handoff={handoff}");
    expect(runnerSource).toContain("handoff={props.handoff()}");
    expect(runnerSource).toContain("appendAppHandoff(path(), props.handoff) ?? path()");

    // Verify exact URL transformation with and without handoff_nonce.
    const handoff = appHandoffFromSearch(
      "?product=yurucommu&return_uri=yurucommu%3A%2F%2Fconnect&handoff_nonce=nonce_m14_run_link_0123456789",
    );
    expect(handoff).toBeDefined();
    expect(appendAppHandoff(`/runs/${encodeURIComponent("run_plan/42")}`, handoff)).toBe(
      "/runs/run_plan%2F42?product=yurucommu&return_uri=yurucommu%3A%2F%2Fconnect&handoff_nonce=nonce_m14_run_link_0123456789",
    );
    expect(appendAppHandoff("/runs/run_plan_42", undefined)).toBe("/runs/run_plan_42");
  });

  test("M-14(2): new-install completion carries apply run_id into <return_uri> while existing-app connect and non-complete background states omit it", () => {
    // InstallExecution reports the completed apply run id to onDone when readiness is ready,
    // and passes no run id on destroy_apply completion.
    expect(executionSource).toContain("readonly onDone: (completedRunId?: string) => void;");
    expect(executionSource).toContain("props.onDone(runLatest()?.id);");
    const removalEffect = executionSource.slice(
      executionSource.indexOf("let removalDoneFor: string | undefined;"),
      executionSource.indexOf("/** A removal Plan"),
    );
    expect(removalEffect).toContain("props.onDone();");
    expect(removalEffect).not.toContain("props.onDone(latest.id)");

    // InstallSheet forwards the apply run id from live completion and reopened completion,
    // gating backgroundInstall.applyRunId strictly on stage === "complete".
    expect(sheetSource).toContain(
      "onDone={(completedRunId) => props.onDone(props.action.capsuleId, false, completedRunId)}",
    );
    expect(sheetSource).toContain(
      "const completedRunId = app.latestRun?.type === \"apply\" && app.latestRun.status === \"succeeded\"",
    );
    expect(sheetSource).toContain('backgroundInstall?.stage === "complete"');
    expect(sheetSource).toContain(
      "props.onDone(props.action.capsuleId, managementOnly, completedRunId);",
    );

    // The lazy runner persists runId only from live completion or a complete backgroundInstall.
    expect(runnerSource).toContain("readonly runId?: string;");
    expect(runnerSource).toContain('current.backgroundInstall?.stage === "complete"');
    expect(runnerSource).not.toContain("runId ?? current.backgroundInstall?.applyRunId");
    expect(runnerSource).toContain("...(done().runId ? { runId: done().runId } : {})");

    // Existing-app connect shortcut continues to omit runId per docs/reference/app-handoff.md.
    const existingBlock = pageSource.slice(
      pageSource.indexOf("const ExistingInstances = () =>"),
      pageSource.indexOf("const RetryInstalledRead = () =>"),
    );
    expect(existingBlock).toContain("{ capsuleId: app.capsuleId }");
    expect(existingBlock).not.toContain("runId");

    // Verify exact return_uri payload for new-install completion vs existing-app connect
    // and non-complete backgroundInstall stages (failed / installing).
    const handoff = {
      product: "takos",
      returnUri: "takos://connect",
      handoffNonce: "nonce_m14_complete_0123456789",
    } as const;
    const resolveBackgroundApplyRunId = (
      backgroundInstall?: { readonly stage: "preparing" | "review" | "installing" | "complete" | "failed"; readonly applyRunId?: string },
    ) => (backgroundInstall?.stage === "complete" ? backgroundInstall.applyRunId : undefined);

    const completeRunId = resolveBackgroundApplyRunId({ stage: "complete", applyRunId: "run_apply_99" });
    const completedHref = createAppHandoffConnectHref(handoff, "https://host.example/app", {
      ...(completeRunId ? { runId: completeRunId } : {}),
      capsuleId: "cap_new_1",
    });
    expect(completedHref).toBe(
      "takos://connect?host_url=https%3A%2F%2Fhost.example&product=takos&run_id=run_apply_99&capsule_id=cap_new_1&handoff_nonce=nonce_m14_complete_0123456789",
    );

    for (const nonCompleteStage of ["failed", "installing", "preparing", "review"] as const) {
      const ignoredRunId = resolveBackgroundApplyRunId({ stage: nonCompleteStage, applyRunId: "run_failed_77" });
      expect(ignoredRunId).toBeUndefined();
      const hrefWithoutFailedRun = createAppHandoffConnectHref(handoff, "https://host.example/app", {
        ...(ignoredRunId ? { runId: ignoredRunId } : {}),
        capsuleId: "cap_new_1",
      });
      expect(hrefWithoutFailedRun).toBe(
        "takos://connect?host_url=https%3A%2F%2Fhost.example&product=takos&capsule_id=cap_new_1&handoff_nonce=nonce_m14_complete_0123456789",
      );
      expect(hrefWithoutFailedRun).not.toContain("run_id=");
    }

    const existingHref = createAppHandoffConnectHref(handoff, "https://host.example/app", {
      capsuleId: "cap_existing_1",
    });
    expect(existingHref).toBe(
      "takos://connect?host_url=https%3A%2F%2Fhost.example&product=takos&capsule_id=cap_existing_1&handoff_nonce=nonce_m14_complete_0123456789",
    );
  });

  test("M-14(3): install-link.md documents handoff_nonce and gitConnectionHref emits a single canonical ref", () => {
    // Docs document handoff_nonce in both the Parameters table and the invalid-link rules.
    expect(installLinkDoc).toContain("| `handoff_nonce` |");
    expect(installLinkDoc).toContain("`handoff_nonce` without both `product` and");

    // gitConnectionHref builds a canonical /new path via installReturnPathFromPrefill rather than mutating packed source=...
    const gitConnectionHrefBlock = pageSource.slice(
      pageSource.indexOf("const gitConnectionHref = () => {"),
      pageSource.indexOf("const [connections,"),
    );
    expect(gitConnectionHrefBlock).not.toContain("new URLSearchParams(location.search)");
    expect(gitConnectionHrefBlock).toContain("installReturnPathFromPrefill({");

    const packedSearch =
      "?source=" +
      encodeURIComponent("git::https://github.com/acme/chat.git//deploy/cf?ref=v1.0.0") +
      "&product=yurumeet&return_uri=" +
      encodeURIComponent("yurume://connect") +
      "&handoff_nonce=nonce_m14_git_conn_0123456789";
    const parsed = parseInstallPrefill(packedSearch)!;
    const handoff = appHandoffFromSearch(packedSearch);
    const canonical = installReturnPathFromPrefill({
      git: parsed.git,
      ref: parsed.ref,
      sourcePath: parsed.sourcePath,
      path: parsed.path,
      name: parsed.name,
    });
    const href = providerConnectionsHrefForInstallReturn(
      appendAppHandoff(canonical, handoff) ?? canonical,
    );
    const returnParam = new URL(href, "https://app.takosumi.test").searchParams.get("return");
    expect(returnParam).toBeDefined();
    const returnUrl = new URL(returnParam!, "https://app.takosumi.test");
    expect(returnUrl.searchParams.getAll("ref")).toEqual(["v1.0.0"]);
    expect(returnUrl.searchParams.has("source")).toBe(false);
    expect(installReturnContext(returnParam)).toMatchObject({
      git: "https://github.com/acme/chat.git",
      ref: "v1.0.0",
      path: "deploy/cf",
      handoff: {
        product: "yurumeet",
        returnUri: "yurume://connect",
        handoffNonce: "nonce_m14_git_conn_0123456789",
      },
    });
  });
});
