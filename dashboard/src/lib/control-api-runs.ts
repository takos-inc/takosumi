/**
 * Control-plane Runs, RunGroups, Logs, Cost, Plan/Apply, and Approval/Cancel APIs.
 *
 * Pure re-export barrel over `control-api-runs-read.ts` (read/stream surfaces
 * for RunView) and `control-api-runs-manage.ts` (mutations, pagination,
 * RunGroup) so cold `/runs/:id` visits never pull mutation/group helpers.
 */

export {
  CAPSULE_RUN_PAGE_MAX,
  getRun,
  getRunCostInfo,
  getRunLogs,
  getRunWithOptions,
  listPlanApplyRuns,
  listPlanApplyRunsWithDeadline,
  matchesReviewedApplyRun,
  openRunStream,
  type ApplyReviewRun,
  type CapsuleRunPage,
} from "./control-api-runs-read.ts";

export {
  approveRun,
  cancelRun,
  createApplyRun,
  destroyPlanCapsule,
  getRunGroup,
  listCapsuleRuns,
  listRuns,
  planCapsule,
} from "./control-api-runs-manage.ts";
