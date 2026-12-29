import { type Accessor, createEffect, createMemo, createSignal, For, type JSX, onCleanup, onMount, Show, untrack } from "solid-js";
import { ChevronDown } from "lucide-solid";
import type { HomeApp } from "../../lib/home-apps.ts";
import type { HomeInstallation } from "./HomeInstallTile.tsx";

type Position = () => JSX.CSSProperties;

/** Continuous rows with a bounded DOM. A focused tile stays mounted independently of the viewport. */
export default function HomeAppGrid(props: {
  readonly apps: readonly HomeApp[];
  readonly installations: readonly HomeInstallation[];
  readonly labelId: string;
  /** Index of the first nonlaunchable app, only when both groups are present. */
  readonly secondaryStart?: number;
  readonly secondaryLabel?: string;
  readonly secondaryToggle?: {
    readonly label: string;
    readonly summary: string;
    readonly expanded: boolean;
    readonly onToggle: () => void;
  };
  readonly restoreId?: string;
  readonly render: (app: Accessor<HomeApp>, position: Position) => JSX.Element;
  readonly renderInstallation: (activity: Accessor<HomeInstallation>, position: Position) => JSX.Element;
  readonly onVisible: (apps: readonly HomeApp[]) => void;
  readonly onNearEnd: () => void;
}) {
  let grid!: HTMLUListElement;
  const [viewport, setViewport] = createSignal({ start: 0, end: 16, columns: 0 });
  const [focusedId, setFocusedId] = createSignal<string>();
  // There are at most four active receipts. Keep those links mounted while
  // virtualizing the installed apps and fetching screens for visible apps only.
  const leading = () => props.installations.length;
  const count = () => leading() + props.apps.length;
  const boundary = () => props.secondaryStart === undefined ? undefined : leading() + props.secondaryStart;
  const visible = createMemo(() => props.apps.slice(
    Math.max(0, viewport().start - leading()), Math.max(0, viewport().end - leading()),
  ), [], {
    equals: (a, b) => a.length === b.length && a.every((app, i) => app === b[i]),
  });
  const positions = createMemo(() => new Map(props.apps.map((app, index) => [app.id, index])));
  const rendered = createMemo(() => {
    const shown = visible();
    const id = focusedId() ?? props.restoreId;
    const focusedIndex = id === undefined ? undefined : positions().get(id);
    const focused = focusedIndex === undefined ? undefined : props.apps[focusedIndex];
    return focused && !shown.includes(focused)
      ? [...shown, focused].sort((a, b) => (positions().get(a.id) ?? 0) - (positions().get(b.id) ?? 0))
      : shown;
  });
  const groupMarker = Symbol("group");
  const visibleRows = createMemo(() => {
    const split = props.secondaryStart;
    const rows: (string | typeof groupMarker)[] = [];
    let group = split !== undefined && viewport().columns > 0;
    for (const app of rendered()) {
      if (group && (positions().get(app.id) ?? -1) >= split!) {
        rows.push(groupMarker);
        group = false;
      }
      rows.push(app.id);
    }
    if (group) rows.push(groupMarker);
    return rows;
  });
  // CSS handles the first frame. A guessed single column makes a long list
  // temporarily taller than the actual grid and corrupts Back scroll offsets.
  const position = (index: number): JSX.CSSProperties => {
    const { columns } = viewport();
    if (!columns) return {};
    const split = boundary();
    if (split !== undefined && index >= split) {
      const after = index - split;
      return {
        "grid-row": Math.ceil(split / columns) + 2 + Math.floor(after / columns),
        "grid-column": after % columns + 1,
      };
    }
    return { "grid-row": Math.floor(index / columns) + 1, "grid-column": index % columns + 1 };
  };
  const layout = (): JSX.CSSProperties => {
    const { columns } = viewport();
    if (!columns) return {};
    const split = boundary();
    if (split !== undefined) {
      const beforeRows = Math.ceil(split / columns);
      const afterRows = Math.ceil((count() - split) / columns);
      return {
        "--home-row-count": beforeRows + afterRows,
        "--home-group-height": props.secondaryToggle ? "5rem" : "2.5rem",
        "--home-group-extra": "calc(var(--home-group-height) + var(--home-row-gap))",
        "grid-template-columns": `repeat(${columns}, minmax(0, 1fr))`,
        "grid-template-rows": `repeat(${beforeRows}, var(--home-row-height)) var(--home-group-height)` +
          (afterRows ? ` repeat(${afterRows}, var(--home-row-height))` : ""),
      };
    }
    // Let CSS size rows in rem. A saved pixel height prevents ResizeObserver
    // from seeing text-size changes when the viewport width stays the same.
    return {
      "--home-row-count": Math.ceil(count() / columns),
      "grid-template-columns": `repeat(${columns}, minmax(0, 1fr))`,
    };
  };
  type GridMetrics = { readonly columns: number; readonly pitch: number; readonly groupPitch: number };
  let frame = 0;
  let measuredWidth = 0;
  let cachedMetrics: GridMetrics | undefined;
  let metricsDirty = true;
  function computeMetrics(): GridMetrics | undefined {
    const width = grid.clientWidth;
    if (!width) return undefined;
    const css = getComputedStyle(grid);
    // Explicit child positions can create implicit CSS tracks during resize.
    // Derive the new column count from available width, never those old tracks.
    const columnSize = css.getPropertyValue("--home-column-min").trim();
    const minimum = columnSize.endsWith("%")
      ? width * parseFloat(columnSize) / 100
      : columnSize.endsWith("rem")
        ? parseFloat(columnSize) * (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16)
        : parseFloat(columnSize);
    const columnGap = parseFloat(css.columnGap) || 0;
    const columns = Math.max(1, Math.floor((width + columnGap) / (minimum + columnGap)));
    const pitch = parseFloat(css.gridAutoRows) + (parseFloat(css.rowGap) || 0);
    if (!Number.isFinite(pitch) || pitch <= 0) return undefined;
    const groupHeight = parseFloat(css.getPropertyValue("--home-group-height")) *
      (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16);
    return { columns, pitch, groupPitch: groupHeight + (parseFloat(css.rowGap) || 0) };
  }
  function measure(recomputeMetrics = false) {
    frame = 0;
    if (!grid.isConnected) return;
    if (recomputeMetrics || metricsDirty || !cachedMetrics) {
      measuredWidth = window.innerWidth;
      cachedMetrics = computeMetrics();
      metricsDirty = false;
    }
    if (!cachedMetrics) return;
    const { columns, pitch, groupPitch } = cachedMetrics;
    const top = grid.getBoundingClientRect().top;
    const split = boundary();
    const beforeRows = split === undefined ? 0 : Math.ceil(split / columns);
    const rowAt = (y: number) => {
      if (split === undefined || y < beforeRows * pitch) return Math.floor(y / pitch);
      if (y < beforeRows * pitch + groupPitch) return beforeRows;
      return beforeRows + 1 + Math.floor((y - beforeRows * pitch - groupPitch) / pitch);
    };
    const indexAt = (row: number) => split === undefined || row < beforeRows
      ? row * columns
      : split + Math.max(0, row - beforeRows - 1) * columns;
    const firstRow = Math.max(0, rowAt(-top) - 2);
    const lastRow = Math.max(firstRow + 1, rowAt(innerHeight - top) + 3);
    const lastStart = split === undefined
      ? Math.max(0, Math.floor((count() - 1) / columns) * columns)
      : split + Math.max(0, Math.floor((count() - split - 1) / columns) * columns);
    const start = Math.min(indexAt(firstRow), lastStart);
    // Cache viewport capacity, not the number of items already present.
    // A new app can fill a spare cell before the next measurement, even
    // when replacing a pending tile leaves the grid height unchanged.
    const end = indexAt(lastRow);
    setViewport((old) => old.start === start && old.end === end && old.columns === columns
      ? old
      : { start, end, columns });
    if (end >= count()) props.onNearEnd();
  }
  function schedule() { if (!frame) frame = requestAnimationFrame(() => measure(false)); }
  function scheduleLayout() {
    metricsDirty = true;
    schedule();
  }
  function viewportChanged() {
    // A queued scroll frame can be delayed while the viewport has already
    // changed. Do not leave the old explicit tracks and tile positions on
    // a narrower screen. Keep height-only changes and scrolling coalesced.
    metricsDirty = true;
    if (window.innerWidth === measuredWidth) return schedule();
    cancelAnimationFrame(frame);
    measure(true);
  }
  function focusChanged() {
    // Pin synchronously before the one-shot restoration pin is released.
    setFocusedId(grid.querySelector<HTMLElement>("[data-capsule-id]:focus-within")?.dataset.capsuleId);
  }
  onMount(() => {
    const resize = new ResizeObserver(scheduleLayout);
    resize.observe(grid);
    const scrollOptions: AddEventListenerOptions = { passive: true, capture: true };
    document.addEventListener("scroll", schedule, scrollOptions);
    globalThis.addEventListener("resize", viewportChanged);
    if (grid.isConnected) {
      cancelAnimationFrame(frame);
      measure(true);
    } else scheduleLayout();
    onCleanup(() => {
      resize.disconnect();
      document.removeEventListener("scroll", schedule, scrollOptions);
      globalThis.removeEventListener("resize", viewportChanged);
      cancelAnimationFrame(frame);
    });
  });
  createEffect(() => { count(); boundary(); scheduleLayout(); });
  createEffect(() => { const apps = visible(); untrack(() => props.onVisible(apps)); });
  return <ul ref={grid} class="av-launcher av-home-grid" aria-labelledby={props.labelId}
    style={layout()} onFocusIn={focusChanged} onFocusOut={() => queueMicrotask(focusChanged)}>
    <Show when={props.installations.length > 0}>
      <For each={props.installations.map((item) => item.attemptId)}>
        {(_, index) => props.renderInstallation(() => props.installations[index()]!, () => position(index()))}
      </For>
    </Show>
    {/* Keep visual, keyboard and reading order aligned as screens resolve.
        A keyed marker preserves app focus across a group change. */}
    <For each={visibleRows()}>
      {(key) => {
        if (key === groupMarker) return (
          <li class="av-home-group" data-testid="home-other-group"
            style={{ "grid-row": Math.ceil((boundary() ?? 0) / Math.max(1, viewport().columns)) + 1, "grid-column": "1 / -1" }}>
            <Show when={props.secondaryToggle} fallback={<h2>{props.secondaryLabel}</h2>}>
              {(toggle) => <h2 class="av-home-disclosure">
                <button type="button" class="av-home-disclosure-toggle" data-testid="home-background-disclosure"
                  aria-expanded={toggle().expanded} onClick={toggle().onToggle}>
                  <span>{toggle().label}</span>
                  <span class="av-home-disclosure-summary">{toggle().summary}</span>
                  <ChevronDown size={18} aria-hidden="true" />
                </button>
              </h2>}
            </Show>
          </li>
        );
        return <Show when={props.apps[positions().get(key) ?? -1]}>
          {(app) => props.render(app, () => position(leading() + (positions().get(key) ?? 0)))}
        </Show>;
      }}
    </For>
  </ul>;
}
