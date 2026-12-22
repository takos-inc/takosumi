import type { CloudflareWorkerEnv } from "../bindings.ts";
import {
  createOpenTofuRunnerRelayClass,
  LocalContainerRuntime,
  type ContainerHostContext,
  type RunnerMutationAuthorityInspection,
} from "../connection_run_relay.ts";
import type { RunnerMutationAction } from "../runner_protocol.ts";

export {
  connectionRunRelay,
  localOpenTofuRunnerProxyUrl,
  minRunnerDispatchBudgetMs,
  proxyLocalOpenTofuRunnerRequest,
  readBoundedResponseBytes,
  readVerifiedTransferState,
  RUNNER_ARTIFACT_LIMIT_DEFAULTS,
  RunnerArtifactSizeLimitError,
} from "../connection_run_relay.ts";
export type {
  ContainerHostContext,
  ContainerRequestFetcher,
  RunnerArtifactKind,
  RunnerMutationAuthorityInspection,
  RunnerMutationCompletionReceipt,
} from "../connection_run_relay.ts";

type ContainerRuntimeModule = {
  readonly Container?: typeof LocalContainerRuntime;
};

async function loadContainerRuntime(): Promise<typeof LocalContainerRuntime> {
  try {
    // The real `@cloudflare/containers` Container has a workerd-typed
    // constructor (`ctx: DurableObject`) that does not structurally overlap the
    // local stub's host-context shape, so route the cast through `unknown` (the
    // module is only consumed through the narrow `ContainerRuntimeModule` view).
    const runtime =
      (await import("@cloudflare/containers")) as unknown as ContainerRuntimeModule;
    return runtime.Container ?? LocalContainerRuntime;
  } catch {
    return LocalContainerRuntime;
  }
}

const OpenTofuRunnerContainerBase = await loadContainerRuntime();
const containerRuntimeAvailable =
  OpenTofuRunnerContainerBase !== LocalContainerRuntime;

const OpenTofuRunnerRelayBase = createOpenTofuRunnerRelayClass(
  OpenTofuRunnerContainerBase,
  { containerRuntimeAvailable },
);

export class OpenTofuRunnerObject extends OpenTofuRunnerRelayBase {
  override async alarm(alarmProps?: unknown): Promise<void> {
    await super.alarm(alarmProps);
  }
}

const LocalProxyRunnerObject = createOpenTofuRunnerRelayClass(
  LocalContainerRuntime,
);

const LocalRunnerDurableObject: new (
  ctx: ContainerHostContext,
  env: CloudflareWorkerEnv,
) => object = await import("cloudflare:workers").then(
  ({ DurableObject }) => DurableObject,
  () => LocalContainerRuntime,
);

/**
 * Miniflare must not bind the Container-derived class directly: it interprets
 * that binding as a Cloudflare Container and rejects it before the local proxy
 * can run. Use the local relay implementation and workerd's DurableObject base
 * so RunOwner can inspect and adopt persisted mutation receipts by private RPC.
 */
export class LocalSubstrateOpenTofuRunnerProxyObject extends LocalRunnerDurableObject {
  readonly #delegate: InstanceType<typeof LocalProxyRunnerObject>;

  constructor(ctx: ContainerHostContext, env: CloudflareWorkerEnv) {
    if (
      env.LOCAL_SUBSTRATE_TEST_BED !== "1" ||
      !env.TAKOSUMI_LOCAL_OPENTOFU_RUNNER_URL?.trim()
    ) {
      throw new Error(
        "LocalSubstrateOpenTofuRunnerProxyObject is local-substrate-only",
      );
    }
    super(ctx, env);
    this.#delegate = new LocalProxyRunnerObject(ctx, env);
  }

  fetch(request: Request): Promise<Response> {
    return this.#delegate.fetch(request);
  }

  alarm(alarmProps?: unknown): Promise<void> {
    return this.#delegate.alarm(alarmProps);
  }

  inspectMutationAuthority(
    applyRunId: string,
    action: RunnerMutationAction,
  ): Promise<RunnerMutationAuthorityInspection> {
    return this.#delegate.inspectMutationAuthority(applyRunId, action);
  }

  adoptDeterminedMutation(
    applyRunId: string,
    action: RunnerMutationAction,
    allocation: Parameters<OpenTofuRunnerObject["adoptDeterminedMutation"]>[2],
  ): Promise<Response> {
    return this.#delegate.adoptDeterminedMutation(applyRunId, action, allocation);
  }
}
