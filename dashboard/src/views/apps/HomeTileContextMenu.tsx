import "./HomeTileContextMenu.css";
import { createEffect, createSignal, onCleanup, onMount, Show } from "solid-js";
import { ExternalLink, Settings2, Trash2 } from "lucide-solid";
import { t } from "../../i18n/index.ts";
import type { openRouteAnchor } from "../../lib/app-launch-link.ts";
import { listViewport } from "../../lib/list-return.ts";

export function computeTileContextMenuPosition(input: {
  readonly anchorRect: {
    readonly left: number;
    readonly right: number;
    readonly top: number;
    readonly bottom: number;
    readonly width: number;
  };
  readonly menuSize: { readonly width: number; readonly height: number };
  readonly viewport: {
    readonly width: number;
    readonly height: number;
    readonly top: number;
    readonly bottom: number;
  };
  readonly trigger: "tile" | "button";
  readonly pointer?: { readonly x: number; readonly y: number };
}): { readonly left: number; readonly top: number; readonly maxHeight: number } {
  const margin = 8;
  const gap = 6;
  const right = input.viewport.width - margin;
  const minTop = Math.max(0, input.viewport.top) + margin;
  const bottom = Math.min(input.viewport.height, input.viewport.bottom) - margin;
  const maxHeight = Math.max(44, Math.floor(bottom - minTop));
  const { anchorRect, menuSize: { width, height }, trigger, pointer } = input;
  const preferredLeft = pointer
    ? pointer.x + gap
    : trigger === "button"
      ? anchorRect.right - width
      : anchorRect.left + (anchorRect.width - width) / 2;
  const left = pointer && preferredLeft + width > right ? pointer.x - width - gap : preferredLeft;
  const below = (pointer?.y ?? anchorRect.bottom) + gap;
  const above = (pointer?.y ?? anchorRect.top) - height - gap;
  const top = below + height <= bottom
    ? below
    : above >= minTop
      ? above
      : bottom - below >= (pointer?.y ?? anchorRect.top) - minTop
        ? below
        : above;
  return {
    left: Math.max(margin, Math.min(left, right - width)),
    top: Math.max(minTop, Math.min(top, bottom - height)),
    maxHeight,
  };
}

export interface HomeTileContextMenuProps {
  readonly id: string;
  readonly name: string;
  readonly anchor?: ReturnType<typeof openRouteAnchor>;
  readonly pageHref: string;
  readonly uninstallHref: string;
  readonly canUninstall: boolean;
  readonly trigger: "tile" | "button";
  readonly pointer?: { readonly x: number; readonly y: number };
  readonly getTileWrap: () => HTMLSpanElement | undefined;
  readonly getTileFace: () => HTMLSpanElement | undefined;
  readonly getMenuButton: () => HTMLButtonElement | undefined;
  readonly getTileLink: () => HTMLAnchorElement | undefined;
  readonly onNavigate: (event: MouseEvent) => void;
  readonly onClose: (restoreFocus?: boolean) => void;
}

export default function HomeTileContextMenu(props: HomeTileContextMenuProps) {
  const [contextMenuPosition, setContextMenuPosition] = createSignal<{
    left: number;
    top: number;
    maxHeight: number;
  }>();
  let contextMenu: HTMLDivElement | undefined;
  let manageAction: HTMLAnchorElement | undefined;

  // A refresh can withdraw Open or Uninstall while the menu has focus.
  // Restore the remaining action only when the menu itself is still open.
  const optionalMenuAction = (item: HTMLAnchorElement) => {
    onCleanup(() => {
      if (item !== document.activeElement) return;
      const menu = contextMenu;
      queueMicrotask(() => {
        if (menu?.isConnected && menu === contextMenu && document.activeElement === document.body) {
          manageAction?.focus({ preventScroll: true });
        }
      });
    });
  };

  createEffect(() => {
    const trigger = props.trigger;
    const pointer = props.pointer;
    setContextMenuPosition(undefined);
    let cancelled = false;
    queueMicrotask(() => {
      const tileFace = props.getTileFace();
      if (cancelled || !contextMenu?.isConnected || !tileFace) return;
      const menuButton = props.getMenuButton();
      const anchorRect = trigger === "button" && menuButton
        ? menuButton.getBoundingClientRect()
        : tileFace.getBoundingClientRect();
      const { width, height } = contextMenu.getBoundingClientRect();
      const viewport = listViewport(tileFace);
      const topbar = document.querySelector<HTMLElement>(".topbar");
      const topbarBottom = topbar && getComputedStyle(topbar).display !== "none"
        ? Math.max(0, topbar.getBoundingClientRect().bottom)
        : 0;
      const bottomTabs = document.querySelector<HTMLElement>(".mobile-tabs");
      const tabsTop = bottomTabs && getComputedStyle(bottomTabs).display !== "none"
        ? bottomTabs.getBoundingClientRect().top
        : window.innerHeight;
      setContextMenuPosition(computeTileContextMenuPosition({
        anchorRect,
        menuSize: { width, height },
        viewport: {
          width: window.innerWidth,
          height: window.innerHeight,
          top: Math.max(viewport.top, topbarBottom),
          bottom: Math.min(viewport.bottom, tabsTop),
        },
        trigger,
        pointer,
      }));
      contextMenu.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
    });
    onCleanup(() => { cancelled = true; });
  });

  onMount(() => {
    const closeOutside = (event: Event) => {
      if (!props.getTileWrap()?.contains(event.target as Node)) props.onClose();
    };
    const closeOnLayoutChange = (event: Event) => {
      if (event.type === "scroll" && event.target instanceof Node && contextMenu?.contains(event.target)) return;
      props.onClose(true);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        props.onClose(true);
        return;
      }
      if (event.key === "Tab") {
        if (contextMenu?.contains(document.activeElement)) {
          (props.trigger === "button" ? props.getMenuButton() : props.getTileLink())?.focus({ preventScroll: true });
        }
        props.onClose();
        return;
      }
      const items = [...(contextMenu?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
      const activeIndex = items.indexOf(document.activeElement as HTMLElement);
      let nextIndex: number | undefined;
      if (event.key === "ArrowDown") nextIndex = activeIndex < 0 ? 0 : (activeIndex + 1) % items.length;
      else if (event.key === "ArrowUp") nextIndex = activeIndex < 0 ? items.length - 1 : (activeIndex - 1 + items.length) % items.length;
      else if (event.key === "Home") nextIndex = 0;
      else if (event.key === "End") nextIndex = items.length - 1;
      if (nextIndex !== undefined && items.length > 0) {
        event.preventDefault();
        items[nextIndex]?.focus({ preventScroll: true });
      }
    };
    const tileWrap = props.getTileWrap();
    tileWrap?.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("focusin", closeOutside);
    window.addEventListener("scroll", closeOnLayoutChange, true);
    window.addEventListener("resize", closeOnLayoutChange);
    onCleanup(() => {
      tileWrap?.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("focusin", closeOutside);
      window.removeEventListener("scroll", closeOnLayoutChange, true);
      window.removeEventListener("resize", closeOnLayoutChange);
    });
  });

  return (
    <div
      ref={contextMenu}
      id={props.id}
      class="av-tile-context-menu"
      role="menu"
      aria-label={t("apps.menuAria", { name: props.name })}
      style={{
        left: `${contextMenuPosition()?.left ?? 0}px`,
        top: `${contextMenuPosition()?.top ?? 0}px`,
        "max-height": contextMenuPosition() ? `${contextMenuPosition()!.maxHeight}px` : undefined,
        visibility: contextMenuPosition() ? undefined : "hidden",
      }}
    >
      <Show when={props.anchor}>
        {(openAnchor) => (
          <a
            ref={optionalMenuAction}
            role="menuitem"
            class="av-tile-context-action"
            {...openAnchor()}
            onClick={() => props.onClose()}
          >
            <ExternalLink size={15} aria-hidden="true" />
            {t("app.open.cta")}
          </a>
        )}
      </Show>
      <a
        ref={manageAction}
        role="menuitem"
        class="av-tile-context-action"
        href={props.pageHref}
        onClick={(event) => {
          props.onNavigate(event);
          props.onClose();
        }}
      >
        <Settings2 size={15} aria-hidden="true" />
        {t("apps.menuManage")}
      </a>
      <Show when={props.canUninstall}>
        <a
          ref={optionalMenuAction}
          role="menuitem"
          class="av-tile-context-action av-tile-context-action-danger"
          href={props.uninstallHref}
          onClick={(event) => {
            props.onNavigate(event);
            props.onClose();
          }}
        >
          <Trash2 size={15} aria-hidden="true" />
          {t("apps.menuUninstall")}
        </a>
      </Show>
    </div>
  );
}
