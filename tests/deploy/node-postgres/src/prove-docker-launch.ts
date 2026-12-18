/** Opt-in, offline integration check. Never pulled or run by the portable suite. */
import assert from "node:assert/strict";
import { dockerLaunchFixture } from "./docker-launch-fixture.ts";
import { dockerConnectionLauncher, localDockerCommand, recoverDockerRunner } from "../../../../deploy/node-postgres/src/docker-connection-runner.ts";
import { PGliteSqlClient } from "../../../helpers/deploy-control/pglite_sql_client.ts";

const image = process.env.TAKOSUMI_CONNECTION_RUNNER_PROOF_IMAGE;
assert(image && /^sha256:[0-9a-f]{64}$/.test(image));
assert.equal(await localDockerCommand(["image", "inspect", "--format",
  "{{.Id}}|{{.Config.User}}|{{json .Config.Entrypoint}}", image]), image + '|bun|["/app/runner/start.sh"]');
for (const loss of ["create", "start", "none"]) {
  const { client, input, control, approval, runId, digest } = await dockerLaunchFixture(image);
  const pending: string[] = [];
  let lost = false;
  let dispatched = 0;
  let containerId = "";
  try {
    const launch = dockerConnectionLauncher(client, async (id) => {
      const health = await localDockerCommand(["exec", id, "bun", "-e",
        'for(let i=0;i<60;i++){if((await fetch("http://127.0.0.1:8080/healthz").catch(()=>null))?.ok){console.log("ready");process.exit(0)}await Bun.sleep(250)}process.exit(1)']);
      assert.equal(health, "ready");
      containerId = id;
      return { plan: async () => { throw new Error("unexpected Plan"); }, apply: async () => { throw new Error("unexpected Apply"); } };
    }, async (args) => {
      if (lost) throw new Error("simulated offline host");
      const reply = await localDockerCommand(args);
      if (args[1] === loss) {
        lost = true;
        throw new Error("lost response");
      }
      return reply;
    }, (id) => pending.push(id));
    const run = () => launch(input, control, async (_runner, receipt) => {
      dispatched++;
      assert.equal(receipt.imageDigest, image);
      // Run a provider-free OpenTofu Plan in the admitted container.
      const output = await localDockerCommand(["exec", containerId, "bun", "-e", `
        const cwd = "/tmp/proof";
        await Bun.write(cwd + "/main.tf", 'output "proof" { value = "docker-runner-ok" }');
        for (const args of [["init", "-backend=false"], ["plan", "-out=saved", "-input=false"]]) {
          const result = Bun.spawnSync(["tofu", ...args], { cwd });
          if (result.exitCode !== 0) process.exit(1);
        }
        const result = Bun.spawnSync(["tofu", "show", "-json", "saved"], { cwd });
        console.log(JSON.parse(result.stdout.toString()).planned_values.outputs.proof.value);
      `]);
      assert.equal(output, "docker-runner-ok");
      return "confirmed";
    }, approval);
    if (loss === "none") {
      assert.equal(await run(), "confirmed");
      assert.equal(dispatched, 1);
      assert.deepEqual(pending, []);
    } else {
      await assert.rejects(run(), /lost response/);
      assert.equal(dispatched, 0);
      assert.deepEqual(pending, [runId]);
    }
    const reopened = await PGliteSqlClient.fromDataDirSnapshot(await client.snapshotDataDir());
    try {
      assert.equal(await recoverDockerRunner(reopened, runId), "removed");
      assert.equal(await recoverDockerRunner(reopened, runId), "removed");
    } finally { await reopened.close(); }
    await assert.rejects(run(), /already claimed/);
    console.log("verified", loss, "dispatches", dispatched);
  } finally {
    await client.close();
    const remaining = await localDockerCommand(["container", "ls", "-aq", "--no-trunc", "--filter",
      "label=takosumi.runner.invocation=" + digest]);
    if (remaining) {
      assert.match(remaining, /^[a-f0-9]{64}$/);
      assert.equal(await localDockerCommand(["container", "inspect", "--format",
        '{{.Image}}|{{index .Config.Labels "takosumi.runner.invocation"}}', remaining]), image + "|" + digest);
      await localDockerCommand(["container", "rm", "--force", remaining]);
      throw new Error("proof needed fallback cleanup");
    }
  }
}
