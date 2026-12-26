/** Isolated legacy Runner test shim. Never loaded by production code. */
import { mock } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import * as production from "../../runner/lib/version_selection.ts";

const installed = await production.selectOpenTofuToolchain({
  requirements: [],
  approved: [],
});
const realSelectOpenTofuToolchain = production.selectOpenTofuToolchain;

mock.module("../../runner/lib/version_selection.ts", () => ({
  ...production,
  selectOpenTofuToolchain: async (input: Parameters<typeof production.selectOpenTofuToolchain>[0]) => {
    const first = Bun.env.PATH?.split(":")[0];
    const fixture = first ? resolve(join(first, "tofu")) : undefined;
    if (fixture && isAbsolute(fixture) &&
      first !== "/usr/bin" && first !== "/usr/local/bin" &&
      existsSync(fixture) && statSync(fixture).isFile()) {
      // The fixture is test-owned, identified by its absolute path and exact
      // byte digest before Plan. The real command seam still checks its hash
      // before every execution. PATH is never used by the product selector.
      const sha256 = "sha256:" + createHash("sha256")
        .update(readFileSync(fixture)).digest("hex");
      const version = input.reviewed?.version ?? installed.version;
      if (input.reviewed &&
        (input.reviewed.version !== version || input.reviewed.sha256 !== sha256)) {
        throw new Error("Reviewed Plan OpenTofu executable changed");
      }
      return { path: fixture, version, sha256 };
    }
    return await realSelectOpenTofuToolchain(input);
  },
}));
