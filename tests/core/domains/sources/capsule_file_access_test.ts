import { expect, test } from "bun:test";
import { analyzeOpenTofuCapsuleFiles } from "../../../../core/domains/sources/capsule_compatibility.ts";
import type { SourceSnapshot } from "takosumi-contract/sources";

const snapshot: SourceSnapshot = {
  id: "snap_files", workspaceId: "ws_files", sourceId: "src_files", origin: "git",
  url: "https://source.example.test/repo.git", ref: "main",
  resolvedCommit: "19287f25ae7bc57eb518974e4f2f17af633834db", path: ".",
  archiveRef: "synthetic/source.tar.zst", archiveDigest: "sha256:synthetic", archiveSizeBytes: 1,
  fetchedByRunId: "run_files", fetchedAt: "2027-01-02T00:00:00.000Z",
};

/** Level and file findings of a module with one output. */
function review(expression: string, more = "") {
  const { level, findings } = analyzeOpenTofuCapsuleFiles({
    sourceId: snapshot.sourceId, sourceSnapshot: snapshot,
    files: [{ path: "main.tf", text: `${more}output "x" {\n  value = ${expression}\n}\n` }],
  });
  return {
    level,
    findings: findings.filter(({ code }) =>
      code.startsWith("filesystem_") && code !== "filesystem_sensitive_expression"
    ),
  };
}

test("says nothing more about a path that stays in the app", () => {
  for (const expression of [
    'file("${path.module}/a.txt")',
    'filesha256("dist/worker.js")',
    'file(var.on ? "${path.module}/a" : "${path.module}/b")',
    'file(try("${path.module}/a", ("b")))',
    'fileset(path.module, "**/*.{html,css}")',
    'fileset("${path.module}/sql", "/*.sql")',
  ]) {
    expect([expression, review(expression)]).toEqual([expression, { level: "ready", findings: [] }]);
  }
});

test("refuses a path that plainly leaves the app", () => {
  for (const [expression, named] of [
    ["path.cwd", "path.cwd"],
    ['fileset(path.module, "../**")', 'fileset(..., "../**")'],
    ['fileset(path.module, "{a,..}/*")', 'fileset(..., "{a,..}/*")'],
    ['file(var.on ? "${path.module}/a" : "/etc/hosts")', 'file("/etc/hosts")'],
    ['file(var.n == "/" ? "a" : var.on ? "../b" : "c")', 'file("../b")'],
    ['filesha256(coalesce(var.x, "~/x"))', 'filesha256("~/x")'],
    ['templatefile(try("a", "${path.module}/../x"), {})', 'templatefile("${path.module}/../x")'],
  ] as const) {
    const { level, findings } = review(expression);
    const refused = findings.filter(({ compatibilityImpact }) => compatibilityImpact !== "none");
    expect([expression, level, refused.map(({ code }) => code)])
      .toEqual([expression, "needs_patch", ["filesystem_host_path_expression"]]);
    expect(refused[0]?.message).toBe(`Host-path-sensitive OpenTofu expressions were detected: ${named}.`);
  }
});

test("names a path that the expression does not show, and never holds back the app", () => {
  for (const [expression, named] of [
    ["file(local.a)", "file(local.a)"],
    ["filesha256(var.worker_bundle_path)", "filesha256(var.worker_bundle_path)"],
    ['file(format("%s/a", path.module))', "file(...)"],
    ['file(var.n == "/" ? "a" : var.a)', "file(...)"],
    ['file("${path.module}/${each.value}")', 'file("${path.module}/${each.value}")'],
    ['fileset("a", var.pattern)', "fileset(..., var.pattern)"],
    ["templatestring(local.text, {})", "templatestring(local.text)"],
    ['templatefile("${path.module}/a.tftpl", {})', 'templatefile("${path.module}/a.tftpl")'],
  ] as const) {
    expect([expression, review(expression)]).toEqual([expression, {
      level: "ready",
      findings: [{
        severity: "warning", compatibilityImpact: "none", code: "filesystem_path_not_shown", path: "main.tf",
        message: `This review does not show what these expressions read: ${named}. ` +
          "A Runner with its file boundary keeps files outside the app's own source out of reach.",
      }],
    }]);
  }
});

test("keeps the path forms of published apps installable", () => {
  for (const [expression, locals] of [
    ["filesha256(local.bundle)",
      'bundle = startswith(var.path, "/") ? var.path : "${path.module}/${var.path}"'],
    ["filesha256(local.bundle)",
      'bundle = trimspace(var.path) != "" ? trimspace(var.path) : "${path.module}/../../dist/worker.js"'],
    ['[for f in sort(tolist(fileset(local.root, "*.sql"))) : file("${local.root}/${f}")]',
      'root = "${path.module}/../../migrations"'],
  ] as const) {
    expect(review(expression, `locals {\n  ${locals}\n}\nvariable "path" {\n  default = "../../dist/worker.js"\n}\n`))
      .toMatchObject({ level: "ready", findings: [{ compatibilityImpact: "none" }] });
  }
});
