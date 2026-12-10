import { CheckCircle2 } from "lucide-solid";
import { Show, type JSX } from "solid-js";
import { t } from "../../i18n/index.ts";

export type InstallProgressStage = "preparing" | "installing" | "complete";

export interface InstallProgressCardProps {
  readonly stage: InstallProgressStage;
  readonly percent: number;
  readonly statusText: string;
  readonly hint?: string;
  readonly id?: string;
  readonly testId?: string;
  readonly dataProgress?: string;
  readonly headingFocusable?: boolean;
  readonly actions?: JSX.Element;
}

const STAGE_ORDER: readonly InstallProgressStage[] = [
  "preparing",
  "installing",
  "complete",
];

function stageIndex(stage: InstallProgressStage): number {
  return STAGE_ORDER.indexOf(stage);
}

/**
 * Calm 3-stage install progress card (`準備中` → `インストール中` → `完了`)
 * shared across repository preparation, apply/finalizing, and completion.
 */
export default function InstallProgressCard(props: InstallProgressCardProps) {
  const clamped = () => Math.max(0, Math.min(100, Math.round(props.percent)));
  const currentIdx = () => stageIndex(props.stage);
  const stepState = (step: InstallProgressStage) => {
    const idx = stageIndex(step);
    if (props.stage === "complete" || idx < currentIdx()) return "done";
    if (idx === currentIdx()) return "active";
    return "pending";
  };

  return (
    <section
      class="iv-progress-card"
      classList={{ "iv-progress-card-complete": props.stage === "complete" }}
      id={props.id}
      role="status"
      aria-live="polite"
      data-testid={props.testId ?? "install-progress-card"}
      data-progress-stage={props.stage}
      data-progress={props.dataProgress}
    >
      <ol class="iv-progress-steps" aria-hidden="true">
        <li class="iv-progress-step" data-step-state={stepState("preparing")}>
          <span class="iv-progress-dot">
            <Show when={stepState("preparing") === "done"} fallback={<span>1</span>}>
              <CheckCircle2 size={15} aria-hidden="true" />
            </Show>
          </span>
          <span class="iv-progress-step-label">{t("installStore.step.preparing")}</span>
        </li>
        <li class="iv-progress-step" data-step-state={stepState("installing")}>
          <span class="iv-progress-dot">
            <Show when={stepState("installing") === "done"} fallback={<span>2</span>}>
              <CheckCircle2 size={15} aria-hidden="true" />
            </Show>
          </span>
          <span class="iv-progress-step-label">{t("installStore.step.installing")}</span>
        </li>
        <li class="iv-progress-step" data-step-state={stepState("complete")}>
          <span class="iv-progress-dot">
            <Show when={stepState("complete") === "done"} fallback={<span>3</span>}>
              <CheckCircle2 size={15} aria-hidden="true" />
            </Show>
          </span>
          <span class="iv-progress-step-label">{t("installStore.step.complete")}</span>
        </li>
      </ol>

      <div
        class="iv-progress-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={clamped()}
        aria-label={props.statusText}
      >
        <div
          class="iv-progress-fill"
          classList={{
            "iv-progress-fill-active": props.stage !== "complete",
            "iv-progress-fill-complete": props.stage === "complete",
          }}
          style={{ width: `${clamped()}%` }}
        />
      </div>

      <div class="iv-progress-body">
        <Show
          when={props.headingFocusable}
          fallback={<p class="iv-progress-headline">{props.statusText}</p>}
        >
          <h2 class="iv-progress-headline" data-stage-heading tabindex="-1">
            {props.statusText}
          </h2>
        </Show>
        <Show when={props.hint}>
          {(text) => <p class="iv-progress-hint">{text()}</p>}
        </Show>
      </div>

      <Show when={props.actions}>
        <div class="iv-progress-actions">{props.actions}</div>
      </Show>
    </section>
  );
}
