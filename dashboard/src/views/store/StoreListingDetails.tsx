import { createEffect, createSignal, createUniqueId, For, on, onCleanup, Show } from "solid-js";
import { ChevronDown, ChevronLeft, ChevronRight, ExternalLink, Play, Star, X } from "lucide-solid";
import type { TcsLocale } from "../../lib/tcs-aggregate.ts";
import {
  fetchTcsReviewsPage,
  tcsListingPageHref,
  type TcsGalleryItem,
  type TcsListing,
  type TcsLocalizedText,
  type TcsRating,
  type TcsReviewsPage,
} from "../../lib/tcs-client.ts";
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
    setSelectedIndex(index);
    dialog?.showModal();
  };
  const step = (delta: -1 | 1) => {
    const total = count();
    const current = selectedIndex();
    if (total <= 1 || current === undefined) return;
    setSelectedIndex((current + delta + total) % total);
  };
  return (
    <Show when={count() > 0}>
      <section class="tcs-product-section tcs-product-gallery" aria-label={labels().screenshots}>
        <ul class="tcs-product-media">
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
          onClose={() => setSelectedIndex(undefined)}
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
                  <span class="tcs-product-media-counter" data-testid="store-gallery-counter">
                    {selectedIndex()! + 1} / {count()}
                  </span>
                  <button type="button" aria-label={labels().previous} onClick={() => step(-1)}>
                    <ChevronLeft size={20} aria-hidden="true" />
                  </button>
                  <button type="button" aria-label={labels().next} onClick={() => step(1)}>
                    <ChevronRight size={20} aria-hidden="true" />
                  </button>
                </Show>
                <button type="button" aria-label={labels().close} onClick={() => dialog?.close()}>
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
  let reviewsPanel: HTMLDetailsElement | undefined;
  let pending: AbortController | undefined;
  onCleanup(() => pending?.abort());

  async function load(cursor?: string) {
    pending?.abort();
    const { primaryServer, id } = props.listing;
    if (!primaryServer) return;
    const request = new AbortController();
    pending = request;
    setLoading(true);
    setFailed(false);
    try {
      const page = await fetchTcsReviewsPage(primaryServer, id, {
        cursor,
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(8000)]),
      });
      if (!request.signal.aborted) {
        setReviews((current) => page && cursor && current
          ? { ...page, items: [...current.items, ...page.items] }
          : page);
      }
    } catch {
      if (!request.signal.aborted) setFailed(true);
    } finally {
      if (!request.signal.aborted) setLoading(false);
    }
  }

  createEffect(on(
    () => JSON.stringify([props.listing.primaryServer, props.listing.id]),
    () => {
      pending?.abort();
      if (reviewsPanel) reviewsPanel.open = false;
      setReviews(undefined);
      setLoading(false);
      setFailed(false);
    },
  ));

  const hasRating = () => Boolean(props.listing.rating && props.listing.rating.count > 0);
  const showReviews = () => reviews() !== null && (hasRating() || Boolean(reviews()?.items.length));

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
                <ul class="tcs-product-review-list">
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
          <Show when={failed()}>
            <p role="status" class="tcs-product-muted">{labels().failed}</p>
          </Show>
          <Show when={reviews()?.nextCursor || failed()}>
            <button class="tcs-product-aux" type="button" disabled={loading()} onClick={() => void load(reviews()?.nextCursor)}>
              {failed() ? labels().retry : labels().more}
            </button>
          </Show>
          <Show when={reviews() || hasRating()}>
            <div class="tcs-product-review-actions">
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
