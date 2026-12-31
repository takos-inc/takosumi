import type { Capsule } from "takosumi-contract/capsules";
import type { InstallConfig } from "takosumi-contract/install-configs";
import {
  CAPSULE_SOURCE_REVISION_LINEAGE_MISMATCH_REASON,
  getCapsuleAdoptedSourceSnapshot,
  type CapsuleSourceRevisionReader,
} from "./capsule_source_revision.ts";
import { OpenTofuControllerError, structuredErrorReason } from "./errors.ts";

/** `details.reason` and revision diagnostic code of a held version change. */
export const CAPSULE_UPDATE_HELD_REASON = "capsule_update_held";
export const CAPSULE_UPDATE_HELD_MESSAGE =
  "This version change is on hold because it could stop the app's users from signing in. The app was not changed.";

/** One version change of an app that already has applied state. */
export interface CapsuleVersionChange {
  readonly capsule: Capsule;
  readonly installConfig: InstallConfig;
  readonly sourceUrl: string;
  readonly targetCommit: string;
  /** The commit the app runs, or undefined when its lineage cannot prove one. */
  readonly currentCommit: () => Promise<string | undefined>;
}

/**
 * Private host decision: whether this version change must wait. The host knows
 * which releases need a step Takosumi cannot do for the owner; Core only asks
 * before it plans or applies the change.
 */
export type CapsuleUpdateHold = (change: CapsuleVersionChange) => Promise<boolean>;

export async function isCapsuleVersionChangeHeld(
  store: CapsuleSourceRevisionReader,
  hold: CapsuleUpdateHold | undefined,
  change: Omit<CapsuleVersionChange, "currentCommit">,
): Promise<boolean> {
  // An app without applied state has no data an update could lock away.
  if (!hold || !change.capsule.currentStateVersionId) return false;
  return await hold({
    ...change,
    currentCommit: async () => {
      try {
        return (await getCapsuleAdoptedSourceSnapshot(store, change.capsule))?.resolvedCommit;
      } catch (error) {
        if (structuredErrorReason(error) === CAPSULE_SOURCE_REVISION_LINEAGE_MISMATCH_REASON) return undefined;
        throw error;
      }
    },
  });
}

export async function assertCapsuleVersionChangeNotHeld(
  ...args: Parameters<typeof isCapsuleVersionChangeHeld>
): Promise<void> {
  if (await isCapsuleVersionChangeHeld(...args)) {
    throw new OpenTofuControllerError("failed_precondition", CAPSULE_UPDATE_HELD_MESSAGE,
      { reason: CAPSULE_UPDATE_HELD_REASON });
  }
}
