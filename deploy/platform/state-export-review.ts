import { DurableObject } from "cloudflare:workers";
import { createStateExportConsentStore, validateStateExportConsent } from "../../worker/src/state-export-consent.ts";
import type { StateExportConsent } from "../../worker/src/owned-state-export.ts";
import { stableStringify } from "../../core/shared/runtime/digest.ts";

type Review = { status: "pending" | "approved"; consent: StateExportConsent };
type Storage = Parameters<typeof createStateExportConsentStore>[0];
interface ReviewStorage extends Storage {
  get<T>(key: string): Promise<T | undefined>;
  setAlarm(at: number): Promise<void>;
  deleteAll(): Promise<void>;
}

/** Dedicated object for one target, account and app. Never share its storage with other roles. */
export class StateExportReviewObject extends DurableObject {
  readonly #ctx: { blockConcurrencyWhile<T>(run: () => Promise<T>): Promise<T> };
  readonly #storage: ReviewStorage;
  readonly #target: string;
  readonly #decisions: ReturnType<typeof createStateExportConsentStore>;
  constructor(ctx: { storage: ReviewStorage; blockConcurrencyWhile<T>(run: () => Promise<T>): Promise<T> }, env: { TAKOSUMI_STATE_EXPORT_TARGET: string }) {
    super(ctx, env);
    this.#ctx = ctx;
    this.#storage = ctx.storage;
    this.#target = env.TAKOSUMI_STATE_EXPORT_TARGET;
    this.#decisions = createStateExportConsentStore(ctx.storage, this.#target);
  }
  fetch() { return new Response(null, { status: 404 }); }

  async review(value: StateExportConsent) {
    const ref = value.approval.approvalRef;
    validateStateExportConsent(value, ref, this.#target);
    const until = Date.parse(value.approval.expiresAt);
    if (until > Date.now() + 300_000) throw new Error("invalid review lifetime");
    return this.#storage.transaction(async tx => {
      const previous = await tx.get<number>("deadline");
      if (previous && previous > Date.now()) return false;
      validateStateExportConsent(value, ref, this.#target);
      // Commit cleanup with the review. A conflicting request cannot move the alarm.
      if (!("setAlarm" in tx) || typeof tx.setAlarm !== "function") throw new Error("review cleanup unavailable");
      await tx.setAlarm(until);
      await tx.put("deadline", until);
      await tx.put<Review>("review", { status: "pending", consent: value });
      return true;
    });
  }
  async current() {
    const review = await this.#storage.get<Review>("review");
    if (!review || Date.parse(review.consent.approval.expiresAt) <= Date.now()) return null;
    if (review.status === "approved" && !await this.readCurrentConsent(review.consent.approval.approvalRef, this.#target)) return null;
    return review;
  }
  async approve(value: StateExportConsent) {
    return this.#storage.transaction(async tx => {
      const row = await tx.get<Review>("review");
      if (row?.status !== "pending" || stableStringify(row.consent) !== stableStringify(value)) return false;
      const decisions = createStateExportConsentStore({ transaction: fn => fn(tx) }, this.#target);
      await decisions.recordConfirmedConsent(value);
      await tx.put<Review>("review", { status: "approved", consent: value });
      return true;
    });
  }
  async cancel(value: StateExportConsent) { return this.#finish(value, false); }
  async release(value: StateExportConsent) { return this.#finish(value, true); }
  async #finish(value: StateExportConsent, release: boolean) {
    return this.#storage.transaction(async tx => {
      const row = await tx.get<Review>("review");
      if (!row || stableStringify(row.consent) !== stableStringify(value)) return false;
      if (row.status === "approved") {
        const decisions = createStateExportConsentStore({ transaction: fn => fn(tx) }, this.#target);
        if (!(release ? await decisions.release(value) : await decisions.revoke(value))) return false;
      } else if (release) return false;
      await tx.delete("review");
      await tx.delete("deadline");
      return true;
    });
  }
  async readCurrentConsent(ref: string, target: string) { return this.#decisions.readCurrentConsent(ref, target); }
  async alarm() {
    await this.#ctx.blockConcurrencyWhile(async () => {
      const deadline = await this.#storage.get<number>("deadline");
      if (deadline && deadline > Date.now()) await this.#storage.setAlarm(deadline);
      else await this.#storage.deleteAll();
    });
  }
}
