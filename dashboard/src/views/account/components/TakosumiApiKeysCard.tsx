/**
 * アカウント > CLI・APIから使う. Keys that let the Takosumi CLI (`--token`)
 * and your own automation act as you. The list leads; the create form opens
 * only when asked for, and the API detail is one plain line of help. A key's
 * secret is shown once, right after it is created.
 */
import "../../../styles/account-subpages.css";
import "../../../styles/api-keys.css";
import {
  createMemo,
  createResource,
  createSignal,
  For,
  Match,
  onCleanup,
  Show,
  Switch,
} from "solid-js";
import { Check, Copy, Plus } from "lucide-solid";
import {
  type TakosumiAccountsCreatePatResponse,
  type TakosumiAccountsPatMetadata,
  type TakosumiAccountsPatScope,
  type TakosumiAccountsPatScopeCatalogEntry,
} from "@takosjp/takosumi-accounts-contract";
import {
  Badge,
  Button,
  Checkbox,
  FormField,
  Input,
  Select,
  Skeleton,
  Toast,
} from "../../../components/ui/index.ts";
import RelativeTime from "./RelativeTime.tsx";
import { fetchFailedMessage, friendlyError } from "../../../lib/error-copy-core.ts";
import { isImeComposing } from "../../../lib/ime.ts";
import { settledOrUndefined } from "../../../lib/resource-read.ts";
import { formatDate, formatDateTime, locale, t } from "../../../i18n/index.ts";
import { ApiError } from "../lib/http.ts";
import { currentSessionCheck } from "../lib/session.ts";
import {
  createTakosumiApiKey,
  listTakosumiApiKeys,
  listTakosumiApiKeyScopeCatalog,
  revokeTakosumiApiKey,
} from "../lib/tokens.ts";

const EXPIRATION_DAYS = [30, 90, 365] as const;
const CORE_ACCOUNT_KEY_SCOPES: ReadonlySet<TakosumiAccountsPatScope> = new Set([
  "read",
  "write",
]);

export default function TakosumiApiKeysCard(props: { readonly subject: string }) {
  // AccountView is keyed by the authenticated session owner.
  const subject = props.subject;
  const requests = new AbortController();
  onCleanup(() => requests.abort());
  const [keys, { refetch }] = createResource(async () => {
    const sessionIsCurrent = currentSessionCheck();
    const rows = await listTakosumiApiKeys(requests.signal);
    if (!sessionIsCurrent() || rows.some((key) => key.subject !== subject)) {
      throw new ApiError(0, "session_changed", "Session changed while loading API keys.");
    }
    return rows;
  });
  const [scopeCatalog, { refetch: refetchScopeCatalog }] = createResource(
    async () => {
      const sessionIsCurrent = currentSessionCheck();
      const catalog = await listTakosumiApiKeyScopeCatalog(requests.signal);
      if (requests.signal.aborted || !sessionIsCurrent()) {
        throw new ApiError(
          0,
          "session_changed",
          "Session changed while loading API key permissions.",
        );
      }
      return catalog;
    },
  );
  const [name, setName] = createSignal("");
  const [expirationDays, setExpirationDays] = createSignal(90);
  const [scopes, setScopes] =
    createSignal<readonly TakosumiAccountsPatScope[]>([]);
  const [created, setCreated] =
    createSignal<Pick<TakosumiAccountsCreatePatResponse, "token">>();
  const [issuanceUnconfirmed, setIssuanceUnconfirmed] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  const [copyError, setCopyError] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const [confirmingRevoke, setConfirmingRevoke] = createSignal<string>();
  const [formOpen, setFormOpen] = createSignal(false);
  let sectionRef: HTMLElement | undefined;
  let listHeadingRef: HTMLHeadingElement | undefined;
  let createTriggerRef: HTMLButtonElement | undefined;
  let createdCopyRef: HTMLButtonElement | undefined;
  let formRef: HTMLFormElement | undefined;
  let nameInputRef: HTMLInputElement | undefined;
  const openCreateForm = () => {
    setCopyError(false);
    setCopied(false);
    setError(undefined);
    setFormOpen(true);
    setCreated(undefined);
    const focus = () => {
      if (requests.signal.aborted || !formOpen() || formRef?.contains(document.activeElement)) return;
      if (nameInputRef?.isConnected) nameInputRef.focus();
    };
    queueMicrotask(() => {
      if (requests.signal.aborted || !formOpen() || formRef?.contains(document.activeElement)) return;
      if (nameInputRef?.isConnected) {
        nameInputRef.focus();
        return;
      }
      requestAnimationFrame(focus);
    });
  };
  const closeCreateForm = () => {
    setCopyError(false);
    setError(undefined);
    setFormOpen(false);
    requestAnimationFrame(() => createTriggerRef?.focus());
  };
  const restoreDismissFocus = () => {
    queueMicrotask(() => {
      if (requests.signal.aborted || typeof document === "undefined") return;
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement) return;
      const target =
        (createTriggerRef?.isConnected ? createTriggerRef : undefined) ??
        (listHeadingRef?.isConnected ? listHeadingRef : undefined) ??
        (sectionRef?.isConnected ? sectionRef : undefined);
      target?.focus({ preventScroll: true });
    });
  };
  const scopeCatalogEntries = createMemo(
    (): readonly TakosumiAccountsPatScopeCatalogEntry[] =>
      settledOrUndefined(scopeCatalog)?.scopes ?? [],
  );
  // Only the core account scopes are offered here. Hosted-resource and AI
  // keys stay out of this card until their host routes accept app- or
  // account-scoped keys without a Workspace (TASK-0118 9B).
  const selfServiceScopes = createMemo(() =>
    scopeCatalogEntries().filter(
      (scope) =>
        scope.selfService &&
        scope.workspaceBinding === "optional" &&
        CORE_ACCOUNT_KEY_SCOPES.has(scope.scope),
    ),
  );

  const toggleScope = (scope: TakosumiAccountsPatScope, checked: boolean) => {
    setScopes((current) =>
      checked
        ? [...new Set([...current, scope])]
        : current.filter((entry) => entry !== scope),
    );
  };

  const create = async () => {
    const normalizedName = name().trim();
    if (
      !normalizedName ||
      scopes().length === 0 ||
      busy() ||
      scopeCatalog.loading ||
      scopeCatalog.error
    ) {
      return;
    }
    const sessionIsCurrent = currentSessionCheck();
    setBusy(true);
    setError(undefined);
    setCopyError(false);
    setIssuanceUnconfirmed(false);
    setCopied(false);
    try {
      const result = await createTakosumiApiKey(
        {
          name: normalizedName,
          scopes: scopes(),
          expires_at: new Date(
            Date.now() + expirationDays() * 24 * 60 * 60 * 1_000,
          ).toISOString(),
        },
        scopeCatalogEntries(),
        subject,
        requests.signal,
      );
      if (requests.signal.aborted || !sessionIsCurrent()) return;
      if (result) {
        setCreated(result);
        setName("");
        setScopes([]);
        setFormOpen(false);
        requestAnimationFrame(() => {
          if (requests.signal.aborted || !sessionIsCurrent() || !sectionRef?.isConnected) return;
          (createdCopyRef ?? createTriggerRef)?.focus();
        });
      } else {
        setIssuanceUnconfirmed(true);
        closeCreateForm();
      }
      // Read metadata once; the list cannot recover the secret or identify which request created a row.
      void refetch();
    } catch (cause) {
      if (!requests.signal.aborted && sessionIsCurrent()) {
        setError(friendlyError(cause, t).message);
      }
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (tokenId: string) => {
    if (busy()) return;
    const sessionIsCurrent = currentSessionCheck();
    const activeKeysBefore = keyRows().filter(isApiKeyActive);
    const revokedIndex = activeKeysBefore.findIndex((entry) => entry.id === tokenId);
    const adjacentKeyIds = [
      activeKeysBefore[revokedIndex + 1]?.id,
      activeKeysBefore[revokedIndex - 1]?.id,
    ].filter((id): id is string => Boolean(id));
    setBusy(true);
    setError(undefined);
    try {
      const failure = await revokeTakosumiApiKey(tokenId, requests.signal).then(
        () => undefined,
        (cause: unknown) => ({ cause }),
      );
      if (requests.signal.aborted || !sessionIsCurrent()) return;
      if (failure?.cause instanceof ApiError && failure.cause.status < 500) {
        throw failure.cause;
      }
      if (!failure) setConfirmingRevoke(undefined);
      // A lost response can follow a committed revocation. Read the same
      // key's status without submitting the revocation again.
      const refreshed = await refetch();
      if (requests.signal.aborted || !sessionIsCurrent()) return;
      if (failure) {
        if (!refreshed?.some((key) => key.id === tokenId && key.revoked_at)) {
          throw failure.cause;
        }
        setConfirmingRevoke(undefined);
      }
      requestAnimationFrame(() => {
        if (requests.signal.aborted || !sessionIsCurrent() || !sectionRef?.isConnected) return;
        const active = document.activeElement;
        if (
          active &&
          active !== document.body &&
          active !== document.documentElement &&
          active.isConnected
        ) {
          return;
        }
        const buttons = [
          ...sectionRef.querySelectorAll<HTMLButtonElement>("[data-api-key-revoke]"),
        ];
        const adjacentButton = adjacentKeyIds
          .map((id) =>
            buttons.find((button) => button.dataset.apiKeyRevoke === id && !button.disabled),
          )
          .find((button): button is HTMLButtonElement => Boolean(button?.isConnected));
        const fallbackButton = buttons.find((button) => button.isConnected && !button.disabled);
        const target =
          adjacentButton ??
          fallbackButton ??
          (listHeadingRef?.isConnected ? listHeadingRef : undefined) ??
          (createTriggerRef?.isConnected ? createTriggerRef : undefined) ??
          document.getElementById("main");
        target?.focus({ preventScroll: true });
      });
    } catch (cause) {
      if (!requests.signal.aborted && sessionIsCurrent()) {
        setError(friendlyError(cause, t).message);
      }
    } finally {
      setBusy(false);
    }
  };

  const copyCreatedToken = async () => {
    const token = created()?.token;
    if (!token) return;
    setCopyError(false);
    try {
      await navigator.clipboard.writeText(token);
      setCopied(true);
    } catch {
      setCopyError(true);
    }
  };

  const retryScopeCatalog = (button: HTMLButtonElement) => {
    if (scopeCatalog.loading || requests.signal.aborted) return;
    const hadFocus = typeof document !== "undefined" && document.activeElement === button;
    void Promise.resolve(refetchScopeCatalog()).finally(() => {
      if (!hadFocus || requests.signal.aborted || typeof document === "undefined") return;
      queueMicrotask(() => {
        if (requests.signal.aborted || button.isConnected) return;
        const active = document.activeElement;
        if (active && active !== document.body && active !== document.documentElement) return;
        const target =
          formRef?.querySelector<HTMLElement>(
            ".wc-api-key-scopes input:not([disabled]), .wc-api-key-scope-field button:not([disabled])",
          ) ??
          (nameInputRef?.isConnected ? nameInputRef : undefined) ??
          (createTriggerRef?.isConnected ? createTriggerRef : undefined);
        target?.focus({ preventScroll: true });
      });
    });
  };

  const retryKeysList = (button: HTMLButtonElement) => {
    if (keys.loading || requests.signal.aborted) return;
    const hadFocus = typeof document !== "undefined" && document.activeElement === button;
    void Promise.resolve(refetch()).finally(() => {
      if (!hadFocus || requests.signal.aborted || typeof document === "undefined") return;
      queueMicrotask(() => {
        if (requests.signal.aborted || button.isConnected) return;
        const active = document.activeElement;
        if (active && active !== document.body && active !== document.documentElement) return;
        const target =
          (listHeadingRef?.isConnected ? listHeadingRef : undefined) ??
          (sectionRef?.isConnected ? sectionRef : undefined) ??
          document.getElementById("main");
        target?.focus({ preventScroll: true });
      });
    });
  };

  const keyRows = () => settledOrUndefined(keys) ?? [];

  return (
    <div class="acct-stack">
      <div class="wc-api-keys">
        <div class="tg-settings-section-head">
          <p class="tg-settings-note">{t("account.apiKeys.subtitle")}</p>
          <Show when={!formOpen()}>
            <Button
              ref={createTriggerRef}
              variant={keys.error || issuanceUnconfirmed() ? "secondary" : "primary"}
              size="sm"
              icon={<Plus size={15} />}
              onClick={openCreateForm}
            >
              {t("account.apiKeys.create")}
            </Button>
          </Show>
        </div>
        <details class="tg-settings-tip">
          <summary>{t("common.details")}</summary>
          <p class="tg-settings-note">{t("account.apiKeys.apiHelp")}</p>
        </details>

        <Show when={error()}>
          {(message) => (
            <Toast
              tone="error"
              onDismiss={() => {
                setError(undefined);
                restoreDismissFocus();
              }}
            >
              {t("account.apiKeys.error", { message: message() })}
            </Toast>
          )}
        </Show>

        <Show when={copyError()}>
          <Toast
            tone="error"
            onDismiss={() => {
              setCopyError(false);
              restoreDismissFocus();
            }}
          >
            {t("account.apiKeys.copyFailed")}
          </Toast>
        </Show>

        <Show when={issuanceUnconfirmed()}>
          <Toast
            tone="neutral"
            onDismiss={() => {
              setIssuanceUnconfirmed(false);
              restoreDismissFocus();
            }}
          >
            <span class="wc-form-actions">
              <span>{t("account.apiKeys.issuanceUnconfirmed")}</span>
              <Button
                variant="secondary"
                size="sm"
                type="button"
                busy={keys.loading}
                onClick={() => void refetch()}
              >
                {t("account.apiKeys.refreshList")}
              </Button>
            </span>
          </Toast>
        </Show>

        <Show when={created()}>
          {(result) => (
            <div class="wc-api-key-created">
              <div>
                <strong>{t("account.apiKeys.created")}</strong>
                <span>{t("account.apiKeys.createdHint")}</span>
              </div>
              <code>{result().token}</code>
              <div class="wc-form-actions">
                <Button
                  ref={createdCopyRef}
                  variant="primary"
                  size="sm"
                  icon={copied() ? <Check size={14} /> : <Copy size={14} />}
                  onClick={() => void copyCreatedToken()}
                >
                  {copied()
                    ? t("account.apiKeys.copied")
                    : t("account.apiKeys.copy")}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setCopyError(false);
                    setCopied(false);
                    setCreated(undefined);
                    requestAnimationFrame(() => createTriggerRef?.focus());
                  }}
                >
                  {t("common.dismiss")}
                </Button>
              </div>
            </div>
          )}
        </Show>
        <p class="sr-only" role="status" aria-live="polite" data-testid="api-key-status">
          {copied() ? t("account.apiKeys.copied") : created() ? t("account.apiKeys.created") : ""}
        </p>

        <Show when={formOpen()}>
          <form
            ref={formRef}
            class="wc-api-key-create"
            onKeyDown={(event) => {
              if (event.key === "Enter" && isImeComposing(event)) {
                event.preventDefault();
                return;
              }
              if (event.key === "Escape" && !isImeComposing(event) && !busy()) {
                event.preventDefault();
                event.stopPropagation();
                closeCreateForm();
              }
            }}
            onSubmit={(event) => {
              event.preventDefault();
              void create();
            }}
          >
            <p class="acct-help">{t("account.apiKeys.secretOnce")}</p>
            <FormField label={t("account.apiKeys.name")} required>
              <Input
                ref={nameInputRef}
                name="apiKeyName"
                value={name()}
                maxlength={80}
                readOnly={busy()}
                aria-disabled={busy() ? "true" : undefined}
                placeholder={t("account.apiKeys.namePlaceholder")}
                onInput={(event) => setName(event.currentTarget.value)}
              />
            </FormField>
            <FormField label={t("account.apiKeys.expiresLabel")}>
              <Select
                name="apiKeyExpiration"
                value={expirationDays()}
                disabled={busy()}
                onInput={(event) =>
                  setExpirationDays(Number(event.currentTarget.value))
                }
              >
                <For each={EXPIRATION_DAYS}>
                  {(days) => (
                    <option value={days}>
                      {t("account.apiKeys.expiresDays", { days })}
                    </option>
                  )}
                </For>
              </Select>
            </FormField>
            <FormField
              as="group"
              label={t("account.apiKeys.scopes")}
              hint={t("account.apiKeys.scopesHint")}
              class="wc-api-key-scope-field"
              required
            >
              <Show when={scopeCatalog.loading}>
                <span class="muted">
                  {t("account.apiKeys.scopeCatalog.loading")}
                </span>
              </Show>
              <Show when={scopeCatalog.error}>
                <div class="wc-form-actions" role="alert">
                  <span>{t("account.apiKeys.scopeCatalog.loadFailed")}</span>
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    busy={scopeCatalog.loading}
                    onClick={(event) => retryScopeCatalog(event.currentTarget)}
                  >
                    {t("account.apiKeys.scopeCatalog.retry")}
                  </Button>
                </div>
              </Show>
              <Show when={!scopeCatalog.loading && !scopeCatalog.error}>
                <Show
                  when={selfServiceScopes().length > 0}
                  fallback={
                    <span class="muted">
                      {t("account.apiKeys.scopeCatalog.empty")}
                    </span>
                  }
                >
                  <div class="wc-api-key-scopes">
                    <For each={selfServiceScopes()}>
                      {(scope) => (
                        <Checkbox
                          label={`${scope.label[locale()]}: ${scope.description[locale()]}`}
                          checked={scopes().includes(scope.scope)}
                          disabled={busy()}
                          onInput={(event) =>
                            toggleScope(scope.scope, event.currentTarget.checked)
                          }
                        />
                      )}
                    </For>
                  </div>
                </Show>
              </Show>
            </FormField>
            <div class="wc-form-actions">
              <Button
                variant="primary"
                type="submit"
                icon={<Plus size={15} />}
                busy={busy()}
                disabled={
                  name().trim() === "" ||
                  scopes().length === 0 ||
                  scopeCatalog.loading ||
                  Boolean(scopeCatalog.error)
                }
              >
                {t("account.apiKeys.createSubmit")}
              </Button>
              <Button
                variant="ghost"
                type="button"
                disabled={busy()}
                onClick={closeCreateForm}
              >
                {t("common.cancel")}
              </Button>
            </div>
          </form>
        </Show>
      </div>

      {/* `keys()` throws once the list read has failed; show the failure
          with a retry instead of taking the page down. */}
      <section
        ref={sectionRef}
        tabindex="-1"
        class="acct-list-section"
        aria-label={t("account.apiKeys.listLabel")}
      >
        <h2 ref={listHeadingRef} tabindex="-1" class="acct-list-title">{t("account.apiKeys.listLabel")}</h2>
        <Switch>
          <Match when={keys.error}>
            <Toast tone="error">
              <span class="wc-form-actions" data-testid="api-keys-list-error">
                <span>{fetchFailedMessage(keys.error, t)}</span>
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  busy={keys.loading}
                  onClick={(event) => retryKeysList(event.currentTarget)}
                >
                  {t("common.retry")}
                </Button>
              </span>
            </Toast>
          </Match>
          <Match when={keys.state === "pending" || (keys.loading && !settledOrUndefined(keys))}>
            <Skeleton variant="card" count={2} />
          </Match>
          <Match when={keyRows().length === 0}>
            <div class="tg-settings-group"><p class="tg-settings-row">{t("account.apiKeys.empty")}</p></div>
          </Match>
          <Match when>
            <ul class="acct-list tg-settings-group">
              <For each={keyRows()}>
                {(key) => {
                  const status = () => apiKeyStatus(key);
                  let revokeTriggerRef: HTMLButtonElement | undefined;
                  let cancelRevokeRef: HTMLButtonElement | undefined;
                  const openRevokeConfirm = () => {
                    if (busy()) return;
                    setConfirmingRevoke(key.id);
                    requestAnimationFrame(() => cancelRevokeRef?.focus());
                  };
                  const cancelRevokeConfirm = () => {
                    setConfirmingRevoke(undefined);
                    requestAnimationFrame(() => revokeTriggerRef?.focus());
                  };
                  return (
                    <li class="acct-row">
                      <div class="acct-row-main">
                        <div class="acct-row-title">
                          <strong>{key.name}</strong>
                          <Badge tone={status().tone}>{t(status().label)}</Badge>
                        </div>
                        <div class="acct-row-meta">
                          <span class="acct-key-prefix">{key.prefix}…</span>
                          <span>
                            {key.scopes
                              .map((scope) => scopeLabel(scope, scopeCatalogEntries()))
                              .join(" · ")}
                          </span>
                          <Show when={key.workspace_id}>
                            <span>{t("account.apiKeys.scopeRestricted")}</span>
                          </Show>
                          <span>
                            <Show
                              when={key.last_used_at}
                              fallback={t("account.apiKeys.neverUsed")}
                            >
                              {(lastUsed) => (
                                <>
                                  {t("account.apiKeys.lastUsed")}{" "}
                                  <RelativeTime iso={lastUsed()} />
                                </>
                              )}
                            </Show>
                          </span>
                          <span
                            title={
                              key.expires_at
                                ? formatDateTime(key.expires_at)
                                : undefined
                            }
                          >
                            {key.expires_at
                              ? t("account.apiKeys.expires", {
                                  date: formatDate(key.expires_at),
                                })
                              : t("account.apiKeys.noExpiry")}
                          </span>
                        </div>
                      </div>
                      <Show when={isApiKeyActive(key)}>
                        <div class="acct-row-actions">
                          <Show
                            when={confirmingRevoke() === key.id}
                            fallback={
                              <Button
                                ref={revokeTriggerRef}
                                variant="ghost"
                                size="sm"
                                data-api-key-revoke={key.id}
                                aria-label={`${t("account.apiKeys.revoke")}: ${key.name}`}
                                disabled={busy()}
                                onClick={openRevokeConfirm}
                              >
                                {t("account.apiKeys.revoke")}
                              </Button>
                            }
                          >
                            <div
                              class="acct-confirm"
                              role="group"
                              aria-label={`${t("account.apiKeys.revoke")}: ${key.name}`}
                              onKeyDown={(event) => {
                                if (
                                  event.key === "Escape" &&
                                  !isImeComposing(event) &&
                                  !busy()
                                ) {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  cancelRevokeConfirm();
                                }
                              }}
                            >
                              <span>{t("account.apiKeys.revokeConsequence")}</span>
                              <Button
                                variant="danger"
                                size="sm"
                                aria-label={`${t("account.apiKeys.revokeConfirm")}: ${key.name}`}
                                busy={busy()}
                                onClick={() => void revoke(key.id)}
                              >
                                {t("account.apiKeys.revokeConfirm")}
                              </Button>
                              <Button
                                ref={cancelRevokeRef}
                                variant="ghost"
                                size="sm"
                                disabled={busy()}
                                onClick={cancelRevokeConfirm}
                              >
                                {t("common.cancel")}
                              </Button>
                            </div>
                          </Show>
                        </div>
                      </Show>
                    </li>
                  );
                }}
              </For>
            </ul>
          </Match>
        </Switch>
      </section>
    </div>
  );
}

function scopeLabel(
  scope: TakosumiAccountsPatScope,
  catalog: readonly TakosumiAccountsPatScopeCatalogEntry[],
): string {
  return (
    catalog.find((entry) => entry.scope === scope)?.label[locale()] ?? scope
  );
}

function isApiKeyActive(key: TakosumiAccountsPatMetadata): boolean {
  return (
    !key.revoked_at &&
    (!key.expires_at || Date.parse(key.expires_at) > Date.now())
  );
}

function apiKeyStatus(key: TakosumiAccountsPatMetadata): {
  readonly tone: "ok" | "muted" | "warn";
  readonly label:
    | "account.apiKeys.status.active"
    | "account.apiKeys.status.revoked"
    | "account.apiKeys.status.expired";
} {
  if (key.revoked_at) {
    return { tone: "muted", label: "account.apiKeys.status.revoked" };
  }
  if (key.expires_at && Date.parse(key.expires_at) <= Date.now()) {
    return { tone: "warn", label: "account.apiKeys.status.expired" };
  }
  return { tone: "ok", label: "account.apiKeys.status.active" };
}
