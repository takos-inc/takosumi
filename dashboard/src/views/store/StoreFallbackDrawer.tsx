import { type JSX, onCleanup, onMount, Show } from "solid-js";
import { openModalDialog } from "../../lib/modal-dialog.ts";
import "./StoreFallbackDrawer.css";

function repoUrl(git: string): string | undefined {
  const stripped = git.replace(/\.git$/i, "").trim();
  try {
    const url = new URL(stripped);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

export interface StoreFallbackDrawerLabels {
  readonly inDevelopment: string;
  readonly close: string;
  readonly technicalDetails: string;
  readonly source: string;
  readonly sourceLocation: string;
  readonly openRepo: string;
}

export interface StoreFallbackDrawerProps {
  readonly name: string;
  readonly description: string;
  readonly sourceUrl: string;
  readonly inDevelopment: boolean;
  readonly icon: JSX.Element;
  readonly actions: JSX.Element;
  readonly labels: StoreFallbackDrawerLabels;
  readonly onClose: () => void;
}

export default function StoreFallbackDrawer(props: StoreFallbackDrawerProps) {
  // Dialog semantics come from lib/modal-dialog.ts — the same contract
  // the confirm dialog runs, rather than a second copy of it here.
  let overlayRef: HTMLDivElement | undefined;
  let drawerRef: HTMLElement | undefined;
  onMount(() =>
    onCleanup(
      openModalDialog({
        overlay: () => overlayRef,
        surface: () => drawerRef,
        onDismiss: props.onClose,
      }),
    ),
  );
  return (
    <div
      class="tcs-overlay"
      ref={overlayRef}
      onClick={props.onClose}
    >
      <aside
        class="tcs-detail"
        role="dialog"
        aria-modal="true"
        aria-label={props.name}
        tabindex="-1"
        ref={drawerRef}
        onClick={(e) => e.stopPropagation()}
      >
        <header>
          <div class="tcs-detail-title">
            {props.icon}
            <div>
              <h2>{props.name}</h2>
              <Show when={props.inDevelopment}>
                <span class="tcs-status-pill" data-testid="tcs-in-development">
                  {props.labels.inDevelopment}
                </span>
              </Show>
            </div>
          </div>
          <button
            type="button"
            class="tcs-btn tcs-sm"
            onClick={props.onClose}
          >
            {props.labels.close}
          </button>
        </header>
        <p class="tcs-muted">{props.description}</p>
        <div class="tcs-detail-actions">{props.actions}</div>
        <details class="tcs-advanced">
          <summary>{props.labels.technicalDetails}</summary>
          <section>
            <h3>{props.labels.source}</h3>
            <dl class="tcs-detail-list">
              <div>
                <dt>{props.labels.sourceLocation}</dt>
                <dd class="tcs-mono tcs-break">{props.sourceUrl}</dd>
              </div>
            </dl>
            <Show
              when={repoUrl(props.sourceUrl)}
              fallback={
                <span class="tcs-mono tcs-break">{props.sourceUrl}</span>
              }
            >
              {(href) => (
                <a
                  class="tcs-link"
                  href={href()}
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  {props.labels.openRepo} ↗
                </a>
              )}
            </Show>
          </section>
        </details>
      </aside>
    </div>
  );
}
