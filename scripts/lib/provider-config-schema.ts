import { isOpenTofuIdentifier, sameProviderSource } from "../../contract/provider-env-rules.ts";
import { providerVersionMeetsRuntimeInputFloor } from "../../contract/credential-recipes.ts";
import { isSecretKey } from "../../contract/redaction.ts";

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Expected a provider schema object");
  }
  return value as Record<string, unknown>;
}

type Scalar = "string" | "number" | "bool";
type Field = { type: Scalar; required: boolean };

// Do not copy descriptions, defaults, resource schemas, nested blocks, or
// credentials from plugin output. Operators separately approve every input.
export function providerConfigSnapshot(raw: unknown, source: string, version: string) {
  const schema = record(raw);
  if (typeof schema.format_version !== "string" || !/^1\.\d+$/.test(schema.format_version) ||
    !/^[a-z0-9][a-z0-9.-]*(?::\d+)?\/[a-z0-9_-]+\/[a-z0-9_-]+$/.test(source) ||
    !providerVersionMeetsRuntimeInputFloor(version, version)) {
    throw new TypeError("Expected a v1 schema, canonical provider source and exact version");
  }
  const entry = record(record(schema.provider_schemas)[source]);
  const block = record(record(entry.provider).block);
  const fields: Record<string, Field> = Object.create(null);
  for (const [name, value] of Object.entries(record(block.attributes)).sort(([a], [b]) => a < b ? -1 : 1)) {
    const attr = record(value);
    if (!safeName(name) || !scalar(attr.type) ||
      [attr.sensitive, attr.computed, attr.write_only, attr.deprecated].some(
        (flag) => flag !== undefined && flag !== false,
      ) || attr.nested_type !== undefined) continue;
    const required = attr.required === true && (attr.optional ?? false) === false;
    const optional = attr.optional === true && (attr.required ?? false) === false;
    if (required || optional) fields[name] = { type: attr.type, required };
  }
  return { source, version, fields };
}

function safeName(name: string) {
  return isOpenTofuIdentifier(name) && !isSecretKey(name) &&
    !["constructor", "prototype", "__proto__", "alias", "version"].includes(name);
}

function scalar(type: unknown): type is Scalar {
  return type === "string" || type === "number" || type === "bool";
}

export interface ProviderConfigSelection {
  readonly snapshot: string;
  readonly source: string;
  readonly version: string;
  readonly public_fields: readonly string[];
  readonly require?: readonly string[];
  readonly labels?: Readonly<Record<string, string | Readonly<Record<string, string>>>>;
}

export function providerConfigPresentation(
  raw: unknown,
  selection: ProviderConfigSelection,
  sources: readonly string[] | "*",
) {
  const snapshot = record(raw);
  if (sources === "*" || !sources.some((source) => sameProviderSource(source, selection.source)) ||
    snapshot.source !== selection.source || snapshot.version !== selection.version ||
    !providerVersionMeetsRuntimeInputFloor(selection.version, selection.version)) {
    throw new TypeError("Provider config schema does not match this recipe source and release");
  }
  const fields = record(snapshot.fields);
  const names = selection.public_fields;
  if (!Array.isArray(names) || !names.length || new Set(names).size !== names.length ||
    (selection.require !== undefined && !Array.isArray(selection.require)) ||
    [...(selection.require ?? []), ...Object.keys(selection.labels ?? {})].some((name) => !names.includes(name))) {
    throw new TypeError("Expected an explicit provider config field selection");
  }
  const providerConfigFields: Record<string, string | Readonly<Record<string, string>>> = {};
  const options: Record<string, Field> = {};
  for (const name of names) {
    if (typeof name !== "string" || !safeName(name) || !Object.hasOwn(fields, name)) {
      throw new TypeError("Unsupported provider config field");
    }
    const field = record(fields[name]);
    if (Object.keys(field).sort().join(",") !== "required,type" ||
      !scalar(field.type) || typeof field.required !== "boolean") {
      throw new TypeError("Invalid provider config schema field");
    }
    const required = field.required || selection.require?.includes(name) === true;
    providerConfigFields[name] = Object.hasOwn(selection.labels ?? {}, name)
      ? selection.labels![name]!
      : name.replaceAll("_", " ");
    if (!required || field.type !== "string") options[name] = { type: field.type, required };
  }
  return { providerConfigFields, ...(Object.keys(options).length ? { providerConfigOptions: options } : {}) };
}
