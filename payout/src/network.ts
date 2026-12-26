/** The Network Pool's shares for one period (spec §4, "Network Pool shares"). */
import type { Address } from "viem";

import { PERIOD_DAYS } from "./calendar.ts";

/**
 * One equal share per operator account with at least one counted day, times counted days ÷ 14.
 * Rounding: one division per account, rounded down. What isn't paid stays in the pool.
 */
export function networkShares(income: bigint, days: ReadonlyMap<Address, number>): Map<Address, bigint> {
  const divisor = BigInt(days.size) * BigInt(PERIOD_DAYS);
  return new Map([...days].map(([account, counted]) => [account, (income * BigInt(counted)) / divisor]));
}
