import { onCleanup, Show } from "solid-js";
import { ExternalLink } from "lucide-solid";
import { Button } from "../../components/ui/index.ts";
import { t } from "../../i18n/index.ts";
import { hasPlatformExtensionCapability, isTakosEmbeddedRuntime, runtimeStandaloneAccountOrigin } from "../../lib/runtime-capabilities.ts";
import { billingReadOnly } from "../account/lib/billing-display.ts";
import { executionRecoveryTarget } from "../../lib/execution-recovery-target.ts";

/** Only known operator refusals have a destination. Opening it never authorizes a retry. */
export function RevisionRecoveryLink(props: {
  readonly reason?: string;
  readonly onReturn: () => void;
}) {
  const action = () => {
    if (!props.reason || isTakosEmbeddedRuntime() || billingReadOnly()) return;
    const link = executionRecoveryTarget(props.reason, true, false, runtimeStandaloneAccountOrigin());
    if (!link || link.destination === "runner") return;
    const label = link.destination === "connections" ? "nav.connections"
      : link.destination === "payment-method" ? "app.version.openPayment"
      : "app.version.openLimits";
    // Keep the editor open and re-read the grant on focus. Opening billing
    // never reruns an update or discards the user's unsaved inputs.
    const local = link.destination !== "connections" && hasPlatformExtensionCapability("takosumi.web-billing.v1");
    return { href: local ? "/account/usage?intent=management" : link.href, label: t(label) };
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
