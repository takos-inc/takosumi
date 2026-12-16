import { type JSX, onCleanup, onMount, Show } from "solid-js";
import type { TcsLocale } from "../../lib/tcs-aggregate.ts";
import { openModalDialog } from "../../lib/modal-dialog.ts";
import "./StoreFallbackDrawer.css";

const STR = {
  inDevelopment: { ja: "開発中", en: "In development" },
  close: { ja: "閉じる", en: "Close" },
  technicalDetails: { ja: "取得元", en: "Source" },
  source: { ja: "取得元の詳細", en: "Source details" },
  sourceLocation: { ja: "取得元", en: "Source" },
  openRepo: { ja: "取得元を開く", en: "Open source" },
} as const;

function s(key: keyof typeof STR, locale: TcsLocale): string {
  return STR[key][locale];
}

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

export interface StoreFallbackDrawerProps {
  readonly locale: TcsLocale;
  readonly name: string;
  readonly description: string;
  readonly sourceUrl: string;
  readonly inDevelopment: boolean;
  readonly icon: JSX.Element;
  readonly actions: JSX.Element;
  readonly onClose: () => void;
  /** When true, an outer dialog shell already owns overlay + openModalDialog. */
  readonly managedModal?: boolean;
}

export default function StoreFallbackDrawer(props: StoreFallbackDrawerProps) {
  // Dialog semantics come from lib/modal-dialog.ts — the same contract
  // the confirm dialog runs, rather than a second copy of it here.
  let overlayRef: HTMLDivElement | undefined;
  let drawerRef: HTMLElement | undefined;
  let headerRef: HTMLElement | undefined;
  onMount(() => {
    if (props.managedModal) {
      queueMicrotask(() => {
        if (typeof document === "undefined") return;
        const active = document.activeElement;
        if (active && active !== document.body && active !== document.documentElement) return;
        headerRef?.closest<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
      });
      return;
    }
    onCleanup(
      openModalDialog({
        overlay: () => overlayRef,
        surface: () => drawerRef,
        onDismiss: props.onClose,
      }),
    );
  });

  const body = () => (
    <>
      <header ref={headerRef}>
        <div class="tcs-detail-title">
          {props.icon}
          <div>
            <h2>{props.name}</h2>
            <Show when={props.inDevelopment}>
              <span class="tcs-status-pill" data-testid="tcs-in-development">
                {s("inDevelopment", props.locale)}
              </span>
            </Show>
          </div>
        </div>
        <button
          type="button"
          class="tcs-btn tcs-sm"
          onClick={props.onClose}
        >
          {s("close", props.locale)}
        </button>
      </header>
      <p class="tcs-muted">{props.description}</p>
      <div class="tcs-detail-actions">{props.actions}</div>
      <details class="tcs-advanced">
        <summary>{s("technicalDetails", props.locale)}</summary>
        <section>
          <h3>{s("source", props.locale)}</h3>
          <dl class="tcs-detail-list">
            <div>
              <dt>{s("sourceLocation", props.locale)}</dt>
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
                {s("openRepo", props.locale)} ↗
              </a>
            )}
          </Show>
        </section>
      </details>
    </>
  );

  return (
    <Show
      when={!props.managedModal}
      fallback={body()}
    >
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
          {body()}
        </aside>
      </div>
    </Show>
  );
}
