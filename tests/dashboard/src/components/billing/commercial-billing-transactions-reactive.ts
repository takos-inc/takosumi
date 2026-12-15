import { afterEach, expect, test } from "bun:test";
import { resolve } from "node:path";
import { createCommercialBillingTransactions } from "../../../../../dashboard/src/components/billing/commercial-billing-transactions.ts";
import { CommercialBillingRequestError } from "../../../../../dashboard/src/lib/commercial-billing.ts";

const solid = await import(
  resolve(
    import.meta.dir,
    "../../../../../dashboard/node_modules/solid-js/dist/solid.js",
  )
);

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const settle = (ms = 0) => new Promise((done) => setTimeout(done, ms));

function deferred<T>() {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolvePromise = res;
    rejectPromise = rej;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

function tx(id: string, workspaceId = "ws_1", amountUsdMicros = 250) {
  return {
    transactionId: id,
    status: "charged" as const,
    workspaceId,
    resourceId: `tkrn:res_${id}`,
    resourceGeneration: 1,
    interfaceRevision: "v1",
    pricingActivationId: "pricing_1",
    meterId: "managed.operation",
    operation: "object.put",
    quantity: "1",
    unit: "request",
    amountUsdMicros,
    currency: "USD",
    acceptedAt: "2026-07-29T01:02:03.000Z",
  };
}

test("page-2 failure preserves loaded rows and retry replays the continuation cursor with deduplication", async () => {
  const requests: URL[] = [];
  let page2Attempts = 0;
  const retryGate = deferred<Response>();

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "https://app.takosumi.example");
    requests.push(url);
    const cursor = url.searchParams.get("cursor");
    if (!cursor) {
      return Response.json({
        items: [tx("op_1"), tx("op_2")],
        nextCursor: "cursor_2",
      });
    }
    page2Attempts += 1;
    if (page2Attempts === 1) {
      return Response.json(
        { error: { message: "billing ledger unavailable" } },
        { status: 503 },
      );
    }
    return retryGate.promise;
  }) as typeof fetch;

  await solid.createRoot(async (dispose: () => void) => {
    try {
      const transactions = createCommercialBillingTransactions(() => ({
        basePath: "/api/v1/billing",
        workspaceId: "ws_1",
      }));
      transactions.open();
      await settle();

      expect(transactions.items().map((item) => item.transactionId)).toEqual([
        "op_1",
        "op_2",
      ]);
      expect(transactions.error()).toBeUndefined();
      expect(transactions.loadMoreError()).toBeUndefined();
      expect(transactions.canLoadMore()).toBe(true);

      await transactions.loadMore();
      // Loaded rows remain visible, DataTable error stays unset, and loadMoreError captures the failure.
      expect(transactions.items().map((item) => item.transactionId)).toEqual([
        "op_1",
        "op_2",
      ]);
      expect(transactions.error()).toBeUndefined();
      expect(transactions.loadMoreError()).toBeInstanceOf(
        CommercialBillingRequestError,
      );
      expect(
        (transactions.loadMoreError() as CommercialBillingRequestError).status,
      ).toBe(503);
      expect(transactions.canLoadMore()).toBe(false);
      expect(transactions.loadingMore()).toBe(false);

      // Retry replays cursor_2 rather than refetching page 1, keeping busy state visible while in flight.
      const retrying = transactions.retry();
      await settle();
      expect(transactions.loadingMore()).toBe(true);
      expect(transactions.loadMoreError()).toBeInstanceOf(
        CommercialBillingRequestError,
      );
      expect(requests).toHaveLength(3);
      expect(requests[2]?.searchParams.get("cursor")).toBe("cursor_2");

      // Continuation includes a duplicate op_2 which must be deduplicated cleanly.
      retryGate.resolve(
        Response.json({
          items: [tx("op_2"), tx("op_3")],
          nextCursor: "cursor_3",
        }),
      );
      await retrying;
      await settle();

      expect(transactions.items().map((item) => item.transactionId)).toEqual([
        "op_1",
        "op_2",
        "op_3",
      ]);
      expect(transactions.error()).toBeUndefined();
      expect(transactions.loadMoreError()).toBeUndefined();
      expect(transactions.loadingMore()).toBe(false);
      expect(transactions.canLoadMore()).toBe(true);
    } finally {
      dispose();
    }
  });
});

test("initial page-1 failure retries page 1 and recovers cleanly", async () => {
  let attempts = 0;
  globalThis.fetch = (async () => {
    attempts += 1;
    if (attempts === 1) {
      return new Response("", { status: 503 });
    }
    return Response.json({ items: [tx("op_first")] });
  }) as typeof fetch;

  await solid.createRoot(async (dispose: () => void) => {
    try {
      const transactions = createCommercialBillingTransactions(() => ({
        basePath: "/api/v1/billing",
        workspaceId: "ws_1",
      }));
      transactions.open();
      await settle();

      expect(transactions.items()).toEqual([]);
      expect(transactions.error()).toBeInstanceOf(CommercialBillingRequestError);
      expect(transactions.loadMoreError()).toBeUndefined();

      await transactions.retry();
      await settle();

      expect(transactions.error()).toBeUndefined();
      expect(transactions.loadMoreError()).toBeUndefined();
      expect(transactions.items().map((item) => item.transactionId)).toEqual([
        "op_first",
      ]);
      expect(transactions.canLoadMore()).toBe(false);
    } finally {
      dispose();
    }
  });
});

test("switching workspaceId mid-flight aborts old loadMore and drops stale workspace rows and errors", async () => {
  const ws1LoadMore = deferred<Response>();
  const ws2Page1 = deferred<Response>();
  let ws1LoadMoreSignal: AbortSignal | undefined;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "https://app.takosumi.example");
    const ws = url.searchParams.get("workspaceId");
    const cursor = url.searchParams.get("cursor");
    if (ws === "ws_1" && !cursor) {
      return Response.json({
        items: [tx("ws1_1", "ws_1")],
        nextCursor: "ws1_c2",
      });
    }
    if (ws === "ws_1" && cursor === "ws1_c2") {
      ws1LoadMoreSignal = init?.signal ?? undefined;
      return ws1LoadMore.promise;
    }
    if (ws === "ws_2" && !cursor) {
      return ws2Page1.promise;
    }
    throw new Error(`unexpected request: ${url.toString()}`);
  }) as typeof fetch;

  await solid.createRoot(async (dispose: () => void) => {
    try {
      const [workspaceId, setWorkspaceId] = solid.createSignal("ws_1");
      const transactions = createCommercialBillingTransactions(() => ({
        basePath: "/api/v1/billing",
        workspaceId: workspaceId(),
      }));
      transactions.open();
      await settle();

      expect(transactions.items().map((item) => item.transactionId)).toEqual([
        "ws1_1",
      ]);

      // Kick off ws_1 page 2, then immediately switch to ws_2 before it finishes.
      const staleLoad = transactions.loadMore();
      await settle();
      expect(ws1LoadMoreSignal?.aborted).toBe(false);
      expect(transactions.loadingMore()).toBe(true);

      setWorkspaceId("ws_2");
      await settle();

      expect(ws1LoadMoreSignal?.aborted).toBe(true);
      expect(transactions.items()).toEqual([]);
      expect(transactions.loadingMore()).toBe(false);

      // Resolve ws_2 page 1, then simulate a late stale ws_1 loadMore resolution.
      ws2Page1.resolve(Response.json({ items: [tx("ws2_1", "ws_2")] }));
      await settle();
      expect(transactions.items().map((item) => item.transactionId)).toEqual([
        "ws2_1",
      ]);

      ws1LoadMore.resolve(
        Response.json({
          items: [tx("ws1_stale", "ws_1")],
          nextCursor: "ws1_c3",
        }),
      );
      await staleLoad;
      await settle();

      // Stale ws_1 rows and cursor must never bleed into ws_2.
      expect(transactions.items().map((item) => item.transactionId)).toEqual([
        "ws2_1",
      ]);
      expect(transactions.canLoadMore()).toBe(false);
      expect(transactions.loadMoreError()).toBeUndefined();
    } finally {
      dispose();
    }
  });
});

test("switching workspaceId while page-1 and loadMore fail ignores stale abort/error rejections", async () => {
  const ws1Page1 = deferred<Response>();
  let ws1Page1Signal: AbortSignal | undefined;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "https://app.takosumi.example");
    const ws = url.searchParams.get("workspaceId");
    if (ws === "ws_1") {
      ws1Page1Signal = init?.signal ?? undefined;
      return ws1Page1.promise;
    }
    return Response.json({ items: [tx("ws2_clean", "ws_2")] });
  }) as typeof fetch;

  await solid.createRoot(async (dispose: () => void) => {
    try {
      const [workspaceId, setWorkspaceId] = solid.createSignal("ws_1");
      const transactions = createCommercialBillingTransactions(() => ({
        basePath: "/api/v1/billing",
        workspaceId: workspaceId(),
      }));
      transactions.open();
      await settle();
      expect(ws1Page1Signal?.aborted).toBe(false);

      setWorkspaceId("ws_2");
      await settle();
      expect(ws1Page1Signal?.aborted).toBe(true);

      // Rejecting the aborted ws_1 page-1 request must not poison ws_2.
      ws1Page1.reject(new DOMException("Aborted", "AbortError"));
      await settle();

      expect(transactions.error()).toBeUndefined();
      expect(transactions.items().map((item) => item.transactionId)).toEqual([
        "ws2_clean",
      ]);
    } finally {
      dispose();
    }
  });
});

test("owner cleanup aborts in-flight loadMore request", async () => {
  const inflight = deferred<Response>();
  let loadMoreSignal: AbortSignal | undefined;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "https://app.takosumi.example");
    if (!url.searchParams.get("cursor")) {
      return Response.json({ items: [tx("op_1")], nextCursor: "c2" });
    }
    loadMoreSignal = init?.signal ?? undefined;
    return inflight.promise;
  }) as typeof fetch;

  let loadMorePromise: Promise<void> | undefined;
  let disposeRoot!: () => void;

  const transactions = solid.createRoot((dispose: () => void) => {
    disposeRoot = dispose;
    return createCommercialBillingTransactions(() => ({
      basePath: "/api/v1/billing",
      workspaceId: "ws_1",
    }));
  });

  transactions.open();
  await settle();
  loadMorePromise = transactions.loadMore();
  await settle();
  expect(loadMoreSignal?.aborted).toBe(false);

  disposeRoot();
  expect(loadMoreSignal?.aborted).toBe(true);

  inflight.reject(new DOMException("Aborted", "AbortError"));
  await loadMorePromise;
  expect(transactions.loadMoreError()).toBeUndefined();
});
