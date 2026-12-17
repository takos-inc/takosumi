import { lazy } from "solid-js";
import type { GitInstallPlanResponse } from "takosumi-contract";
import { ensurePageMessages } from "../../i18n/index.ts";
import { routeModule } from "../../lib/route-module.ts";
import type { InstallStage } from "./install-attempt.ts";
import type { InstallMutation } from "./use-install-attempt.ts";

export interface InstallStartCandidate {
  readonly url: string;
  readonly ref: string;
  readonly sourcePath: string;
  readonly modulePath: string;
  readonly name?: string;
  readonly environment?: string;
  readonly authConnectionId?: string;
}

export interface InstallStartOptions {
  readonly fromStore: boolean;
  readonly isCurrent?: () => boolean;
  readonly autoApply?: boolean;
}

export interface InstallStartRequest {
  readonly candidate: InstallStartCandidate;
  readonly options: InstallStartOptions;
}

export interface InstallRunnerHandle {
  readonly stage: () => InstallStage;
  readonly mutating: () => InstallMutation | undefined;
  readonly error: () => string | undefined;
  readonly reviewManagement: () => boolean;
  readonly response: () => GitInstallPlanResponse | undefined;
  readonly resolvedVersion: () => { readonly tag: string; readonly commit: string } | undefined;
  readonly completed: () => boolean;
  readonly isFreshSession: () => boolean;
  readonly start: (
    candidate: InstallStartCandidate,
    options: InstallStartOptions,
  ) => Promise<void>;
}

// Preloading only fetches the attempt runner code. The active page owns
// candidate readiness and decides when an explicit Install starts an attempt.
export const InstallAttemptRunner = lazy(routeModule(
  () => import("./InstallAttemptRunner.tsx"),
  async () => {
    await Promise.all([
      ensurePageMessages("install-execution"),
      ensurePageMessages("run-review"),
      ensurePageMessages("app-phone"),
    ]);
  },
));
