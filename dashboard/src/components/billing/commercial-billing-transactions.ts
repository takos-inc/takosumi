import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  onCleanup,
} from "solid-js";
import {
  type CommercialBillingTransaction,
  loadCommercialBillingTransactions,
} from "../../lib/commercial-billing.ts";
import { settledOrUndefined } from "../../lib/resource-read.ts";

const TRANSACTION_PAGE_LIMIT = 20;

interface CommercialBillingTransactionScope {
  readonly basePath: `/${string}`;
  readonly workspaceId: string;
}

function scopeKey(scope: CommercialBillingTransactionScope): string {
  return `${scope.basePath}\0${scope.workspaceId}`;
}

function appendUniqueTransactions(
  current: readonly CommercialBillingTransaction[],
  incoming: readonly CommercialBillingTransaction[],
): readonly CommercialBillingTransaction[] {
  if (incoming.length === 0) return current;
  const seen = new Set(current.map((item) => item.transactionId));
  const fresh = incoming.filter((item) => {
    if (seen.has(item.transactionId)) return false;
    seen.add(item.transactionId);
    return true;
  });
  return fresh.length === 0 ? current : [...current, ...fresh];
}

/** Keeps the lazy statement read and its cursor under the billing panel's owner. */
export function createCommercialBillingTransactions(
  readScope: () => CommercialBillingTransactionScope,
) {
  const [opened, setOpened] = createSignal(false);
  let activePageController: AbortController | undefined;
  let activeLoadMoreController: AbortController | undefined;
  let scopeGeneration = 0;

  const abortPage = () => {
    activePageController?.abort();
    activePageController = undefined;
  };
  const abortLoadMore = () => {
    activeLoadMoreController?.abort();
    activeLoadMoreController = undefined;
  };

  onCleanup(() => {
    scopeGeneration += 1;
    abortPage();
    abortLoadMore();
  });

  const [page, { refetch }] = createResource(
    () => opened() ? readScope() : undefined,
    ({ basePath, workspaceId }) => {
      abortPage();
      const controller = new AbortController();
      activePageController = controller;
      return loadCommercialBillingTransactions({
        basePath,
        workspaceId,
        limit: TRANSACTION_PAGE_LIMIT,
        signal: controller.signal,
      }).finally(() => {
        if (activePageController === controller) {
          activePageController = undefined;
        }
      });
    },
  );
  const [items, setItems] = createSignal<readonly CommercialBillingTransaction[]>([]);
  const [nextCursor, setNextCursor] = createSignal<string>();
  const [error, setError] = createSignal<unknown>();
  const [loadMoreError, setLoadMoreError] = createSignal<unknown>();
  const [loadingMore, setLoadingMore] = createSignal(false);

  const activeScopeKey = createMemo(() =>
    opened() ? scopeKey(readScope()) : undefined,
  );
  createEffect(() => {
    activeScopeKey();
    scopeGeneration += 1;
    abortLoadMore();
    setItems([]);
    setNextCursor(undefined);
    setError(undefined);
    setLoadMoreError(undefined);
    setLoadingMore(false);
  });

  const pageValue = createMemo(() => {
    if (page.error) return undefined;
    return settledOrUndefined(page);
  });
  createEffect(() => {
    if (page.loading) return;
    const pageError = page.error;
    const current = pageValue();
    if (pageError) {
      setError(pageError);
      return;
    }
    if (current) {
      setItems(current.items);
      setNextCursor(current.nextCursor);
      setError(undefined);
      setLoadMoreError(undefined);
    }
  });

  async function loadMore() {
    const cursor = nextCursor();
    if (!cursor || loadingMore() || page.loading) return;
    const scope = readScope();
    const startedScope = scopeKey(scope);
    const startedGeneration = scopeGeneration;
    abortLoadMore();
    const controller = new AbortController();
    activeLoadMoreController = controller;
    setLoadingMore(true);
    const isStale = () =>
      controller.signal.aborted ||
      startedGeneration !== scopeGeneration ||
      !opened() ||
      scopeKey(readScope()) !== startedScope;
    try {
      const continuation = await loadCommercialBillingTransactions({
        basePath: scope.basePath,
        workspaceId: scope.workspaceId,
        limit: TRANSACTION_PAGE_LIMIT,
        cursor,
        signal: controller.signal,
      });
      if (isStale()) return;
      setItems((current) => appendUniqueTransactions(current, continuation.items));
      setNextCursor(continuation.nextCursor);
      setLoadMoreError(undefined);
    } catch (failure) {
      if (isStale()) return;
      setLoadMoreError(failure);
    } finally {
      if (activeLoadMoreController === controller) {
        activeLoadMoreController = undefined;
        setLoadingMore(false);
      }
    }
  }

  function retry() {
    if (loadMoreError()) return loadMore();
    if (page.loading) return;
    return refetch();
  }

  return {
    open() {
      setOpened(true);
    },
    opened,
    items,
    error,
    loadMoreError,
    loading: () => page.loading,
    canLoadMore: () =>
      Boolean(nextCursor()) && !page.loading && !error() && !loadMoreError(),
    loadingMore,
    loadMore,
    retry,
  };
}
