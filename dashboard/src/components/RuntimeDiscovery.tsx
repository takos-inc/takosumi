import { Show, type JSX } from "solid-js";
import { t } from "../i18n/index.ts";
import {
  initializeTakosumiRuntimeCapabilities,
  runtimeDiscoveryState,
} from "../lib/runtime-capabilities.ts";

export default function RuntimeDiscovery(props: {
  readonly children: JSX.Element;
  readonly retainInitialStatus?: boolean;
}) {
  return (
    <Show
      when={runtimeDiscoveryState() === "ready"}
      fallback={
        <Show
          when={runtimeDiscoveryState() === "unavailable"}
          fallback={
            <Show when={!props.retainInitialStatus || !document.getElementById("dashboard-boot-loading")}>
              <p role="status">{t("common.loading")}</p>
            </Show>
          }
        >
          <div role="alert">
            <p>{t("common.discoveryUnavailable")}</p>
            <button class="tg-btn tg-btn-secondary" type="button" onClick={() => void initializeTakosumiRuntimeCapabilities()}>
              {t("common.retry")}
            </button>
          </div>
        </Show>
      }
    >
      {props.children}
    </Show>
  );
}
