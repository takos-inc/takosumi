import { onCleanup, Show } from "solid-js";
import { ExternalLink } from "lucide-solid";
import { Button } from "../../components/ui/index.ts";
import { t } from "../../i18n/index.ts";
import { isTakosEmbeddedRuntime, runtimeStandaloneAccountOrigin } from "../../lib/runtime-capabilities.ts";
import { billingReadOnly } from "../account/lib/billing-display.ts";
import { executionRecoveryLink } from "../new/execution-recovery-link.ts";

/** Only known operator refusals have a destination. Opening it never authorizes a retry. */
export function RevisionRecoveryLink(props: {
  readonly reason?: string;
  readonly onReturn: () => void;
}) {
  const action = () => {
    if (!props.reason || isTakosEmbeddedRuntime() || billingReadOnly()) return;
    const link = executionRecoveryLink(props.reason, true, false, runtimeStandaloneAccountOrigin());
    if (!link || link.label === "installStore.runnerSettings") return;
    const label = link.label === "nav.connections" ? "nav.connections"
      : link.label === "installStore.setupPaymentMethod" ? "app.version.openPayment"
      : "app.version.openLimits";
    return { href: link.href, label: t(label) };
  };
  const refresh = () => props.onReturn();
  const watchReturn = () => window.addEventListener("focus", refresh, { once: true });
  onCleanup(() => window.removeEventListener("focus", refresh));
  return (
    <Show when={action()}>
      {(link) => (
        <Button variant="secondary" size="sm" href={link().href} target="_blank" rel="noopener noreferrer"
          onClick={watchReturn}>
          {link().label}<ExternalLink size={15} aria-hidden="true" />
        </Button>
      )}
    </Show>
  );
}
