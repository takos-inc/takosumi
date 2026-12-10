/**
 * Operator-configured Universal Links (`/.well-known/apple-app-site-association`)
 * and Android App Links (`/.well-known/assetlinks.json`) endpoints for `/install`.
 *
 * No Apple Team IDs, bundle identifiers, Android package names, or signing
 * fingerprints are hardcoded in OSS. Both endpoints read strictly from optional
 * Worker environment variables and return 404 when unset, empty, or invalid.
 */

export const APPLE_APP_SITE_ASSOCIATION_PATH =
  "/.well-known/apple-app-site-association" as const;
export const ANDROID_ASSET_LINKS_PATH = "/.well-known/assetlinks.json" as const;

const APPLE_APP_ID_PATTERN = /^[A-Z0-9]{10}\.[A-Za-z0-9.-]+$/u;
const ANDROID_PACKAGE_NAME_PATTERN =
  /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/u;
const ANDROID_SHA256_FINGERPRINT_PATTERN =
  /^(?:[0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}$/u;

const APP_LINKS_CACHE_CONTROL = "public, max-age=3600" as const;
const MAX_APP_LINKS_ENV_LENGTH = 65_536 as const;

export interface PlatformAppLinksEnv {
  readonly TAKOSUMI_APPLE_APP_IDS?: unknown;
  readonly TAKOSUMI_ANDROID_APP_LINKS?: unknown;
}

export interface AppleAppSiteAssociationDocument {
  readonly applinks: {
    readonly details: readonly [
      {
        readonly appIDs: readonly string[];
        readonly components: readonly [
          { readonly "/": "/install" },
          { readonly "/": "/install/*" },
        ];
      },
    ];
  };
}

export interface AndroidAssetLinkStatement {
  readonly relation: readonly ["delegate_permission/common.handle_all_urls"];
  readonly target: {
    readonly namespace: "android_app";
    readonly package_name: string;
    readonly sha256_cert_fingerprints: readonly string[];
  };
}

export function parseAppleAppIds(raw: unknown): readonly string[] | undefined {
  if (typeof raw !== "string" || raw.length > MAX_APP_LINKS_ENV_LENGTH) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const seen = new Set<string>();
  const appIds: string[] = [];
  for (const part of trimmed.split(",")) {
    const id = part.trim();
    if (!id || !APPLE_APP_ID_PATTERN.test(id)) return undefined;
    const bundleId = id.slice(11);
    if (
      bundleId.startsWith(".") ||
      bundleId.endsWith(".") ||
      bundleId.includes("..")
    ) {
      return undefined;
    }
    if (!seen.has(id)) {
      seen.add(id);
      appIds.push(id);
    }
  }
  return appIds.length > 0 ? appIds : undefined;
}

export function createAppleAppSiteAssociationDocument(
  raw: unknown,
): AppleAppSiteAssociationDocument | undefined {
  const appIDs = parseAppleAppIds(raw);
  if (!appIDs) return undefined;
  return {
    applinks: {
      details: [
        {
          appIDs,
          components: [{ "/": "/install" }, { "/": "/install/*" }],
        },
      ],
    },
  };
}

export function parseAndroidAppLinks(
  raw: unknown,
): readonly AndroidAssetLinkStatement[] | undefined {
  if (typeof raw !== "string" || raw.length > MAX_APP_LINKS_ENV_LENGTH) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return undefined;

  const seenPackages = new Set<string>();
  const statements: AndroidAssetLinkStatement[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return undefined;
    }
    const record = entry as Record<string, unknown>;
    const packageName =
      typeof record.packageName === "string" ? record.packageName.trim() : "";
    if (
      !packageName ||
      packageName.length > 255 ||
      !ANDROID_PACKAGE_NAME_PATTERN.test(packageName) ||
      seenPackages.has(packageName)
    ) {
      return undefined;
    }
    seenPackages.add(packageName);
    const rawFingerprints = record.sha256CertFingerprints;
    if (!Array.isArray(rawFingerprints) || rawFingerprints.length === 0) {
      return undefined;
    }
    const seen = new Set<string>();
    const fingerprints: string[] = [];
    for (const item of rawFingerprints) {
      if (typeof item !== "string") return undefined;
      const fp = item.trim();
      if (!ANDROID_SHA256_FINGERPRINT_PATTERN.test(fp)) return undefined;
      const normalized = fp.toUpperCase();
      if (!seen.has(normalized)) {
        seen.add(normalized);
        fingerprints.push(normalized);
      }
    }
    if (fingerprints.length === 0) return undefined;
    statements.push({
      relation: ["delegate_permission/common.handle_all_urls"],
      target: {
        namespace: "android_app",
        package_name: packageName,
        sha256_cert_fingerprints: fingerprints,
      },
    });
  }
  return statements.length > 0 ? statements : undefined;
}

function appLinksJsonResponse(request: Request, body: unknown): Response {
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": APP_LINKS_CACHE_CONTROL,
    "x-content-type-options": "nosniff",
  };
  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }
  return new Response(JSON.stringify(body), { status: 200, headers });
}

function appLinksNotFoundResponse(request: Request): Response {
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
  };
  if (request.method === "HEAD") {
    return new Response(null, { status: 404, headers });
  }
  return new Response(JSON.stringify({ error: "not found" }), {
    status: 404,
    headers,
  });
}

function appLinksMethodNotAllowedResponse(): Response {
  return Response.json(
    { error: "method not allowed" },
    {
      status: 405,
      headers: {
        allow: "GET, HEAD",
        "x-content-type-options": "nosniff",
      },
    },
  );
}

/**
 * Handle exact `/.well-known/apple-app-site-association` and
 * `/.well-known/assetlinks.json` requests; returns `undefined` for other paths.
 */
export function handlePlatformAppLinksRequest(
  request: Request,
  pathname: string,
  env: PlatformAppLinksEnv,
): Response | undefined {
  if (
    pathname !== APPLE_APP_SITE_ASSOCIATION_PATH &&
    pathname !== ANDROID_ASSET_LINKS_PATH
  ) {
    return undefined;
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return appLinksMethodNotAllowedResponse();
  }
  if (pathname === APPLE_APP_SITE_ASSOCIATION_PATH) {
    const document = createAppleAppSiteAssociationDocument(
      env.TAKOSUMI_APPLE_APP_IDS,
    );
    return document
      ? appLinksJsonResponse(request, document)
      : appLinksNotFoundResponse(request);
  }
  const statements = parseAndroidAppLinks(env.TAKOSUMI_ANDROID_APP_LINKS);
  return statements
    ? appLinksJsonResponse(request, statements)
    : appLinksNotFoundResponse(request);
}
