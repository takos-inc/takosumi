import { createMemo, createSignal, createUniqueId, For, onCleanup, Show } from "solid-js";
import type { TcsLocale, TcsServerStatus } from "../../lib/tcs-aggregate.ts";
import type { TcsSort } from "../../lib/tcs-client.ts";
import { addTcsServer, removeTcsServer } from "../../lib/tcs-servers.ts";
import "./StoreDisplayOptionsPanel.css";

const STR = {
  sortLabel: { ja: "並び順", en: "Sort" },
  sortRecommended: { ja: "おすすめ順", en: "Recommended" },
  sortUpdated: { ja: "更新順", en: "Recently updated" },
  sortCreated: { ja: "作成順", en: "Recently added" },
  storeFilter: { ja: "表示ストア", en: "Store" },
  allStores: { ja: "すべてのストア", en: "All stores" },
  defaultStore: { ja: "既定のストア", en: "Default store" },
  servers: { ja: "ストア取得元", en: "Store sources" },
  reachable: { ja: "接続済み", en: "Connected" },
  unreachable: { ja: "接続不可", en: "Unreachable" },
  remove: { ja: "削除", en: "Remove" },
  serverPlaceholder: {
    ja: "https://store.example.com",
    en: "https://store.example.com",
  },
  addServer: { ja: "追加", en: "Add" },
  invalidServer: {
    ja: "http(s):// で始まる URL を入力してください。",
    en: "Enter a URL that starts with http(s)://.",
  },
} as const;

function s(key: keyof typeof STR, locale: TcsLocale): string {
  return STR[key][locale];
}

export interface StoreDisplayOptionsPanelProps {
  readonly locale: TcsLocale;
  readonly showSortControl: boolean;
  readonly showSourceControls: boolean;
  readonly storeChoicesCount: number;
  readonly sort: TcsSort;
  readonly activeStore: string;
  readonly statuses: readonly TcsServerStatus[];
  readonly onSort: (sort: TcsSort) => void;
  readonly onActiveStoreChange: (base: string) => void;
  readonly onServersChanged: () => void;
}

export default function StoreDisplayOptionsPanel(
  props: StoreDisplayOptionsPanelProps,
) {
  const [serverDraft, setServerDraft] = createSignal("");
  const [serverError, setServerError] = createSignal(false);
  // Associates the invalid-server alert text with the URL input for AT.
  const serverErrorId = createUniqueId();
  let serversListRef: HTMLUListElement | undefined;
  let serverInputRef: HTMLInputElement | undefined;
  let focusFrame = 0;

  // Key rows by stable server URL (`base`) rather than `TcsServerStatus` object
  // identity so async status refreshes after removing a custom store keep the
  // remaining `<li>` and focused remove `<button>` mounted.
  const statusByBase = createMemo(() => {
    const map = new Map<string, TcsServerStatus>();
    for (const st of props.statuses) map.set(st.base, st);
    return map;
  });
  const serverBases = createMemo(
    () => props.statuses.map((st) => st.base),
    [],
    {
      equals: (prev, next) =>
        prev.length === next.length && prev.every((base, i) => base === next[i]),
    },
  );

  onCleanup(() => {
    if (focusFrame) cancelAnimationFrame(focusFrame);
  });

  const onAddServer = (e: Event) => {
    e.preventDefault();
    if (addTcsServer(serverDraft())) {
      setServerDraft("");
      setServerError(false);
      props.onServersChanged();
    } else {
      // Rejected input previously did nothing at all (type="url" misses
      // e.g. ftp://) — say why the server was not added.
      setServerError(true);
    }
  };

  const onRemoveServer = (base: string, trigger?: HTMLButtonElement) => {
    const restoreFocus = trigger != null && document.activeElement === trigger;
    const buttonsBefore = restoreFocus
      ? [
        ...(serversListRef?.querySelectorAll<HTMLButtonElement>(
          "button[data-remove-store]",
        ) ?? []),
      ]
      : [];
    const removedIndex = trigger ? buttonsBefore.indexOf(trigger) : -1;
    removeTcsServer(base);
    props.onServersChanged();
    if (!restoreFocus) return;
    if (focusFrame) cancelAnimationFrame(focusFrame);
    focusFrame = requestAnimationFrame(() => {
      focusFrame = 0;
      const active = document.activeElement;
      if (active && active !== document.body && active !== trigger) return;
      const remaining = [
        ...(serversListRef?.querySelectorAll<HTMLButtonElement>(
          "button[data-remove-store]",
        ) ?? []),
      ].filter((btn) => btn.isConnected && btn !== trigger);
      const nextTarget =
        (removedIndex >= 0
          ? remaining[Math.min(removedIndex, remaining.length - 1)]
          : remaining[0]) ?? serverInputRef;
      if (nextTarget?.isConnected) {
        nextTarget.focus();
      }
    });
  };

  return (
    <>
      <div class="tcs-options-row">
        <Show when={props.showSortControl}>
          <label class="tcs-select-label">
            <span>{s("sortLabel", props.locale)}</span>
            <select
              name="storeSort"
              class="tcs-sort"
              value={props.sort}
              onChange={(e) => props.onSort(e.currentTarget.value as TcsSort)}
            >
              <option value="recommended">{s("sortRecommended", props.locale)}</option>
              <option value="updated">{s("sortUpdated", props.locale)}</option>
              <option value="created">{s("sortCreated", props.locale)}</option>
            </select>
          </label>
        </Show>
        <Show when={props.storeChoicesCount > 1}>
          <label class="tcs-select-label">
            <span>{s("storeFilter", props.locale)}</span>
            <select
              name="storeSource"
              class="tcs-sort"
              value={props.activeStore}
              onChange={(e) => props.onActiveStoreChange(e.currentTarget.value)}
            >
              <option value="">{s("allStores", props.locale)}</option>
              {/* Mask the default store as 既定のストア, exactly like the
                  Store sources list — not its raw base URL. */}
              <For each={serverBases()}>
                {(base) => (
                  <Show when={statusByBase().get(base)}>
                    {(st) => (
                      <option value={base}>
                        {st().isDefault ? s("defaultStore", props.locale) : base}
                      </option>
                    )}
                  </Show>
                )}
              </For>
            </select>
          </label>
        </Show>
      </div>
      <Show when={props.showSourceControls}>
        <div class="tcs-servers">
          <strong>{s("servers", props.locale)}</strong>
          <ul ref={serversListRef}>
            <For each={serverBases()}>
              {(base) => (
                <Show when={statusByBase().get(base)}>
                  {(st) => (
                    <li>
                      <span
                        class="tcs-dot"
                        classList={{ ok: st().ok, bad: !st().ok }}
                        aria-hidden="true"
                      />
                      {/* The green dot is color-only; mirror the ok state as
                          text (the bad state already shows "unreachable"). */}
                      <Show when={st().ok}>
                        <span class="sr-only">{s("reachable", props.locale)}</span>
                      </Show>
                      <span class="tcs-mono">
                        {st().isDefault ? s("defaultStore", props.locale) : base}
                      </span>
                      <Show when={!st().ok}>
                        <span class="tcs-muted">{s("unreachable", props.locale)}</span>
                      </Show>
                      <Show when={!st().isDefault}>
                        <button
                          type="button"
                          class="tcs-btn tcs-sm"
                          data-remove-store={base}
                          onClick={(e) => onRemoveServer(base, e.currentTarget)}
                        >
                          {s("remove", props.locale)}
                        </button>
                      </Show>
                    </li>
                  )}
                </Show>
              )}
            </For>
          </ul>
          <form class="tcs-add" onSubmit={onAddServer}>
            <input
              ref={serverInputRef}
              name="storeServerUrl"
              type="url"
              value={serverDraft()}
              onInput={(e) => {
                setServerDraft(e.currentTarget.value);
                setServerError(false);
              }}
              placeholder={s("serverPlaceholder", props.locale)}
              aria-label={s("serverPlaceholder", props.locale)}
              aria-invalid={serverError() ? "true" : undefined}
              aria-describedby={serverError() ? serverErrorId : undefined}
            />
            <button type="submit" class="tcs-btn tcs-sm">
              {s("addServer", props.locale)}
            </button>
          </form>
          <Show when={serverError()}>
            <p class="tcs-err" role="alert" id={serverErrorId}>
              {s("invalidServer", props.locale)}
            </p>
          </Show>
        </div>
      </Show>
    </>
  );
}
