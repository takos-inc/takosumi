import { providerConfigSnapshot } from "./lib/provider-config-schema.ts";

const [, , source, version, mode, image] = process.argv;
if (!source || !version || !(process.argv.length === 4 ||
    (process.argv.length === 6 && mode === "--mirror-image" && image))) {
  throw new Error("usage: bun scripts/provider-config-snapshot.ts SOURCE VERSION [--mirror-image sha256:...]");
}
// Only an explicit, immutable local image opts in to executing a plugin.
const snapshot = image
  ? await (await import("./lib/provider-config-mirror.ts")).collectMirrorSnapshot(source, version, image)
  : providerConfigSnapshot(await Bun.stdin.json(), source, version);
console.log(JSON.stringify(snapshot, null, 2));
