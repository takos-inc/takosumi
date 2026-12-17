import { expect, test } from "bun:test";
import { installDestination } from "../../../../../dashboard/src/views/new/install-destination.ts";

test("install guidance explains supported routes without assuming an official account", () => {
  for (const prefix of ["", "registry.opentofu.org/", "registry.terraform.io/"]) {
    expect(installDestination([prefix + "cloudflare/cloudflare"])).toBe("cloudflare");
    expect(installDestination([prefix + "takos-inc/edge", prefix + "takos-inc/takoform"])).toBe("host");
  }
  for (const providers of [
    [], ["example/cloudflare"], ["example/edge"], ["other.example/takos-inc/edge"],
    ["cloudflare/cloudflare", "takos-inc/edge"], ["tako0614/takoform"],
  ]) expect(installDestination(providers)).toBeUndefined();
});
