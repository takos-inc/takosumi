import { describe, expect, test } from "bun:test";
import platformWorker from "../../../deploy/platform/worker.ts";

const VALID_SHA256 =
  "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99";
const VALID_SHA256_LOWER = VALID_SHA256.toLowerCase();

describe("Platform Universal Links and Android App Links endpoints", () => {
  test("apple-app-site-association returns 404 when unset, empty, or malformed", async () => {
    for (const value of [
      undefined,
      "",
      "   ",
      "SHORT.com.example.app",
      "lowercase1.com.example.app",
      "ABCDE12345.com..example.app",
      "ABCDE12345..example.app",
      "ABCDE12345.com.example.app.",
      "ABCDE12345.com.example.app, bad-entry",
      "ABCDE12345.com.example.app/path",
    ]) {
      const response = await platformWorker.fetch(
        new Request("https://operator.example/.well-known/apple-app-site-association"),
        { TAKOSUMI_APPLE_APP_IDS: value } as never,
      );
      expect(response.status, String(value)).toBe(404);
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  test("apple-app-site-association returns valid /install-scoped JSON when configured", async () => {
    const env = {
      TAKOSUMI_APPLE_APP_IDS:
        "ABCDE12345.com.example.takosumi, ZYXWV98765.com.example.takosumi-staging, ABCDE12345.com.example.takosumi",
    } as never;

    const response = await platformWorker.fetch(
      new Request("https://operator.example/.well-known/apple-app-site-association"),
      env,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await response.json()).toEqual({
      applinks: {
        details: [
          {
            appIDs: [
              "ABCDE12345.com.example.takosumi",
              "ZYXWV98765.com.example.takosumi-staging",
            ],
            components: [
              { "/": "/install" },
              { "/": "/install/*" },
            ],
          },
        ],
      },
    });

    const head = await platformWorker.fetch(
      new Request("https://operator.example/.well-known/apple-app-site-association", {
        method: "HEAD",
      }),
      env,
    );
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect(head.headers.get("cache-control")).toBe("public, max-age=3600");

    const post = await platformWorker.fetch(
      new Request("https://operator.example/.well-known/apple-app-site-association", {
        method: "POST",
      }),
      env,
    );
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
  });

  test("assetlinks.json returns 404 when unset, empty, or malformed", async () => {
    for (const value of [
      undefined,
      "",
      "   ",
      "{not-json",
      "[]",
      JSON.stringify({}),
      JSON.stringify([{ packageName: "singleword", sha256CertFingerprints: [VALID_SHA256] }]),
      JSON.stringify([{ packageName: "com.example.app", sha256CertFingerprints: [] }]),
      JSON.stringify([{ packageName: "com.example.app", sha256CertFingerprints: ["AA:BB:CC"] }]),
      JSON.stringify([{ packageName: "com.example.app", sha256CertFingerprints: ["GG:" + VALID_SHA256.slice(3)] }]),
      JSON.stringify([
        { packageName: "com.example.good", sha256CertFingerprints: [VALID_SHA256] },
        { packageName: "bad package", sha256CertFingerprints: [VALID_SHA256] },
      ]),
    ]) {
      const response = await platformWorker.fetch(
        new Request("https://operator.example/.well-known/assetlinks.json"),
        { TAKOSUMI_ANDROID_APP_LINKS: value } as never,
      );
      expect(response.status, String(value)).toBe(404);
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  test("assetlinks.json returns standard Digital Asset Links JSON when configured", async () => {
    const env = {
      TAKOSUMI_ANDROID_APP_LINKS: JSON.stringify([
        {
          packageName: "com.example.takosumi",
          sha256CertFingerprints: [VALID_SHA256_LOWER, VALID_SHA256],
        },
      ]),
    } as never;

    const response = await platformWorker.fetch(
      new Request("https://operator.example/.well-known/assetlinks.json"),
      env,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await response.json()).toEqual([
      {
        relation: ["delegate_permission/common.handle_all_urls"],
        target: {
          namespace: "android_app",
          package_name: "com.example.takosumi",
          sha256_cert_fingerprints: [VALID_SHA256],
        },
      },
    ]);

    const head = await platformWorker.fetch(
      new Request("https://operator.example/.well-known/assetlinks.json", {
        method: "HEAD",
      }),
      env,
    );
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");

    const post = await platformWorker.fetch(
      new Request("https://operator.example/.well-known/assetlinks.json", {
        method: "POST",
      }),
      env,
    );
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
  });
});
