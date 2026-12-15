import { isLikelyStaleAssetError } from "./chunk-reload.ts";
import { OfflineRouteError } from "./offline.ts";
import { failedRouteModule } from "./route-module.ts";

/** True when `value` came from a failed or unrequested dynamic chunk import. */
export function isChunkLoadError(value: unknown): boolean {
  return (
    value instanceof OfflineRouteError ||
    Boolean(failedRouteModule(value)) ||
    isLikelyStaleAssetError(value)
  );
}

/** Map a dynamic chunk import failure to localized copy without leaking asset URLs. */
export function chunkLoadErrorMessage(
  value: unknown,
  translate: (key: "errorBoundary.routeOffline" | "errorBoundary.routeInterrupted") => string,
): string | undefined {
  if (value instanceof OfflineRouteError) {
    return translate("errorBoundary.routeOffline");
  }
  if (Boolean(failedRouteModule(value)) || isLikelyStaleAssetError(value)) {
    const offline = typeof navigator !== "undefined" && navigator.onLine === false;
    return translate(offline ? "errorBoundary.routeOffline" : "errorBoundary.routeInterrupted");
  }
  return undefined;
}
