import { CheckCircle2 } from "lucide-solid";
import { createContext, Show, useContext, type JSX } from "solid-js";
import { t } from "../../i18n/index.ts";
import { Button } from "../../components/ui/index.ts";
import "./install-app-chrome.css";

/** The route can already provide a Home link above the progress card.
 * Keep the reusable card independent of browser navigation. */
export const HomeLinkInInstallHeader = createContext<() => boolean>();

export type InstallProgressStage = "preparing" | "installing" | "complete";

export interface InstallProgressCardProps {
  readonly stage: InstallProgressStage;
  readonly statusText: string;
  readonly hint?: string;
  readonly id?: string;
  readonly testId?: string;
  readonly dataProgress?: string;
  readonly headingFocusable?: boolean;
  readonly accepted?: boolean;
  readonly dispatched?: boolean;
  readonly actions?: JSX.Element;
}

/** The service reports phases, not a percentage or a remaining time. */
export default function InstallProgressCard(props: InstallProgressCardProps) {
  const hasHomeLink = useContext(HomeLinkInInstallHeader);
  const active = () => props.stage !== "complete";
  return (
    <section
      class="iv-progress-card"
      id={props.id}
      data-testid={props.testId ?? "install-progress-card"}
      data-progress-stage={props.stage}
      data-progress={props.dataProgress}
      aria-busy={active() ? "true" : undefined}
    >
      <div class="iv-progress-body" role="status" aria-atomic="true">
        <Show when={props.stage === "complete"} fallback={<span class="iv-progress-ring" aria-hidden="true" />}>
          <CheckCircle2 class="iv-progress-check" size={22} aria-hidden="true" />
        </Show>
        <div>
          <Show when={props.headingFocusable} fallback={<p class="iv-progress-headline">{props.statusText}</p>}>
            <h2 class="iv-progress-headline" data-stage-heading tabindex="-1">{props.statusText}</h2>
          </Show>
          <Show when={props.accepted ? t("installStore.installAcceptedHint")
            : props.dispatched ? t("installStore.progress.receiptPending") : props.hint}>
            {(text) => <p class="iv-progress-hint">{text()}</p>}
          </Show>
        </div>
      </div>
      <Show when={(props.accepted || props.dispatched) && !hasHomeLink?.()}>
        <Button variant="secondary" href="/" size="lg">{t("installStore.progress.toHome")}</Button>
      </Show>
      <Show when={props.actions}>
        <div class="iv-progress-actions">{props.actions}</div>
      </Show>
    </section>
  );
}
