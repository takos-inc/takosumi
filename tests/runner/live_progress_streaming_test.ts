import { describe, expect, test } from "bun:test";
import {
  beginRunLiveProgress,
  finishRunLiveProgress,
  getRunLiveProgressLines,
  recordRunLiveProgressLine,
  recordRunLiveProgressPhase,
  sanitizeOpenTofuProgressLine,
} from "../../runner/lib/live_progress.ts";
import { runCommand } from "../../runner/lib/exec.ts";
import { handleRunnerRequest } from "../../runner/lib/http_server.ts";
import { sanitizeContainerProgressLines } from "../../worker/src/container_runner.ts";
import { RunQueryService } from "../../core/domains/deploy-control/run_query.ts";
import { InMemoryOpenTofuControlStore } from "../../core/domains/deploy-control/store.ts";
import { formatRunLogDisplay } from "../../dashboard/src/lib/run-logs.ts";

describe("OpenTofu live progress streaming pipeline", () => {
  test("sanitizeOpenTofuProgressLine admits structured progress lines, strips ANSI + [id=...], redacts secrets, and rejects raw provider dumps", () => {
    expect(
      sanitizeOpenTofuProgressLine(
        "\x1b[1medge_sqlite_database.database: Creating...\x1b[0m",
        ["super-secret-token"],
      ),
    ).toBe("edge_sqlite_database.database: Creating...");

    expect(
      sanitizeOpenTofuProgressLine(
        "edge_sqlite_database.database: Creation complete after 4s [id=db_super-secret-token]",
        ["super-secret-token"],
      ),
    ).toBe("edge_sqlite_database.database: Creation complete after 4s");

    expect(
      sanitizeOpenTofuProgressLine(
        "edge_worker.app: Still creating... [10s elapsed]",
      ),
    ).toBe("edge_worker.app: Still creating... [10s elapsed]");

    expect(
      sanitizeOpenTofuProgressLine(
        "Apply complete! Resources: 17 added, 0 changed, 0 destroyed.",
      ),
    ).toBe("Apply complete! Resources: 17 added, 0 changed, 0 destroyed.");

    // Raw provider logs, variable assignments, and arbitrary errors are strictly dropped.
    expect(
      sanitizeOpenTofuProgressLine('  + secret_key = "super-secret-token"', [
        "super-secret-token",
      ]),
    ).toBeUndefined();
    expect(
      sanitizeOpenTofuProgressLine("Error: authorization bearer super-secret-token failed", [
        "super-secret-token",
      ]),
    ).toBeUndefined();
  });

  test("runner HTTP GET /runs/:id/progress serves live buffered lines while active and clears on finish", async () => {
    const runId = "run_live_progress_http_1";
    beginRunLiveProgress(runId);
    try {
      recordRunLiveProgressPhase(runId, "Initializing OpenTofu providers...");
      recordRunLiveProgressLine(
        runId,
        "edge_sqlite_database.database: Creating...",
      );
      recordRunLiveProgressLine(
        runId,
        "edge_sqlite_database.database: Creation complete after 3s [id=opaque_123]",
      );
      const res = await handleRunnerRequest(
        new Request(`http://runner.internal/runs/${runId}/progress`, {
          method: "GET",
        }),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        runId,
        lines: [
          "Initializing OpenTofu providers...",
          "edge_sqlite_database.database: Creating...",
          "edge_sqlite_database.database: Creation complete after 3s",
        ],
      });
    } finally {
      const snapshot = finishRunLiveProgress(runId);
      expect(snapshot).toHaveLength(3);
    }
    expect(getRunLiveProgressLines(runId)).toEqual([]);
  });

  test("RunQueryService.getRunLogs injects live runner_progress_log while running and fails soft when runner errors", async () => {
    const store = new InMemoryOpenTofuControlStore();
    const now = Date.now();
    await store.putPlanRun({
      id: "plan_live_1",
      workspaceId: "ws_live",
      createdBy: "tsub_live",
      runnerProfileId: "default",
      source: { kind: "source_snapshot", sourceSnapshotId: "snap_1" },
      sourceDigest: `sha256:${"a".repeat(64)}`,
      variablesDigest: `sha256:${"b".repeat(64)}`,
      operation: "apply",
      requiredProviders: [],
      status: "running",
      createdAt: now,
      startedAt: now,
      heartbeatAt: now,
      auditEvents: [
        { id: "ae_1", type: "plan.queued", at: now },
        { id: "ae_2", type: "plan.started", at: now + 500 },
      ],
    } as never);

    const query = new RunQueryService(store, {
      readLiveRunProgress: async (runId) =>
        runId === "plan_live_1"
          ? [
              "Running OpenTofu plan...",
              "edge_sqlite_database.database: Refreshing state...",
            ]
          : [],
    });
    const liveLogs = await query.getRunLogs("plan_live_1");
    expect(liveLogs.diagnostics).toEqual([
      {
        severity: "info",
        code: "runner_progress_log",
        message: "OpenTofu execution progress",
        detail:
          "Running OpenTofu plan...\nedge_sqlite_database.database: Refreshing state...",
      },
    ]);

    const failingQuery = new RunQueryService(store, {
      readLiveRunProgress: async () => {
        throw new Error("container socket busy");
      },
    });
    const fallbackLogs = await failingQuery.getRunLogs("plan_live_1");
    expect(fallbackLogs.diagnostics).toEqual([]);
    expect(fallbackLogs.auditEvents).toHaveLength(2);
  });

  test("formatRunLogDisplay renders live progress cleanly and falls back to lifecycle audit events during startup", () => {
    // 1. Live progress lines render cleanly without raw JSON timing clutter.
    const liveText = formatRunLogDisplay({
      diagnostics: [
        {
          severity: "info",
          code: "runner_progress_log",
          message: "OpenTofu execution progress",
          detail:
            "Running OpenTofu apply...\nedge_sqlite_database.database: Creating...\nedge_sqlite_database.database: Creation complete after 4s",
        },
        {
          severity: "info",
          code: "runner_elapsed_timings",
          message: "runner elapsed timings (ms)",
          detail: '{"runnerTotalMs":12000}',
        },
        {
          severity: "warning",
          code: "runner_diagnostics_redacted",
          message: "runner provider diagnostics omitted",
        },
      ],
      auditEvents: [],
    });
    expect(liveText).toContain("edge_sqlite_database.database: Creating...");
    expect(liveText).toContain("Creation complete after 4s");
    expect(liveText).toContain("[warning] runner provider diagnostics omitted");
    expect(liveText).not.toContain("runnerTotalMs");

    // 2. While container boots and diagnostics is still empty, lifecycle audit events show progress instead of empty placeholder.
    const startupText = formatRunLogDisplay({
      diagnostics: [],
      auditEvents: [
        { id: "ae_1", type: "apply.queued", at: Date.UTC(2026, 11, 9, 12, 0, 0) },
        { id: "ae_2", type: "apply.started", at: Date.UTC(2026, 11, 9, 12, 0, 2) },
      ],
    });
    expect(startupText).toContain("[12:00:00 UTC] apply.queued");
    expect(startupText).toContain("[12:00:02 UTC] apply.started");
  });

  test("[P0-1] live progress regexes resist catastrophic backtracking and runCommand bounds oversized onLine buffers", async () => {
    const evil = `${"a.".repeat(40)}x: FAIL`;
    const startedAt = performance.now();
    expect(sanitizeOpenTofuProgressLine(evil)).toBeUndefined();
    expect(sanitizeContainerProgressLines([evil])).toEqual([]);
    expect(performance.now() - startedAt).toBeLessThan(20);

    // Oversized lines (> 512 chars) are rejected before regex testing.
    const hugeValidLooking = `module.${"a".repeat(600)}.edge_worker.app: Creating...`;
    expect(sanitizeOpenTofuProgressLine(hugeValidLooking)).toBeUndefined();
    expect(sanitizeContainerProgressLines([hugeValidLooking])).toEqual([]);

    // Valid multi-segment addresses with index keys still match cleanly.
    expect(
      sanitizeOpenTofuProgressLine(
        'module.app["prod"].edge_worker.main[0]: Creation complete after 2s [id=secret_1]',
      ),
    ).toBe('module.app["prod"].edge_worker.main[0]: Creation complete after 2s');

    // runCommand drops > 4 KiB single lines for onLine without truncating captured stdout
    // and still emits normal lines following the oversized line.
    const seenLines: string[] = [];
    const result = await runCommand(
      [
        process.execPath,
        "-e",
        'process.stdout.write("x".repeat(6000) + "\\nPlan: 2 to add, 0 to change, 0 to destroy.\\n");',
      ],
      {
        cwd: process.cwd(),
        onLine: (_stream, line) => {
          seenLines.push(line);
        },
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.length).toBeGreaterThan(6000);
    expect(seenLines).toEqual(["Plan: 2 to add, 0 to change, 0 to destroy."]);
  });

  test("[P1-2] RunQueryService.getRunLogs forwards runnerProfileId for running apply and destroy runs", async () => {
    const store = new InMemoryOpenTofuControlStore();
    const now = Date.now();
    await store.putApplyRun({
      id: "apply_live_profile_1",
      planRunId: "plan_live_profile_1",
      workspaceId: "ws_live",
      createdBy: "tsub_live",
      operation: "destroy",
      runnerProfileId: "profile_custom_edge",
      status: "running",
      expected: {
        capsuleId: "cap_1",
        stateGeneration: 1,
        planArtifactDigest: `sha256:${"c".repeat(64)}`,
      },
      stateBackend: { kind: "r2", key: "state/1" },
      stateLock: { lockId: "lock_1", acquiredAt: now },
      auditEvents: [{ id: "ae_1", type: "apply.started", at: now }],
      createdAt: now,
      updatedAt: now,
    } as never);

    const observedCalls: Array<{ runId: string; runnerProfileId?: string }> = [];
    const query = new RunQueryService(store, {
      readLiveRunProgress: async (runId, runnerProfileId) => {
        observedCalls.push({ runId, runnerProfileId });
        return ["Running OpenTofu destroy...", "edge_worker.app: Destroying..."];
      },
    });
    const logs = await query.getRunLogs("apply_live_profile_1");
    expect(observedCalls).toEqual([
      { runId: "apply_live_profile_1", runnerProfileId: "profile_custom_edge" },
    ]);
    expect(logs.diagnostics[0]?.code).toBe("runner_progress_log");
    expect(logs.diagnostics[0]?.detail).toContain("edge_worker.app: Destroying...");
  });
});
