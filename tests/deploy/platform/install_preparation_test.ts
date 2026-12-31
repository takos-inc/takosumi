import { expect, test } from "bun:test";
import {
  installPreparationOwner, installPreparationPort, INSTALL_OWNER_PREFIX,
  type PreparationAdvance, type PreparationStorage, type PreparationWork,
} from "../../../deploy/platform/install-preparation.ts";
import { advancePlatformInstallPreparation } from "../../../deploy/platform/worker.ts";
import type { CloudflareWorkerEnv } from "../../../deploy/platform/worker.ts";

const origin = "https://app-staging.takosumi.com";
const id = "gip_0123456789abcdef";
const subject = "tsub_localTest";
const sid = "hsid_" + "a".repeat(43);
const created = Date.now();
const input = { installPlanId: id, requestDigest: "sha256:" + "b".repeat(64),
  createdAt: new Date(created).toISOString() };
const work: PreparationWork = { ...input, subject, sid, origin };

function fixture(advance: PreparationAdvance, matches: (candidate: string) => boolean = candidate => candidate === id) {
  let clock = created;
  let alarm = 0;
  let failCommit = false;
  let data = new Map<string, unknown>();
  const storage: PreparationStorage = {
    get: async <T>(key: string) => data.get(key) as T | undefined,
    transaction: async run => {
      const next = structuredClone(data);
      let due = alarm;
      const value = await run({
        get: async <T>(key: string) => next.get(key) as T | undefined,
        put: async (key, value) => { next.set(key, value); },
        delete: async key => next.delete(key),
        setAlarm: async at => { due = at; },
      });
      if (failCommit) {
        failCommit = false;
        throw new Error("not committed");
      }
      data = next;
      alarm = due;
      return value;
    },
  };
  const restart = () => installPreparationOwner(storage, origin, matches, advance, () => clock);
  return { restart, state: () => JSON.stringify([...data]), due: () => alarm,
    fail: () => { failCommit = true; }, tick: (time = alarm) => { clock = time; } };
}

test("the caller has a private job per install, status never starts it and an unanswered RPC stays unknown", async () => {
  const names: string[] = [];
  const starts: PreparationWork[] = [];
  let lost = false;
  const port = installPreparationPort({
    idFromName(name) { names.push(name); return name; },
    get: () => ({
      fetch: async () => { throw new Error("not HTTP"); },
      startReviewedInstall: async (row: PreparationWork) => {
        starts.push(row);
        throw new Error("lost response");
      },
      readReviewedInstall: async () => { if (lost) throw new Error("timeout"); return "active"; },
    }),
  }, origin, { subject, sid });
  expect(await port.status(id)).toBe("active");
  expect(starts).toEqual([]);
  expect(await port.start(input)).toBe("unknown");
  lost = true;
  expect(await port.status(id)).toBe("unknown");
  expect(await port.start({ ...input, installPlanId: "../other" })).toBe("unknown");
  expect(starts).toEqual([work]);
  expect(names).toEqual(Array(3).fill(INSTALL_OWNER_PREFIX + id));
});

test("the private preparation port accepts exact revision IDs without widening install IDs", async () => {
  const revisionId = `grp_${"c".repeat(16)}`;
  const names: string[] = [];
  const started: string[] = [];
  const port = installPreparationPort({
    idFromName(name) { names.push(name); return name; },
    get: () => ({
      fetch: async () => { throw new Error("not HTTP"); },
      startReviewedInstall: async row => { started.push(row.installPlanId); return "active"; },
      readReviewedInstall: async () => "active",
    }),
  }, origin, { subject, sid });
  expect(await port.start({ ...input, installPlanId: revisionId })).toBe("active");
  expect(await port.status(revisionId)).toBe("active");
  expect(await port.start({ ...input, installPlanId: `grp_${"C".repeat(16)}` })).toBe("unknown");
  expect(await port.start({ ...input, installPlanId: `gip_${"c".repeat(15)}` })).toBe("unknown");
  expect(started).toEqual([revisionId]);
  expect(names).toEqual(Array(2).fill(INSTALL_OWNER_PREFIX + revisionId));
});

test("a healthy revision preparation turn is not closed by the 35 second watchdog", async () => {
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<"finished">();
  const revisionId = `grp_${"e".repeat(16)}`;
  const revisionWork: PreparationWork = { ...work, installPlanId: revisionId };
  let calls = 0;
  const f = fixture(async () => { calls++; entered.resolve(); return held.promise; }, candidate => candidate === revisionId);
  await f.restart().start(revisionWork);
  const slow = f.restart().alarm();
  await entered.promise;
  f.tick(created + 35_001);
  await f.restart().alarm();
  expect(await f.restart().status(revisionId, subject)).toBe("active");
  expect(calls).toBe(1);
  held.resolve("finished");
  await slow;
  expect(await f.restart().status(revisionId, subject)).toBeUndefined();
  expect(f.state()).not.toContain(sid);
  expect(calls).toBe(1);
});

test("the receipt and alarm commit together and survive restart without replaying pending or closed turns", async () => {
  const jobs: PreparationWork[] = [];
  const f = fixture(async row => { jobs.push(row); return jobs.length === 1 ? "pending" : "finished"; });
  f.fail();
  await expect(f.restart().start(work)).rejects.toThrow("not committed");
  expect(f.due()).toBe(0);
  expect(await f.restart().status(id, subject)).toBeUndefined();
  expect(await f.restart().start(work)).toBe("active");
  expect(await f.restart().start(work)).toBe("active");
  expect(await f.restart().status(id, subject)).toBe("active");
  expect(await f.restart().status(id, "tsub_another")).toBe("unknown");
  expect(jobs).toHaveLength(0);
  await f.restart().alarm();
  await f.restart().alarm(); // duplicate delivery before the next turn
  expect(jobs).toEqual([work]);
  f.tick();
  await f.restart().alarm();
  expect(jobs).toEqual([work, work]);
  expect(f.state()).not.toContain(sid);
  expect(await f.restart().start(work)).toBeUndefined();
  expect(await f.restart().status(id, subject)).toBeUndefined();
  f.tick();
  await f.restart().alarm();
  expect(f.state()).toBe("[]");
  expect(await f.restart().start(work)).toBeUndefined();
});

test("a crash after dispatch cannot authorize redelivery even when the D1 lease has expired", async () => {
  let calls = 0;
  const f = fixture(async () => {
    calls++;
    f.fail(); // Dispatch returned, but the pending result failed to commit.
    return "pending";
  });
  expect(await f.restart().start(work)).toBe("active");
  await expect(f.restart().alarm()).rejects.toThrow("not committed");
  expect(calls).toBe(1);
  expect(f.due()).toBeGreaterThan(created + 30_000);
  await f.restart().alarm(); // early duplicate
  expect(await f.restart().status(id, subject)).toBe("active");
  f.tick();
  await f.restart().alarm();
  expect(await f.restart().status(id, subject)).toBe("unknown");
  expect(f.state()).not.toContain(sid);
  expect(calls).toBe(1);
});

test("a late affirmative result cannot revive a turn that timed out", async () => {
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<"pending">();
  let calls = 0;
  const f = fixture(async () => { calls++; entered.resolve(); return held.promise; });
  await f.restart().start(work);
  const slow = f.restart().alarm();
  await entered.promise;
  f.tick();
  await f.restart().alarm();
  held.resolve("pending");
  await slow;
  f.tick();
  await f.restart().alarm();
  expect(calls).toBe(1);
  expect(f.state()).toBe("[]");
});

test("wrong app, stale start, changed origin, unexpected data and live grant replacement stay out", async () => {
  const f = fixture(async () => "finished");
  for (const delta of [{ installPlanId: "gip_1111111111111111" }, { origin: "https://app.takosumi.com" },
    { requestDigest: "main" }, { sid: "invalid" }, { subject: "" }, { cookie: "not accepted" },
    { createdAt: new Date(created - 60_000).toISOString() }]) {
    expect(await f.restart().start({ ...work, ...delta })).not.toBe("active");
  }
  expect(f.state()).toBe("[]");
  await f.restart().start(work);
  const stored = f.state();
  expect(await f.restart().start({ ...work, sid: "hsid_" + "d".repeat(43) })).toBe("unknown");
  expect(f.state()).toBe(stored);
  f.tick(created + 12 * 60_000);
  await f.restart().alarm();
  expect(await f.restart().status(id, subject)).toBe("unknown");
  f.tick();
  await f.restart().alarm();
  expect(f.state()).toBe("[]");
});

test("a pause or unknown coordinator result immediately drops authority and blocks a duplicate start", async () => {
  for (const lost of [false, true]) {
    let turns = 0;
    const f = fixture(async () => {
      turns++;
      if (lost) throw new Error("lost");
      return "paused";
    });
    await f.restart().start(work);
    await f.restart().alarm();
    await f.restart().start(work);
    await f.restart().alarm();
    expect(turns).toBe(1);
    expect(f.state()).not.toContain(sid);
    expect(await f.restart().status(id, subject)).toBe(lost ? "unknown" : "paused");
    expect(await f.restart().status(id, "tsub_another")).toBe("unknown");
  }
});

test("only a current hosted grant reaches the private coordinator, which can recheck it throughout the turn", async () => {
  let revoked = false;
  let suspended = false;
  const requests: unknown[] = [];
  const env = {
    TAKOSUMI_ENVIRONMENT: "staging", TAKOSUMI_SHARED_AUTH_PROFILE: "shared-account",
    TAKOSUMI_SHARED_AUTH_ORIGIN: origin, TAKOSUMI_ACCOUNTS_ISSUER: "https://auth-staging.takos.jp",
    TAKOSUMI_SHARED_AUTH_ISSUER: "https://auth-staging.takos.jp",
    TAKOSUMI_SHARED_AUTH_CLIENT_SECRET: "fixture-rp-client-secret",
    TAKOSUMI_SHARED_AUTH_SESSION_SECRET: "fixture-session-secret-at-least-32-bytes-long",
    TAKOSUMI_FEDERATED_ASSERTION_ISSUER: {
      async isHostedGrantCurrent(ref: unknown) {
        requests.push(ref);
        return !revoked;
      },
    },
  } as unknown as CloudflareWorkerEnv;
  let commands = 0;
  const deps: NonNullable<Parameters<typeof advancePlatformInstallPreparation>[3]> = {
    store: { findAccount: async () => suspended ? { disabledAt: new Date().toISOString() } : undefined } as never,
    operations: async () => ({} as never),
    advance: async (ctx, ref) => {
      commands++;
      expect(ref).toEqual(input);
      expect(ctx.request.headers.has("cookie")).toBe(false);
      expect(ctx.request.headers.has("authorization")).toBe(false);
      expect(ctx.session).toMatchObject({ subject, requireCurrentMembership: true,
        requiredAccess: "write", credential: "session" });
      expect(ctx.session.installPreparation).toBeUndefined();
      expect(ctx.session.federatedGrantSid).toBeUndefined();
      expect(await ctx.session.reauthorizeBearer!()).toBe("current");
      revoked = true;
      expect(await ctx.session.reauthorizeBearer!()).toBe("denied");
      return "paused";
    },
  };
  const until = Date.now() + 60_000;
  expect(await advancePlatformInstallPreparation(env, work, until, deps)).toBe("paused");
  expect(commands).toBe(1);
  expect(requests).toEqual(Array(3).fill({ subject, sid }));
  expect(await advancePlatformInstallPreparation(env, work, until, deps)).toBe("paused");
  revoked = false;
  suspended = true;
  expect(await advancePlatformInstallPreparation(env, work, until, deps)).toBe("paused");
  suspended = false;
  expect(await advancePlatformInstallPreparation(env, work, Date.now(), deps)).toBe("paused");
  for (const delta of [{ TAKOSUMI_ENVIRONMENT: "production" }, { TAKOSUMI_NEXT_MANAGEMENT_AUTHORIZATION: "1" },
    { TAKOSUMI_APP_OWNERSHIP_MUTATIONS: "frozen" }, { TAKOSUMI_FEDERATED_ASSERTION_ISSUER: undefined },
    { TAKOSUMI_SHARED_AUTH_ISSUER: "https://wrong.example" }, {
      TAKOSUMI_FEDERATED_ASSERTION_ISSUER: { isHostedGrantCurrent: () => Promise.reject(new Error("offline")) },
    }]) {
    expect(await advancePlatformInstallPreparation({ ...env, ...delta } as CloudflareWorkerEnv,
      work, until, deps)).toBe("paused");
  }
  expect(commands).toBe(1);
});

test("a revision preparation dispatch uses the same rechecked grant at its exact private endpoint", async () => {
  const revisionId = `grp_${"d".repeat(16)}`;
  const revisionWork: PreparationWork = { ...work, installPlanId: revisionId };
  const env = {
    TAKOSUMI_ENVIRONMENT: "staging", TAKOSUMI_SHARED_AUTH_PROFILE: "shared-account",
    TAKOSUMI_SHARED_AUTH_ORIGIN: origin, TAKOSUMI_ACCOUNTS_ISSUER: "https://auth-staging.takos.jp",
    TAKOSUMI_SHARED_AUTH_ISSUER: "https://auth-staging.takos.jp",
    TAKOSUMI_SHARED_AUTH_CLIENT_SECRET: "fixture-rp-client-secret",
    TAKOSUMI_SHARED_AUTH_SESSION_SECRET: "fixture-session-secret-at-least-32-bytes-long",
    TAKOSUMI_FEDERATED_ASSERTION_ISSUER: { async isHostedGrantCurrent() { return true; } },
  } as unknown as CloudflareWorkerEnv;
  let calls = 0;
  const deps: NonNullable<Parameters<typeof advancePlatformInstallPreparation>[3]> = {
    store: { findAccount: async () => undefined } as never,
    operations: async () => ({} as never),
    advance: async (ctx, input) => {
      calls++;
      expect(ctx.url.href).toBe(`${origin}/api/v1/revision-plans/${revisionId}`);
      expect(ctx.request.method).toBe("POST");
      expect(ctx.request.body).toBeNull();
      expect(input).toEqual({ installPlanId: revisionId, requestDigest: work.requestDigest, createdAt: work.createdAt });
      expect(await ctx.session.reauthorizeBearer!()).toBe("current");
      return "pending";
    },
  };
  expect(await advancePlatformInstallPreparation(env, revisionWork, Date.now() + 60_000, deps)).toBe("pending");
  expect(calls).toBe(1);
});
