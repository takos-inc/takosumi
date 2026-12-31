import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

/**
 * Isolated incident entrypoint. It has the normal Platform export names but
 * imports none of the serving composition and requires no application binding.
 * The operator must drain in-flight work and switch every Control D1 consumer
 * before restoring D1. This module cannot stop an invocation already running
 * on the predecessor Version.
 *
 * A target retaining a [[containers]] attachment for OpenTofuRunnerObject
 * needs separate native/config qualification. This inert Durable Object does
 * not inherit Container, whose constructor can schedule work on activation.
 *
 * Do not use an in-D1 maintenance row to enter or leave this hold: Time Travel
 * restores that row along with the authorization data under investigation.
 */
const unavailable = () => new Response(null, {
  status: 503,
  headers: { "cache-control": "no-store", "retry-after": "60" },
});

function held(): never {
  throw new Error("control_recovery_hold_active");
}

export default Object.freeze({
  fetch: unavailable,
  scheduled: held,
});

class HeldEntrypoint extends WorkerEntrypoint {
  fetch(): Response { return unavailable(); }
}

export class PrivateRunnerExecutionWorker extends HeldEntrypoint {
  resumeRunnerPlan(): never { return held(); }
  readClosedRunnerRequests(): never { return held(); }
  readRunnerExecution(): never { return held(); }
}

export class PrivateRunnerObservationWorker extends HeldEntrypoint {
  readClosedRunnerRequests(): never { return held(); }
  readRunnerExecution(): never { return held(); }
}

export class PrivateWorkspaceBindingWorker extends HeldEntrypoint {
  currentWorkspace(): never { return held(); }
}

export class TakosumiRuntimeBindingMaterializerEntrypoint extends HeldEntrypoint {
  materializeRuntimeBindings(): never { return held(); }
  commitRuntimeBindings(): never { return held(); }
  rollbackRuntimeBindings(): never { return held(); }
}

/**
 * Acknowledging a due Durable Object alarm without replacing it would discard
 * pending work. A thrown alarm gets only the runtime's finite retry budget.
 * Re-arm instead, leaving the original object storage untouched for a later
 * reviewed resumption. Failure to persist the new alarm rejects this delivery.
 * A live operation may already be in flight when a Version changes, so the
 * operator must establish quiescence before activating this entrypoint. The
 * resumed owner may wait up to one more minute for its preserved alarm.
 */
type AlarmState = { readonly storage: { setAlarm(at: number): Promise<void> } };

class HeldDurableObject extends DurableObject {
  readonly #storage: { setAlarm(at: number): Promise<void> };

  constructor(ctx: AlarmState, env: unknown) {
    super(ctx, env);
    this.#storage = ctx.storage;
  }

  fetch(): Response { return unavailable(); }
  async alarm(): Promise<void> {
    await this.#storage.setAlarm(Date.now() + 60_000);
  }
}

export class CoordinationObject extends HeldDurableObject {
  startReviewedInstall(): never { return held(); }
  readReviewedInstall(): never { return held(); }
}

export class StateExportReviewObject extends HeldDurableObject {
  review(): never { return held(); }
  current(): never { return held(); }
  approve(): never { return held(); }
  cancel(): never { return held(); }
  release(): never { return held(); }
  readCurrentConsent(): never { return held(); }
}

export class OpenTofuRunOwnerObject extends HeldDurableObject {}

export class OpenTofuRunnerObject extends HeldDurableObject {
  inspectMutationAuthority(): never { return held(); }
  adoptDeterminedMutation(): never { return held(); }
}

export class LocalSubstrateOpenTofuRunnerProxyObject extends HeldDurableObject {
  inspectMutationAuthority(): never { return held(); }
  adoptDeterminedMutation(): never { return held(); }
}
