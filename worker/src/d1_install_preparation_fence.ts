import {
  GIT_INSTALL_ATTEMPT_IDLE_TTL_MS,
  GIT_INSTALL_PLAN_RECONCILE_LEASE_MS,
} from "../../core/domains/install-plans/store.ts";

/**
 * Polling advances the coordinator generation while a Run is starting, for an
 * install and for a revision (an update of an installed app).
 * Compare all other fields, including the phase, exact consent, source,
 * snapshot and bindings. A refreshed idle expiry never extends the original
 * admission or lease, and only an install without an app refreshes it: any
 * other expiry, or its absence, is compared exactly. The first source or Plan
 * receipt can only name this same Run.
 * The diagnostic is a note for display: a poll that could not confirm its step
 * stores one and the next poll clears it. Ending the plan changes the phase.
 *
 * "apply" is only for an update's Apply that read the plan while it was still
 * planning. A poll may hold that plan, or settle it once: it then names the
 * applied Plan, moves the phase to reviewable and stamps completedAt.
 *
 * Both the one-use INSERT and later checks use this predicate in the same
 * statement as the lease, registration, Workspace and Run predicates.
 * The caller joins git_install_plans g and runs r.
 */
export function installPreparationMatches(
  parameter: "?18" | "?24" | "?",
  phase: "source_sync" | "compatibility_check" | "plan" | "apply",
  operation: "install" | "revision" = "install",
): string {
  const unsettled = phase === "apply";
  const receipt = { source_sync: "$.sourceSyncRunId", compatibility_check: undefined,
    plan: "$.planRunId", apply: "$.planRunId" }[phase];
  const runId = unsettled ? "json_extract(r.run_json,'$.planRunId')" : "r.id";
  const refreshesExpiry = operation === "install" && phase !== "plan" && !unsettled;
  const fields = "'$.generation','$.updatedAt','$.diagnostic'" + (refreshesExpiry ? ",'$.expiresAt'" : "") +
    (unsettled ? ",'$.phase','$.completedAt'" : "") + (receipt ? `,'${receipt}'` : "");
  // A completed poll refreshes idle expiry. Its successor moves updated_at
  // first and carries the preceding expiry until completion. Only a live,
  // correctly bounded reconcile lease may explain that intermediate pair.
  const idleCeiling = `strftime('%Y-%m-%dT%H:%M:%fZ',g.updated_at,'+${GIT_INSTALL_ATTEMPT_IDLE_TTL_MS / 1000} seconds')`;
  const leaseEnd = `strftime('%Y-%m-%dT%H:%M:%fZ',g.updated_at,'+${GIT_INSTALL_PLAN_RECONCILE_LEASE_MS / 1000} seconds')`;
  return `exists (select 1 from (select ${parameter} as prior)
    where json_extract(g.record_json,'$.phase')=g.phase
      ${receipt ? `and (json_type(g.record_json,'${receipt}') is null
        or json_extract(g.record_json,'${receipt}')=${runId})
      and (json_type(prior,'${receipt}') is null
        or (json_extract(prior,'${receipt}')=${runId}
          and json_extract(g.record_json,'${receipt}')=${runId}))` : ""}
      and (g.record_json=prior or (
        ${unsettled ? `json_extract(prior,'$.phase')='planning' and json_type(prior,'$.completedAt') is null
        and ((g.phase='planning' and json_type(g.record_json,'$.completedAt') is null)
          or (g.phase='reviewable' and json_extract(g.record_json,'$.planRunId')=${runId}
            and json_extract(g.record_json,'$.completedAt')>=json_extract(prior,'$.updatedAt')
            and json_extract(g.record_json,'$.completedAt')<=g.updated_at)) and` : ""}
        json_type(prior,'$.generation') in ('integer','real')
        and json_extract(prior,'$.generation')=cast(json_extract(prior,'$.generation') as integer)
        and json_extract(prior,'$.generation')>0
        and typeof(g.generation)='integer' and json_type(g.record_json,'$.generation') in ('integer','real')
        and json_extract(g.record_json,'$.generation')=g.generation
        and g.generation>=json_extract(prior,'$.generation')
        and json_extract(g.record_json,'$.updatedAt')=g.updated_at
        and g.updated_at>=json_extract(prior,'$.updatedAt')
        and (${phase === "plan" || unsettled ? "json_type(prior,'$.expiresAt') is null or " : ""}json_extract(prior,'$.expiresAt')>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        and (json_extract(g.record_json,'$.expiresAt') is json_extract(prior,'$.expiresAt')
          or (json_extract(g.record_json,'$.expiresAt')>=json_extract(prior,'$.expiresAt')
            and (json_extract(g.record_json,'$.expiresAt')=${idleCeiling}
              or (g.generation>json_extract(prior,'$.generation')
                and typeof(g.reconcile_lease_token)='text' and length(g.reconcile_lease_token)>0
                and g.reconcile_lease_expires_at=${leaseEnd}
                and g.reconcile_lease_expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
                and json_extract(g.record_json,'$.expiresAt')<${idleCeiling}))))
        and json_remove(g.record_json,${fields})=json_remove(prior,${fields})
      )))`;
}
