import { expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { handleRunnerRequest } from "../../runner/entrypoint.ts";
import { workspaceForRun } from "../../runner/lib/artifacts.ts";
import { runPlan } from "../../runner/lib/plan_apply.ts";
import { PROVIDER_LOCK_RESTORE_DIGEST_HEADER } from "../../runner/lib/transport.ts";
import { selectOpenTofuToolchain } from "../../runner/lib/version_selection.ts";

const LOCK = 'provider "registry.opentofu.org/hashicorp/null" { version = "3.2.4" hashes = ["h1:fixture"] }\n';

async function digest(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return "sha256:" + Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function applyRequest(runId: string, request: unknown, marker?: string): Request {
  return new Request("https://runner.internal/runs/" + encodeURIComponent(runId), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(marker ? { [PROVIDER_LOCK_RESTORE_DIGEST_HEADER]: marker } : {}),
    },
    body: JSON.stringify({ action: "apply", runId, request }),
  });
}

test("reviewed provider lock marker and restored bytes are checked before init", async () => {
  const runId = "reviewed-lock-" + crypto.randomUUID();
  const workspace = workspaceForRun(runId);
  const lockBytes = new TextEncoder().encode(LOCK);
  const lockDigest = await digest(lockBytes);
  const planBytes = new TextEncoder().encode("reviewed-plan");
  const selected = await selectOpenTofuToolchain({ requirements: [] });
  try {
    await mkdir(workspace.sourceRoot, { recursive: true });
    await writeFile(join(workspace.sourceRoot, "main.tf"),
      'terraform {\n  required_providers {\n    null = { source = "hashicorp/null" }\n  }\n}\n');
    await writeFile(workspace.planPath, planBytes);
    const restored = await handleRunnerRequest(new Request(
      "https://runner.internal/runs/" + encodeURIComponent(runId) + "/provider-lockfile/restore",
      { method: "PUT", body: lockBytes },
    ));
    expect(restored.status).toBe(200);
    expect((await restored.json()).digest).toBe(lockDigest);
    const request = {
      generatedRoot: { files: { "main.tf":
        'terraform {}\nmodule "service" { source = "./module" }\n' } },
      planRun: {
        id: runId,
        source: { kind: "git", url: "https://git.example.test/repo.git",
          commit: "1".repeat(40) },
        requiredProviders: ["registry.opentofu.org/hashicorp/null"],
        providerLockDigest: lockDigest,
        providerLockArtifact: { kind: "object-storage", digest: lockDigest },
      },
      planArtifact: {
        digest: await digest(planBytes),
        tofuVersion: selected.version,
        tofuSha256: selected.sha256,
      },
    };
    const wrongMarker = await handleRunnerRequest(applyRequest(
      runId, request, "sha256:" + "0".repeat(64),
    ));
    expect(wrongMarker.status).toBe(500);
    expect((await wrongMarker.json()).stderr).toContain(
      "provider lock restore marker differs from reviewed Plan",
    );
    const restoredPath = join(workspace.root, "restored-provider-lockfile.hcl");
    await writeFile(restoredPath, LOCK.replace("3.2.4", "3.2.5"));
    const wrongBytes = await handleRunnerRequest(applyRequest(
      runId, request, lockDigest,
    ));
    expect(wrongBytes.status).toBe(500);
    expect((await wrongBytes.json()).stderr).toContain(
      "reviewed Plan provider lock bytes were not restored exactly",
    );
  } finally {
    await rm(workspace.root, { recursive: true, force: true });
  }
});

test("historical Plan without executable identity requires an explicit new Plan", async () => {
  const runId = "legacy-lock-" + crypto.randomUUID();
  const workspace = workspaceForRun(runId);
  const planBytes = new TextEncoder().encode("old-reviewed-plan");
  try {
    await mkdir(workspace.sourceRoot, { recursive: true });
    await writeFile(join(workspace.sourceRoot, "main.tf"), 'output "value" { value = "ok" }\n');
    await writeFile(workspace.planPath, planBytes);
    const response = await handleRunnerRequest(applyRequest(runId, {
      planRun: { id: runId, source: {
        kind: "git", url: "https://git.example.test/repo.git",
        commit: "1".repeat(40),
      } },
      planArtifact: { digest: await digest(planBytes) },
    }));
    expect(response.status).toBe(500);
    expect((await response.json()).stderr).toContain(
      "Reviewed Plan lacks an exact OpenTofu executable; create a new Plan",
    );
  } finally {
    await rm(workspace.root, { recursive: true, force: true });
  }
});

for (const providerLockArtifact of [null, undefined]) {
  test("provider-free real Plan applies with " +
    (providerLockArtifact === null ? "explicitly absent" : "legacy absent") +
    " lock fields", async () => {
    const runId = "provider-free-lock-" + crypto.randomUUID();
    const workspace = workspaceForRun(runId);
    const planRun = {
      id: runId,
      operation: "create",
      source: {
        kind: "git", url: "https://git.example.test/repo.git",
        commit: "1".repeat(40),
      },
      requiredProviders: [],
      ...(providerLockArtifact === null ? { providerLockArtifact: null } : {}),
    };
    try {
      await mkdir(workspace.sourceRoot, { recursive: true });
      await writeFile(join(workspace.sourceRoot, "main.tf"),
        'output "value" { value = "ok" }\n');
      const planned = await runPlan(runId, { planRun });
      expect(planned.status).toBe("succeeded");
      const response = await handleRunnerRequest(applyRequest(runId, {
        planRun,
        planArtifact: planned.planArtifact,
      }));
      expect(response.status).toBe(200);
      expect((await response.json()).status).toBe("succeeded");
    } finally {
      await rm(workspace.root, { recursive: true, force: true });
    }
  }, 30_000);
}

test("private lockfile restore is bounded and exact on retry", async () => {
  const runId = "reviewed-lock-route-" + crypto.randomUUID();
  const workspace = workspaceForRun(runId);
  const url = "https://runner.internal/runs/" + encodeURIComponent(runId) +
    "/provider-lockfile/restore";
  const restore = (body: Uint8Array) =>
    handleRunnerRequest(new Request(url, { method: "PUT", body }));
  try {
    const first = await restore(new TextEncoder().encode("# reviewed\n"));
    expect(first.status).toBe(200);
    const retry = await restore(new TextEncoder().encode("# reviewed\n"));
    expect(retry.status).toBe(200);
    const conflict = await restore(new TextEncoder().encode("# different\n"));
    expect(conflict.status).toBe(409);
    expect(await conflict.text()).not.toContain("reviewed\n");
    const oversized = await restore(new Uint8Array(1024 * 1024 + 1));
    expect(oversized.status).toBe(413);
  } finally {
    await rm(workspace.root, { recursive: true, force: true });
  }
});
