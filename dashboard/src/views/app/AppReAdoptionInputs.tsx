/** Explicit, server-declared target inputs; applying the Plan remains separate. */
import { createEffect, createSignal, For, on, onCleanup, Show, type JSX } from "solid-js";
import type { CapsuleInstallConfigReAdoptionInputContext, CreateGitRevisionPlanRequest } from "takosumi-contract";
import { Button, FormField, Input, Select, Textarea } from "../../components/ui/index.ts";
import { ControlApiError } from "../../lib/control-api-core.ts";
import { getCapsuleInstallConfigReAdoptionContext } from "../../lib/control-api-apps.ts";
import { friendlyError } from "../../lib/error-copy.ts";
import { isImeComposing } from "../../lib/ime.ts";
import { buildReAdoptionInputs, buildReAdoptionModuleSecrets, initialReAdoptionDrafts, prepareSecretRevisionInputs, reAdoptionRevisionFromError, type ReAdoptionInputDraft, type ReAdoptionInputDrafts, type ReAdoptionModuleSecretDrafts } from "../../lib/re-adoption-inputs.ts";
import { createReAdoptionPlanSubmission } from "../../lib/re-adoption-plan.ts";
import { locale, t } from "../../i18n/index.ts";
import { randomUuid } from "../../lib/random-uuid.ts";

function localized(value: { readonly ja?: string; readonly en?: string } | undefined, fallback = ""): string {
  return value?.[locale()] || value?.ja || value?.en || fallback;
}

export default function AppReAdoptionInputs(props: {
  readonly capsuleId: string;
  readonly revisionPlanId?: string;
  readonly target?: "current";
  /** Exact failed revision diagnosed as requiring protected settings. */
  readonly autoReadProtectedInput?: boolean;
  readonly principalId?: string;
  readonly busy: boolean;
  readonly onReview: (create: (isCurrent: () => boolean) => Promise<string>, privateInput?: boolean) => Promise<void>;
  readonly currentExecutionConsent?: (isCurrent: () => boolean) => Promise<Pick<CreateGitRevisionPlanRequest,
    "customerExecutionConsent" | "operatorRevisionReview">>;
  readonly onChanged: () => void;
}): JSX.Element {
  const [context, setContext] = createSignal<CapsuleInstallConfigReAdoptionInputContext>();
  const [drafts, setDrafts] = createSignal<ReAdoptionInputDrafts>({});
  const [moduleSecretDrafts, setModuleSecretDrafts] = createSignal<ReAdoptionModuleSecretDrafts>({});
  const [replaceModuleSecrets, setReplaceModuleSecrets] = createSignal(false);
  const [moduleSecretErrors, setModuleSecretErrors] = createSignal<Readonly<Record<string, "missing" | "invalid">>>({});
  const [autoSecretRevisions, setAutoSecretRevisions] = createSignal<Readonly<Record<string, string>>>({});
  const [fieldErrors, setFieldErrors] = createSignal<Readonly<Record<string, "missing" | "invalid">>>({});
  const [reading, setReading] = createSignal(false);
  const [submitting, setSubmitting] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const [operation, setOperation] = createSignal<ReturnType<typeof createReAdoptionPlanSubmission>>();
  const [canReplace, setCanReplace] = createSignal(false);
  const [completedPlanId, setCompletedPlanId] = createSignal<string>();
  let formRef: HTMLFormElement | undefined;
  let alive = true;
  let readToken = 0;
  onCleanup(() => { alive = false; setModuleSecretDrafts({}); });
  const scope = () => [props.capsuleId, props.revisionPlanId, props.target, props.principalId] as const;
  const inScope = (held: ReturnType<typeof scope>) => alive && scope().every((value, index) => value === held[index]);
  const [contextScope, setContextScope] = createSignal<ReturnType<typeof scope>>();
  createEffect(on(() => JSON.stringify(scope()), () => {
    readToken += 1;
    setContext(undefined);
    setContextScope(undefined);
    setDrafts({});
    setModuleSecretDrafts({});
    setReplaceModuleSecrets(false);
    setModuleSecretErrors({});
    setAutoSecretRevisions({});
    setFieldErrors({});
    setReading(false);
    setSubmitting(false);
    setOperation(undefined);
    setCanReplace(false);
    setCompletedPlanId(undefined);
    setError(undefined);
  }, { defer: true }));
  const currentContext = () => contextScope() && inScope(contextScope()!) ? context() : undefined;
  const locked = () => operation() !== undefined;
  const canRead = () => !props.busy && !reading() && !submitting() && (!operation() || canReplace() || Boolean(completedPlanId()));
  const read = async () => {
    if (!canRead()) return;
    const held = scope();
    const token = ++readToken;
    const isCurrentRead = () => inScope(held) && readToken === token;
    setReading(true);
    setFieldErrors({});
    setError(undefined);
    try {
      const next = await getCapsuleInstallConfigReAdoptionContext(held[0], held[1], {
        isCurrent: isCurrentRead,
        ...(held[2] ? { target: held[2] } : {}),
      });
      if (!isCurrentRead()) return;
      setContext(next);
      setContextScope(held);
      setDrafts(initialReAdoptionDrafts(next));
      const prepared = next.moduleSecretInputRequired === true
        ? prepareSecretRevisionInputs(next, initialReAdoptionDrafts(next), randomUuid)
        : { drafts: initialReAdoptionDrafts(next), generated: {} };
      setDrafts(prepared.drafts);
      setAutoSecretRevisions(prepared.generated);
      setModuleSecretDrafts({});
      setReplaceModuleSecrets(false);
      setModuleSecretErrors({});
      setFieldErrors({});
      setOperation(undefined);
      setCanReplace(false);
      setCompletedPlanId(undefined);
    } catch (cause) {
      if (isCurrentRead()) setError(friendlyError(cause, t).message);
    } finally {
      if (alive && readToken === token) setReading(false);
    }
  };
  let autoReadKey: string | undefined;
  createEffect(on(
    () => [JSON.stringify(scope()), props.autoReadProtectedInput, props.busy] as const,
    ([key, required, busy]) => {
      if (!required || busy || !props.revisionPlanId || autoReadKey === key) return;
      autoReadKey = key;
      void read();
    },
  ));
  const edit = (name: string, update: Partial<ReAdoptionInputDraft>) => {
    if (locked()) return;
    setDrafts(previous => Object.fromEntries(Object.entries(previous).map(([key, value]) =>
      [key, key === name ? { ...value, ...update } : value])));
    setFieldErrors(previous => {
      if (!(name in previous)) return previous;
      const next = { ...previous };
      delete next[name];
      return next;
    });
    setAutoSecretRevisions(previous => {
      if (!(name in previous)) return previous;
      const next = { ...previous };
      if ((update.text !== undefined && update.text !== previous[name]) || (update.mode !== undefined && update.mode !== "set")) delete next[name];
      return next;
    });
    if (error() === t("app.reAdoption.invalid")) setError(undefined);
  };
  const editModuleSecret = (name: string, value: string) => {
    if (locked()) return;
    setModuleSecretDrafts(previous => ({ ...previous, [name]: value }));
    setModuleSecretErrors(previous => {
      if (!(name in previous)) return previous;
      const next = { ...previous };
      delete next[name];
      return next;
    });
    if (error() === t("app.reAdoption.invalid")) setError(undefined);
  };
  const toggleModuleSecretReplacement = () => {
    if (locked() || props.busy || submitting()) return;
    const current = currentContext();
    if (!current) return;
    const next = !replaceModuleSecrets();
    setReplaceModuleSecrets(next);
    setModuleSecretDrafts({});
    setModuleSecretErrors({});
    if (next) {
      const prepared = prepareSecretRevisionInputs(current, drafts(), randomUuid);
      setDrafts(prepared.drafts);
      setAutoSecretRevisions(prepared.generated);
    } else {
      const generated = autoSecretRevisions();
      setDrafts(previous => {
        const restored = { ...previous };
        const initial = initialReAdoptionDrafts(current);
        for (const [name, value] of Object.entries(generated)) {
          if (restored[name]?.text === value) restored[name] = initial[name]!;
        }
        return restored;
      });
      setAutoSecretRevisions({});
    }
  };
  const submit = async () => {
    const current = currentContext();
    if (!current || props.busy || reading() || submitting()) return;
    if (props.target === "current" && (!(current.moduleSecretInputs?.length) ||
      (current.moduleSecretInputRequired !== true && !replaceModuleSecrets()))) return;
    const answer = buildReAdoptionInputs(current, drafts());
    const moduleSecrets = buildReAdoptionModuleSecrets(current, moduleSecretDrafts(), replaceModuleSecrets());
    if (!answer.ok || !moduleSecrets.ok) {
      const nextErrors: Record<string, "missing" | "invalid"> = {};
      if (!answer.ok) {
        for (const name of answer.missing) nextErrors[name] = "missing";
        for (const name of answer.invalid) if (!(name in nextErrors)) nextErrors[name] = "invalid";
      }
      const nextSecretErrors: Record<string, "missing" | "invalid"> = {};
      if (!moduleSecrets.ok) {
        for (const name of moduleSecrets.missing) nextSecretErrors[name] = "missing";
        for (const name of moduleSecrets.invalid) if (!(name in nextSecretErrors)) nextSecretErrors[name] = "invalid";
      }
      setFieldErrors(nextErrors);
      setModuleSecretErrors(nextSecretErrors);
      setError(t("app.reAdoption.invalid"));
      const firstInvalidName = current.variables.find(variable => variable.name in nextErrors)?.name;
      const firstSecretName = current.moduleSecretInputs?.find(field => field.name in nextSecretErrors)?.name;
      if (formRef && (firstInvalidName || firstSecretName)) {
        const fieldEl = Array.from(formRef.querySelectorAll<HTMLElement>("[data-re-adoption-field]"))
          .find(el => el.dataset.reAdoptionField === (firstInvalidName ?? firstSecretName));
        const target =
          fieldEl?.querySelector<HTMLElement>("input:not([disabled]), textarea:not([disabled])") ??
          fieldEl?.querySelector<HTMLElement>("select:not([disabled])");
        target?.focus();
      }
      return;
    }
    setFieldErrors({});
    setModuleSecretErrors({});
    setError(undefined);
    const held = scope();
    const submitToken = readToken;
    setSubmitting(true);
    try {
      // The page's existing permission/busy gate runs before this callback.
      await props.onReview(async (isCurrent = () => true) => {
        let pending = operation();
        const isCurrentSubmit = () =>
          isCurrent() && inScope(held) && readToken === submitToken && operation() === pending && currentContext() === current;
        if (!pending) {
          pending = createReAdoptionPlanSubmission({
            capsuleId: current.capsuleId,
            sourceId: current.sourceId,
            targetRef: current.targetRef,
            request: {
              ...(current.target === "current" ? { target: "current" as const }
                : { revisionPlanId: current.revisionPlanId }),
              baseInstallConfigId: current.baseInstallConfigId,
              sourceSnapshotId: current.sourceSnapshotId,
              reason: props.target === "current" ? "Review saved private app values" : "Review declared target user inputs",
              reviewedUserVariables: answer.variables,
              ...(moduleSecrets.values ? { moduleSecretValues: moduleSecrets.values } : {}),
              expected: { authorityGuard: current.authorityGuard },
            },
          }, isCurrentSubmit, props.currentExecutionConsent
            ? async () => {
              try {
                return await props.currentExecutionConsent!(isCurrentSubmit);
              } catch (cause) {
                // No request has been sent. Keep the answers editable when
                // the person declines or the reviewed destination has changed.
                if (isCurrentSubmit()) setOperation(undefined);
                throw cause;
              }
            } : undefined);
          setOperation(pending);
          // The immutable same-key request now owns the values needed for a safe retry.
          setModuleSecretDrafts({});
        }
        try {
          const planId = await pending.submit();
          if (isCurrentSubmit()) {
            setCompletedPlanId(pending.completedPlanId() ?? planId);
            setModuleSecretDrafts({});
            setAutoSecretRevisions({});
            props.onChanged();
          }
          return planId;
        } catch (cause) {
          if (isCurrentSubmit()) {
            setCompletedPlanId(pending.completedPlanId());
            // Only the store's closed no-rebind outcomes permit a new answer.
            // A generic HTTP rejection may follow a committed pointer update.
            setCanReplace(pending.adoptionAcknowledged()
              ? reAdoptionRevisionFromError(cause, current.capsuleId, current.sourceId) !== undefined
              : cause instanceof ControlApiError && cause.status === 409 && cause.code === "failed_precondition" &&
                (cause.reason === "capsule_install_config_rebind_conflict" || cause.reason === "capsule_install_config_rebind_busy"));
          }
          // Submission errors (including `isRevisionAlreadyCurrent` notices) are
          // owned and rendered in one place by `onReview` (AppManageWorkspace).
          throw cause;
        }
      }, Boolean(moduleSecrets.values));
      // A declined permission/confirmation returns without creating a Plan.
      if (inScope(held) && readToken === submitToken && !completedPlanId()) setModuleSecretDrafts({});
    } catch (cause) {
      if (inScope(held) && readToken === submitToken && !operation()) setModuleSecretDrafts({});
      throw cause;
    } finally {
      if (inScope(held) && readToken === submitToken) setSubmitting(false);
    }
  };
  type ReAdoptionVariable = CapsuleInstallConfigReAdoptionInputContext["variables"][number];
  const renderVariable = (variable: ReAdoptionVariable) => {
    const draft = () => drafts()[variable.name];
    const label = () => localized(variable.label, variable.name);
    const fieldError = () => {
      const kind = fieldErrors()[variable.name];
      if (!kind) return undefined;
      if (kind === "missing") return t("conn.error.fieldRequired", { field: label() });
      if (draft()?.mode === "unresolved") return t("app.reAdoption.unavailable");
      if (variable.type === "number") return t("app.config.errorNumber", { name: label() });
      if (variable.type === "boolean") return t("app.reAdoption.boolean");
      if (variable.type === "json") return t("app.config.errorJson", { name: label() });
      return t("app.reAdoption.invalid");
    };
    const isInvalid = () => Boolean(fieldError());
    return (
      <div data-re-adoption-field={variable.name}>
        <FormField as="group" label={label()} required={variable.required} hint={localized(variable.description)} error={fieldError()}>
          <Select aria-label={t("app.reAdoption.mode", { name: label() })}
            value={draft()?.mode} disabled={locked() || props.busy || submitting()}
            invalid={isInvalid() && draft()?.mode !== "set"}
            onChange={event => edit(variable.name, { mode: event.currentTarget.value as ReAdoptionInputDraft["mode"] })}>
            <Show when={draft()?.mode === "unresolved"}><option value="unresolved">{t("app.reAdoption.unavailable")}</option></Show>
            <Show when={variable.currentValue.status === "present"}><option value="keep">{t("app.reAdoption.keep")}</option></Show>
            <option value="set">{t("app.reAdoption.set")}</option>
            <Show when={!variable.required}><option value="unset">{t("app.reAdoption.unset")}</option></Show>
          </Select>
          <Show when={draft()?.mode === "keep" && variable.currentValue.status === "present"}>
            <output>{variable.currentValue.status === "present" ? JSON.stringify(variable.currentValue.value) : ""}</output>
          </Show>
          <Show when={draft()?.mode === "set"}>
            <Show when={variable.type === "json"} fallback={
              <Input aria-label={label()} value={draft()?.text ?? ""}
                invalid={isInvalid()}
                disabled={locked() || props.busy || submitting()} autocomplete="off" spellcheck={false}
                onInput={event => edit(variable.name, { text: event.currentTarget.value })} />
            }>
              <Textarea aria-label={label()} value={draft()?.text ?? ""}
                invalid={isInvalid()}
                disabled={locked() || props.busy || submitting()} autocomplete="off" spellcheck={false}
                onInput={event => edit(variable.name, { text: event.currentTarget.value })} />
            </Show>
            <Show when={variable.type === "boolean"}><p class="ap-muted">{t("app.reAdoption.boolean")}</p></Show>
          </Show>
          <Show when={Object.hasOwn(variable, "defaultValue")}><p class="ap-muted">{t("app.reAdoption.default")}: {JSON.stringify(variable.defaultValue)}</p></Show>
        </FormField>
      </div>
    );
  };
  const requiredOrUnresolved = (current: CapsuleInstallConfigReAdoptionInputContext) => current.variables.filter(variable =>
    variable.required || drafts()[variable.name]?.mode === "unresolved" || fieldErrors()[variable.name] !== undefined);
  const optionalSettings = (current: CapsuleInstallConfigReAdoptionInputContext) => current.variables.filter(variable =>
    !requiredOrUnresolved(current).some(required => required.name === variable.name));
  const optionalSettingsOpen = (current: CapsuleInstallConfigReAdoptionInputContext) => optionalSettings(current).some(variable =>
    fieldErrors()[variable.name] !== undefined);
  return (
    <div class="ap-subsection" data-testid="app-target-inputs">
      <h3>{t(props.target === "current" ? "app.reAdoption.secretSettingsTitle" : "app.reAdoption.title")}</h3>
      <p class="ap-muted">{t(props.target === "current" ? "app.reAdoption.secretSettingsHint" : "app.reAdoption.hint")}</p>
      <Button
        type="button"
        variant="secondary"
        disabled={!canRead() && !reading()}
        busy={reading()}
        onClick={() => void read()}
      >
        {props.target === "current"
          ? currentContext() ? t("app.reAdoption.secretSettingsReread") : t("app.reAdoption.secretSettingsRead")
          : currentContext() ? t("app.reAdoption.reread") : t("app.reAdoption.read")}
      </Button>
      <Show when={props.autoReadProtectedInput}>
        <p class="ap-muted" role="status" data-testid="protected-input-required-prompt">
          {t("app.reAdoption.protectedInputPrompt")}
        </p>
      </Show>
      <Show when={error()}>{message => <p class="wa-error" role="alert">{message()}</p>}</Show>
      <Show when={currentContext()}>{current => (
        <form
          ref={formRef}
          onKeyDown={(event) => {
            if (event.key === "Enter" && isImeComposing(event)) event.preventDefault();
          }}
          onSubmit={event => { event.preventDefault(); void submit(); }}
        >
          <Show when={props.target !== "current"}>
            <p class="ap-muted">{t("app.reAdoption.replacement")}</p>
            <details data-testid="re-adoption-version-details">
              <summary>{t("app.reAdoption.versionDetails")}</summary>
              <p><code>{current().targetRef}</code> <code>{current().resolvedCommit}</code></p>
              <p><code>{current().modulePath}</code></p>
            </details>
          </Show>
          <Show when={(current().moduleSecretInputs?.length ?? 0) > 0}>
            <section class="ap-subsection" aria-label={t("app.reAdoption.secretTitle")} data-testid="re-adoption-module-secrets">
              <h4>{t("app.reAdoption.secretTitle")}</h4>
              <p class="ap-muted">{t("app.reAdoption.secretHint")}</p>
              <Show when={current().moduleSecretInputRequired !== true}>
                <Button type="button" variant="secondary" aria-pressed={replaceModuleSecrets()}
                  disabled={locked() || props.busy || submitting()}
                  onClick={toggleModuleSecretReplacement}>
                  {replaceModuleSecrets() ? t("app.reAdoption.keepSavedSecrets") : t("app.reAdoption.replaceSavedSecrets")}
                </Button>
              </Show>
              <Show when={current().moduleSecretInputRequired === true}>
                <p class="ap-muted">{t("app.reAdoption.secretRequired")}</p>
              </Show>
              <Show when={Object.keys(autoSecretRevisions()).length > 0}>
                <details data-testid="re-adoption-secret-revision-details">
                  <summary>{t("app.reAdoption.secretRevisionDetails")}</summary>
                  <For each={Object.entries(autoSecretRevisions())}>{([name, value]) => {
                    const variable = current().variables.find(field => field.name === name);
                    return <p><strong>{localized(variable?.label, name)}</strong>: <code>{value}</code> · {t("app.reAdoption.secretRevisionAuto")}</p>;
                  }}</For>
                </details>
              </Show>
              <Show when={current().moduleSecretInputRequired === true || replaceModuleSecrets()}>
                <For each={current().moduleSecretInputs}>{field => {
                  const label = () => localized(field.label, field.name);
                  const kind = () => moduleSecretErrors()[field.name];
                  return <div data-re-adoption-field={field.name}>
                    <FormField as="group" label={label()} required
                      error={kind() === "missing" ? t("conn.error.fieldRequired", { field: label() }) : kind() ? t("app.reAdoption.secretLengthInvalid") : undefined}>
                      <Input type="password" autocomplete="new-password" spellcheck={false}
                        aria-label={label()}
                        value={moduleSecretDrafts()[field.name] ?? ""}
                        invalid={Boolean(kind())}
                        disabled={locked() || props.busy || submitting()}
                        onInput={event => editModuleSecret(field.name, event.currentTarget.value)} />
                      <Show when={field.description}><p class="ap-muted">{localized(field.description)}</p></Show>
                    </FormField>
                  </div>;
                }}</For>
              </Show>
            </section>
          </Show>
          <Show when={current().blockedReason} fallback={
            <>
              <For each={requiredOrUnresolved(current())}>{renderVariable}</For>
              <Show when={optionalSettings(current()).length > 0}>
                <details data-testid="re-adoption-optional-settings" open={optionalSettingsOpen(current())}>
                  <summary>{t("app.reAdoption.optionalSettings")}</summary>
                  <For each={optionalSettings(current())}>{renderVariable}</For>
                </details>
              </Show>
            </>
          }><p class="wa-error" role="alert">{t("app.reAdoption.blocked")}</p></Show>
          <Show when={locked()}><p role="status">{t("app.reAdoption.pending")}</p></Show>
          <Button
            type="submit"
            variant="primary"
            busy={submitting()}
            disabled={(props.busy && !submitting()) || reading() || Boolean(current().blockedReason) || Boolean(completedPlanId()) ||
              (props.target === "current" && current().moduleSecretInputRequired !== true && !replaceModuleSecrets()) ||
              (props.target === "current" && !(current().moduleSecretInputs?.length))}
          >
            {locked() ? t("app.reAdoption.resume") : t(props.target === "current" ? "app.reAdoption.secretSettingsReview" : "app.reAdoption.review")}
          </Button>
        </form>
      )}</Show>
    </div>
  );
}
