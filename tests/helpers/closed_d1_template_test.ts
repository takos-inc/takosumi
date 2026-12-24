import { expect, test } from "bun:test";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { closedD1Template, createD1TestDirectory, disposeD1TestDirectory, withD1Cleanup } from "./closed_d1_template.ts";

test("native fixture cleanup covers failed startup and removes files after failed disposal", async () => {
  const cold = await createD1TestDirectory("unstarted");
  await disposeD1TestDirectory(cold, undefined);
  await expect(readdir(cold)).rejects.toMatchObject({ code: "ENOENT" });

  const open = await createD1TestDirectory("dispose-failure");
  await writeFile(join(open, "probe"), "live");
  const failure = new Error("failed workerd disposal");
  await expect(disposeD1TestDirectory(open, {
    async dispose() {
      expect(await readFile(join(open, "probe"), "utf8")).toBe("live");
      throw failure;
    },
  })).rejects.toBe(failure);
  await expect(readdir(open)).rejects.toMatchObject({ code: "ENOENT" });
});

test("a rejected D1 schema is discarded and the next callers get separate closed copies", async () => {
  const sources: string[] = [];
  const template = closedD1Template("copy-failure", async (directory) => {
    sources.push(directory);
    await mkdir(join(directory, "d1"));
    await writeFile(join(directory, "d1", "schema"), "clean");
    await writeFile(join(directory, "not-d1"), "outside");
    if (sources.length === 1) throw new Error("interrupted setup");
    return "prepared";
  });
  await expect(template.open()).rejects.toThrow("interrupted setup");
  expect(sources).toHaveLength(1);
  await expect(readdir(sources[0]!)).rejects.toMatchObject({ code: "ENOENT" });
  const copies = await Promise.allSettled([template.open(), template.open()]);
  try {
    const [a, b] = copies.map((entry) => {
      if (entry.status === "rejected") throw entry.reason;
      return entry.value;
    });
    if (!a || !b) throw new Error("Missing D1 copies");
    expect(a.value).toBe("prepared");
    expect(sources).toHaveLength(3);
    expect(a.directory).not.toBe(b.directory);
    expect(await readdir(a.directory)).toEqual(["d1"]);
    await writeFile(join(a.directory, "d1", "schema"), "changed");
    const later = await template.open();
    try {
      expect(sources).toHaveLength(3);
      expect(await readFile(join(later.directory, "d1", "schema"), "utf8")).toBe("clean");
    } finally {
      await later.close();
    }
    await template.close();
    for (const source of sources) {
      await expect(readdir(source)).rejects.toMatchObject({ code: "ENOENT" });
    }
    await expect(template.open()).rejects.toThrow("D1 template closed");
    expect(await readFile(join(b.directory, "d1", "schema"), "utf8")).toBe("clean");
  } finally {
    await Promise.all([template.close(), ...copies.map((entry) =>
      entry.status === "fulfilled" ? entry.value.close() : undefined
    )]);
  }
});

test("closing the D1 template waits for an already requested copy", async () => {
  const ready = Promise.withResolvers<void>();
  const template = closedD1Template("copy-close", async (directory) => {
    await ready.promise;
    await mkdir(join(directory, "d1"));
    await writeFile(join(directory, "d1", "schema"), "complete");
  });
  const opening = template.open();
  const closing = template.close();
  ready.resolve();
  const copy = await opening;
  try {
    await closing;
    expect(await readFile(join(copy.directory, "d1", "schema"), "utf8")).toBe("complete");
  } finally {
    await copy.close();
  }
});

test("D1 setup still reports its cause when disposal fails", async () => {
  const failure = new Error("setup");
  const disposal = new Error("dispose");
  const result = await withD1Cleanup(
    async () => { throw failure; },
    async () => { throw disposal; },
  ).catch((error: unknown) => error);
  expect(result).toBeInstanceOf(AggregateError);
  if (!(result instanceof AggregateError)) throw result;
  expect(result.cause).toBe(failure);
  expect(result.errors).toEqual([failure, disposal]);
});

test("a stalled D1 setup cannot pass a late rejection to the next case", async () => {
  const entered = Promise.withResolvers<void>();
  const fail = Promise.withResolvers<void>();
  let attempts = 0;
  const template = closedD1Template("timeout", async (directory) => {
    if (++attempts === 1) {
      entered.resolve();
      await fail.promise;
      throw new Error("abandoned setup");
    }
    await mkdir(join(directory, "d1"));
    await writeFile(join(directory, "d1", "database"), "closed");
  });
  const abandoned = template.open();
  await entered.promise;
  const subsequent = template.open();
  fail.resolve();
  const copies = await Promise.allSettled([abandoned, subsequent]);
  try {
    expect(copies.map((copy) => copy.status)).toEqual(["rejected", "fulfilled"]);
    expect(attempts).toBe(2);
  } finally {
    await Promise.all([template.close(), ...copies.map((entry) =>
      entry.status === "fulfilled" ? entry.value.close() : undefined
    )]);
  }
});
