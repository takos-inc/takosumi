import { type JSX, Show, splitProps } from "solid-js";
import { Dynamic } from "solid-js/web";
import { Loader2 } from "lucide-solid";
import { isSafeLinkHref } from "takosumi-contract";

type Variant = "primary" | "secondary" | "ghost" | "danger";
type Size = "sm" | "md" | "lg";

interface Props extends JSX.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  /** Full-width button. */
  block?: boolean;
  /** Show a spinner and disable interaction. */
  busy?: boolean;
  /** Leading icon (a lucide icon element). */
  icon?: JSX.Element;
  /** Render as an anchor when an href is given (keeps button styling). */
  href?: string;
  /** Anchor target (only meaningful with `href`). */
  target?: string;
  /** Anchor rel (only meaningful with `href`). */
  rel?: string;
}

const VARIANT_CLASS: Record<Variant, string> = {
  primary: "tg-btn-primary",
  secondary: "tg-btn-secondary",
  ghost: "tg-btn-ghost",
  danger: "tg-btn-danger",
};

const SIZE_CLASS: Record<Size, string> = {
  sm: "tg-btn-sm",
  md: "",
  lg: "tg-btn-lg",
};

/**
 * Unified button. Variants (primary/secondary/ghost/danger), sizes (sm/md/lg),
 * optional `block`, leading `icon`, and a `busy` spinner. Renders as <a> when
 * `href` is set so it can be used as a styled link.
 */
export default function Button(props: Props): JSX.Element {
  const [local, rest] = splitProps(props, [
    "variant",
    "size",
    "block",
    "busy",
    "icon",
    "href",
    "class",
    "children",
    "disabled",
    "aria-disabled",
    "onClick",
  ]);
  const cls = () =>
    [
      "tg-btn",
      VARIANT_CLASS[local.variant ?? "secondary"],
      SIZE_CLASS[local.size ?? "md"],
      local.block ? "tg-btn-block" : "",
      local.class ?? "",
    ]
      .filter(Boolean)
      .join(" ");

  const invokeButtonClick: JSX.EventHandler<HTMLButtonElement, MouseEvent> = (
    event,
  ) => {
    if (local.disabled || local.busy) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const handler = local.onClick;
    if (typeof handler === "function") {
      handler(event);
    } else if (Array.isArray(handler)) {
      handler[0](handler[1], event);
    }
  };

  const invokeAnchorClick: JSX.EventHandler<HTMLAnchorElement, MouseEvent> = (
    event,
  ) => {
    if (local.disabled || local.busy) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const handler = local.onClick as
      | JSX.EventHandlerUnion<HTMLAnchorElement, MouseEvent>
      | undefined;
    if (typeof handler === "function") {
      handler(event);
    } else if (Array.isArray(handler)) {
      handler[0](handler[1], event);
    }
  };

  const ariaDisabled = () =>
    local.disabled || local.busy ? "true" : local["aria-disabled"];

  const inner = (
    <>
      <Show when={local.busy}>
        <span class="tg-btn-spinner" aria-hidden="true">
          <Loader2 size={16} />
        </span>
      </Show>
      <Show when={!local.busy && local.icon}>
        <span aria-hidden="true" style="display:inline-flex">
          {local.icon}
        </span>
      </Show>
      {local.children}
    </>
  );

  return (
    <Show
      when={local.href !== undefined}
      fallback={
        <button
          {...(rest as JSX.ButtonHTMLAttributes<HTMLButtonElement>)}
          class={cls()}
          disabled={local.disabled}
          aria-disabled={ariaDisabled()}
          aria-busy={local.busy ? "true" : undefined}
          onClick={invokeButtonClick}
        >
          {inner}
        </button>
      }
    >
      <Dynamic
        component="a"
        {...(rest as Record<string, unknown>)}
        // A disabled/busy link-button must not activate: an anchor without
        // href is neither focusable nor followable, so drop it entirely. The
        // same drop covers a script-capable href: some callers pass a URL that
        // ultimately came from a query parameter (the app-handoff return_uri),
        // and a `javascript:` anchor would run in the dashboard origin.
        href={
          local.disabled || local.busy || !isSafeLinkHref(local.href)
            ? undefined
            : local.href
        }
        class={cls()}
        aria-disabled={ariaDisabled()}
        aria-busy={local.busy ? "true" : undefined}
        onClick={local.onClick ? invokeAnchorClick : undefined}
      >
        {inner}
      </Dynamic>
    </Show>
  );
}
