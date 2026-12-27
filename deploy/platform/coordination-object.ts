import { DurableObject } from "cloudflare:workers";
import {
  INSTALL_OWNER_PREFIX, installPreparationOwner,
  type PreparationStorage, type PreparationWork,
} from "./install-preparation.ts";
import { CoordinationObject as LeaseCoordinator } from "../../worker/src/durable/CoordinationObject.ts";
import { advancePlatformInstallPreparation, type CloudflareWorkerEnv } from "./worker.ts";
import { composeTakoserverHostedWorkerEnv } from "./takoserver_hosted_worker.ts";

type CoordinationState = ConstructorParameters<typeof LeaseCoordinator>[0] & {
  readonly id: { readonly name?: string; equals(id: unknown): boolean };
  readonly storage: PreparationStorage;
};

/**
 * Keep the existing lease group's HTTP API and alarm. A different, reserved
 * object name per new install has only two private RPCs and its own alarm.
 * Neither role can schedule or read the other's work.
 */
export class CoordinationObject extends DurableObject<CloudflareWorkerEnv> {
  readonly #leases: LeaseCoordinator;
  readonly #preparation: ReturnType<typeof installPreparationOwner> | undefined;

  constructor(ctx: CoordinationState, env: CloudflareWorkerEnv) {
    super(ctx, env);
    this.#leases = new LeaseCoordinator(ctx, env);
    if (ctx.id.name?.startsWith(INSTALL_OWNER_PREFIX)) {
      this.#preparation = installPreparationOwner(
        ctx.storage, env.TAKOSUMI_SHARED_AUTH_ORIGIN ?? "",
        id => ctx.id.equals(env.COORDINATION.idFromName(INSTALL_OWNER_PREFIX + id)),
        async (work, deadline) =>
          advancePlatformInstallPreparation(composeTakoserverHostedWorkerEnv(env), work, deadline),
      );
    }
  }

  fetch(request: Request): Promise<Response> {
    if (this.#preparation) return Promise.resolve(new Response(null, { status: 404 }));
    return this.#leases.fetch(request);
  }

  async startReviewedInstall(work: PreparationWork) {
    if (!this.#preparation) return "unknown" as const;
    return this.#preparation.start(work);
  }

  async readReviewedInstall(installPlanId: string, subject: string) {
    if (!this.#preparation) return "unknown" as const;
    return this.#preparation.status(installPlanId, subject);
  }

  async alarm(): Promise<void> {
    if (this.#preparation) return this.#preparation.alarm();
    return this.#leases.alarm();
  }
}
