import { providerConfigSnapshot } from "./lib/provider-config-schema.ts";

// stdin is pre-collected OpenTofu JSON. Never initialize or execute a provider.
const [, , source, version] = process.argv;
if (!source || !version || process.argv.length !== 4) {
  throw new Error("usage: bun scripts/provider-config-snapshot.ts SOURCE VERSION < schema.json");
}
const snapshot = providerConfigSnapshot(await Bun.stdin.json(), source, version);
console.log(JSON.stringify(snapshot, null, 2));
