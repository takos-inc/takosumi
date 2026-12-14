import { For } from "solid-js";
import { t } from "../../i18n/index.ts";

/** Use real launcher row heights so the first icons arrive in place. */
export default function HomeLauncherSkeleton() {
  return (
    <>
      <span class="sr-only" role="status" aria-label={t("common.loading")}>{t("common.loading")}</span>
      <ul class="av-launcher av-home-grid" aria-hidden="true">
        <For each={[0, 1, 2, 3, 4, 5]}>
          {() => <li><span class="av-tile"><span class="tg-skel av-tile-skel" /><span class="tg-skel av-tile-name-skel" /></span></li>}
        </For>
      </ul>
    </>
  );
}
