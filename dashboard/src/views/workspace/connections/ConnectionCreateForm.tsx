/**
 * "Connect your cloud" form: create one ProviderConnection from a
 * service-installed credential recipe (guided fields, or the provider's OAuth
 * popup via lib/connection-oauth-popup.ts). The guided path is the default
 * whenever the service has one. A cloud without a guided method is connected
 * by typing the keys that cloud asks for, phrased as that behavior rather than
 * as raw environment variables. Shared by the 接続 page and the install review
 * (props are a stable API for both).
 *
 * Secret values are write-only — kept in component state only until the
 * submit resolves, then cleared. The embedding screen owns what happens next:
 * `onCreated` receives the saved connection, and `verifyConnection` runs the
 * first test of a connection saved from typed credentials (an OAuth
 * connection arrives already checked by its callback). Both callbacks still
 * fire after the form was closed, so the embedding screen guards its own
 * lifetime.
 */
import "../../../styles/connection-create.css";
import { sameProviderSource } from "takosumi-contract/provider-env-rules";
import { ProviderFinder } from "./ProviderFinder.tsx";
import { genericProviderSourceAllowed, providerAddress } from "./provider-registry.ts";
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  createUniqueId,
  on,
  onCleanup,
  For,
  Index,
  type Resource,
  Show,
} from "solid-js";
import { billingReadOnly } from "../../account/lib/billing-display.ts";
import { billingContributionHref, isHostedBillingLink } from "../../../lib/hosted-billing-link.ts";
import { loadPlatformContributions, platformContributionsForSlot } from "../../../lib/platform-contributions.ts";
import { isKnownSharedAuthRoutePresent } from "../../../lib/shared-auth-session-preflight.ts";
import { runtimeStandaloneAccountOrigin } from "../../../lib/runtime-capabilities.ts";
import { registerSessionReset } from "../../../lib/session-reset.ts";
import { ExternalLink, Plus, Trash } from "lucide-solid";
import {
  isProviderEnvName,
  isProviderRuntimeInputs,
  providerVersionMeetsRuntimeInputFloor,
  isReservedProviderEnvName,
} from "takosumi-contract";
import {
  filterProviderSetupOptionsByAllowedProviders,
  isProviderAllowedByPolicy,
  groupProviderSetupOptions,
  providerConfigValue,
  providerSetupOptionsFromCredentialRecipes,
  type ProviderConnectionSetupGroup,
  type ProviderCredentialField,
  type ProviderConnectionSetupOption,
} from "../../account/lib/connections.ts";
import { ActionError, createAction } from "../../account/lib/action.tsx";
import { currentSessionCheck } from "../../account/lib/session.ts";
import { appOwnershipAvailable } from "../../../lib/control-api-core.ts";
import {
  type ProviderConnection,
  type TakoformV1DirectLoginPollResponse,
  type TakoformV1DirectLoginStartResponse,
  type TakoformV1PresetHost,
  createConnection,
  connectionSetupCatalog,
  pollTakoformV1DirectLogin,
  startTakoformV1DirectLogin,
} from "../../../lib/control-api-connections.ts";
import { currentWorkspaceId } from "../../../lib/workspace-state.ts";
import { ControlApiError } from "../../../lib/control-api-error.ts";
import { friendlyError } from "../../../lib/error-copy.ts";
import { isImeComposing } from "../../../lib/ime.ts";
import { routeModule } from "../../../lib/route-module.ts";
import { locale, t } from "../../../i18n/index.ts";
import {
  Button,
  Card,
  CardHeader,
  FormField,
  Input,
  Select,
  Toast,
} from "../../../components/ui/index.ts";
import {
  hostInputOrigin,
  hostTargetChanged,
  unconnectedTakoformPresets,
  type ExistingConnectionHint,
} from "./takoform-direct-login.ts";

export { unconnectedTakoformPresets, type ExistingConnectionHint };

/** Sentinel `<select>` value for the custom provider credential path. */
const GENERIC_ENV_PROVIDER_OPTION = "__generic_env_provider__";
const MAX_TRANSIENT_DIRECT_LOGIN_POLL_FAILURES = 5;
const loadOAuthPopup = routeModule(
  () => import("../../../lib/connection-oauth-popup.ts"),
);

type ConnectionSetupCatalog = Awaited<ReturnType<typeof connectionSetupCatalog>>;

interface EnvPair {
  readonly name: string;
  readonly value: string;
}

export interface ConnectionCreateFormProps {
  /** Omitted when a signed-in person creates a personal connection. */
  readonly workspaceId?: string;
  /**
   * The credential-recipe catalog read, when the embedding screen already
   * holds one (the Connections tab labels its list from the same read). Read
   * once at mount; omitted, the form reads the catalog itself.
   */
  readonly setupCatalog?: Resource<ConnectionSetupCatalog>;
  /** Refetch callback for `setupCatalog` when passed from an embedding screen. */
  readonly onRetryCatalog?: () => void;
  /**
   * Provider source selected once the catalog settles (matched against recipe
   * sources and aliases). A source with no recipe opens the custom-key editor
   * with that provider name filled in.
   */
  readonly initialProviderSource?: string;
  /** Exact analyzed release for this install row, if runtime inputs are required. */
  readonly runtimeInputProviderVersion?: string;
  /**
   * Keep the form on `initialProviderSource`: no provider picker, no switch
   * between presets and the custom-key editor.
   */
  readonly restrictToInitialProvider?: boolean;
  /**
   * Existing connections visible to the caller so already-connected Direct
   * Login preset shortcuts stay hidden.
   */
  readonly existingConnections?: readonly ExistingConnectionHint[];
  /**
   * Render the form card (default true). Closing keeps the draft — and an
   * in-flight OAuth popup — alive until reopened; unmount the form to discard
   * them.
   */
  readonly open?: boolean;
  /** Focus a form first mounted after the visitor chose Add. */
  readonly focusOnMount?: boolean;
  readonly settingsAppearance?: boolean;
  /** A connection was saved; the form inputs are already cleared. */
  readonly onCreated: (connection: ProviderConnection) => void | Promise<void>;
  /**
   * First test of a connection saved from typed credentials, run after
   * `onCreated` settles. The embedding screen shows the result.
   */
  readonly verifyConnection: (connectionId: string) => void | Promise<void>;
  /** Shows a close action in the card header when provided. */
  readonly onCancel?: () => void;
}

function setupOptionMatchesSource(
  option: ProviderConnectionSetupOption,
  providerSource: string,
): boolean {
  return (
    sameProviderSource(option.providerSource, providerSource) ||
    option.providerAliases.some((alias) => sameProviderSource(alias, providerSource))
  );
}

function credentialFieldKey(field: ProviderCredentialField): string {
  return field.destination === "env" ? field.name : `config:${field.name}`;
}

// Keep the form mounted while the user reviews the selected Workspace.
// A Host endpoint or its error message must never supply the billing URL.
function AllowanceReview(props: { workspaceId: string }) {
  const id = createUniqueId();
  const current = currentSessionCheck();
  const standaloneOrigin = runtimeStandaloneAccountOrigin();
  const [href, setHref] = createSignal<string>(
    standaloneOrigin ? `${standaloneOrigin}/account` : undefined as unknown as string,
  );
  if (billingReadOnly()) return null;
  if (!standaloneOrigin && (!isKnownSharedAuthRoutePresent() || !/^[A-Za-z0-9_.:-]{1,128}$/u.test(props.workspaceId))) return null;
  // The optional billing link must not suspend or replace the connection form.
  if (!standaloneOrigin && isKnownSharedAuthRoutePresent() && /^[A-Za-z0-9_.:-]{1,128}$/u.test(props.workspaceId)) {
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
    void loadPlatformContributions({ signal }).then((catalog) => {
      if (signal.aborted || !current() || !isKnownSharedAuthRoutePresent()) return;
      const account = platformContributionsForSlot(catalog, "workspace.billing").find(
        (item) => isHostedBillingLink(item) && item.href === "/api/v1/billing/account",
      );
      if (account) setHref(billingContributionHref(account, props.workspaceId, false));
    }).catch(() => {});
  }
  return (
    <Show when={href()} keyed>
      {(url) => (
        <div class="wc-allowance-review">
          <p id={id}>{t("conn.directLogin.allowanceReturn")}</p>
          <Button variant="secondary" size="sm" href={url} target="_blank"
            rel="noopener noreferrer" aria-describedby={id}
            onClick={(event) => { if (!current()) event.preventDefault(); }}>
            {t("conn.directLogin.reviewAllowance")}
            <ExternalLink size={16} aria-hidden="true" />
          </Button>
        </div>
      )}
    </Show>
  );
}

export default function ConnectionCreateForm(props: ConnectionCreateFormProps) {
  const [personalScope, { refetch: refetchScope }] = createResource(() => appOwnershipAvailable());
  const scopeReady = () => !personalScope.loading && !personalScope.error && personalScope() !== undefined;
  const workspaceId = () => personalScope.error ? undefined : personalScope() === true
    ? undefined : props.workspaceId ?? (currentWorkspaceId() || undefined);
  let disposed = false;
  onCleanup(() => { disposed = true; });

  const fallbackCatalog = props.setupCatalog
    ? undefined
    : createResource(connectionSetupCatalog);
  const credentialRecipes = props.setupCatalog ?? fallbackCatalog![0];
  const retryCatalog = () => {
    if (props.onRetryCatalog) {
      props.onRetryCatalog();
    } else if (fallbackCatalog) {
      void fallbackCatalog[1].refetch();
    }
  };
  const canRetryCatalog = () => Boolean(props.onRetryCatalog || fallbackCatalog);
  const catalogErrorMessage = (error: unknown): string => {
    const friendly = friendlyError(error, t);
    return friendly.message === t("error.generic")
      ? t("conn.catalog.error")
      : friendly.message;
  };
  const installedCredentialRecipes = () =>
    credentialRecipes.error ? [] : (credentialRecipes.latest?.recipes ?? []);
  const allowedProviders = () =>
    credentialRecipes.error ? undefined : credentialRecipes.latest?.allowedProviders;
  const providerPolicyRestricted = () => {
    const allowed = allowedProviders();
    return allowed !== undefined && !allowed.includes("*");
  };
  const restrictedProviderSource = () =>
    props.restrictToInitialProvider ? props.initialProviderSource : undefined;
  const compatibleMode = (recipeId: string, mode: string) => {
    const version = props.runtimeInputProviderVersion;
    if (!version || !restrictedProviderSource()) return true;
    const definition = installedCredentialRecipes().find((recipe) => recipe.id === recipeId)?.authModes[mode];
    if (!definition) return false;
    const inputs = definition.runtimeInputs;
    return inputs === undefined || (isProviderRuntimeInputs(inputs) &&
      providerVersionMeetsRuntimeInputFloor(version, inputs.minimumProviderVersion));
  };
  const providerOptions = createMemo(() => {
    const recipes = installedCredentialRecipes();
    const allowed = allowedProviders();
    const options = filterProviderSetupOptionsByAllowedProviders(
      providerSetupOptionsFromCredentialRecipes(recipes, locale()),
      allowed,
    );
    const restricted = restrictedProviderSource();
    if (!restricted) return options;
    const matched = options.filter((option) =>
      setupOptionMatchesSource(option, restricted) &&
      compatibleMode(option.credentialRecipe.id, option.credentialRecipe.authMode),
    );
    if (matched.length > 0) return matched;
    // Legacy providers hidden from the generic "Add connection" dropdown still
    // expose their guided auth modes when an install explicitly requires them.
    return filterProviderSetupOptionsByAllowedProviders(
      providerSetupOptionsFromCredentialRecipes(recipes, locale(), {
        includeHidden: true,
      }),
      allowed,
    ).filter((option) => setupOptionMatchesSource(option, restricted) &&
      compatibleMode(option.credentialRecipe.id, option.credentialRecipe.authMode));
  });

  const providerGroups = createMemo<readonly ProviderConnectionSetupGroup[]>(() =>
    groupProviderSetupOptions(providerOptions()),
  );

  // ----- register form state -----------------------------------------------
  // Service-installed recipes are the guided path. Step 1 chooses a provider
  // once (`provider` = recipe group id); Step 2 chooses OAuth / Direct Login
  // first when available, or selects among manual auth methods (`authMethod`)
  // inside that provider.
  const [provider, setProvider] = createSignal("");
  const [authMethod, setAuthMethod] = createSignal("");
  const [displayName, setDisplayName] = createSignal("");
  // Secret material lives ONLY for the lifetime of the form; cleared on submit.
  const [values, setValues] = createSignal<Record<string, string>>({});
  const [genericEnvProvider, setGenericEnvProvider] = createSignal("");
  const [envPairs, setEnvPairs] = createSignal<readonly EnvPair[]>([
    { name: "", value: "" },
  ]);
  const isGenericEnvProvider = () => provider() === GENERIC_ENV_PROVIDER_OPTION;
  /** A recipe enables custom credentials; policy still pins the exact source. */
  const hasGenericEnvRecipe = () =>
    installedCredentialRecipes().some(
      (recipe) =>
        recipe.id === "generic-env" &&
        recipe.authModes.env !== undefined &&
        Boolean(recipe.secretPartition),
    );
  const genericEnvAvailable = () =>
    hasGenericEnvRecipe() && genericProviderSourceAllowed(
      restrictedProviderSource() ?? (isGenericEnvProvider() ? genericEnvProvider() : undefined),
      allowedProviders(),
    );

  const [providerSelectEl, setProviderSelectEl] =
    createSignal<HTMLSelectElement | undefined>(undefined);
  const [methodSelectEl, setMethodSelectEl] =
    createSignal<HTMLSelectElement | undefined>(undefined);
  createEffect(() => {
    const el = providerSelectEl();
    const current = provider();
    const groups = providerGroups();
    if (!el || !current) return;
    if (
      groups.some((group) => group.id === current) &&
      el.value !== current
    ) {
      el.value = current;
    }
  });

  let initialProviderSelected = false;
  createEffect(() => {
    const groups = providerGroups();
    if (!initialProviderSelected && !credentialRecipes.loading && !credentialRecipes.error) {
      initialProviderSelected = true;
      if (props.initialProviderSource) {
        const match = groups.find((group) =>
          group.options.some((option) =>
            setupOptionMatchesSource(option, props.initialProviderSource!),
          ),
        );
        if (match) {
          setProvider(match.id);
          setAuthMethod(match.options[0]?.id ?? "");
        } else if (genericEnvAvailable()) {
          setProvider(GENERIC_ENV_PROVIDER_OPTION);
          setGenericEnvProvider(props.initialProviderSource);
        } else if (groups[0]) {
          setProvider(groups[0].id);
          setAuthMethod(groups[0].options[0]?.id ?? "");
        }
      } else {
        const oauthHelpers = credentialRecipes.error ? [] : (credentialRecipes.latest?.oauthHelpers ?? []);
        const oauthMatch = oauthHelpers.length > 0
          ? groups.find((group) =>
              oauthHelpers.some(
                (helper) =>
                  helper.providerSource === group.providerSource ||
                  group.providerAliases.includes(helper.providerSource),
              ),
            )
          : undefined;
        if (oauthMatch) {
          setProvider(oauthMatch.id);
          setAuthMethod(oauthMatch.options[0]?.id ?? "");
        }
      }
    }
    if (isGenericEnvProvider() && genericEnvAvailable()) return;
    if (groups.some((group) => group.id === provider())) return;
    if (groups[0]) {
      setProvider(groups[0].id);
      setAuthMethod(groups[0].options[0]?.id ?? "");
    } else if (!credentialRecipes.loading && genericEnvAvailable()) {
      setProvider(GENERIC_ENV_PROVIDER_OPTION);
    }
  });

  const selectedGroup = createMemo<ProviderConnectionSetupGroup | undefined>(
    () => {
      if (isGenericEnvProvider()) return undefined;
      return providerGroups().find((group) => group.id === provider());
    },
  );
  createEffect(() => {
    const group = selectedGroup();
    if (!group) return;
    const currentMethod = authMethod();
    const nextMethod = group.options.some((option) => option.id === currentMethod)
      ? currentMethod
      : (group.options[0]?.id ?? "");
    if (nextMethod !== currentMethod) {
      setAuthMethod(nextMethod);
    }
    const el = methodSelectEl();
    if (el && nextMethod && el.value !== nextMethod) {
      el.value = nextMethod;
    }
  });

  const setupOption = createMemo(() => {
    const group = selectedGroup();
    if (!group) return undefined;
    return (
      group.options.find((candidate) => candidate.id === authMethod()) ??
      group.options[0]
    );
  });
  const fields = createMemo(() => setupOption()?.fields ?? []);
  const groupFields = createMemo(
    () => selectedGroup()?.options.flatMap((option) => option.fields) ?? [],
  );
  const setupGuide = createMemo(() => setupOption()?.setupGuide);
  const oauthHelper = createMemo(() => {
    if (credentialRecipes.error) return undefined;
    const group = selectedGroup();
    if (!group) return undefined;
    return credentialRecipes.latest?.oauthHelpers.find(
      (helper) =>
        compatibleMode(helper.credentialRecipe.id, helper.credentialRecipe.authMode) &&
        (helper.providerSource === group.providerSource ||
          group.providerAliases.includes(helper.providerSource)),
    );
  });
  const oauthSetupFields = () => (oauthHelper()?.setupFields ?? []).filter((field) =>
    groupFields().some((candidate) =>
      candidate.destination === "env" && candidate.name === field.envName && !candidate.secret
    ));
  const directLoginCatalog = createMemo(() => {
    if (credentialRecipes.error) return undefined;
    const catalog = credentialRecipes.latest?.takoformV1DirectLogin;
    const group = selectedGroup();
    if (!catalog?.enabled || !group) return undefined;
    return group.id === catalog.recipeId && compatibleMode(catalog.recipeId, catalog.authMode) ? catalog : undefined;
  });
  const availableDirectLoginPresets = createMemo<readonly TakoformV1PresetHost[]>(() => {
    const catalog = directLoginCatalog();
    if (!catalog) return [];
    return unconnectedTakoformPresets(
      catalog.presets,
      catalog,
      props.existingConnections,
      { scopedToProvider: Boolean(props.restrictToInitialProvider), workspaceId: props.workspaceId || currentWorkspaceId() || undefined },
    );
  });
  const directLoginPresetsTitleId = createUniqueId();
  const [oauthBusy, setOauthBusy] = createSignal(false);
  const [oauthError, setOauthError] = createSignal<string | undefined>(
    undefined,
  );
  const [oauthAuthorizationUrl, setOauthAuthorizationUrl] = createSignal<
    string | undefined
  >(undefined);
  const [oauthPopupBlocked, setOauthPopupBlocked] = createSignal(false);
  const [directLoginBusyTarget, setDirectLoginBusyTarget] = createSignal<
    "custom" | `preset:${string}` | undefined
  >(undefined);
  const directLoginBusy = () => directLoginBusyTarget() !== undefined;
  const [directLoginEndpoint, setDirectLoginEndpoint] = createSignal("");
  const allowanceHintId = createUniqueId();
  const customHostOrigin = () => hostInputOrigin(directLoginEndpoint().trim().replace(/\/+$/u, ""));
  const requiresAllowance = (origin: string | undefined) => Boolean(origin &&
    directLoginCatalog()?.presets.some((preset) =>
      preset.requiresWorkspaceAllowance && hostInputOrigin(preset.endpoint) === origin
    ));
  // List only the destinations that actually require approval. A typed
  // origin can match a preset whose shortcut is hidden after connection.
  const allowanceHosts = createMemo(() => {
    const origins = new Set<string>();
    for (const preset of availableDirectLoginPresets()) {
      const origin = hostInputOrigin(preset.endpoint);
      if (origin && preset.requiresWorkspaceAllowance) origins.add(origin);
    }
    const custom = customHostOrigin();
    if (custom && requiresAllowance(custom)) origins.add(custom);
    return [...origins].map((origin) => new URL(origin).host).join(", ");
  });
  const [directLoginPending, setDirectLoginPending] = createSignal<
    TakoformV1DirectLoginStartResponse | undefined
  >(undefined);
  const [directLoginError, setDirectLoginFailure] = createSignal<{
    message: string;
    reviewWorkspace?: string;
  }>();
  const setDirectLoginError = (message?: string, reviewWorkspace?: string) =>
    setDirectLoginFailure(message ? { message, reviewWorkspace } : undefined);
  onCleanup(registerSessionReset(() => setDirectLoginError()));
  const [directLoginEndpointError, setDirectLoginEndpointError] = createSignal<
    string | undefined
  >(undefined);
  const [recipeFieldErrors, setRecipeFieldErrors] = createSignal<
    Readonly<Record<string, string>>
  >({});
  const [genericProviderError, setGenericProviderError] = createSignal<
    string | undefined
  >(undefined);
  const [envPairErrors, setEnvPairErrors] = createSignal<
    Readonly<Record<number, string>>
  >({});
  const [manualCredentials, setManualCredentials] = createSignal(false);
  let cardContainerRef: HTMLDivElement | undefined;
  let directLoginEndpointRef: HTMLInputElement | undefined;
  let directLoginSubmitRef: HTMLButtonElement | undefined;
  let addEnvPairButtonRef: HTMLButtonElement | undefined;
  const findFieldById = (id: string): HTMLElement | undefined => {
    if (!cardContainerRef) return undefined;
    for (const el of cardContainerRef.querySelectorAll<HTMLElement>(
      "input, select, textarea, button",
    )) {
      if (el.id === id) return el;
    }
    return undefined;
  };
  const focusFieldById = (id: string) => {
    findFieldById(id)?.focus();
  };
  const clearFieldErrors = () => {
    setDirectLoginEndpointError(undefined);
    setRecipeFieldErrors({});
    setGenericProviderError(undefined);
    setEnvPairErrors({});
  };
  const clearRecipeFieldError = (key: string) => {
    setRecipeFieldErrors((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };
  const clearEnvPairError = (index: number) => {
    setEnvPairErrors((prev) => {
      if (!(index in prev)) return prev;
      const next = { ...prev };
      delete next[index];
      return next;
    });
  };
  let wasOpen = !props.focusOnMount && props.open !== false;
  createEffect(() => {
    const isOpen = props.open !== false;
    if (isOpen && !wasOpen) {
      if (credentialRecipes.loading) return;
      requestAnimationFrame(() => {
        if (disposed || props.open === false || !cardContainerRef?.isConnected) return;
        // Do not reclaim focus if the visitor moved on while the form loaded.
        if (props.focusOnMount && document.activeElement !== document.body &&
          document.activeElement?.id !== "main") return;
        if (cardContainerRef.contains(document.activeElement)) return;
        const target =
          cardContainerRef.querySelector<HTMLElement>(
            "#connection-provider, #connection-display-name, input, select",
          ) ??
          cardContainerRef.querySelector<HTMLElement>(
            '[data-testid="connection-catalog-error"] button:not([disabled]), [data-testid="connection-provider-disallowed"] button:not([disabled]), .tg-card-header-actions button:not([disabled]), button:not([disabled])',
          );
        target?.focus();
      });
    }
    wasOpen = isOpen;
  });
  const handleCardKeyDown = (event: KeyboardEvent) => {
    if (
      event.key === "Escape" &&
      !event.defaultPrevented &&
      !isImeComposing(event) &&
      props.onCancel
    ) {
      event.preventDefault();
      event.stopPropagation();
      props.onCancel();
    }
  };
  let oauthController: AbortController | undefined;
  let oauthPopup: Window | null = null;
  let oauthTrigger: HTMLElement | null = null;
  let detachOAuthPopupWatch: (() => void) | undefined;
  let directLoginController: AbortController | undefined;
  let directLoginPopup: Window | null = null;
  let directLoginTrigger: HTMLElement | null = null;
  const cancelOAuth = () => {
    oauthController?.abort(); oauthController = undefined;
    detachOAuthPopupWatch = undefined;
    oauthPopup?.close(); oauthPopup = null;
    oauthTrigger = null;
    setOauthBusy(false);
    setOauthAuthorizationUrl(undefined);
    setOauthPopupBlocked(false);
  };
  const cancelOAuthFromForm = () => {
    const trigger = oauthTrigger;
    cancelOAuth();
    trigger?.focus();
  };
  const selectedWorkspace = () => props.workspaceId || currentWorkspaceId() || undefined;
  let pendingAllowanceWorkspace: string | undefined;
  const cancelDirectLogin = () => {
    pendingAllowanceWorkspace = undefined;
    directLoginController?.abort();
    directLoginController = undefined;
    directLoginPopup?.close();
    directLoginPopup = null;
    directLoginTrigger = null;
    setDirectLoginBusyTarget(undefined);
    setDirectLoginPending(undefined);
  };
  const cancelDirectLoginFromForm = () => {
    const trigger = directLoginTrigger;
    cancelDirectLogin();
    if (trigger?.isConnected) {
      trigger.focus();
    } else {
      directLoginEndpointRef?.focus();
    }
  };
  onCleanup(() => {
    cancelOAuth();
    cancelDirectLogin();
  });
  createEffect(() => {
    const selected = selectedWorkspace();
    if (pendingAllowanceWorkspace && pendingAllowanceWorkspace !== selected) cancelDirectLogin();
    const review = directLoginError()?.reviewWorkspace;
    if (review && review !== selected) setDirectLoginError();
  });
  let oauthWorkspace = workspaceId();
  let oauthProvider = provider();
  createEffect(() => {
    const current = workspaceId();
    const selected = provider();
    if (current !== oauthWorkspace || selected !== oauthProvider) {
      cancelOAuth();
      cancelDirectLogin();
      setOauthError(undefined);
      setDirectLoginError(undefined);
      clearFieldErrors();
      setManualCredentials(false);
      setDirectLoginEndpoint("");
      setValues({});
      oauthWorkspace = current; oauthProvider = selected;
    }
  });

  /**
   * Hands a saved connection to the embedding screen. A response for a
   * workspace the form has since switched away from is not this form's
   * result. Neither callback is gated on this form staying open or mounted:
   * the embedding screen may close the form in `onCreated` and still needs
   * the first test to run.
   */
  const connectionSaved = async (
    connection: ProviderConnection,
    verify: boolean,
    legacyOAuthWorkspaceId?: string,
    sessionIsCurrent: () => boolean = currentSessionCheck(),
  ) => {
    if (!sessionIsCurrent()) return;
    const personal = await appOwnershipAvailable();
    if (!sessionIsCurrent()) return;
    const matchesCurrentScope = () => {
      const workspace = legacyOAuthWorkspaceId ?? (personal ? undefined : workspaceId());
      return workspace
        ? connection.workspaceId === workspace
        : connection.workspaceId === undefined && connection.scope !== "operator";
    };
    if (!matchesCurrentScope()) return;
    clearForm();
    await props.onCreated(connection);
    if (verify && sessionIsCurrent() && matchesCurrentScope()) {
      await props.verifyConnection(connection.id);
    }
  };

  const connectOAuth = async (trigger: HTMLElement | null = null) => {
    const helper = oauthHelper();
    if (!helper || oauthBusy() || !scopeReady()) return;
    const sessionIsCurrent = currentSessionCheck();
    const popup = window.open("about:blank", "_blank", "popup,width=600,height=760");
    cancelOAuth(); oauthPopup = popup; oauthTrigger = trigger;
    setOauthPopupBlocked(!popup);
    const controller = new AbortController(); oauthController = controller;
    const targetWorkspace = workspaceId();
    setOauthBusy(true); setOauthError(undefined);
    let popupModule:
      | typeof import("../../../lib/connection-oauth-popup.ts")
      | undefined;
    try {
      popupModule = await loadOAuthPopup();
      if (disposed || controller.signal.aborted || !sessionIsCurrent() || workspaceId() !== targetWorkspace) return;
      const connection = await popupModule.connectProviderWithPopup({ helper, workspaceId: targetWorkspace,
        displayName: displayName().trim() || undefined, signal: controller.signal, popup,
        onAuthorizationUrl: (url, controls) => {
          if (!disposed && !controller.signal.aborted && sessionIsCurrent() && workspaceId() === targetWorkspace) {
            detachOAuthPopupWatch = controls.detachPopupWatch;
            setOauthAuthorizationUrl(url);
          }
        },
        scopeHints: { providerSettings: Object.fromEntries(oauthSetupFields().flatMap((field) =>
          values()[field.envName]?.trim() ? [[field.key, values()[field.envName]!.trim()]] : [])) } });
      if (disposed || controller.signal.aborted || !sessionIsCurrent() || workspaceId() !== targetWorkspace) return;
      await connectionSaved(connection, false, connection.workspaceId, sessionIsCurrent);
    } catch (error) {
      if (!disposed && !controller.signal.aborted && sessionIsCurrent() && workspaceId() === targetWorkspace) {
        setOauthError(
          popupModule && error instanceof popupModule.ProviderOAuthPopupError
            ? t(popupModule.providerOAuthPopupErrorKey(error.code, "create"))
            : friendlyError(error, t).message,
        );
      }
    } finally {
      if (oauthController === controller) cancelOAuth();
    }
  };

  const presetLabel = (preset: TakoformV1PresetHost): string => {
    const currentLocale = locale();
    const baseLocale = currentLocale.split("-")[0] ?? currentLocale;
    return (
      preset.labels?.[currentLocale] ??
      preset.labels?.[baseLocale] ??
      preset.label
    );
  };

  const parseHttpsVerificationUrl = (raw: string): string | undefined => {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
        return undefined;
      }
      return parsed.toString();
    } catch {
      return undefined;
    }
  };

  const startDirectLogin = async (options: {
    readonly preset?: TakoformV1PresetHost;
  }, trigger: HTMLElement | null) => {
    const catalog = directLoginCatalog();
    const option = setupOption();
    if (!catalog || !option || directLoginBusy() || !scopeReady()) return;
    const selectedOrigin = options.preset ? hostInputOrigin(options.preset.endpoint) : customHostOrigin();
    if (!selectedOrigin) {
      setDirectLoginError(undefined);
      setDirectLoginEndpointError(t("conn.directLogin.endpointRequired"));
      directLoginEndpointRef?.focus();
      return;
    }
    const requiresWorkspace = requiresAllowance(selectedOrigin);
    const loginWorkspace = requiresWorkspace ? selectedWorkspace : workspaceId;
    const targetWorkspace = loginWorkspace();
    if (requiresWorkspace && !targetWorkspace) {
      setDirectLoginError(t("conn.directLogin.workspaceRequired"));
      return;
    }
    setDirectLoginEndpointError(undefined);
    const sessionIsCurrent = currentSessionCheck();
    cancelDirectLogin();
    pendingAllowanceWorkspace = requiresWorkspace ? targetWorkspace : undefined;
    directLoginTrigger = trigger;
    const controller = new AbortController();
    directLoginController = controller;
    // Open popup synchronously inside the user gesture; if blocked, fallback link remains shown.
    const popup = window.open(
      "about:blank",
      "_blank",
      "popup,width=600,height=760",
    );
    directLoginPopup = popup;
    setDirectLoginBusyTarget(options.preset ? `preset:${options.preset.id}` : "custom");
    setDirectLoginError(undefined);
    try {
      const popupModule = await loadOAuthPopup();
      if (disposed || controller.signal.aborted || !sessionIsCurrent() || loginWorkspace() !== targetWorkspace) {
        return;
      }
      const started = await startTakoformV1DirectLogin({
        ...(targetWorkspace ? { workspaceId: targetWorkspace } : {}),
        ...(options.preset ? { presetId: options.preset.id } : {}),
        endpoint: selectedOrigin,
        provider: restrictedProviderSource() ?? option.providerSource,
        ...(displayName().trim()
          ? { displayName: displayName().trim() }
          : {}),
        signal: controller.signal,
      });
      if (disposed || controller.signal.aborted || !sessionIsCurrent() || loginWorkspace() !== targetWorkspace) {
        return;
      }
      const verifiedUrl = parseHttpsVerificationUrl(started.verificationUrl);
      if (!verifiedUrl || new URL(verifiedUrl).origin !== selectedOrigin) {
        setDirectLoginError(t("conn.directLogin.endpointRequired"));
        return;
      }
      setDirectLoginPending({ ...started, verificationUrl: verifiedUrl });
      if (popup) popupModule.navigateDirectLoginPopup(popup, verifiedUrl);
      let retryAfterSeconds = started.retryAfterSeconds;
      const expiresAtMs = Date.parse(started.expiresAt);
      let consecutivePollFailures = 0;
      while (!disposed && !controller.signal.aborted && sessionIsCurrent() && loginWorkspace() === targetWorkspace) {
        const ready = await popupModule.waitForDirectLoginPoll(
          started.pollIntervalSeconds, retryAfterSeconds, expiresAtMs, controller.signal,
        );
        retryAfterSeconds = undefined;
        if (disposed || controller.signal.aborted || !sessionIsCurrent() || loginWorkspace() !== targetWorkspace) return;
        if (!ready) {
          setDirectLoginError(t("conn.directLogin.expired"));
          return;
        }
        let polled: TakoformV1DirectLoginPollResponse;
        try {
          polled = await pollTakoformV1DirectLogin(
            started.state,
            controller.signal,
          );
          consecutivePollFailures = 0;
        } catch (pollError) {
          if (
            popupModule.isTransientPollError(pollError, controller.signal) &&
            consecutivePollFailures + 1 < MAX_TRANSIENT_DIRECT_LOGIN_POLL_FAILURES &&
            (!Number.isFinite(expiresAtMs) || Date.now() < expiresAtMs)
          ) {
            consecutivePollFailures += 1;
            continue;
          }
          throw pollError;
        }
        if (disposed || controller.signal.aborted || !sessionIsCurrent() || loginWorkspace() !== targetWorkspace) {
          return;
        }
        if (polled.status === "pending") {
          retryAfterSeconds = polled.retryAfterSeconds;
          continue;
        }
        if (polled.status === "denied") {
          setDirectLoginError(t("conn.directLogin.denied"));
          return;
        }
        if (polled.status === "expired") {
          setDirectLoginError(t("conn.directLogin.expired"));
          return;
        }
        if (requiresWorkspace && (polled.connection.workspaceId !== targetWorkspace ||
          polled.connection.scope !== "workspace" || !polled.allowanceId)) {
          setDirectLoginError(t("conn.directLogin.workspaceRequired"));
          return;
        }
        setDirectLoginEndpoint("");
        directLoginPopup?.close();
        directLoginPopup = null;
        await connectionSaved(
          polled.connection,
          false,
          polled.connection.workspaceId,
          () => sessionIsCurrent() && (!requiresWorkspace || (!controller.signal.aborted && loginWorkspace() === targetWorkspace)),
        );
        return;
      }
    } catch (error) {
      if (!disposed && !controller.signal.aborted && sessionIsCurrent() && loginWorkspace() === targetWorkspace) {
        if (error instanceof ControlApiError && error.reason === "workspace_allowance_required") {
          setDirectLoginError(t("conn.directLogin.workspaceRequired"), requiresWorkspace ? targetWorkspace : undefined);
        } else {
          setDirectLoginError(friendlyError(error, t).message);
        }
      }
    } finally {
      if (directLoginController === controller) {
        cancelDirectLogin();
      }
    }
  };

  const setFieldValue = (envName: string, value: string) => {
    setValues((prev) => {
      const next = { ...prev, [envName]: value };
      const option = setupOption();
      const endpoint = option?.fields.find(field => field.endpoint)?.name;
      if (option && ["takoform-v1", "takoform"].includes(option.credentialRecipe.id) &&
        hostTargetChanged(prev, envName, value, endpoint)) {
        // The token, allowance, space and intent store belong to the old
        // Host. Keep only the field being edited and its parent endpoint.
        const errors: Record<string, string> = {};
        for (const field of option.fields) {
          const key = credentialFieldKey(field);
          if (key === envName || key === "config:endpoint" || key === endpoint) continue;
          delete next[key];
          if (field.secret && prev[key]) errors[key] = t("conn.host.newToken");
        }
        setRecipeFieldErrors(errors);
      }
      return next;
    });
  };
  const setEnvPair = (index: number, patch: Partial<EnvPair>) => {
    setEnvPairs((prev) =>
      prev.map((p, i) => (i === index ? { ...p, ...patch } : p)),
    );
  };
  const addEnvPair = () =>
    setEnvPairs((prev) => [...prev, { name: "", value: "" }]);
  const removeEnvPair = (index: number) => {
    const previousLength = envPairs().length;
    if (previousLength <= 1) return;
    setEnvPairs((prev) => prev.filter((_, i) => i !== index));
    setEnvPairErrors({});
    const nextIndex = Math.min(index, previousLength - 2);
    requestAnimationFrame(() => {
      if (disposed || !cardContainerRef?.isConnected) return;
      const target =
        findFieldById(`connection-generic-env-name-${nextIndex}`) ??
        (addEnvPairButtonRef?.isConnected ? addEnvPairButtonRef : undefined);
      target?.focus();
    });
  };

  const clearForm = () => {
    setValues({});
    setDisplayName("");
    // A restricted custom-key form keeps its fixed provider name.
    setGenericEnvProvider(restrictedProviderSource() ?? "");
    setEnvPairs([{ name: "", value: "" }]);
    clearFieldErrors();
    createFromRecipe.clearError();
    createGenericEnvProvider.clearError();
  };

  // Quiet advanced path: switch the add flow to the raw BYOK env editor.
  // Dropping any half-entered secret values mirrors the provider switcher.
  const openByokEditor = (source = "") => {
    setValues({});
    setGenericEnvProvider(source);
    setEnvPairs([{ name: "", value: "" }]);
    setProvider(GENERIC_ENV_PROVIDER_OPTION);
    clearFieldErrors();
    createFromRecipe.clearError();
    createGenericEnvProvider.clearError();
  };

  const selectProviderSource = (source: string): boolean => {
    if (restrictedProviderSource() || !isProviderAllowedByPolicy(source, allowedProviders())) return false;
    // A recipe alias may point to another registry. Never silently substitute
    // its primary address for a source explicitly chosen by the user.
    const group = providerGroups().find((item) => sameProviderSource(item.providerSource, source));
    if (group) {
      clearForm();
      setProvider(group.id);
      setAuthMethod(group.options[0]?.id ?? "");
    } else if (hasGenericEnvRecipe() && genericProviderSourceAllowed(source, allowedProviders())) {
      setDisplayName("");
      openByokEditor(source);
    } else {
      return false;
    }
    return true;
  };

  // One generic submit path for every service-described setup option.
  const createFromRecipe = createAction(async () => {
    if (!scopeReady()) return;
    const sessionIsCurrent = currentSessionCheck();
    const option = setupOption();
    if (!option) throw new Error(t("conn.error.invalidProvider"));
    const submitted = {
      env: [] as [string, string][],
      providerConfig: [] as [string, string | boolean | number][],
    };
    const nextFieldErrors: Record<string, string> = {};
    let firstInvalidKey: string | undefined;
    for (const field of option.fields) {
      const key = credentialFieldKey(field);
      const raw = (values()[key] ?? "").trim();
      if (field.required && raw.length === 0) {
        nextFieldErrors[key] = t("conn.error.fieldRequired", {
          field: field.label,
        });
        firstInvalidKey ??= key;
      }
      if (!raw) continue;
      if (field.destination === "env") {
        submitted.env.push([field.name, raw]);
      } else {
        const parsed = providerConfigValue(field, raw);
        if (parsed === undefined) {
          nextFieldErrors[key] = t("conn.error.invalidSetting", { field: field.label });
          firstInvalidKey ??= key;
        } else {
          submitted.providerConfig.push([field.name, parsed]);
        }
      }
    }
    const hostKey = option.credentialRecipe.id === "takoform-v1"
      ? option.fields.find(field => field.endpoint)?.name : undefined;
    const hostOrigin = hostKey ? hostInputOrigin(values()[hostKey]) : undefined;
    if (hostKey && !hostOrigin) {
      nextFieldErrors[hostKey] = t("conn.host.originRequired");
      firstInvalidKey ??= hostKey;
    }
    setRecipeFieldErrors(nextFieldErrors);
    if (firstInvalidKey) {
      focusFieldById(`connection-field-${firstInvalidKey}`);
      return;
    }
    let connection: ProviderConnection;
    try {
      connection = await createConnection({
        ...(workspaceId() ? { workspaceId: workspaceId() } : {}),
        provider: restrictedProviderSource() ?? option.providerSource,
        credentialRecipe: option.credentialRecipe,
        displayName:
          displayName().trim() ||
          ((selectedGroup()?.options.length ?? 0) > 1
            ? option.label
            : option.providerLabel),
        values: Object.fromEntries(submitted.env),
        ...(hostOrigin ? { scopeHints: { providerSettings: { endpoint: hostOrigin } } } : {}),
        ...(submitted.providerConfig.length > 0
          ? { scopeHints: { providerConfig: Object.fromEntries(submitted.providerConfig) } }
          : {}),
      });
    } catch (error) {
      if (!sessionIsCurrent()) return;
      throw error;
    }
    if (!sessionIsCurrent()) return;
    await connectionSaved(connection, true, undefined, sessionIsCurrent);
  }, { friendlyError });

  // Generic ProviderConnection submit. This is the first-class path for any
  // provider not covered by a guided recipe.
  const createGenericEnvProvider = createAction(async () => {
    if (!scopeReady()) return;
    const sessionIsCurrent = currentSessionCheck();
    let nextProviderError: string | undefined;
    const nextPairErrors: Record<number, string> = {};
    let firstInvalidId: string | undefined;
    const name = genericEnvProvider().trim();
    const canonicalSource = providerAddress(name);
    if (!name || !canonicalSource) {
      nextProviderError = name ? t("conn.find.invalid") : t("conn.genericEnv.providerRequired");
      firstInvalidId = "connection-generic-provider";
    } else if (!genericProviderSourceAllowed(canonicalSource, allowedProviders())) {
      nextProviderError = t("conn.find.unavailable");
      firstInvalidId = "connection-generic-provider";
    }
    const submitValues: Record<string, string> = {};
    const seenEnvNames = new Set<string>();
    const pairs = envPairs();
    for (let index = 0; index < pairs.length; index += 1) {
      const pair = pairs[index]!;
      const envName = pair.name.trim();
      const value = pair.value;
      if (envName.length === 0 && value.length === 0) continue;
      if (envName.length === 0) {
        nextPairErrors[index] = t("conn.genericEnv.nameRequired");
        firstInvalidId ??= `connection-generic-env-name-${index}`;
        continue;
      }
      if (!isProviderEnvName(envName)) {
        nextPairErrors[index] = t("conn.genericEnv.invalidName", {
          name: envName,
        });
        firstInvalidId ??= `connection-generic-env-name-${index}`;
        continue;
      }
      if (isReservedProviderEnvName(envName)) {
        nextPairErrors[index] = t("conn.genericEnv.reservedName", {
          name: envName,
        });
        firstInvalidId ??= `connection-generic-env-name-${index}`;
        continue;
      }
      if (seenEnvNames.has(envName)) {
        nextPairErrors[index] = t("conn.genericEnv.duplicateName", {
          name: envName,
        });
        firstInvalidId ??= `connection-generic-env-name-${index}`;
        continue;
      }
      seenEnvNames.add(envName);
      submitValues[envName] = value;
    }
    if (
      Object.keys(submitValues).length === 0 &&
      Object.keys(nextPairErrors).length === 0
    ) {
      nextPairErrors[0] = t("conn.genericEnv.oneRequired");
      firstInvalidId ??= "connection-generic-env-name-0";
    }
    setGenericProviderError(nextProviderError);
    setEnvPairErrors(nextPairErrors);
    if (firstInvalidId) {
      focusFieldById(firstInvalidId);
      return;
    }
    if (!canonicalSource) return;
    const genericRecipe = installedCredentialRecipes().find(
      (recipe) =>
        recipe.id === "generic-env" &&
        recipe.authModes.env !== undefined &&
        recipe.secretPartition,
    );
    if (!genericRecipe?.secretPartition) {
      throw new Error(t("conn.error.invalidProvider"));
    }
    let connection: ProviderConnection;
    try {
      connection = await createConnection({
        ...(workspaceId() ? { workspaceId: workspaceId() } : {}),
        provider: canonicalSource,
        credentialRecipe: {
          id: "generic-env",
          authMode: "env",
          secretPartition: genericRecipe.secretPartition,
        },
        displayName: displayName().trim() || undefined,
        values: submitValues,
      });
    } catch (error) {
      if (!sessionIsCurrent()) return;
      throw error;
    }
    if (!sessionIsCurrent()) return;
    await connectionSaved(connection, true, undefined, sessionIsCurrent);
  }, { friendlyError });

  createEffect(
    on(
      () => [workspaceId(), provider(), authMethod()] as const,
      () => {
        clearFieldErrors();
        createFromRecipe.clearError();
        createGenericEnvProvider.clearError();
      },
      { defer: true },
    ),
  );

  const formBusy = () =>
    createFromRecipe.busy() ||
    createGenericEnvProvider.busy() ||
    oauthBusy() ||
    directLoginBusy();

  // Changing login methods carries only the address, never a token or
  // spending allowance from an abandoned draft.
  const switchHostMethod = () => {
    if (formBusy()) return;
    const endpoint = setupOption()?.fields.find(field => field.endpoint)?.name;
    const manual = manualCredentials();
    if (manual && endpoint) setDirectLoginEndpoint(values()[endpoint] ?? "");
    setValues(!manual && endpoint ? { [endpoint]: directLoginEndpoint() } : {});
    clearFieldErrors();
    setDirectLoginError(undefined);
    setDirectLoginEndpointError(undefined);
    createFromRecipe.clearError();
    setManualCredentials(!manual);
    queueMicrotask(() => {
      if (disposed) return;
      if (manual) directLoginEndpointRef?.focus();
      else if (endpoint) focusFieldById(`connection-field-${endpoint}`);
    });
  };

  const providerDisallowedByPolicy = () =>
    !credentialRecipes.loading &&
    !credentialRecipes.error &&
    !isGenericEnvProvider() &&
    providerOptions().length === 0 &&
    !genericEnvAvailable() &&
    !(hasGenericEnvRecipe() && !restrictedProviderSource() &&
      allowedProviders()?.some((source) => source === "*" || Boolean(providerAddress(source))));

  return (
    <Show when={props.open ?? true}>
      <div ref={cardContainerRef} onKeyDown={handleCardKeyDown}>
      <Card class={props.settingsAppearance ? "conn-create-settings" : undefined}>
        <Show when={personalScope.error}>
          <Toast tone="error">{friendlyError(personalScope.error, t).message}
            <Button variant="secondary" onClick={() => void refetchScope()}>{t("common.retry")}</Button>
          </Toast>
        </Show>
        <CardHeader
          title={t("conn.add.title")}
          actions={
            <Show when={props.onCancel}>
              <Button
                variant="ghost"
                size="sm"
                type="button"
                onClick={() => props.onCancel?.()}
              >
                {t("conn.add.close")}
              </Button>
            </Show>
          }
        />
        <Show
          when={!credentialRecipes.error}
          fallback={
            <div class="wc-form" data-testid="connection-catalog-error">
              <Toast tone="error">
                <span class="wc-inline-feedback">
                  <span>{catalogErrorMessage(credentialRecipes.error)}</span>
                  <Show when={canRetryCatalog()}>
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      busy={credentialRecipes.loading}
                      onClick={retryCatalog}
                    >
                      {t("common.retry")}
                    </Button>
                  </Show>
                </span>
              </Toast>
            </div>
          }
        >
        <Show
          when={!providerDisallowedByPolicy()}
          fallback={
            <div class="wc-form" data-testid="connection-provider-disallowed">
              <Toast tone="neutral">
                <strong>{t("conn.policy.providerDisallowedTitle")}</strong>
                <p>{t("conn.policy.providerDisallowedBody")}</p>
              </Toast>
            </div>
          }
        >
        <div class="wc-form">
          <Show
            when={
              !isGenericEnvProvider() &&
              (!restrictedProviderSource() || providerGroups().length > 1)
            }
          >
            {/* Every provider group comes from the service recipe list. */}
            <FormField label={t("conn.add.provider")}>
              <Select
                id="connection-provider"
                name="provider"
                ref={setProviderSelectEl}
                value={provider()}
                disabled={formBusy()}
                onChange={(e) => {
                  const nextProvider = e.currentTarget.value;
                  setProvider(nextProvider);
                  const nextGroup = providerGroups().find(
                    (group) => group.id === nextProvider,
                  );
                  setAuthMethod(nextGroup?.options[0]?.id ?? "");
                  // Switching provider drops any half-entered secret values.
                  setValues({});
                  setGenericEnvProvider("");
                  setEnvPairs([{ name: "", value: "" }]);
                  clearFieldErrors();
                  createFromRecipe.clearError();
                  createGenericEnvProvider.clearError();
                }}
              >
                <For each={providerGroups()}>
                  {(group) => (
                    <option
                      value={group.id}
                      selected={group.id === provider()}
                    >
                      {group.providerLabel}
                    </option>
                  )}
                </For>
              </Select>
            </FormField>
          </Show>

          <Show when={!restrictedProviderSource() && !credentialRecipes.loading}>
            <ProviderFinder disabled={formBusy()} select={selectProviderSource} />
          </Show>

          <FormField
            label={t("conn.add.displayName")}
            hint={props.settingsAppearance ? undefined : t("conn.add.displayNameHint")}
          >
            <Input
              id="connection-display-name"
              name="displayName"
              type="text"
              value={displayName()}
              disabled={formBusy()}
              onInput={(e) => setDisplayName(e.currentTarget.value)}
              placeholder={t("conn.add.displayNamePlaceholder")}
              autocomplete="off"
            />
          </FormField>

          <Show when={!isGenericEnvProvider() && oauthHelper()}>
            <For each={oauthSetupFields()}>{(field) => <FormField
              label={groupFields().find((candidate) => candidate.destination === "env" && candidate.name === field.envName)?.label ?? field.key}
              hint={t("conn.oauth.accountSettingsHint")}>
              <Input value={values()[field.envName] ?? ""} disabled={formBusy()} onInput={(event) => setFieldValue(field.envName, event.currentTarget.value)} autocomplete="off" />
            </FormField>}</For>
            <div class="wc-form-actions">
              <Button type="button" variant="primary" busy={oauthBusy()} disabled={!scopeReady()} onClick={(event) => void connectOAuth(event.currentTarget)}>
                {t("conn.oauth.connect", { provider: selectedGroup()?.providerLabel ?? installedCredentialRecipes().find((recipe) => recipe.id === oauthHelper()?.credentialRecipe.id)?.displayName ?? "" })}
              </Button>
              <Show when={oauthBusy()}><Button type="button" variant="ghost" onClick={cancelOAuthFromForm}>{t("common.cancel")}</Button></Show>
            </div>
            <Show when={oauthBusy()}>
              <div class="wc-direct-login-pending" role="status">
                <p>{oauthPopupBlocked() ? t("conn.oauth.popupBlockedHint") : t("conn.oauth.waiting")}</p>
                <Show when={oauthAuthorizationUrl()}>
                  {(safeHref) => (
                    <div class="wc-form-actions">
                      <Button
                        variant="secondary"
                        href={safeHref()}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={() => detachOAuthPopupWatch?.()}
                        onAuxClick={() => detachOAuthPopupWatch?.()}
                      >
                        {t("conn.oauth.openPage")}
                      </Button>
                    </div>
                  )}
                </Show>
              </div>
            </Show>
            <Show when={oauthError()}>{(message) => <Toast tone="error">{message()}</Toast>}</Show>
            <div class="wc-form-actions">
              <Button type="button" variant="ghost" onClick={() => setManualCredentials((value) => !value)} aria-expanded={manualCredentials()}>{t("conn.oauth.manual")}</Button>
            </div>
          </Show>

          <Show when={!isGenericEnvProvider() && directLoginCatalog()}>
            <div class="wc-guided" data-testid="takoform-v1-direct-login">
              <Show when={!manualCredentials()}>
              <form
                class="wc-form"
                noValidate
                onKeyDown={(event) => {
                  if (event.key === "Enter" && isImeComposing(event)) {
                    event.preventDefault();
                  }
                }}
                onSubmit={(event) => {
                  event.preventDefault();
                  void startDirectLogin(
                    {},
                    event.submitter ?? directLoginSubmitRef ?? null,
                  );
                }}
              >
                <FormField
                  label={t("conn.directLogin.customEndpointLabel")}
                  error={directLoginEndpointError()}
                >
                  <Input
                    ref={directLoginEndpointRef}
                    id="connection-direct-login-endpoint"
                    name="directLoginEndpoint"
                    type="url"
                    value={directLoginEndpoint()}
                    invalid={Boolean(directLoginEndpointError())}
                    onInput={(event) => {
                      setDirectLoginEndpoint(event.currentTarget.value);
                      setDirectLoginEndpointError(undefined);
                      setDirectLoginError(undefined);
                    }}
                    placeholder={t("conn.directLogin.customEndpointPlaceholder")}
                    autocomplete="off"
                    spellcheck={false}
                    readOnly={directLoginBusy()}
                  />
                </FormField>
                <div class="wc-form-actions">
                  <Button
                    ref={directLoginSubmitRef}
                    aria-describedby={requiresAllowance(customHostOrigin()) ? allowanceHintId : undefined}
                    type="submit"
                    variant="primary"
                    busy={directLoginBusyTarget() === "custom"}
                    disabled={
                      !scopeReady() ||
                      (directLoginBusy() && directLoginBusyTarget() !== "custom")
                    }
                  >
                    {t("conn.directLogin.startCustom")}
                  </Button>
                  <Show
                    when={
                      directLoginBusy() &&
                      (directLoginBusyTarget() === "custom" ||
                        availableDirectLoginPresets().length === 0)
                    }
                  >
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={cancelDirectLoginFromForm}
                    >
                      {t("common.cancel")}
                    </Button>
                  </Show>
                </div>
              </form>

              <Show when={availableDirectLoginPresets().length > 0}>
                <div class="wc-direct-login-presets">
                  <p
                    class="wc-direct-login-presets-title"
                    id={directLoginPresetsTitleId}
                  >
                    {t("conn.directLogin.presetsTitle")}
                  </p>
                  <div
                    class="wc-form-actions"
                    role="group"
                    aria-labelledby={directLoginPresetsTitleId}
                  >
                    <For each={availableDirectLoginPresets()}>
                      {(preset) => (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          aria-describedby={requiresAllowance(hostInputOrigin(preset.endpoint)) ? allowanceHintId : undefined}
                          busy={directLoginBusyTarget() === `preset:${preset.id}`}
                          disabled={
                            !scopeReady() ||
                            (directLoginBusy() &&
                              directLoginBusyTarget() !== `preset:${preset.id}`)
                          }
                          onClick={(event) =>
                            void startDirectLogin({ preset }, event.currentTarget)
                          }
                        >
                          {t("conn.directLogin.connectPreset", {
                            label: presetLabel(preset),
                          })}
                        </Button>
                      )}
                    </For>
                    <Show
                      when={
                        directLoginBusy() &&
                        directLoginBusyTarget() !== "custom" &&
                        availableDirectLoginPresets().length > 0
                      }
                    >
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={cancelDirectLoginFromForm}
                      >
                        {t("common.cancel")}
                      </Button>
                    </Show>
                  </div>
                </div>
              </Show>

              <Show when={allowanceHosts()}>
                <p class="wc-allowance-hint" id={allowanceHintId}>
                  {t("conn.directLogin.allowanceHint", { hosts: allowanceHosts() })}
                </p>
              </Show>

              <Show when={directLoginPending()}>
                {(pending) => (
                  <div class="wc-direct-login-pending" role="status">
                    <p>{t("conn.directLogin.waiting")}</p>
                    <p>
                      <span>{t("conn.directLogin.userCodeLabel")}: </span>
                      <strong data-testid="direct-login-user-code">{pending().userCode}</strong>
                    </p>
                    <Show when={parseHttpsVerificationUrl(pending().verificationUrl)}>
                      {(safeHref) => (
                        <div class="wc-form-actions">
                          <Button
                            variant="secondary"
                            href={safeHref()}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {t("conn.directLogin.openVerification")}
                          </Button>
                        </div>
                      )}
                    </Show>
                  </div>
                )}
              </Show>

              <Show when={directLoginError()} keyed>
                {(failure) => <Toast tone="error">{failure.message}</Toast>}
              </Show>
              <Show when={!directLoginBusy() && scopeReady() &&
                (requiresAllowance(customHostOrigin()) || directLoginError()?.reviewWorkspace === selectedWorkspace()) &&
                selectedWorkspace()} keyed>
                {(workspace) => <AllowanceReview workspaceId={workspace} />}
              </Show>
              </Show>

              <div class="wc-form-actions">
                <Button
                  type="button"
                  variant="ghost"
                  disabled={formBusy()}
                  onClick={switchHostMethod}
                  aria-expanded={manualCredentials()}
                >
                  {manualCredentials() ? t("conn.directLogin.back") : t("conn.directLogin.manual")}
                </Button>
              </div>
            </div>
          </Show>

          <Show
            when={isGenericEnvProvider()}
            fallback={
              <div hidden={(Boolean(oauthHelper()) || Boolean(directLoginCatalog())) && !manualCredentials()}>
                <Show when={(selectedGroup()?.options.length ?? 0) > 1}>
                  <FormField label={t("conn.add.method")}>
                    <Select
                      id="connection-auth-method"
                      name="authMethod"
                      ref={setMethodSelectEl}
                      value={setupOption()?.id ?? ""}
                      disabled={formBusy()}
                      onChange={(e) => {
                        setAuthMethod(e.currentTarget.value);
                        // Switching auth method drops any half-entered secret values.
                        setValues({});
                        setRecipeFieldErrors({});
                        createFromRecipe.clearError();
                      }}
                    >
                      <For each={selectedGroup()?.options ?? []}>
                        {(option) => (
                          <option
                            value={option.id}
                            selected={option.id === setupOption()?.id}
                          >
                            {option.authModeLabel}
                          </option>
                        )}
                      </For>
                    </Select>
                  </FormField>
                </Show>
                <Show when={!props.settingsAppearance || !setupGuide() ? setupOption()?.description : undefined}>
                  {(description) => <p class="muted">{description()}</p>}
                </Show>
                <Show when={setupGuide()}>
                  {(guide) => (
                    <div class="wc-guided">
                      <div class="wc-form-actions">
                        <Button
                          variant="secondary"
                          href={guide().url}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {t("conn.guided.openProvider", {
                            provider: setupOption()?.providerLabel ?? "",
                          })}
                        </Button>
                      </div>
                      <Show when={guide().steps.length > 0}>
                        <ol class="wc-steps">
                          <For each={guide().steps}>
                            {(step) => <li>{step}</li>}
                          </For>
                        </ol>
                      </Show>
                    </div>
                  )}
                </Show>
                <form
                  class="wc-form"
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && isImeComposing(event)) {
                      event.preventDefault();
                    }
                  }}
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (createFromRecipe.busy()) return;
                    void createFromRecipe.run();
                  }}
                >
                  <Index each={fields()}>
                    {(field) => (
                      <FormField
                        label={field().label}
                        required={field().required}
                        error={recipeFieldErrors()[credentialFieldKey(field())]}
                      >
                        <Show when={field().configType === "bool"} fallback={
                          <Input
                            id={`connection-field-${credentialFieldKey(field())}`}
                            name={`field:${credentialFieldKey(field())}`}
                            type={field().secret ? "password" : "text"}
                            inputmode={field().configType === "number" ? "decimal" : undefined}
                            value={values()[credentialFieldKey(field())] ?? ""}
                            invalid={Boolean(
                              recipeFieldErrors()[credentialFieldKey(field())],
                            )}
                            disabled={createFromRecipe.busy()}
                            onInput={(e) => {
                              const key = credentialFieldKey(field());
                              setFieldValue(key, e.currentTarget.value);
                              clearRecipeFieldError(key);
                            }}
                            placeholder={field().placeholder}
                            autocomplete={field().secret ? "new-password" : "off"}
                            spellcheck={false}
                          />
                        }>
                          <Select
                            id={`connection-field-${credentialFieldKey(field())}`}
                            name={`field:${credentialFieldKey(field())}`}
                            value={values()[credentialFieldKey(field())] ?? ""}
                            invalid={Boolean(recipeFieldErrors()[credentialFieldKey(field())])}
                            disabled={createFromRecipe.busy()}
                            onChange={(event) => {
                              const key = credentialFieldKey(field());
                              setFieldValue(key, event.currentTarget.value);
                              clearRecipeFieldError(key);
                            }}
                          >
                            <option value="">{t("conn.config.unset")}</option>
                            <option value="true">{t("conn.config.enabled")}</option>
                            <option value="false">{t("conn.config.disabled")}</option>
                          </Select>
                        </Show>
                      </FormField>
                    )}
                  </Index>
                  <div class="wc-form-actions">
                    <Button
                      variant="primary"
                      type="submit"
                      busy={createFromRecipe.busy()}
                      disabled={!scopeReady()}
                    >
                      {createFromRecipe.busy()
                        ? t("conn.registering")
                        : t("conn.register")}
                    </Button>
                  </div>
                  <ActionError error={createFromRecipe.error} />
                </form>
              </div>
            }
          >
            {/* A cloud without a guided method: type the keys it asks for.
                h2 keeps the heading hierarchy flat under the page h1, like
                sibling sections. */}
            <div class="wc-guided">
              <div class="wc-byok-intro">
                <h2 class="wc-byok-title">{t("conn.byok.title")}</h2>
                <p class="muted">{t("conn.byok.body")}</p>
                <Show when={!props.settingsAppearance}>
                  <p class="wc-byok-note">{t("conn.byok.noBillingNote")}</p>
                </Show>
              </div>
              <Show when={!credentialRecipes.loading && !genericEnvAvailable()}>
                <Toast tone="neutral">{t("conn.byok.unavailable")}</Toast>
              </Show>
              <Show when={!restrictedProviderSource()}>
                <div class="wc-form-actions">
                  <Button
                    variant="ghost"
                    type="button"
                    onClick={() => {
                      const first = providerGroups()[0];
                      setProvider(first?.id ?? "");
                      setAuthMethod(first?.options[0]?.id ?? "");
                      setGenericEnvProvider("");
                      setEnvPairs([{ name: "", value: "" }]);
                      createFromRecipe.clearError();
                      createGenericEnvProvider.clearError();
                    }}
                  >
                    {t("conn.byok.usePreset")}
                  </Button>
                </div>
              </Show>
              <form
                class="wc-form"
                hidden={!credentialRecipes.loading && !genericEnvAvailable()}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && isImeComposing(event)) {
                    event.preventDefault();
                  }
                }}
                onSubmit={(e) => {
                  e.preventDefault();
                  if (createGenericEnvProvider.busy()) return;
                  void createGenericEnvProvider.run();
                }}
              >
                <FormField
                  label={t("conn.genericEnv.providerName")}
                  hint={t("conn.genericEnv.providerHint")}
                  error={genericProviderError()}
                  required
                >
                  <Input
                    id="connection-generic-provider"
                    name="genericProvider"
                    type="text"
                    value={genericEnvProvider()}
                    invalid={Boolean(genericProviderError())}
                    disabled={createGenericEnvProvider.busy()}
                    onInput={(e) => {
                      if (!sameProviderSource(genericEnvProvider(), e.currentTarget.value)) {
                        setEnvPairs([{ name: "", value: "" }]);
                        setEnvPairErrors({});
                      }
                      setGenericEnvProvider(e.currentTarget.value);
                      setGenericProviderError(undefined);
                    }}
                    placeholder={t("conn.genericEnv.providerPlaceholder")}
                    autocomplete="off"
                    spellcheck={false}
                    readonly={Boolean(restrictedProviderSource()) || providerPolicyRestricted()}
                  />
                </FormField>

                <Index each={envPairs()}>
                  {(pair, index) => (
                    <div class="wc-env-pair">
                      <FormField
                        label={t("conn.genericEnv.envName")}
                        error={envPairErrors()[index]}
                      >
                        <Input
                          id={`connection-generic-env-name-${index}`}
                          name={`genericEnvName:${index}`}
                          type="text"
                          value={pair().name}
                          invalid={Boolean(envPairErrors()[index])}
                          disabled={createGenericEnvProvider.busy()}
                          onInput={(e) => {
                            setEnvPair(index, { name: e.currentTarget.value });
                            clearEnvPairError(index);
                          }}
                          placeholder={t(
                            "conn.genericEnv.envNamePlaceholder",
                          )}
                          autocomplete="off"
                          spellcheck={false}
                        />
                      </FormField>
                      <FormField label={t("conn.genericEnv.value")}>
                        <Input
                          id={`connection-generic-env-value-${index}`}
                          name={`genericEnvValue:${index}`}
                          type="password"
                          value={pair().value}
                          disabled={createGenericEnvProvider.busy()}
                          onInput={(e) => {
                            setEnvPair(index, {
                              value: e.currentTarget.value,
                            });
                            clearEnvPairError(index);
                          }}
                          placeholder={t("conn.genericEnv.valuePlaceholder")}
                          autocomplete="new-password"
                          spellcheck={false}
                        />
                      </FormField>
                      <Show when={envPairs().length > 1}>
                        <Button
                          variant="ghost"
                          type="button"
                          disabled={createGenericEnvProvider.busy()}
                          onClick={() => removeEnvPair(index)}
                          icon={<Trash size={16} />}
                        >
                          {t("conn.genericEnv.removeRow")}
                        </Button>
                      </Show>
                    </div>
                  )}
                </Index>

                <div class="wc-form-actions">
                  <Button
                    ref={addEnvPairButtonRef}
                    variant="secondary"
                    type="button"
                    disabled={createGenericEnvProvider.busy()}
                    onClick={() => addEnvPair()}
                    icon={<Plus size={16} />}
                  >
                    {t("conn.genericEnv.addRow")}
                  </Button>
                  <Button
                    variant="primary"
                    type="submit"
                    busy={createGenericEnvProvider.busy()}
                    disabled={!scopeReady()}
                  >
                    {createGenericEnvProvider.busy()
                      ? t("conn.registering")
                      : t("conn.register")}
                  </Button>
                </div>
                <ActionError error={createGenericEnvProvider.error} />
              </form>
            </div>
          </Show>

          <Show when={!isGenericEnvProvider() && !restrictedProviderSource() && genericEnvAvailable()}>
            {/* A cloud missing from the list connects by typing its keys. */}
            <div class="wc-form-actions">
              <Button
                variant="ghost"
                size="sm"
                type="button"
                onClick={() => openByokEditor()}
              >
                {t("conn.add.genericEnvOption")}
              </Button>
            </div>
          </Show>
        </div>
        </Show>
        </Show>
      </Card>
      </div>
    </Show>
  );
}
