import { registerControlSessionReset } from "./control-session-bridge.ts";

export const PLATFORM_CONTRIBUTIONS_PATH =
  "/__takosumi/platform/contributions" as const;

const PLATFORM_CONTRIBUTIONS_TTL_MS = 60_000;

export interface PlatformContribution {
  readonly id: string;
  readonly slot: string;
  readonly href: `/${string}`;
  readonly presentation?: "link" | "inline-frame" | "native";
  readonly label: string;
  readonly description?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly descriptions?: Readonly<Record<string, string>>;
  readonly order?: number;
}

export interface PlatformContributionCatalog {
  readonly kind: "takosumi.platform-extension-contributions@v1";
  readonly generatedAt: string;
  readonly contributions: readonly PlatformContribution[];
}

export interface LoadPlatformContributionsOptions {
  readonly force?: boolean;
  readonly signal?: AbortSignal;
}

type ResourceFetcherInfoCompatibility = {
  readonly value: unknown;
  readonly refetching: unknown;
};

let cachedCatalog:
  | {
      readonly value: PlatformContributionCatalog;
      readonly cachedAt: number;
    }
  | undefined;
let inflightCatalog: Promise<PlatformContributionCatalog | undefined> | undefined;
let catalogGeneration = 0;
let latestRequestSeq = 0;

export function clearPlatformContributionsCache(): void {
  catalogGeneration += 1;
  latestRequestSeq += 1;
  cachedCatalog = undefined;
  inflightCatalog = undefined;
}

function waitForContributionsCaller(
  request: Promise<PlatformContributionCatalog | undefined>,
  signal?: AbortSignal,
): Promise<PlatformContributionCatalog | undefined> {
  if (!signal) return request;
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise<PlatformContributionCatalog | undefined>((resolve) => {
    const onAbort = () => {
      cleanup();
      resolve(undefined);
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    request.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      () => {
        cleanup();
        resolve(undefined);
      },
    );
    if (signal.aborted) onAbort();
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Optional operator-installed navigation/legal decorations.
 *
 * This NEVER rejects. Every consumer reads it through `createResource`, and
 * reading an errored resource re-throws into the root ErrorBoundary — which
 * wraps the whole Router, including `/sign-in`. A deployment that simply does
 * not serve this endpoint (or a transient 5xx) must degrade to "no extra
 * entries", not take the entire app down to a chrome-less reload card.
 */
export function loadPlatformContributions(
  options?: LoadPlatformContributionsOptions,
): Promise<PlatformContributionCatalog | undefined>;
export function loadPlatformContributions(
  source: unknown,
  info?: ResourceFetcherInfoCompatibility,
): Promise<PlatformContributionCatalog | undefined>;
export async function loadPlatformContributions(
  optionsOrSource?: LoadPlatformContributionsOptions | unknown,
  info?: ResourceFetcherInfoCompatibility,
): Promise<PlatformContributionCatalog | undefined> {
  const opts: LoadPlatformContributionsOptions =
    isPlainRecord(optionsOrSource) && !("refetching" in optionsOrSource)
      ? (optionsOrSource as LoadPlatformContributionsOptions)
      : {};
  const force =
    opts.force === true || Boolean(info && isPlainRecord(info) && info.refetching);
  const signal = opts.signal;
  if (signal?.aborted) return undefined;
  if (
    !force &&
    cachedCatalog &&
    Date.now() - cachedCatalog.cachedAt < PLATFORM_CONTRIBUTIONS_TTL_MS
  ) {
    return cachedCatalog.value;
  }
  if (!force && inflightCatalog) {
    return waitForContributionsCaller(inflightCatalog, signal);
  }
  const generation = catalogGeneration;
  const seq = ++latestRequestSeq;
  const request = (async (): Promise<PlatformContributionCatalog | undefined> => {
    try {
      const response = await fetch(PLATFORM_CONTRIBUTIONS_PATH, {
        credentials: "include",
        headers: { accept: "application/json" },
      });
      if (!response.ok) return undefined;
      const value = (await response.json()) as PlatformContributionCatalog;
      if (
        value.kind !== "takosumi.platform-extension-contributions@v1" ||
        !Array.isArray(value.contributions)
      ) {
        return undefined;
      }
      if (generation === catalogGeneration && seq === latestRequestSeq) {
        cachedCatalog = { value, cachedAt: Date.now() };
      }
      return value;
    } catch {
      return undefined;
    }
  })().finally(() => {
    if (inflightCatalog === request) inflightCatalog = undefined;
  });
  inflightCatalog = request;
  return waitForContributionsCaller(request, signal);
}

registerControlSessionReset(clearPlatformContributionsCache);

export function platformContributionsForSlot(
  catalog: PlatformContributionCatalog | undefined,
  slot: string,
): readonly PlatformContribution[] {
  return (catalog?.contributions ?? []).filter(
    (contribution) => contribution.slot === slot,
  );
}

export function filterByContributionSlots<
  T extends { readonly requiresContributionSlot?: string },
>(items: readonly T[], availableSlots: readonly string[]): readonly T[] {
  const slots = new Set(availableSlots);
  return items.filter(
    (item) =>
      item.requiresContributionSlot === undefined ||
      slots.has(item.requiresContributionSlot),
  );
}

export function platformContributionLabel(
  contribution: PlatformContribution,
  locale: string,
): string {
  return localized(contribution.labels, locale) ?? contribution.label;
}

export function platformContributionDescription(
  contribution: PlatformContribution,
  locale: string,
): string | undefined {
  return (
    localized(contribution.descriptions, locale) ?? contribution.description
  );
}

function localized(
  values: Readonly<Record<string, string>> | undefined,
  locale: string,
): string | undefined {
  const language = locale.split("-")[0];
  return values?.[locale] ?? (language ? values?.[language] : undefined);
}
