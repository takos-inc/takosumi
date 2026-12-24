import { ArrowLeft } from "lucide-solid";
import AppFace from "../../components/AppFace.tsx";
import { appMonogramTone } from "../../lib/app-face.ts";
import { locale, t } from "../../i18n/index.ts";
import type { TcsListing } from "../../lib/tcs-client.ts";
import "./install-browse.css";
import "./install-app-chrome.css";

/** The selected listing stays recognizable and Back works during the download. */
export default function PendingStoreApp(props: {
  readonly listing: TcsListing;
  readonly installing: boolean;
  readonly backToStore: (event: MouseEvent) => void;
}) {
  const name = () =>
    props.listing.name[locale()]?.trim() ||
    props.listing.name.en?.trim() ||
    props.listing.name.ja?.trim() ||
    props.listing.suggestedName ||
    t("app.pageTitle");
  return (
    <div class="iv-page iv-configure-page" data-testid="pending-store-app">
      <a class="iv-back-link" href="/new" onClick={props.backToStore}>
        <ArrowLeft size={18} aria-hidden="true" />{t("installStore.back")}
      </a>
      <div class="iv-app-surface" data-route-pending="">
        <div class="iv-app-identity iv-app-head">
          <AppFace
            name={name()}
            iconUrl={props.listing.iconUrl}
            class="iv-app-icon"
            monogramFrameClass={`iv-app-monogram iv-app-tone-${appMonogramTone(props.listing.category)}`}
          />
          <div class="iv-app-intro">
            <h1>{name()}</h1>
          </div>
        </div>
        <section
          class="iv-progress-card"
          data-testid="install-progress-card"
          data-progress-stage="preparing"
          aria-busy="true"
        >
          <div class="iv-progress-body" role="status" aria-atomic="true">
            <span class="iv-progress-ring" aria-hidden="true" />
            <div>
              <p class="iv-progress-headline">
                {t(props.installing ? "installStore.progress.checkingApps" : "common.loading")}
              </p>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
