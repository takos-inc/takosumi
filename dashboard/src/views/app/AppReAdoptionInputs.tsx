/** Explicit, server-declared target inputs; applying the Plan remains separate. */
import { createEffect, createSignal, For, on, onCleanup, Show, type JSX } from "solid-js";
import type { CapsuleInstallConfigReAdoptionInputContext, CreateGitRevisionPlanRequest } from "takosumi-contract";
import { Button, FormField, Input, Select, Textarea } from "../../components/ui/index.ts";
import { ControlApiError } from "../../lib/control-api-core.ts";
import { getCapsuleInstallConfigReAdoptionContext } from "../../lib/control-api-apps.ts";
import { friendlyError } from "../../lib/error-copy.ts";
import { isImeComposing } from "../../lib/ime.ts";
import { buildReAdoptionInputs, initialReAdoptionDrafts, reAdoptionRevisionFromError, type ReAdoptionInputDraft, type ReAdoptionInputDrafts } from "../../lib/re-adoption-inputs.ts";
import { createReAdoptionPlanSubmission } from "../../lib/re-adoption-plan.ts";
import { locale, t } from "../../i18n/index.ts";

function localized(value: { readonly ja?: string; readonly en?: string } | undefined, fallback = ""): string {
  return value?.[locale()] || value?.ja || value?.en || fallback;
}

export default function AppReAdoptionInputs(props: {
  readonly capsuleId: string;
  readonly revisionPlanId: string;
  readonly principalId?: string;
  readonly busy: boolean;
  readonly onReview: (create: (isCurrent: () => boolean) => Promise<string>) => Promise<void>;
  readonly currentExecutionConsent?: (isCurrent: () => boolean) => Promise<Pick<CreateGitRevisionPlanRequest,
    "customerExecutionConsent" | "operatorRevisionReview">>;
  readonly onChanged: () => void;
}): JSX.Element {
  const [context, setContext] = createSignal<CapsuleInstallConfigReAdoptionInputContext>();
  const [drafts, setDrafts] = createSignal<ReAdoptionInputDrafts>({});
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
  onCleanup(() => { alive = false; });
  const scope = () => [props.capsuleId, props.revisionPlanId, props.principalId] as const;
  const inScope = (held: ReturnType<typeof scope>) => alive && scope().every((value, index) => value === held[index]);
  const [contextScope, setContextScope] = createSignal<ReturnType<typeof scope>>();
  createEffect(on(() => JSON.stringify(scope()), () => {
    readToken += 1;
    setContext(undefined);
    setContextScope(undefined);
    setDrafts({});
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
      const next = await getCapsuleInstallConfigReAdoptionContext(held[0], held[1], { isCurrent: isCurrentRead });
      if (!isCurrentRead()) return;
      setContext(next);
      setContextScope(held);
      setDrafts(initialReAdoptionDrafts(next));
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
    if (error() === t("app.reAdoption.invalid")) setError(undefined);
  };
  const submit = async () => {
    const current = currentContext();
    if (!current || props.busy || reading() || submitting()) return;
    const answer = buildReAdoptionInputs(current, drafts());
    if (!answer.ok) {
      const nextErrors: Record<string, "missing" | "invalid"> = {};
      for (const name of answer.missing) nextErrors[name] = "missing";
      for (const name of answer.invalid) if (!(name in nextErrors)) nextErrors[name] = "invalid";
      setFieldErrors(nextErrors);
      setError(t("app.reAdoption.invalid"));
      const firstInvalidName = current.variables.find(variable => variable.name in nextErrors)?.name;
      if (firstInvalidName && formRef) {
        const fieldEl = Array.from(formRef.querySelectorAll<HTMLElement>("[data-re-adoption-field]"))
          .find(el => el.dataset.reAdoptionField === firstInvalidName);
        const target =
          fieldEl?.querySelector<HTMLElement>("input:not([disabled]), textarea:not([disabled])") ??
          fieldEl?.querySelector<HTMLElement>("select:not([disabled])");
        target?.focus();
      }
      return;
    }
    setFieldErrors({});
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
              baseInstallConfigId: current.baseInstallConfigId,
              sourceSnapshotId: current.sourceSnapshotId,
              reason: "Review declared target user inputs",
              reviewedUserVariables: answer.variables,
              expected: { authorityGuard: current.authorityGuard },
            },
          }, isCurrentSubmit, props.currentExecutionConsent
            ? async () => {
              try {
                return await props.currentExecutionConsent!(isCurrentSubmit);
              } catch (cause) {
                // No request has been sent. Keep the answers editable when
                // the person declines or the reviewed price has changed.
                if (isCurrentSubmit()) setOperation(undefined);
                throw cause;
              }
            } : undefined);
          setOperation(pending);
        }
        try {
          const planId = await pending.submit();
          if (isCurrentSubmit()) {
            setCompletedPlanId(pending.completedPlanId() ?? planId);
            setError(undefined);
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
      });
    } finally {
      if (inScope(held) && readToken === submitToken) setSubmitting(false);
    }
  };
  return (
    <div class="ap-subsection" data-testid="app-target-inputs">
      <h3>{t("app.reAdoption.title")}</h3>
      <p class="ap-muted">{t("app.reAdoption.hint")}</p>
      <Button
        type="button"
        variant="secondary"
        disabled={!canRead() && !reading()}
        busy={reading()}
        onClick={() => void read()}
      >
        {currentContext() ? t("app.reAdoption.reread") : t("app.reAdoption.read")}
      </Button>
      <Show when={error()}>{message => <p class="wa-error" role="alert">{message()}</p>}</Show>
      <Show when={currentContext()}>{current => (
        <form
          ref={formRef}
          onKeyDown={(event) => {
            if (event.key === "Enter" && isImeComposing(event)) event.preventDefault();
          }}
          onSubmit={event => { event.preventDefault(); void submit(); }}
        >
          <p><code>{current().targetRef}</code> <code>{current().resolvedCommit}</code></p>
          <p class="ap-muted">{t("app.reAdoption.replacement")}</p>
          <Show when={current().blockedReason} fallback={
            <For each={current().variables}>{variable => {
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
            }}</For>
          }><p class="wa-error" role="alert">{t("app.reAdoption.blocked")}</p></Show>
          <Show when={locked()}><p role="status">{t("app.reAdoption.pending")}</p></Show>
          <Button
            type="submit"
            variant="primary"
            busy={submitting()}
            disabled={(props.busy && !submitting()) || reading() || Boolean(current().blockedReason) || Boolean(completedPlanId())}
          >
            {locked() ? t("app.reAdoption.resume") : t("app.reAdoption.review")}
          </Button>
        </form>
      )}</Show>
    </div>
  );
}
