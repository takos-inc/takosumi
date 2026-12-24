import { createSignal } from "solid-js";
import {
  DISCOVERY_OPTIONS,
  DISCOVERY_TIMEOUT_MS,
  PUBLIC_DISCOVERY_PATH,
  takeDiscoveryHint,
} from "./public-discovery.ts";
import { normalizePublicStoreEndpoint } from "takosumi-contract";
import type {
  TakosumiOperatorLegalInfo,
  TakosumiProductCapabilities,
  TakosumiWellKnownDocument,
} from "takosumi-contract";

const [runtimeCapabilities, setRuntimeCapabilities] =
  createSignal<TakosumiProductCapabilities>();
const [runtimeStoreUrlSignal, setRuntimeStoreUrl] = createSignal<string>();
const [runtimeStandaloneAccountOriginSignal, setRuntimeStandaloneAccountOrigin] =
  createSignal<string>();
const [runtimeDiscoveryState, setRuntimeDiscoveryState] =
  createSignal<"loading" | "ready" | "unavailable">("loading");
export { runtimeDiscoveryState };

export function runtimeStoreUrl(): string | undefined {
  return runtimeStoreUrlSignal();
}

export function runtimeStandaloneAccountOrigin(): string | undefined {
  return runtimeStandaloneAccountOriginSignal();
}

function normalizeHttpsOrigin(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().replace(/\/$/u, "");
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      parsed.origin !== trimmed
    ) {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}
let capabilityLoad:
  Promise<TakosumiProductCapabilities | undefined> | undefined;

export function isTakosEmbeddedRuntime(): boolean {
  return import.meta.env.VITE_TAKOS_EMBEDDED === "1";
}

/**
 * Loads the server's public capability document once. Feature visibility must
 * use this state instead of build flags or official hostnames, so the same SPA
 * remains truthful in self-host, Operator, and Cloud compositions.
 */
export function initializeTakosumiRuntimeCapabilities(
  fetchImpl: typeof fetch = fetch,
  origin = typeof window === "undefined" ? undefined : window.location.origin,
): Promise<TakosumiProductCapabilities | undefined> {
  if (capabilityLoad) return capabilityLoad;
  if (!origin) return Promise.resolve(undefined);
  setRuntimeDiscoveryState("loading");
  capabilityLoad = loadTakosumiRuntimeCapabilities(fetchImpl, origin)
    .then((capabilities) => {
      setRuntimeCapabilities(capabilities);
      setRuntimeDiscoveryState("ready");
      return capabilities;
    })
    .catch(() => {
      capabilityLoad = undefined;
      setRuntimeDiscoveryState("unavailable");
      return undefined;
    });
  return capabilityLoad;
}

export async function loadTakosumiRuntimeCapabilities(
  fetchImpl: typeof fetch,
  origin: string,
): Promise<TakosumiProductCapabilities> {
  const early = takeDiscoveryHint(fetchImpl, origin);
  const signal = early?.signal ?? AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
  const wellKnownUrl = new URL(PUBLIC_DISCOVERY_PATH, origin);
  const wellKnownResponse = await (early?.response ?? fetchImpl(wellKnownUrl, { ...DISCOVERY_OPTIONS, signal }));
  if (!wellKnownResponse.ok) {
    throw new Error(`Takosumi discovery failed (${wellKnownResponse.status})`);
  }
  const wellKnown =
    (await wellKnownResponse.json()) as TakosumiWellKnownDocument;
  const capabilitiesUrl = new URL(
    wellKnown.endpoints?.capabilities || "/api/v1/capabilities",
    wellKnownUrl,
  );
  if (capabilitiesUrl.origin !== wellKnownUrl.origin) {
    throw new Error("Takosumi capabilities endpoint must be same-origin");
  }
  let capabilities: unknown = wellKnown.capabilities;
  if (!isTakosumiProductCapabilities(capabilities)) {
    const response = await fetchImpl(capabilitiesUrl, { ...DISCOVERY_OPTIONS, signal });
    if (!response.ok) {
      throw new Error(`Takosumi capabilities failed (${response.status})`);
    }
    capabilities = await response.json();
  }
  if (!isTakosumiProductCapabilities(capabilities)) {
    throw new Error("Takosumi capabilities response is invalid");
  }
  setRuntimeStoreUrl(normalizePublicStoreEndpoint(
    wellKnown.endpoints?.extensions?.["takosumi.tcs-store.v1"],
  ));
  setRuntimeStandaloneAccountOrigin(normalizeHttpsOrigin(
    wellKnown.endpoints?.extensions?.["takosumi.standalone-account.v1"],
  ));
  return capabilities;
}

export function hasPlatformExtensionCapability(token: string): boolean {
  return runtimeCapabilities()?.extensions.includes(token) === true;
}

/** True only when the server's own `/api/v1/capabilities` explicitly declared shared auth absent. */
export function isSharedAuthSessionExplicitlyAbsent(): boolean {
  return runtimeCapabilities()?.identity.shared_auth_session === false;
}

export function runtimeOperatorLegal(): TakosumiOperatorLegalInfo | undefined {
  return runtimeCapabilities()?.legal;
}

export function dashboardProductName(): "Takos" | "Takosumi" {
  return isTakosEmbeddedRuntime() ? "Takos" : "Takosumi";
}

export function dashboardDocsHref(): string {
  return isTakosEmbeddedRuntime() ? "https://docs.takos.jp" : "/docs/";
}

function isTakosumiProductCapabilities(
  value: unknown,
): value is TakosumiProductCapabilities {
  if (!isRecord(value)) return false;
  return (
    typeof value.apiVersion === "string" &&
    isRecord(value.resources) &&
    isRecord(value.adapters) &&
    isRecord(value.identity) &&
    isRecord(value.operator) &&
    Array.isArray(value.extensions)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
