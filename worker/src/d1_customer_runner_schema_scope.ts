import type { D1Database } from "./bindings.ts";
import { assertControlD1MaintenanceResultInactive, CONTROL_D1_MAINTENANCE_TABLE } from "./d1_schema_maintenance.ts";
import { verifyD1OpenTofuLedgerSchemaPredeployed } from "./d1_opentofu_store.ts";

/** The exact ledger head is part of every SQL authorization fence. A
 * compatible layout does not make two ledger versions interchangeable. */
export type CustomerRunnerSchemaHead = 83 | 84 | 85;

export function hasRunnerScopeColumn(head: CustomerRunnerSchemaHead): boolean {
  return head === 84 || head === 85;
}

/** One authority operation, one D1 object. No schema proof crosses requests or bindings. */
export interface D1CustomerRunnerSchemaScope {
  currentHead(db: D1Database): Promise<CustomerRunnerSchemaHead>;
}

async function mutableHead(db: D1Database): Promise<CustomerRunnerSchemaHead> {
  // The maintenance decision and catalog head come from the same D1 read.
  // Neither is part of the memoized, immutable structure proof.
  const result = await db.prepare(`select m.*,
    (select version from schema_migrations order by version desc limit 1) as schema_head
    from ${CONTROL_D1_MAINTENANCE_TABLE} m where m.singleton=1`)
    .all<{ schema_head: number }>();
  await assertControlD1MaintenanceResultInactive(result);
  const head = result.results?.[0]?.schema_head;
  if (head !== 83 && head !== 84 && head !== 85) throw new Error("Customer Runner schema unavailable");
  return head;
}

export function createD1CustomerRunnerSchemaScope(binding: D1Database): D1CustomerRunnerSchemaScope {
  let proof: Promise<CustomerRunnerSchemaHead> | undefined;
  return {
    async currentHead(db) {
      if (db !== binding) throw new Error("Customer Runner schema binding changed");
      try {
        const head = await mutableHead(binding);
        if (!proof) {
          const attempt = verifyD1OpenTofuLedgerSchemaPredeployed(binding).then(async () => {
            if (await mutableHead(binding) !== head) throw new Error("Customer Runner schema changed");
            return head;
          });
          proof = attempt;
        }
        const verified = await proof;
        if (verified !== head) throw new Error("Customer Runner schema changed");
        return verified;
      } catch (error) {
        proof = undefined;
        throw error;
      }
    },
  };
}
