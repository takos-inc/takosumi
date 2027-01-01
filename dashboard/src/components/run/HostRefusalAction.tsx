/** The one useful action after the destination refused a change. */
import { ExternalLink } from "lucide-solid";
import { type JSX, Show } from "solid-js";
import { Button } from "../ui/index.ts";
import { t } from "../../i18n/index.ts";
import { type HostRefusal, hostRefusalHelpUrl } from "../../lib/run-errors.ts";
import { runtimeStandaloneAccountOrigin } from "../../lib/runtime-capabilities.ts";

export default function HostRefusalAction(props: {
  readonly refusal: HostRefusal | undefined;
  /** This device may not show where to change an agreement or a payment. */
  readonly billingReadOnly: boolean;
}): JSX.Element {
  const shown = () => props.refusal?.payment && props.billingReadOnly ? undefined : props.refusal;
  return (
    <Show when={shown()}>
      {(refusal) => (
        <Show
          when={hostRefusalHelpUrl(refusal(), runtimeStandaloneAccountOrigin())}
          fallback={
            <Button href="/connections" variant={refusal().retryable ? "secondary" : "primary"}>{t("nav.connections")}</Button>
          }
        >
          {(url) => (
            <Button
              href={url()}
              target="_blank"
              rel="noopener noreferrer"
              variant={refusal().retryable ? "secondary" : "primary"}
              icon={<ExternalLink size={16} />}
            >
              {t("runError.hostRefusalCta")}
            </Button>
          )}
        </Show>
      )}
    </Show>
  );
}
