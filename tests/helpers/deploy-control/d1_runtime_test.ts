import { expect, test } from "bun:test";
import { isolatedD1Runtime } from "./d1_runtime.ts";
import { workerdD1Database, workerdD1Module } from "./workerd_d1.ts";

test("workerd fixtures using one binding identity have separate D1 data and idempotent disposal", async () => {
  const open = () => isolatedD1Runtime({
    compatibilityDate: "2026-07-17",
    cf: false,
    modules: [workerdD1Module("isolated-control.mjs")],
    d1Databases: { CONTROL: "same-logical-name" },
  });
  const left = await open();
  try {
    const right = await open();
    try {
      const a = workerdD1Database(left);
      const b = workerdD1Database(right);
      for (const [db, value] of [[a, "first"], [b, "second"]] as const) {
        await db.prepare("CREATE TABLE probe(id INTEGER PRIMARY KEY, value TEXT)").run();
        await db.prepare("INSERT INTO probe VALUES (1, ?)").bind(value).run();
      }
      expect(await a.prepare("SELECT value FROM probe WHERE id=1").first("value")).toBe("first");
      expect(await b.prepare("SELECT value FROM probe WHERE id=1").first("value")).toBe("second");
    } finally {
      await Promise.all([right.dispose(), right.dispose()]);
    }
    expect(await workerdD1Database(left).prepare("SELECT count(*) AS n FROM probe").first("n")).toBe(1);
  } finally {
    await left.dispose();
  }
});
