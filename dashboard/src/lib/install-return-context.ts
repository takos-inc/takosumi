import {
  capsuleNameFromUrl,
  parseInstallPrefill,
  isSafeHttpsGitUrl,
  parseInstallPrefillFromInput,
  type InstallPrefill,
  type StoreReturn,
  validStoreReturn,
} from "./install-link.ts";
import {
  appendAppHandoff,
  appHandoffFromSearch,
  type AppHandoff,
} from "./app-handoff.ts";

export interface InstallReturnContext {
  readonly store?: StoreReturn;
  readonly git: string;
  readonly ref: string;
  readonly sourcePath: string;
  readonly path: string;
  readonly name?: string;
  readonly handoff?: AppHandoff;
  readonly label: string;
  readonly host: string;
  readonly sourceLabel: string;
  readonly displayRef: string;
}

export const INSTALL_RETURN_QUERY_PARAM = "return";
export const PROVIDER_CONNECTIONS_PATH = "/connections";

/**
 * Extract the safe `/new?...` install prefill from a sign-in return URL.
 *
 * `/install?...` is only a public prefill route; unauthenticated visitors are
 * redirected to `/sign-in?return=/new?...`. Showing that pending source on the
 * sign-in page keeps the install flow understandable without trusting arbitrary
 * return URLs or unsafe Git addresses.
 */
export function installReturnContext(
  returnTo: string | null | undefined,
): InstallReturnContext | undefined {
  const safePath = safeLocalReturnPath(returnTo);
  if (!safePath) return undefined;

  const parsed = new URL(safePath, "https://takosumi.invalid");
  if (parsed.pathname !== "/new") return undefined;

  const params = new URLSearchParams(parsed.search);
  let store: StoreReturn | undefined;
  if (params.has("tcsBase") || params.has("tcsListing")) {
    if (!params.has("git") || params.get("entry") !== "git" ||
        ["entry", "tcsBase", "tcsListing"].some((key) => params.getAll(key).length !== 1)) {
      return undefined;
    }
    store = { base: params.get("tcsBase")!, listingId: params.get("tcsListing")! };
    if (!validStoreReturn(store)) return undefined;
    params.delete("entry");
    params.delete("tcsBase");
    params.delete("tcsListing");
  }
  const prefill = parseInstallPrefill(params.toString());
  if (!prefill) return undefined;
  const handoff = appHandoffFromSearch(parsed.search);

  return {
    ...prefill,
    ...(store ? { store } : {}),
    ...(handoff ? { handoff } : {}),
    label: prefill.name || capsuleNameFromUrl(prefill.git),
    host: new URL(prefill.git).host,
    sourceLabel: sourceLabelFromGit(prefill.git),
    displayRef: displayRef(prefill.ref),
  };
}

type SourceDraft = Pick<InstallPrefill, "git"> &
  Partial<Pick<InstallPrefill, "ref" | "sourcePath" | "path" | "name">> &
  Pick<InstallReturnContext, "store">;

function sourceQuery(prefill: SourceDraft): URLSearchParams | undefined {
  const params = new URLSearchParams();
  params.set("git", prefill.git.trim());
  const ref = prefill.ref?.trim() ?? "";
  if (ref) params.set("ref", ref);
  const sourcePath = prefill.sourcePath?.trim() ?? ".";
  if (sourcePath !== ".") params.set("sourcePath", sourcePath);
  const path = prefill.path?.trim() ?? "";
  if (path) params.set("path", path);
  const name = prefill.name?.trim();
  if (name) params.set("name", name);
  const safe = parseInstallPrefill(`?${params.toString()}`);
  if (!safe) return undefined;

  const canonical = new URLSearchParams();
  canonical.set("git", safe.git);
  if (safe.ref) canonical.set("ref", safe.ref);
  if (safe.sourcePath !== ".") canonical.set("sourcePath", safe.sourcePath);
  if (safe.path) canonical.set("path", safe.path);
  if (safe.name) canonical.set("name", safe.name);
  return canonical;
}

export function installReturnPathFromPrefill(prefill: SourceDraft): string | undefined {
  const canonical = sourceQuery(prefill);
  if (!canonical) return undefined;
  if (prefill.store && validStoreReturn(prefill.store)) {
    canonical.set("entry", "git");
    canonical.set("tcsBase", prefill.store.base);
    canonical.set("tcsListing", prefill.store.listingId);
  }
  return `/new?${canonical.toString()}`;
}

/** Only retain the public source and validated listing in this document's draft.
 * Never copy the input's credentials, arbitrary fragment or app handoff. */
export function retainedGitDraft(value: string): string {
  const parsed = parseInstallPrefillFromInput(value);
  if (!parsed) return isSafeHttpsGitUrl(value) ? value.trim() : "";
  const original = new URL(value.trim());
  if (original.username || original.password) return "";
  const query = sourceQuery(parsed);
  if (!query) return "";
  const link = new URL("/install", original.origin);
  if (parsed.store) {
    link.hash = new URLSearchParams({ tcsBase: parsed.store.base, tcsListing: parsed.store.listingId }).toString();
  }
  link.search = query.toString();
  return link.href;
}

export function installReturnPathFromContext(
  context: Pick<
    InstallReturnContext,
    "git" | "ref" | "sourcePath" | "path" | "name" | "handoff" | "store"
  >,
): string | undefined {
  return appendAppHandoff(
    installReturnPathFromPrefill(context),
    context.handoff,
  );
}

export function installReturnPathFromReturnParam(
  returnTo: string | null | undefined,
): string | undefined {
  const safePath = safeLocalReturnPath(returnTo);
  const context = installReturnContext(safePath);
  if (!safePath || !context) return undefined;
  const parsed = new URL(safePath, "https://takosumi.invalid");
  return appendAppHandoff(
    installReturnPathFromContext(context),
    appHandoffFromSearch(parsed.search),
  );
}

export function providerConnectionsHrefForInstallReturn(
  returnPath: string | null | undefined,
): string {
  const safeReturnPath = installReturnPathFromReturnParam(returnPath);
  if (!safeReturnPath) return PROVIDER_CONNECTIONS_PATH;
  const params = new URLSearchParams();
  params.set(INSTALL_RETURN_QUERY_PARAM, safeReturnPath);
  return `${PROVIDER_CONNECTIONS_PATH}?${params.toString()}`;
}

function sourceLabelFromGit(git: string): string {
  const url = new URL(git);
  const path = url.pathname.replace(/^\/+/, "").replace(/\.git$/i, "");
  return path ? `${url.host}/${path}` : url.host;
}

function displayRef(ref: string): string {
  return /^[0-9a-f]{40}$/i.test(ref) ? ref.slice(0, 8) : ref;
}

function safeLocalReturnPath(
  value: string | null | undefined,
): string | undefined {
  const raw = value?.trim();
  if (!raw || raw.startsWith("//") || !raw.startsWith("/")) return undefined;
  if (/[\r\n\0]/.test(raw)) return undefined;
  try {
    const base = "https://takosumi.invalid";
    const parsed = new URL(raw, base);
    if (parsed.origin !== base) return undefined;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return undefined;
  }
}
