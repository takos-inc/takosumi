import type { InstallConfig } from "../../contract/install-configs.ts";
import { installExperienceOidcClient } from "../../contract/install-experience.ts";
import type { CapsuleUpdateHold } from "../../core/domains/deploy-control/capsule_update_hold.ts";

/**
 * Yurucommu and Yurumeet bind their Takosumi accounts to one sign-in issuer
 * from Core 4.3.1 (migration 0043). A database whose accounts are older has no
 * binding, and the new version then refuses every Takosumi sign-in, the
 * owner's included, until the database owner records the original issuer.
 *
 * Takosumi cannot record it. Its OIDC client row proves the issuer registered
 * now, not the issuer of every account already in that database: the row can
 * be younger than the accounts, and older rows were backfilled with a default.
 * So an update from a version without the binding waits.
 */
const REPOSITORY =
  /(?:^|[/@.])github\.com[/:](?:takos-inc|tako0614)\/(yurucommu|yurumeet)(?:\.git)?\/*$/iu;

/** Every release that creates the binding with the first account.
 * Add each new release and keep the old ones. A commit that is not listed
 * counts as unbound when an app runs it. */
export const issuerBindingReleases: ReadonlySet<string> = new Set([
  "03b3a849ee2a9c9795e1874b9586e7e0f8bbff2f", // Yurucommu v2.5.6 candidate
  "2f82d1cc218198ecba5c205c24d8997d8bc3ed59", // Yurucommu v2.5.6
  "3754d9a152420ef997f1d38374acb4ab52b2542d", // Yurumeet v0.2.3
  "cc8e3c310c54f98af313eaee075460ab6204d5c2", // Yurucommu v2.5.7
  "20f65d1f2bd11b4f179e21050cccc932ef49c32f", // Yurumeet v0.2.4
  "bd5712db311acfc237fcf9878cd58ae63f202a71", // Yurucommu v2.5.8
  "a1054810b844a657d1248ba190661af7074a38e6", // Yurumeet v0.2.5
  "ce9a7f791758bed76ba0084c13ced3eb2a7f41e6", // Yurucommu v2.5.9
  "b9e56f0be7e2b2e6b9c9d046c3f1d70c978496ed", // Yurumeet v0.2.6
  "bf6a1ff46ae4f769e351c87e578635628686ee3a", // Yurucommu v2.5.10
  "df5e369f3c568f020a11fcbfbf03a7e9074c2121", // Yurumeet v0.2.7
  "4427eb516be973e526f038b2a922c54556dfa603", // Yurucommu v2.5.11
  "25993805bfb765652915fcdef64a0b89032103b0", // Yurumeet v0.2.8
  "8c8271e52505b0092b997db01d1d0538b993c2dc", // Yurucommu v2.5.12
  "c2e2cd058f9a82f7dc610d0ab7365d977e71ca35", // Yurumeet v0.2.9
  "1a3c882b0f89b0751669576fdd8645f87c31eec4", // Yurucommu v2.5.13
  "83b7e99a9e3df0c0d93c2d8578b7c1e0427fb7aa", // Yurumeet v0.2.10
]);

/** Releases installable with Takosumi before the binding. This list is closed. */
const unboundReleases: ReadonlySet<string> = new Set([
  "f3bffba8a863f86c7e6b2d2c2fa6344d0036d8e0", // Yurucommu v2.1.2
  "88c672f1fd5fa65d24377dc74fec00664e444b2e", // Yurucommu v2.1.3
  "90b0da9a075ba19f54927ce4c8e216c0da89ad49", // Yurucommu v2.1.4
  "3a62adf2767824159935de3fff6331b5d222ed8b", // Yurucommu v2.1.5
  "ab0089c47827383c6ef2014def5bbef3be01bbc7", // Yurucommu v2.1.6
  "421417c7f32cf31b58b71dc5413ddaa7ef7df4cc", // Yurucommu v2.1.7
  "c2f6e50747f8bc2a3c4e80305c04b78aea1b505b", // Yurucommu v2.1.8
  "a09496f214a8579593b5b99b570fd3ed1d1cdb01", // Yurucommu v2.1.9
  "a17e4f883cb9ba79e6d0650b497d8d97453c698f", // Yurucommu v2.1.10
  "3eb2c47552a4cc5fe9a49b4c2b215b0ee9fbb06e", // Yurucommu v2.2.0
  "a9de4a6b448d22dd54a9e3614b5b93b409cdd618", // Yurucommu v2.3.0
  "7ba69b5bc3a4fefd0837bf56df661531f6bd4e4a", // Yurucommu v2.4.0
  "c9ee25d67a6404648d2f4d91558d8938a0bd7b5b", // Yurucommu v2.4.1
  "2d2d079110797664f4890fe741fb154a1ccd5ed8", // Yurucommu v2.5.0
  "05e72a3ac0e071188f06387ef57ecd4b3d378ab1", // Yurucommu v2.5.1
  "999d8f093838d00b1e5c71b250a18e3ecafa7126", // Yurucommu v2.5.2
  "16b2a98b65bb086dadeb5b82a0b63c158e41b9ad", // Yurucommu v2.5.3
  "745e47d45839f6860de061ac8872c11280f4d59b", // Yurucommu v2.5.4
  "8513ad78a68121133497050c492db1e0f8457985", // Yurucommu v2.5.5
  "95f0e30c6a340e3947c5865fc12eefb537b8cbd3", // Yurumeet v0.2.0
  "ba5e57767be22de356deabea916f052791194490", // Yurumeet v0.2.1
  "a171874aebbb00dcd0c363a1001ba94a93f541b1", // Yurumeet v0.2.2
]);

export interface SignInIssuerUpdateHoldAccounts {
  findOidcClientForCapsule(capsuleId: string): unknown | Promise<unknown>;
}

export function createSignInIssuerUpdateHold(input: {
  readonly accounts?: SignInIssuerUpdateHoldAccounts;
}): CapsuleUpdateHold {
  return async ({ capsule, installConfig, sourceUrl, targetCommit, currentCommit }) => {
    if (!REPOSITORY.test(sourceUrl.trim())) return false;
    const target = targetCommit.toLowerCase();
    if (unboundReleases.has(target)) return false;
    const current = (await currentCommit())?.toLowerCase();
    if (current !== undefined && (current === target || issuerBindingReleases.has(current))) return false;
    return configuresTakosumiSignIn(installConfig) ||
      Boolean(await input.accounts?.findOidcClientForCapsule(capsule.id));
  };
}

/** Password-only installs have no Takosumi accounts to lock out. */
function configuresTakosumiSignIn(config: InstallConfig): boolean {
  return installExperienceOidcClient(config.installExperience) !== undefined ||
    config.runtimeBindingMaterialization?.oidcClient !== undefined ||
    Object.entries(config.variableMapping).some(([name, value]) =>
      /^(?:takosumi_accounts|oidc)_/iu.test(name) && value !== undefined && value !== null && value !== "");
}
