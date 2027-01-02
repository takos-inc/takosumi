import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import type { Miniflare } from "miniflare";
import { isolatedWorkerRuntime } from "../../helpers/isolated_workerd.ts";

// Real workerd: what a service binding does when its Worker lacks a method, or
// never replies, cannot be reproduced with a plain object.
const web = `
  import { takoserverAppAddressAuthorizer } from "../../../worker/src/takoserver_app_address.ts";
  const ownership = { getOwnership: async () => ({ ownerAccountId: "tsub_owner_a" }) };
  export default { async fetch(request, env) {
    const { control, resource } = await request.json();
    const authorize = takoserverAppAddressAuthorizer(env[control], ownership, 500);
    try {
      return Response.json({ answer: await authorize({
        workspaceId: "workspace_a", interfaceId: "interface_a",
        ownerRef: { kind: "Capsule", id: "capsule_a" }, resource }) });
    } catch (error) {
      return Response.json({ error: error.message });
    }
  } };
`;
const control = (method: string) => `
  import { WorkerEntrypoint } from "cloudflare:workers";
  export class TakosumiWebBilling extends WorkerEntrypoint {
    webBilling() { return {}; }
    ${method}
  }
  export default { fetch: () => new Response(null, { status: 404 }) };
`;
const compatibility = {
  modules: true,
  compatibilityDate: "2026-07-17",
  compatibilityFlags: ["nodejs_compat"],
};
let runtime: Miniflare;
beforeAll(async () => {
  const path = join(import.meta.dir, "takoserver-app-address-fixture.ts");
  const built = await Bun.build({
    entrypoints: [path],
    files: { [path]: web },
    target: "browser",
    format: "esm",
    external: ["cloudflare:workers", "node:*"],
  });
  const controls = {
    "control-new": control(`holdsAppAddress(input) {
      if (input.v !== 1 || input.subject !== "tsub_owner_a") return null;
      return input.address === "https://w-mine.app.example/mcp";
    }`),
    "control-old": control(""),
    "control-silent": control("holdsAppAddress() { return new Promise(() => setTimeout(() => {}, 60_000)); }"),
  };
  runtime = await isolatedWorkerRuntime({
    workers: [
      {
        ...compatibility,
        name: "web",
        script: await built.outputs[0]!.text(),
        serviceBindings: Object.fromEntries(
          Object.keys(controls).map((name) => [
            name,
            { name, entrypoint: "TakosumiWebBilling" },
          ]),
        ),
      },
      ...Object.entries(controls).map(([name, script]) => ({
        ...compatibility,
        name,
        script,
      })),
    ],
  });
  await runtime.ready;
});
afterAll(() => runtime?.dispose());

async function ask(control: string, resource = "https://w-mine.app.example/mcp") {
  const response = await runtime.dispatchFetch("https://web.example/", {
    method: "POST",
    body: JSON.stringify({ control, resource }),
  });
  return await response.json();
}

test("Takosumi Web gets the yes or no of Takoserver over the service binding", async () => {
  expect(await ask("control-new")).toEqual({ answer: true });
  expect(await ask("control-new", "https://w-other.app.example/mcp")).toEqual({
    answer: false,
  });
});

test("a Takoserver from before this question, or a silent one, has not said no", async () => {
  for (const control of ["control-old", "control-silent"]) {
    expect(await ask(control)).toEqual({ error: "Takoserver did not answer" });
  }
});
