import { batch, createEffect, createSignal, createUniqueId, For, on, onCleanup, Show } from "solid-js";
import { ChevronDown, ChevronLeft, ChevronRight, ExternalLink, Play, Star, X } from "lucide-solid";
import type { TcsLocale } from "../../lib/tcs-aggregate.ts";
import type {
  TcsGalleryItem,
  TcsListing,
  TcsLocalizedText,
  TcsRating,
  TcsReviewsPage,
} from "../../lib/tcs-client.ts";
import {
  fetchTcsReviewsPage,
  tcsListingPageHref,
} from "../../lib/tcs-detail.ts";
import "./StoreListingDetails.css";

const copy = {
  ja: {
    screenshots: "スクリーンショット",
    video: "プレビュー動画",
    close: "閉じる",
    previous: "前へ",
    next: "次へ",
    whatsNew: "更新情報",
    reviews: "評価とレビュー",
    loading: "読み込み中…",
    failed: "レビューを読み込めませんでした。",
    unavailable: "このストアではレビュー一覧を表示できません。",
    retry: "再試行",
    more: "レビューをもっと見る",
    write: "レビューを書く",
    save: "あとで見る",
  },
  en: {
    screenshots: "Screenshots",
    video: "Preview video",
    close: "Close",
    previous: "Previous",
    next: "Next",
    whatsNew: "What’s new",
    reviews: "Ratings and reviews",
    loading: "Loading…",
    failed: "Reviews couldn’t be loaded.",
    unavailable: "Reviews aren’t available from this store.",
    retry: "Retry",
    more: "More reviews",
    write: "Write a review",
    save: "Save for later",
  },
} as const;

function display(text: TcsLocalizedText | undefined, locale: TcsLocale) {
  return text?.[locale]?.trim() || text?.en?.trim() || text?.ja?.trim();
}

const score = (value: number, locale: TcsLocale) =>
  new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(value);

export function StoreRating(props: {
  readonly rating?: TcsRating;
  readonly locale: TcsLocale;
}) {
  return (
    <Show when={props.rating && props.rating.count > 0 ? props.rating : undefined}>
      {(rating) => (
        <span class="tcs-product-rating" data-testid="store-rating">
          <Star size={14} fill="currentColor" aria-hidden="true" />
          <span>{score(rating().average, props.locale)} / 5</span>
          <span>({new Intl.NumberFormat(props.locale).format(rating().count)})</span>
        </span>
      )}
    </Show>
  );
}

export function StoreGallery(props: {
  readonly gallery?: readonly TcsGalleryItem[];
  readonly appName: string;
  readonly locale: TcsLocale;
}) {
  const titleId = createUniqueId();
  let dialog: HTMLDialogElement | undefined;
  let closeBtn: HTMLButtonElement | undefined;
  let mediaList: HTMLUListElement | undefined;
  let previousFocus: HTMLElement | null = null;
  let lastViewedIndex: number | undefined;
  const [selectedIndex, setSelectedIndex] = createSignal<number>();
  const items = () => props.gallery ?? [];
  const count = () => items().length;
  const selected = () => {
    const index = selectedIndex();
    return index === undefined ? undefined : items()[index];
  };
  const labels = () => copy[props.locale];
  const assetLabel = (item: TcsGalleryItem, index: number) =>
    display(item.alt, props.locale) ||
      (item.kind === "video"
        ? labels().video
        : `${props.appName} · ${labels().screenshots} ${index + 1}`);
  const open = (index: number) => {
    const total = count();
    if (total === 0) return;
    const clamped = Math.max(0, Math.min(index, total - 1));
    previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    lastViewedIndex = clamped;
    setSelectedIndex(clamped);
    if (dialog && !dialog.open) dialog.showModal();
    queueMicrotask(() => {
      if (dialog?.open && closeBtn?.isConnected) closeBtn.focus({ preventScroll: true });
    });
  };
  const step = (delta: -1 | 1) => {
    const total = count();
    const current = selectedIndex();
    if (total <= 1 || current === undefined) return;
    const next = (current + delta + total) % total;
    lastViewedIndex = next;
    setSelectedIndex(next);
  };
  createEffect(() => {
    const total = count();
    const current = selectedIndex();
    if (current === undefined) return;
    if (total === 0) {
      setSelectedIndex(undefined);
      if (dialog?.open) dialog.close();
    } else if (current >= total) {
      const clamped = total - 1;
      lastViewedIndex = clamped;
      setSelectedIndex(clamped);
    }
  });
  onCleanup(() => {
    if (dialog?.open) dialog.close();
  });
  return (
    <Show when={count() > 0}>
      <section class="tcs-product-section tcs-product-gallery" aria-label={labels().screenshots}>
        <ul ref={mediaList} class="tcs-product-media">
          <For each={items()}>
            {(item, index) => (
              <li>
                <button type="button" aria-label={assetLabel(item, index())} onClick={() => open(index())}>
                  <Show when={item.kind === "image"} fallback={
                    <span class="tcs-product-video-tile"><Play size={24} aria-hidden="true" />{labels().video}</span>
                  }>
                    <img
                      src={item.url}
                      alt=""
                      width={item.width}
                      height={item.height}
                      loading="lazy"
                      decoding="async"
                      crossorigin="anonymous"
                      referrerpolicy="no-referrer"
                    />
                  </Show>
                </button>
              </li>
            )}
          </For>
        </ul>
        <dialog
          ref={dialog}
          class="tcs-product-media-dialog"
          aria-labelledby={titleId}
          onClose={() => {
            const viewed = selectedIndex() ?? lastViewedIndex;
            setSelectedIndex(undefined);
            lastViewedIndex = undefined;
            const fallback = previousFocus;
            previousFocus = null;
            const thumb = viewed !== undefined
              ? mediaList?.querySelectorAll<HTMLButtonElement>("li > button")[viewed]
              : undefined;
            const target = thumb?.isConnected ? thumb : fallback?.isConnected ? fallback : undefined;
            if (target) {
              queueMicrotask(() => {
                if (target.isConnected) target.focus({ preventScroll: true });
              });
            }
          }}
          onClick={(event) => {
            if (event.target === dialog) dialog?.close();
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              return;
            }
            if (
              event.altKey ||
              event.ctrlKey ||
              event.metaKey ||
              event.target instanceof HTMLVideoElement ||
              event.target instanceof HTMLInputElement ||
              event.target instanceof HTMLTextAreaElement ||
              event.target instanceof HTMLSelectElement
            ) {
              return;
            }
            if (event.key === "ArrowLeft" && count() > 1) {
              event.preventDefault();
              step(-1);
            } else if (event.key === "ArrowRight" && count() > 1) {
              event.preventDefault();
              step(1);
            }
          }}
        >
          <div class="tcs-product-media-dialog-frame">
            <header>
              <h2 id={titleId}>{selected()?.kind === "video" ? labels().video : labels().screenshots}</h2>
              <div class="tcs-product-media-dialog-controls">
                <Show when={count() > 1 && selectedIndex() !== undefined}>
                  <span
                    class="tcs-product-media-counter"
                    data-testid="store-gallery-counter"
                    aria-live="polite"
                    aria-atomic="true"
                  >
                    {selectedIndex()! + 1} / {count()}
                  </span>
                  <button type="button" aria-label={labels().previous} onClick={() => step(-1)}>
                    <ChevronLeft size={20} aria-hidden="true" />
                  </button>
                  <button type="button" aria-label={labels().next} onClick={() => step(1)}>
                    <ChevronRight size={20} aria-hidden="true" />
                  </button>
                </Show>
                <button ref={closeBtn} type="button" aria-label={labels().close} onClick={() => dialog?.close()}>
                  <X size={20} aria-hidden="true" />
                </button>
              </div>
            </header>
            <Show when={selected()} keyed>
              {(item) => (
                <Show when={item.kind === "image"} fallback={
                  <video
                    src={item.url}
                    width={item.width}
                    height={item.height}
                    controls
                    playsinline
                    preload="none"
                    crossorigin="anonymous"
                    aria-label={assetLabel(item, selectedIndex() ?? 0)}
                  />
                }>
                  <img
                    src={item.url}
                    alt={assetLabel(item, selectedIndex() ?? 0)}
                    width={item.width}
                    height={item.height}
                    decoding="async"
                    crossorigin="anonymous"
                    referrerpolicy="no-referrer"
                  />
                </Show>
              )}
            </Show>
          </div>
        </dialog>
      </section>
    </Show>
  );
}

function formatReviewDate(value: string, locale: TcsLocale): string | undefined {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeZone: "UTC",
  }).format(date) : undefined;
}

export function StoreOfferDetails(props: {
  readonly listing: TcsListing;
  readonly locale: TcsLocale;
}) {
  const labels = () => copy[props.locale];
  const href = (section: "reviews" | "save") => props.listing.primaryServer
    ? tcsListingPageHref(props.listing.primaryServer, props.listing.id, section)
    : undefined;
  const [reviews, setReviews] = createSignal<TcsReviewsPage | null>();
  const [loading, setLoading] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const [retrying, setRetrying] = createSignal(false);
  let reviewsPanel: HTMLDetailsElement | undefined;
  let reviewList: HTMLUListElement | undefined;
  let reviewActions: HTMLDivElement | undefined;
  let moreBtn: HTMLButtonElement | undefined;
  let pending: AbortController | undefined;
  onCleanup(() => pending?.abort());

  async function load(cursor?: string) {
    pending?.abort();
    const { primaryServer, id } = props.listing;
    if (!primaryServer) return;
    const previousCount = reviews()?.items.length ?? 0;
    const hadMoreFocus = Boolean(moreBtn && document.activeElement === moreBtn);
    const isRetry = failed();
    const request = new AbortController();
    pending = request;
    batch(() => {
      setLoading(true);
      setRetrying(isRetry);
      setFailed(false);
    });
    try {
      const page = await fetchTcsReviewsPage(primaryServer, id, {
        cursor,
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(8000)]),
      });
      if (!request.signal.aborted) {
        const willRemoveMore = !page?.nextCursor;
        const firstNewIndex = cursor ? previousCount : 0;
        setReviews((current) => {
          if (page && cursor && current) {
            return { ...page, items: [...current.items, ...page.items] };
          }
          if (!page && cursor && current) {
            return { ...current, nextCursor: undefined };
          }
          return page;
        });
        if (hadMoreFocus && willRemoveMore) {
          queueMicrotask(() => {
            if (request.signal.aborted) return;
            const active = document.activeElement;
            if (active && active !== document.body && active !== document.documentElement) return;
            const newItem = page && page.items.length > 0
              ? reviewList?.querySelectorAll<HTMLLIElement>(":scope > li")[firstNewIndex]
              : undefined;
            const fallback = reviewActions?.querySelector<HTMLElement>("a, button")
              ?? reviewsPanel?.querySelector<HTMLElement>("summary");
            const target = newItem?.isConnected ? newItem : fallback?.isConnected ? fallback : undefined;
            if (!target) return;
            if (target === newItem && !target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
            target.focus({ preventScroll: true });
          });
        }
      }
    } catch {
      if (!request.signal.aborted) setFailed(true);
    } finally {
      if (!request.signal.aborted) {
        batch(() => {
          setLoading(false);
          setRetrying(false);
        });
      }
    }
  }

  createEffect(on(
    () => JSON.stringify([props.listing.primaryServer, props.listing.id]),
    () => {
      pending?.abort();
      if (reviewsPanel) reviewsPanel.open = false;
      batch(() => {
        setReviews(undefined);
        setLoading(false);
        setFailed(false);
        setRetrying(false);
      });
    },
  ));

  const hasRating = () => Boolean(props.listing.rating && props.listing.rating.count > 0);
  // Keep `<details>` mounted when `/reviews` returns 404/501 (`null`) so an
  // open, focused disclosure is never destroyed out from under the user.
  const showReviews = () => hasRating() || Boolean(reviews()?.items.length);

  return (
    <div class="tcs-product-details">
      <Show when={display(props.listing.releaseNotes, props.locale)}>
        {(notes) => (
          <section class="tcs-product-section">
            <h2>{labels().whatsNew}</h2>
            <p>{notes()}</p>
          </section>
        )}
      </Show>
      <Show when={showReviews()}>
        <details
          class="tcs-product-reviews"
          ref={reviewsPanel}
          onToggle={(event) => {
            if (event.currentTarget.open && reviews() === undefined && !loading() && !failed()) void load();
          }}
        >
          <summary><span>{labels().reviews}</span><ChevronDown size={18} aria-hidden="true" /></summary>
          <Show when={hasRating()}>
            <StoreRating rating={props.listing.rating} locale={props.locale} />
          </Show>
          <Show when={reviews()}>
            {(page) => (
              <Show when={page().items.length > 0}>
                <ul ref={reviewList} class="tcs-product-review-list">
                  <For each={page().items}>
                    {(review) => (
                      <li>
                        <p>
                          <strong>{review.author}</strong>
                          <span class="tcs-product-rating"><Star size={13} fill="currentColor" aria-hidden="true" />{review.stars} / 5</span>
                          <Show when={formatReviewDate(review.updatedAt, props.locale)}>
                            {(date) => <time dateTime={review.updatedAt}>{date()}</time>}
                          </Show>
                        </p>
                        <Show when={review.text}>{(message) => <p>{message()}</p>}</Show>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            )}
          </Show>
          <Show when={loading()}><p role="status" class="tcs-product-muted">{labels().loading}</p></Show>
          <Show when={reviews() === null && !loading() && !failed()}>
            <p role="status" class="tcs-product-muted">{labels().unavailable}</p>
          </Show>
          <Show when={failed()}>
            <p role="alert" class="tcs-product-muted">{labels().failed}</p>
          </Show>
          <Show when={reviews()?.nextCursor || failed() || retrying()}>
            <button
              ref={moreBtn}
              class="tcs-product-aux"
              type="button"
              aria-busy={loading() ? "true" : undefined}
              aria-disabled={loading() ? "true" : undefined}
              onClick={() => {
                if (loading()) return;
                void load(reviews()?.nextCursor);
              }}
            >
              {failed() || retrying() ? labels().retry : labels().more}
            </button>
          </Show>
          <Show when={reviews() || hasRating()}>
            <div ref={reviewActions} class="tcs-product-review-actions">
              <Show when={href("reviews")}>
                {(url) => <a class="tcs-product-aux" href={url()} target="_blank" rel="noopener noreferrer">{labels().write}<ExternalLink size={14} aria-hidden="true" /></a>}
              </Show>
              <Show when={href("save")}>
                {(url) => <a class="tcs-product-aux" href={url()} target="_blank" rel="noopener noreferrer">{labels().save}<ExternalLink size={14} aria-hidden="true" /></a>}
              </Show>
            </div>
          </Show>
        </details>
      </Show>
    </div>
  );
}
