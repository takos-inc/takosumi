/**
 * Generic Provider Connection form projection.
 *
 * The dashboard owns no provider catalog. Every guided option is projected
 * from the CredentialRecipe records returned by the service. Presentation
 * metadata can improve labels and link to setup documentation, but execution
 * remains exclusively defined by each recipe's env/files/preRun contract.
 */
import type { CredentialRecipe } from "takosumi-contract";
import {
  isOpenTofuIdentifier,
  sameProviderSource,
} from "takosumi-contract/provider-env-rules";
import { credentialRecipePresentationText } from "./recipe-presentation-text.ts";

export { credentialRecipePresentationText };

export interface ProviderCredentialField {
  readonly name: string;
  readonly destination: "env" | "providerConfig";
  readonly endpoint?: true;
  readonly configType?: "number" | "bool";
  readonly label: string;
  readonly required: boolean;
  readonly secret: boolean;
  readonly placeholder?: string;
}

export interface ProviderConnectionSetupOption {
  /** Stable form option id. It has no provider admission semantics. */
  readonly id: string;
  /** Exact source declared by the service-installed recipe. */
  readonly providerSource: string;
  readonly providerAliases: readonly string[];
  readonly credentialRecipe: {
    readonly id: string;
    readonly authMode: string;
    readonly secretPartition: string;
  };
  /** Clean provider display name (e.g. "Cloudflare", "AWS"). */
  readonly providerLabel: string;
  /** Clean auth-method label within that provider (e.g. "API トークン"). */
  readonly authModeLabel: string;
  /** Combined display label without em-dashes. */
  readonly label: string;
  readonly description?: string;
  readonly fields: readonly ProviderCredentialField[];
  readonly setupGuide?: {
    readonly url: string;
    readonly steps: readonly string[];
  };
}

export interface ProviderConnectionSetupGroup {
  /** Stable provider group id (`recipe.id`). */
  readonly id: string;
  /** Clean provider display name shown once in the provider picker. */
  readonly providerLabel: string;
  /** Primary provider source and aliases covered by this provider group. */
  readonly providerSource: string;
  readonly providerAliases: readonly string[];
  /** Ordered guided setup options (manual auth methods) for this provider. */
  readonly options: readonly ProviderConnectionSetupOption[];
}

/**
 * Builds connection forms solely from service-installed CredentialRecipes.
 * Modes must explicitly opt in to setup presentation; absence from this list
 * never blocks API/CLI execution and is not a provider allowlist.
 */
export function providerSetupOptionsFromCredentialRecipes(
  recipes: readonly CredentialRecipe[],
  locale: string,
  options?: { readonly includeHidden?: boolean },
): readonly ProviderConnectionSetupOption[] {
  return recipes.flatMap((recipe) => {
    if (
      recipe.terraformSource === "*" ||
      recipe.terraformSource.length === 0 ||
      !nonEmpty(recipe.secretPartition)
    ) {
      return [];
    }
    const providerSource = nonEmpty(recipe.terraformSource[0]);
    if (!providerSource) return [];
    const providerAliases = recipe.terraformSource
      .slice(1)
      .map(nonEmpty)
      .filter((source): source is string => source !== undefined);

    return Object.entries(recipe.authModes).flatMap(
      ([authMode, definition]) => {
        const presentation = definition.presentation;
        if (!presentation) return [];
        if (
          options?.includeHidden !== true &&
          presentation.showInConnectionSetup !== true
        ) {
          return [];
        }

        const fields: ProviderCredentialField[] = Object.entries(definition.env ?? {}).flatMap(
          ([envName, material]) => {
            const hint = definition.inputHints?.[envName];
            if (
              envName === "*" ||
              hint?.hidden === true ||
              material.from === "generated" ||
              material.from === "literal" ||
              material.from === "user_defined"
            ) {
              return [];
            }
            const label =
              credentialRecipePresentationText(hint?.label, locale) ??
              readableToken(material.name ?? envName);
            const placeholder = credentialRecipePresentationText(
              hint?.placeholder,
              locale,
            );
            return [
              {
                name: envName,
                ...(material.from === "value" && material.name === "endpoint" && !hint?.secret
                  ? { endpoint: true as const } : {}),
                destination: "env" as const,
                label,
                required: hint?.required ?? true,
                // A service hint may make a non-secret value private in the
                // form, but it can never render declared secret material clear.
                secret: material.from === "secret" || hint?.secret === true,
                ...(placeholder ? { placeholder } : {}),
              },
            ];
          },
        );
        for (const [name, text] of Object.entries(presentation.providerConfigFields ?? {})) {
          if (!isOpenTofuIdentifier(name)) continue;
          const config = presentation.providerConfigOptions?.[name];
          fields.push({
            name,
            ...(config?.type === "number" || config?.type === "bool" ? { configType: config.type } : {}),
            destination: "providerConfig",
            label: credentialRecipePresentationText(text, locale) ?? readableToken(name),
            required: config?.required ?? true,
            secret: false,
          });
        }
        if (fields.length === 0) return [];

        const authModeLabel =
          credentialRecipePresentationText(presentation.displayName, locale) ??
          readableToken(authMode);
        const description = credentialRecipePresentationText(
          presentation.description,
          locale,
        );
        const setupGuide = presentation.setupGuide;
        const setupGuideUrl = safeHttpsUrl(setupGuide?.url);
        const steps = (setupGuide?.steps ?? []).flatMap((step) => {
          const text = credentialRecipePresentationText(step, locale);
          return text ? [text] : [];
        });

        return [
          {
            id: `recipe:${recipe.id}:${authMode}`,
            providerSource,
            providerAliases,
            credentialRecipe: {
              id: recipe.id,
              authMode,
              secretPartition: recipe.secretPartition!,
            },
            providerLabel: recipe.displayName,
            authModeLabel,
            label: `${recipe.displayName} (${authModeLabel})`,
            ...(description ? { description } : {}),
            fields,
            ...(setupGuideUrl
              ? {
                  setupGuide: {
                    url: setupGuideUrl,
                    steps,
                  },
                }
              : {}),
          },
        ];
      },
    );
  });
}

export function isProviderAllowedByPolicy(
  providerSource: string,
  allowedProviders: readonly string[] | undefined,
): boolean {
  if (allowedProviders === undefined || allowedProviders.includes("*")) {
    return true;
  }
  return allowedProviders.some((allowed) =>
    sameProviderSource(providerSource, allowed),
  );
}

export function filterProviderSetupOptionsByAllowedProviders(
  options: readonly ProviderConnectionSetupOption[],
  allowedProviders: readonly string[] | undefined,
): readonly ProviderConnectionSetupOption[] {
  if (allowedProviders === undefined || allowedProviders.includes("*")) {
    return options;
  }
  return options.filter((option) =>
    [option.providerSource, ...option.providerAliases].some((source) =>
      isProviderAllowedByPolicy(source, allowedProviders),
    ),
  );
}

/**
 * Groups flat recipe auth-mode options by provider (`recipe.id`) so the
 * top-level provider picker shows each provider once with its clean display
 * name, while individual auth methods live inside the selected provider panel.
 */
export function groupProviderSetupOptions(
  options: readonly ProviderConnectionSetupOption[],
): readonly ProviderConnectionSetupGroup[] {
  const groups: {
    readonly id: string;
    readonly providerLabel: string;
    readonly providerSource: string;
    readonly providerAliases: string[];
    readonly options: ProviderConnectionSetupOption[];
  }[] = [];
  const byId = new Map<string, (typeof groups)[number]>();
  for (const option of options) {
    const groupId = option.credentialRecipe.id;
    let group = byId.get(groupId);
    if (!group) {
      group = {
        id: groupId,
        providerLabel: option.providerLabel,
        providerSource: option.providerSource,
        providerAliases: [...option.providerAliases],
        options: [],
      };
      byId.set(groupId, group);
      groups.push(group);
    } else {
      for (const alias of [option.providerSource, ...option.providerAliases]) {
        if (alias !== group.providerSource && !group.providerAliases.includes(alias)) {
          group.providerAliases.push(alias);
        }
      }
    }
    group.options.push(option);
  }
  return groups;
}

function nonEmpty(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized ? normalized : undefined;
}

function readableToken(value: string): string {
  const normalized = value.trim().replaceAll(/[_-]+/gu, " ");
  if (!normalized) return value;
  return normalized.replace(/\b\p{Ll}/gu, (letter) => letter.toUpperCase());
}

function safeHttpsUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** Blank optional inputs are omitted by the caller. Never coerce env secrets. */
export function providerConfigValue(
  field: ProviderCredentialField,
  raw: string,
): string | number | boolean | undefined {
  if (field.destination !== "providerConfig" || !field.configType) return raw;
  if (field.configType === "bool") return raw === "true" ? true : raw === "false" ? false : undefined;
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))
    ? value : undefined;
}
