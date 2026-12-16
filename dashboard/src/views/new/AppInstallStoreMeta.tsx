/**
 * Store-listing-only presentation sections and label helpers for `AppInstallPage`.
 * Loaded lazily via `routeModule` only when a Store listing handoff is present so
 * plain Git URL deep links (`/new?git=…`) never pull `StoreListingDetails`,
 * `store-labels`, or `store-catalogue`.
 */
import { Show } from "solid-js";
import type { TcsLocale } from "../../lib/tcs-aggregate.ts";
import type { TcsListing } from "../../lib/tcs-client.ts";
import { StoreGallery, StoreOfferDetails, StoreRating } from "../store/StoreListingDetails.tsx";
import { tcsCategoryLabel, tcsProviderLabel } from "../store/store-labels.ts";

export { StoreRating, tcsCategoryLabel, tcsProviderLabel };

export function StoreProductSection(props: {
  readonly listing: TcsListing;
  readonly appName: string;
  readonly description?: string;
  readonly locale: TcsLocale;
}) {
  return (
    <div class="iv-store-product">
      <StoreGallery gallery={props.listing.gallery} appName={props.appName} locale={props.locale} />
      <Show when={props.description}>
        {(text) => (
          <section class="iv-app-summary">
            <p class="iv-app-description">{text()}</p>
          </section>
        )}
      </Show>
      <StoreOfferDetails listing={props.listing} locale={props.locale} />
    </div>
  );
}
