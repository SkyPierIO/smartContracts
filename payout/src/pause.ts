/** When a payout may only be calculated while PaymentPool is paused (spec §4, "Corrections never lower a claim"). */
import type { PostedRoot } from "./chain.ts";
import type { PoolName } from "./events.ts";
import type { Payout } from "./payout.ts";
import type { Changes } from "./previous.ts";
import { TITLES, usdc } from "./report.ts";

/**
 * Someone can claim under the root on-chain until the new one is posted. If the new one gives them less, a claim this
 * run hasn't seen would take money that others are owed, and the contract would still accept the root. Only a pause
 * rules that out. The same goes when nobody can tell, because the root on-chain isn't from the previous folder. If it is
 * already this run's own root, nothing changes for that pool.
 *
 * Returns why a pause is needed, or undefined if it isn't.
 */
export function whyPause(
  posted: Record<PoolName, PostedRoot | undefined>,
  changes: Changes | undefined,
  payout: Pick<Payout, "pools">,
): string | undefined {
  for (const pool of ["network", "builder"] as const) {
    const root = posted[pool]?.root;
    if (root === undefined) continue;
    if (changes === undefined) {
      return (
        "A root is already on-chain but no `--previous` folder was given, so nobody can tell whether this payout " +
        "lowers an amount. Give the folder that was posted last."
      );
    }
    if (root === changes.toPost[pool]?.root || root === payout.pools[pool].tree?.root) continue;
    return (
      `${TITLES[pool]}: the root on-chain (${root}) isn't the one in the \`--previous\` folder, so nobody can tell ` +
      "whether this payout lowers an amount. If this is the wrong folder, such as an earlier run for this payday that wasn't " +
      "posted, give the one that was posted last. If the Safe meant to post this folder's root and it was copied wrong or " +
      "forgotten, post its values."
    );
  }
  if (changes !== undefined && changes.lowered.length > 0) return `This payout lowers ${loweredList(changes)}.`;
  return undefined;
}

export function loweredList({ lowered }: Changes): string {
  return lowered
    .map((a) => `what ${a.account} can claim from the ${TITLES[a.pool]} in all from ${usdc(a.before)} to ${usdc(a.now)}`)
    .join("; ");
}
