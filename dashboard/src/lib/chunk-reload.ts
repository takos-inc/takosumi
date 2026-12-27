import { createSignal } from "solid-js";
import { entryFailures, failedEntryModules, failedRouteModule } from "./route-module.ts";

const RELOAD_KEY = "takosumi.dashboard.stale-asset-reload@v1";
const RELOAD_COOLDOWN_MS = 60_000;
let ignoreAbortedImportsUntil = 0;
type AssetCheck = { readonly error: unknown; readonly controller: AbortController };
type ModuleStatus = "available" | "retired" | "unavailable";
const [activeCheck, setActiveCheck] = createSignal<AssetCheck>();

export function checkingDashboardAsset(error: unknown): boolean {
  const check = activeCheck();
  return Boolean(check && check.error === error);
}

export function cancelDashboardRecovery(error: unknown) {
  const check = activeCheck();
  if (check && check.error === error) {
    setActiveCheck(undefined);
    check.controller.abort();
  }
}

/** A manual reload cancels pending imports. Their failures must not start a
 * second navigation over the one the user requested. */
export function reloadDashboard(error?: unknown): void {
  requestReload(error, false);
}

function requestReload(error: unknown, automatic: boolean, routeBoundary = false): boolean {
  if (activeCheck()) return false;
  const page = window.location.href;
  const moduleUrl = failedRouteModule(error);
  const entry = failedEntryModules(error);
  if (!moduleUrl && !entry) return reloadNow(automatic);
  if (window.navigator.onLine === false) return false;
  const check = { error, controller: new AbortController() };
  setActiveCheck(check);
  // WebKit can retain a failed module preload across a document reload.
  // Revalidate only failed static scripts. Never import the responses.
  void refreshModules(moduleUrl, entry, check.controller).then(async (status) => {
    const recovered = status === "available" ||
      (routeBoundary && moduleUrl && status === "retired" && activeCheck() === check &&
        window.location.href === page && await replacementEntryAvailable(check.controller));
    if (activeCheck() !== check) return;
    setActiveCheck(undefined);
    // A failed recheck must not throw away a working shell or consume the
    // one automatic reload. An explicit Reload remains available.
    if ((recovered || !automatic) && window.location.href === page && window.navigator.onLine !== false) {
      reloadNow(automatic);
    }
  });
  return true;
}

function reloadNow(automatic: boolean): boolean {
  if (automatic) {
    // Only consume the cooldown when the original page actually reloads.
    try {
      window.sessionStorage.setItem(RELOAD_KEY, JSON.stringify({ href: window.location.href, at: Date.now() }));
    } catch {
      // Without a cooldown, automatic reloads could loop. Keep manual recovery.
      return false;
    }
  }
  ignoreAbortedImportsUntil = performance.now() + RELOAD_COOLDOWN_MS;
  window.location.reload();
  return true;
}

async function refreshModules(
  primary: string | undefined,
  entry: ReturnType<typeof failedEntryModules>,
  controller: AbortController,
): Promise<ModuleStatus> {
  const urls = entry ? await entryFailures(entry) : new Set<string>();
  if (controller.signal.aborted || (entry && entry.page !== window.location.href)) return "unavailable";
  // A browser can report the parent module in its exception when a
  // dependency was missing. Its own preload may already have succeeded.
  if (primary && !entry?.available.has(primary)) urls.add(primary);
  const checks = [...urls].filter(url => !entry?.available.has(url)).map(async url => {
    const status = await refreshModule(url, controller);
    if (status === "available") entry?.available.add(url);
    return status;
  });
  if (!urls.size) return "unavailable";
  const statuses = await Promise.all(checks);
  if (statuses.every(status => status === "available") &&
    (!entry || [...entry.failed].every(url => entry.available.has(url)))) return "available";
  return statuses.includes("retired") && statuses.every(status => status !== "unavailable")
    ? "retired" : "unavailable";
}

async function refreshModule(url: string, controller: AbortController): Promise<ModuleStatus> {
  const timer = window.setTimeout(() => controller.abort(), 2_000);
  try {
    const response = await fetch(url, {
      cache: "reload", mode: "same-origin", redirect: "error", referrerPolicy: "no-referrer", signal: controller.signal,
    });
    // During a rollout even a fresh HTML entry may still point at a
    // missing chunk. A 200 HTML fallback is not a recovered script either.
    const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (response.status === 404 || response.status === 410 ||
      (response.status === 200 && type === "text/html")) return "retired";
    if (response.status !== 200 || !type || !/^(?:text|application)\/(?:javascript|ecmascript)$/u.test(type)) {
      return "unavailable";
    }
    return (await response.arrayBuffer()).byteLength > 0 && !controller.signal.aborted
      ? "available" : "unavailable";
  } catch {
    return "unavailable";
  } finally {
    window.clearTimeout(timer);
  }
}

const STARTUP_SCRIPT = /^\/assets\/startup-[\w-]{8}\.js$/u;

function startupScript(root: ParentNode): string | undefined {
  const scripts = [...root.querySelectorAll<HTMLScriptElement>('script[type="module"][src]')]
    .map(script => script.getAttribute("src"))
    .filter((src): src is string => Boolean(src && STARTUP_SCRIPT.test(src)));
  return scripts.length === 1 ? scripts[0] : undefined;
}

/** A retired route chunk can only be fixed by a different, live document.
 * Parse into an inert template and read only the build's fixed asset path. */
async function replacementEntryAvailable(controller: AbortController): Promise<boolean> {
  const current = startupScript(document);
  if (!current || controller.signal.aborted) return false;
  const timer = window.setTimeout(() => controller.abort(), 2_000);
  try {
    const response = await fetch("/", {
      cache: "reload", mode: "same-origin", redirect: "error", referrerPolicy: "no-referrer", signal: controller.signal,
    });
    if (response.status !== 200 || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "text/html") return false;
    const template = document.createElement("template");
    template.innerHTML = await response.text();
    const replacement = startupScript(template.content);
    if (!template.content.querySelector("#root") || !replacement || replacement === current || controller.signal.aborted) return false;
    const script = await fetch(replacement, {
      cache: "reload", mode: "same-origin", redirect: "error", referrerPolicy: "no-referrer", signal: controller.signal,
    });
    const type = script.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    return script.status === 200 && Boolean(type && /^(?:text|application)\/(?:javascript|ecmascript)$/u.test(type)) &&
      (await script.arrayBuffer()).byteLength > 0 && !controller.signal.aborted;
  } catch {
    return false;
  } finally {
    window.clearTimeout(timer);
  }
}

const STALE_ASSET_PATTERNS = [
  "Failed to fetch dynamically imported module",
  "error loading dynamically imported module",
  "Importing a module script failed",
  "Expected a JavaScript-or-Wasm module script",
  'MIME type of "text/html"',
  "ChunkLoadError",
];

export function isLikelyStaleAssetError(value: unknown): boolean {
  const text = errorText(value);
  if (STALE_ASSET_PATTERNS.some((pattern) => text.includes(pattern))) {
    return true;
  }
  return /\/assets\/[^ \n?]+\.js(?:\?|$)/u.test(text);
}

/**
 * Reload once (per URL, per cooldown) for a failed route preload after a
 * deploy. Returns whether recovery was started.
 *
 * Solid's `lazy()` turns a failed chunk import into an errored resource, so
 * route-chunk failures surface in an ErrorBoundary — never as the window
 * "error" / "unhandledrejection" events below. Boundaries call this directly.
 */
export function reloadForStaleAsset(value: unknown, routeBoundary = false): boolean {
  if (typeof window === "undefined" || performance.now() < ignoreAbortedImportsUntil) return false;
  // An offline chunk failure cannot be fixed by loading a new document.
  // Preserve the current page so the user can recover once connected again.
  if (window.navigator.onLine === false) return false;
  // Never fetch a URL from browser error text. Only a proven route preload
  // on the outer boundary can opt into the changed-build check.
  if (!failedRouteModule(value) && !isLikelyStaleAssetError(value)) return false;
  if (recentReload(window.location.href, Date.now())) return false;
  return requestReload(value, true, routeBoundary);
}

export function installStaleAssetReload(): void {
  if (typeof window === "undefined") return;

  window.addEventListener("error", (event) => {
    reloadForStaleAsset(event.error ?? event.message ?? event);
  });
  window.addEventListener("unhandledrejection", (event) => {
    reloadForStaleAsset(event.reason);
  });
}

function errorText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) {
    return `${value.name}: ${value.message}\n${value.stack ?? ""}`;
  }
  if (value && typeof value === "object") {
    const maybe = value as {
      readonly message?: unknown;
      readonly filename?: unknown;
      readonly target?: unknown;
      readonly srcElement?: unknown;
      readonly reason?: unknown;
    };
    const target = maybe.target ?? maybe.srcElement;
    const src =
      target && typeof target === "object" && "src" in target
        ? String((target as { readonly src?: unknown }).src ?? "")
        : "";
    return [
      typeof maybe.message === "string" ? maybe.message : "",
      typeof maybe.filename === "string" ? maybe.filename : "",
      src,
      maybe.reason ? errorText(maybe.reason) : "",
    ].join("\n");
  }
  return String(value ?? "");
}

function recentReload(href: string, now: number): boolean {
  const previous = readPreviousReload();
  return previous !== null && previous.href === href &&
    Number.isFinite(previous.at) && now - previous.at < RELOAD_COOLDOWN_MS;
}

function readPreviousReload(): {
  readonly href: string;
  readonly at: number;
} | null {
  try {
    const raw = window.sessionStorage.getItem(RELOAD_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      readonly href?: unknown;
      readonly at?: unknown;
    };
    if (typeof parsed.href !== "string" || typeof parsed.at !== "number") {
      return null;
    }
    return { href: parsed.href, at: parsed.at };
  } catch {
    return null;
  }
}
