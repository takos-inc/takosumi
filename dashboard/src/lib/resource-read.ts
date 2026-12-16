/**
 * Throw-free reads of a Solid resource.
 *
 * In solid-js 1.9 BOTH `resource()` and `resource.latest` rethrow once a load
 * has failed and nothing is in flight — `latest` only returns the previous
 * value while a refetch is pending. A view that guards with `resource.latest`
 * therefore never reaches its own not-found / retry branch: the read throws
 * first and the error escapes to the nearest ErrorBoundary.
 */
import { type Accessor, createMemo, type Resource } from "solid-js";

/** `resource.latest`, but `undefined` exactly where `latest` would throw. */
export function latestOrUndefined<T>(resource: Resource<T>): T | undefined {
  if (resource.error !== undefined && !resource.loading) return undefined;
  return resource.latest;
}

/**
 * The loaded value of a supporting lookup (names for ids), or `undefined`
 * until it has loaded. Never suspends the page: in Solid 1.9 `.latest` only
 * registers with `<Suspense>` while unresolved/pending, so guarding with
 * `.state === "ready"` avoids suspending while keeping `.latest` tracked for
 * reactive `mutate()` notifications.
 */
export function readyOrUndefined<T>(resource: Resource<T>): T | undefined {
  return resource.state === "ready" ? resource.latest : undefined;
}

/**
 * The last settled value of a resource (`ready` or `refreshing` with no error),
 * or `undefined` while pending/unresolved/errored. Checking `.state` and
 * `.error` before reading `.latest` avoids registering with `<Suspense>` while
 * unresolved/pending — keeping initial skeletons local and retaining rows on
 * refetch — while keeping `.latest` tracked so in-place `mutate()`
 * notifications propagate reactively in Solid 1.9.
 */
export function settledOrUndefined<T>(resource: Resource<T>): T | undefined {
  const state = resource.state;
  return (state === "ready" || state === "refreshing") && !resource.error
    ? resource.latest
    : undefined;
}

/**
 * The newest successfully loaded value, kept on screen when a later refetch
 * fails. `belongs` scopes every value to the entity the view currently shows:
 * while a different id loads, `latest` still holds the previous id's value,
 * and neither that nor a value kept after a failure may render (or drive
 * effects) under the new id. Pair it with `resource.error` for a quiet
 * "could not refresh" notice.
 */
export function createLastGoodValue<T>(
  resource: Resource<T>,
  belongs: (value: T) => boolean,
  retainOnError: (error: unknown) => boolean = () => true,
): Accessor<T | undefined> {
  return createMemo<T | undefined>((previous) => {
    if (resource.error !== undefined && !retainOnError(resource.error)) {
      return undefined;
    }
    const current = latestOrUndefined(resource);
    if (current !== undefined) return belongs(current) ? current : undefined;
    if (
      resource.error !== undefined &&
      previous !== undefined &&
      belongs(previous)
    ) {
      return previous;
    }
    return undefined;
  });
}
