/**
 * Version: which version of the app is installed, whether a newer one exists,
 * and the ways to change it — update, automatic updates, going back to a
 * previous version, or naming a version. Every change opens the same in-page
 * review before anything is applied.
 */
import "./app-page-panes.css";
import { createEffect, createMemo, createSignal, For, type JSX, on, Show } from "solid-js";
import { RefreshCw, RotateCcw } from "lucide-solid";
import { Button, Checkbox, FormField, Input, Skeleton } from "../../components/ui/index.ts";
import type {
  CapsuleAppVersion,
  PublicStateVersion,
} from "../../lib/control-api-core.ts";
import { versionLabel } from "../../lib/app-page.ts";
import { repositoryLabel } from "../../lib/app-page-details.ts";
import { isImeComposing } from "../../lib/ime.ts";
import { revisionDestinationIssue } from "./revision-offers.ts";
import { RevisionRecoveryLink } from "./RevisionRecoveryLink.tsx";
import { t } from "../../i18n/index.ts";
import { billingReadOnly } from "../account/lib/billing-display.ts";
import { AppSection, RelativeTime } from "./app-ui.tsx";
import type { PublishedTag, StableReleaseCheck } from "./pinned-stable-revision.ts";

const PREVIOUS_VERSIONS_SHOWN = 5;
const IMMUTABLE_GIT_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu;

/** An immutable ref cannot discover a later release through Source sync. */
function hasPinnedVersionRef(version: CapsuleAppVersion): boolean {
  return [version.current?.ref, version.repository?.defaultRef].some(
    (ref) => typeof ref === "string" && IMMUTABLE_GIT_COMMIT.test(ref),
  );
}

export default function AppVersionSection(props: {
  /** The server's version facts: current, newest, update, autoUpdate. */
  readonly version: CapsuleAppVersion;
  /** The server could not read part of the version facts. */
  readonly versionIncomplete: boolean;
  readonly exportState?: boolean;
  readonly currentStateVersion?: PublicStateVersion;
  readonly currentStateVersionId?: string;
  readonly currentVersionFailed: boolean;
  readonly onRetryCurrentVersion: () => void;
  readonly stateVersions: readonly PublicStateVersion[];
  readonly stateVersionsLoading: boolean;
  readonly stateVersionsFailed: boolean;
  readonly onRetryStateVersions: () => void;
  readonly onPreviousOpen: (open: boolean) => void;
  readonly onShownVersions: (ids: readonly string[]) => void;
  /** Version applied by each StateVersion, where it is known. */
  readonly versionLabels: ReadonlyMap<string, string>;
  readonly revisionReady: boolean;
  readonly release?: StableReleaseCheck;
  readonly releaseChanged?: boolean;
  readonly signInHelpHref?: string;
  readonly onRecheckRelease: () => void;
  readonly customerRunnerDestination?: string;
  readonly customerApprovalRequired?: boolean;
  readonly operatorApprovalRequired?: boolean;
  readonly operatorReviewStatus?: string;
  readonly checkingRunner: boolean;
  readonly onRefreshRunner: () => void;
  readonly runnerApprovalUnavailable?: boolean;
  readonly reviewBusy: boolean;
  /** A current Plan, Apply, or revision coordinator already owns this change. */
  readonly existingChange: boolean;
  readonly starting: boolean;
  readonly startingTarget?: string;
  readonly revisionStatus?: "checking" | "stalled";
  readonly refreshingProgress: boolean;
  readonly onRefreshProgress: () => void;
  readonly attentionHref: string;
  readonly error?: string;
  readonly notice?: string;
  readonly onUpdate: (ref?: string) => void;
  readonly onReviewPublishedTag: (choice: PublishedTag) => void;
  readonly onRollback: (stateVersionId: string) => void;
  readonly autoUpdateBusy: boolean;
  readonly autoUpdateError?: string;
  readonly autoUpdateReadUnconfirmed: boolean;
  readonly onAutoUpdate: (enabled: boolean) => void;
  readonly onCheckAutoUpdate: () => void;
  readonly review: JSX.Element;
  readonly targetInputs?: JSX.Element;
}): JSX.Element {
  const [requestedRef, setRequestedRef] = createSignal("");
  const [manualOpen, setManualOpen] = createSignal(false);
  const [showAllPrevious, setShowAllPrevious] = createSignal(false);
  const [autoUpdateOpen, setAutoUpdateOpen] = createSignal(Boolean(props.autoUpdateError));
  const [requestedAction, setRequestedAction] = createSignal<"update" | "pin" | "published">();
  const manualFeedback = () => manualOpen() && !props.existingChange &&
    (requestedAction() === "pin" || requestedAction() === "published");
  let previousListRef: HTMLUListElement | undefined;
  let previousDetailsRef: HTMLDetailsElement | undefined;
  let retryPreviousPending = false;
  createEffect(() => {
    if ((!props.starting && !props.error) || (props.starting &&
      props.startingTarget !== "update" && props.startingTarget !== "pin")) setRequestedAction(undefined);
  });
  const rollbackBusy = (versionId: string) =>
    props.starting && props.startingTarget === `rollback:${versionId}`;
  const pinBusy = () =>
    props.starting &&
    (props.startingTarget === "pin" ||
      (props.startingTarget === "update" && requestedAction() === "pin"));
  const updateBusy = () =>
    props.starting && props.startingTarget === "update" && requestedAction() !== "pin";
  const preparingNote = () => (
    <p class="ap-muted" role="status" data-testid="app-update-preparing">
      {t("app.version.preparing")}
    </p>
  );
  createEffect(on(() => props.stateVersionsFailed, (failed, wasFailed) => {
    if (wasFailed !== true || failed || !retryPreviousPending) return;
    retryPreviousPending = false;
    if (typeof document === "undefined") return;
    queueMicrotask(() => {
      if (!previousDetailsRef?.isConnected || previousDetailsRef.closest("[hidden]")) return;
      const focused = document.activeElement;
      if (focused !== null && focused !== document.body) return;
      const target =
        previousListRef?.querySelector<HTMLElement>("button:not([disabled])") ??
        previousDetailsRef.querySelector<HTMLElement>("summary");
      target?.focus({ preventScroll: true });
    });
  }, { defer: true }));
  const current = () => {
    const release = props.release;
    return release?.status === "available" || release?.status === "current"
      ? versionLabel(release.currentTag, props.version.current?.commit)
      : versionLabel(props.version.current?.ref, props.version.current?.commit);
  };
  const showPreparation = () => !props.release || props.release.status === "available";
  const manualTag = () => props.release?.status === "manual" ? props.release.published : undefined;
  const releaseMessage = () => {
    switch (props.release?.status) {
      case "checking": return t("app.version.checkingRelease");
      case "current": return t("app.version.upToDate");
      case "manual":
        if (props.releaseChanged && manualTag()) return manualOpen() ? undefined : t("app.version.releaseChanged");
        return t("app.version.manualRelease");
      case "failed": return t("app.version.releaseFailed");
      case "available": return props.releaseChanged ? t("app.version.releaseChanged") : undefined;
    }
  };
  const saved = () => props.version.savedReAdoption;
  const pinnedVersionRef = () => hasPinnedVersionRef(props.version);
  // An existing enabled setting must remain switchable off, even after the
  // Source becomes pinned or the execution destination changes.
  const autoUpdateCannotEnable = () => props.version.autoUpdate !== true &&
    (pinnedVersionRef() || props.operatorApprovalRequired === true ||
      props.customerApprovalRequired === true || props.runnerApprovalUnavailable);
  const autoUpdateBlocked = () => props.autoUpdateReadUnconfirmed || autoUpdateCannotEnable();
  const updateAvailable = () => props.version.updateAvailable || props.version.stale || props.release?.status === "available";
  const newVersion = () => {
    if (props.release?.status === "available") return versionLabel(props.release.tag, props.release.commit);
    if (saved()) return versionLabel(saved()?.ref, saved()?.commit);
    return props.version.updateAvailable && props.version.latest
      ? versionLabel(props.version.latest.ref, props.version.latest.commit)
      : undefined;
  };
  const changeFailed = () => props.version.lastChangeFailed === true;
  // The state of a failed change is newer than the version the app runs.
  const appliedAt = () => changeFailed() ? props.version.current?.appliedAt : props.currentStateVersion?.createdAt;
  const exportable = () => props.exportState && props.currentStateVersion?.id === props.currentStateVersionId
    ? props.currentStateVersion : undefined;
  // Previous applied versions, newest first. The current state is not offered,
  // nor is one that a failed change left behind.
  const previous = createMemo(() =>
    [...props.stateVersions]
      .filter((version) => version.id !== props.currentStateVersionId && !version.applyFailed)
      .sort((a, b) => b.generation - a.generation),
  );
  const shownPrevious = () =>
    showAllPrevious() ? previous() : previous().slice(0, PREVIOUS_VERSIONS_SHOWN);
  createEffect(() => props.onShownVersions(shownPrevious().map((version) => version.id)));
  const review = props.review;
  const operatorProblem = () => revisionDestinationIssue(props.operatorReviewStatus);
  const updateDestination = () => (
    <>
      <Show when={props.customerRunnerDestination}>
        {(destination) => <p data-testid="app-customer-runner-consent">
          {t("app.version.runnerDestination")}: <bdi>{destination()}</bdi>
        </p>}
      </Show>
      <Show when={props.operatorApprovalRequired && operatorProblem()}>
        {(problem) => <div data-testid="app-operator-revision-review">
          <p role="alert">{problem()}</p>
          <RevisionRecoveryLink reason={props.operatorReviewStatus} onReturn={props.onRefreshRunner} />
        </div>}
      </Show>
      <Show when={(props.operatorApprovalRequired || props.customerRunnerDestination) && billingReadOnly()}>
        <p role="status">{t("app.version.readOnly")}</p>
      </Show>
      <Show when={props.runnerApprovalUnavailable}>
        <p role="alert">{t("app.version.runnerUnavailable")}</p>
      </Show>
      <Show when={(props.customerApprovalRequired || props.operatorApprovalRequired) &&
        (props.checkingRunner || props.runnerApprovalUnavailable || props.error ||
          (props.operatorApprovalRequired && props.operatorReviewStatus !== "ready")) && !billingReadOnly()}>
        <Button type="button" variant="secondary" size="sm"
          busy={props.checkingRunner} disabled={props.reviewBusy && !props.checkingRunner}
          onClick={props.onRefreshRunner}>{t("app.version.recheckDestination")}</Button>
      </Show>
    </>
  );
  createEffect(() => {
    if (props.autoUpdateError) setAutoUpdateOpen(true);
  });

  return (
    <AppSection
      id="version"
      title={t("app.version.title")}
      testId="app-version"
    >
      <dl class="ap-facts">
        <div>
          <dt>{t("app.version.current")}</dt>
          <dd>
            <Show
              when={current()}
              fallback={
                <span class="ap-muted" data-incomplete={props.versionIncomplete ? "version" : undefined}>
                  {props.version.uninstalled ? t("app.version.uninstalled")
                    : props.versionIncomplete ? t("app.incomplete.version") : t("app.version.unknown")}
                </span>
              }
            >
              {(label) => <code data-testid="app-current-version">{label()}</code>}
            </Show>
          </dd>
        </div>
        <Show when={props.version.repository?.url}>
          {(url) => (
            <div>
              <dt>{t("app.version.source")}</dt>
              <dd>
                <code>{repositoryLabel(url())}</code>
              </dd>
            </div>
          )}
        </Show>
        <Show when={props.currentVersionFailed}>
          <div data-testid="app-version-read-error">
            <dt>{t("app.version.appliedAt")}</dt>
            <dd>
              <span role="status">{t("app.version.currentLoadFailed")}</span>{" "}
              <Button variant="secondary" size="sm" type="button" onClick={props.onRetryCurrentVersion}>
                {t("common.retry")}
              </Button>
            </dd>
          </div>
        </Show>
        <Show when={appliedAt() || exportable()}>
          <div>
            <dt>{t("app.version.appliedAt")}</dt>
            <dd>
              <Show when={appliedAt()}>{(at) => <RelativeTime iso={at()} />}</Show>
              <Show when={exportable()}>
                {(version) => <>
                  {" "}
                  <a href={`/account/state-export?${new URLSearchParams({
                    workspaceId: version().workspaceId, capsuleId: version().capsuleId,
                  })}`} rel="external" target="_self" data-testid="state-export">
                    {t("app.version.exportState")}
                  </a>
                </>}
              </Show>
            </dd>
          </div>
        </Show>
      </dl>

      <Show when={props.signInHelpHref}>
        {(href) => (
          <p class="ap-muted" data-testid="app-release-sign-in">
            {t("app.version.signInMigration")}{" "}
            <a href={href()}>{t("app.version.signInHelp")}</a>
          </p>
        )}
      </Show>
      <Show when={!props.existingChange}>
      <div class="ap-callout" classList={{ "ap-callout-info": updateAvailable() }} data-testid="app-update">
        <Show when={saved() || updateAvailable() || changeFailed()}>
          <div>
            <Show when={changeFailed()}>
              <div data-testid="app-last-change-failed">
                <strong>{t("app.version.lastChangeFailed")}</strong>
                <p>{t("app.version.lastChangeFailedHint")}</p>
              </div>
            </Show>
            <Show when={saved() || !changeFailed()}>
              <strong>{saved() ? t("app.version.savedSettings") : t("app.version.updateAvailable")}</strong>
            </Show>
            <Show when={newVersion()}>
              {(label) => (
                <p class="ap-version-target">
                  <code data-testid="app-current-version-target">{current() ?? t("app.version.unknown")}</code>
                  <span aria-hidden="true"> → </span>
                  <code data-testid="app-new-version">{label()}</code>
                </p>
              )}
            </Show>
          </div>
        </Show>
        <Show when={releaseMessage()}>
          {(message) => <div role="status" data-testid="app-release-status">{message()}</div>}
        </Show>
        <Show when={props.release && !showPreparation() && props.release.status !== "checking"}>
          <Button type="button" variant="secondary" size="sm" disabled={props.reviewBusy}
            onClick={props.onRecheckRelease}>{t("app.version.checkAgain")}</Button>
        </Show>
        <Show when={showPreparation()}>
          {updateDestination()}
          <Button
            variant={saved() || updateAvailable() ? "primary" : "secondary"}
            type="button"
            icon={<RefreshCw size={16} />}
            busy={updateBusy()}
            disabled={(props.reviewBusy && !updateBusy()) || !props.revisionReady}
            onClick={() => {
              setRequestedAction("update");
              props.onUpdate(saved()?.ref);
            }}
          >
            {props.release?.status === "available"
              ? t("app.version.prepareRelease")
              : saved() || updateAvailable() ? t("app.version.reviewUpdate")
              : t("app.version.check")}
          </Button>
          <Show when={updateBusy()}>{preparingNote()}</Show>
        </Show>
      </div>
      </Show>

      <Show when={props.revisionStatus}>
        {(status) => (
          <div class="ap-row-actions" data-testid="app-version-revision-status">
            <p class="ap-notice" role="status">
              {status() === "stalled" ? t("app.progress.revisionStalled") :
                  t("app.version.revisionStatusUnconfirmed")}
            </p>
            <Button type="button" variant="secondary" busy={props.refreshingProgress}
              onClick={props.onRefreshProgress}>{t("app.version.checkProgress")}</Button>
            <Show when={status() === "stalled"}>
              <Button variant="secondary" href={props.attentionHref}>{t("app.progress.continueRevision")}</Button>
            </Show>
          </div>
        )}
      </Show>

      <Show when={!manualFeedback() && props.error}>
        {(message) => <p class="wa-error" role="alert">{message()}</p>}
      </Show>
      <Show when={props.notice}>
        {(message) => <p class="ap-notice" role="status">{message()}</p>}
      </Show>
      {props.targetInputs}
      {review}

      <details
        class="ap-subsection ap-version-disclosure"
        open={autoUpdateOpen()}
        onToggle={(event) => setAutoUpdateOpen(event.currentTarget.open)}
      >
        <summary>
          <strong>{t("app.version.autoTitle")}</strong>
          <span>{props.version.autoUpdate === true ? t("app.version.autoOn") : t("app.version.autoOff")}</span>
        </summary>
        <Checkbox
          name="autoUpdate"
          checked={props.version.autoUpdate === true}
          disabled={autoUpdateBlocked()}
          aria-disabled={props.autoUpdateBusy || autoUpdateBlocked() ? "true" : undefined}
          aria-busy={props.autoUpdateBusy ? "true" : undefined}
          onClick={(event) => {
            if (props.autoUpdateBusy || autoUpdateBlocked()) {
              event.preventDefault();
            }
          }}
          onChange={(event) => {
            const enabled = event.currentTarget.checked;
            event.currentTarget.checked = props.version.autoUpdate === true;
            if (props.autoUpdateBusy || autoUpdateBlocked()) return;
            props.onAutoUpdate(enabled);
          }}
          label={t("app.version.autoLabel")}
        />
        <Show when={props.autoUpdateBusy && !props.autoUpdateReadUnconfirmed}>
          <p class="ap-muted" role="status" data-testid="app-auto-update-saving">
            {t("conn.registering")}
          </p>
        </Show>
        <p class="ap-muted">{t("app.version.autoHint")}</p>
        <Show when={pinnedVersionRef()}>
          <p class="ap-muted" data-testid="app-pinned-version-manual-updates">{t("app.version.pinnedManualOnly")}</p>
        </Show>
        <Show when={props.customerApprovalRequired || props.operatorApprovalRequired}>
          <p class="ap-muted">{t("app.version.destinationManualOnly")}</p>
        </Show>
        <Show when={props.autoUpdateError}>
          {(message) => <p class="wa-error" role="alert">{message()}</p>}
        </Show>
        <Show when={props.autoUpdateReadUnconfirmed && props.autoUpdateError}>
          <Button
            variant="secondary"
            type="button"
            busy={props.autoUpdateBusy}
            onClick={props.onCheckAutoUpdate}
          >
            {t("app.version.autoCheckSaved")}
          </Button>
        </Show>
      </details>

      <details
        ref={(el) => {
          previousDetailsRef = el;
        }}
        class="ap-subsection ap-version-disclosure"
        onToggle={(event) => props.onPreviousOpen(event.currentTarget.open)}
      >
        <summary><strong>{t("app.version.previousTitle")}</strong></summary>
        <Show
          when={!props.stateVersionsLoading || props.stateVersions.length > 0 || props.stateVersionsFailed}
          fallback={<Skeleton variant="row" count={2} />}
        >
          <Show
            when={!props.stateVersionsFailed}
            fallback={
              <>
                <p class="wa-error" role="alert">{t("app.version.previousLoadFailed")}</p>
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  busy={props.stateVersionsLoading}
                  onClick={() => {
                    retryPreviousPending = true;
                    props.onRetryStateVersions();
                  }}
                >
                  {t("common.retry")}
                </Button>
              </>
            }
          >
            <Show
              when={previous().length > 0}
              fallback={<p class="ap-muted">{t("app.version.previousEmpty")}</p>}
            >
              <ul
                class="ap-list"
                data-testid="app-previous-versions"
                ref={(el) => {
                  previousListRef = el;
                }}
              >
                <For each={shownPrevious()}>
                  {(version) => {
                    const label = () => props.versionLabels.get(version.id);
                    return (
                      <li class="ap-list-row">
                        <div class="ap-list-main">
                          <strong>
                            <Show when={label()} fallback={t("app.version.previousUnnamed")}>
                              {(text) => <code>{text()}</code>}
                            </Show>
                          </strong>
                          <span class="ap-muted">
                            {t("app.version.appliedLabel")} <RelativeTime iso={version.createdAt} />
                          </span>
                        </div>
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          icon={<RotateCcw size={14} />}
                          busy={rollbackBusy(version.id)}
                          disabled={props.reviewBusy && !rollbackBusy(version.id)}
                          onClick={() => props.onRollback(version.id)}
                        >
                          {t("app.version.rollback")}
                        </Button>
                        <Show when={rollbackBusy(version.id)}>{preparingNote()}</Show>
                      </li>
                    );
                  }}
                </For>
              </ul>
              <Show when={!showAllPrevious() && previous().length > PREVIOUS_VERSIONS_SHOWN}>
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  onClick={() => {
                    setShowAllPrevious(true);
                    requestAnimationFrame(() => {
                      const rows = previousListRef?.querySelectorAll<HTMLButtonElement>("li button");
                      rows?.[PREVIOUS_VERSIONS_SHOWN]?.focus();
                    });
                  }}
                >
                  {t("app.version.previousMore", { n: previous().length - PREVIOUS_VERSIONS_SHOWN })}
                </Button>
              </Show>
            </Show>
          </Show>
        </Show>
      </details>

      <Show when={!props.existingChange}>
      <details class="ap-subsection ap-version-disclosure" onToggle={(event) => setManualOpen(event.currentTarget.open)}>
        <summary><strong>{t("app.version.pinTitle")}</strong></summary>
        <Show when={manualOpen() && !showPreparation()}>{updateDestination()}</Show>
        <Show when={manualFeedback() && props.error}>
          {(message) => <p class="wa-error" role="alert">{message()}</p>}
        </Show>
        <Show when={manualOpen() && manualTag()}>{(choice) => (
          <div class="ap-published-tag">
            <Show when={props.releaseChanged}>
              <p role="status" data-testid="app-release-status">{t("app.version.releaseChanged")}</p>
            </Show>
            <p id="app-published-tag-note" class="ap-muted" data-testid="app-published-tag-note">
              {t("app.version.publishedTagNote")} <code>{choice().commit.slice(0, 10)}</code>
            </p>
            <Button
              type="button"
              variant="secondary"
              data-testid="app-review-published-tag"
              aria-describedby="app-published-tag-note"
              disabled={(props.reviewBusy && !updateBusy()) || !props.revisionReady}
              busy={updateBusy()}
              onClick={() => {
                if (props.reviewBusy || !props.revisionReady) return;
                setRequestedAction("published");
                props.onReviewPublishedTag(choice());
              }}
            >
              {t("app.version.reviewPublishedTag", { tag: choice().tag })}
            </Button>
            <Show when={updateBusy()}>{preparingNote()}</Show>
          </div>
        )}</Show>
        <Show when={!manualTag()}>
          <p class="ap-muted" data-testid="app-manual-version-guidance">{t("app.version.manualSourceHint")}</p>
        </Show>
        <form
          class="ap-version-form"
          onKeyDown={(event) => {
            if (event.key === "Enter" && isImeComposing(event)) event.preventDefault();
          }}
          onSubmit={(event) => {
            event.preventDefault();
            if (props.reviewBusy || !props.revisionReady) return;
            const ref = requestedRef().trim();
            if (ref) setRequestedAction("pin");
            if (ref) props.onUpdate(ref);
          }}
        >
          <FormField label={manualTag() ? t("app.version.otherVersion") : t("app.version.pinLabel")}
            hint={manualTag() ? undefined : t("app.version.pinHint")}>
            <Input
              name="versionRef"
              value={requestedRef()}
              placeholder={manualTag() ? t("app.version.pinLabel") : props.version.current?.ref ?? props.version.repository?.defaultRef}
              spellcheck={false}
              autocomplete="off"
              onInput={(event) => setRequestedRef(event.currentTarget.value)}
            />
          </FormField>
          <Show when={!manualTag() || requestedRef().trim()}>
            <div class="ap-row-actions">
              <Button
                variant="secondary"
                type="submit"
                busy={pinBusy()}
                disabled={(props.reviewBusy && !pinBusy()) || !props.revisionReady || !requestedRef().trim()}
              >
                {t("app.version.pinReview")}
              </Button>
            </div>
            <Show when={pinBusy()}>{preparingNote()}</Show>
          </Show>
        </form>
      </details>
      </Show>
    </AppSection>
  );
}

