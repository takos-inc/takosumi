/**
 * Shared offline and stale-asset chunk-error classification and recovery
 * helpers for lazy sub-section ErrorBoundaries.
 */
import { onCleanup, type Accessor } from "solid-js";
import {
  cancelDashboardRecovery,
  checkingDashboardAsset,
  isLikelyStaleAssetError,
  reloadDashboard,
  reloadForStaleAsset,
} from "./chunk-reload.ts";
import { createOfflineState, OfflineRouteError } from "./offline.ts";
import { failedRouteModule } from "./route-module.ts";

export interface LazyChunkErrorState {
  readonly offline: Accessor<boolean>;
  readonly isOfflineError: boolean;
  readonly isStaleAsset: boolean;
  readonly isCheckingReload: () => boolean;
  readonly reload: () => void;
}

export function isOfflineChunkError(error: unknown): boolean {
  return error instanceof OfflineRouteError;
}

export function isStaleAssetChunkError(error: unknown): boolean {
  return (
    !isOfflineChunkError(error) &&
    (Boolean(failedRouteModule(error)) || isLikelyStaleAssetError(error))
  );
}

export function reloadAfterStaleAsset(error: unknown): void {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  reloadDashboard(error);
}

/**
 * Classifies a lazy-boundary error, subscribes to offline state, optionally
 * triggers one-shot post-deploy stale-asset reload, and cancels pending asset
 * verification on cleanup.
 */
export function useLazyChunkError(
  error: unknown,
  options?: {
    readonly autoReloadStaleAsset?: boolean;
    readonly rethrowNonChunk?: boolean;
    readonly logLabel?: string;
  },
): LazyChunkErrorState {
  const isOfflineError = isOfflineChunkError(error);
  const isStaleAsset = isStaleAssetChunkError(error);
  if (options?.rethrowNonChunk && !isOfflineError && !isStaleAsset) {
    throw error;
  }
  if (options?.logLabel && !isOfflineError) {
    console.error(options.logLabel, error);
  }
  const offline = createOfflineState();
  if (options?.autoReloadStaleAsset && isStaleAsset) {
    if (!offline()) reloadForStaleAsset(error);
  }
  onCleanup(() => {
    if (!isOfflineError && (!options?.autoReloadStaleAsset || isStaleAsset)) {
      cancelDashboardRecovery(error);
    }
  });
  return {
    offline,
    isOfflineError,
    isStaleAsset,
    isCheckingReload: () => checkingDashboardAsset(error),
    reload: () => {
      if (!offline()) reloadAfterStaleAsset(error);
    },
  };
}
