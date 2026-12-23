/** The whole calculation: from events and files to each account's lifetime total and one tree per pool. */
import { zeroAddress } from "viem";
import type { Address } from "viem";

import type { BuilderMoney, BuilderPeriod } from "./builder.ts";
import { builderPeriod, sum } from "./builder.ts";
import type { Calendar } from "./calendar.ts";
import { formatTime } from "./calendar.ts";
import type { PayoutEvent, PoolName } from "./events.ts";
import type { Dormancy, Hold, Payroll } from "./files.ts";
import { networkShares } from "./network.ts";
import { countDays } from "./registry.ts";
import type { PoolTree } from "./tree.ts";
import { buildTree } from "./tree.ts";

export type NetworkPeriod = {
  income: bigint;
  accounts: { account: Address; days: number; share: bigint }[];
};
export type PeriodResult = { period: number; network: NetworkPeriod; builder: BuilderPeriod };

export type AccountTotal = {
  account: Address;
  /** Lifetime earnings by the rules. */
  earned: bigint;
  claimed: bigint;
  /** What goes in the tree: never below `claimed`. */
  cumulative: bigint;
  /** Claimed but not earned: comes out of the account's next payouts. */
  toRecover: bigint;
};
export type PoolResult = {
  received: bigint;
  claimed: bigint;
  total: bigint;
  /** What the Safe must add before the contract accepts this total. */
  topUpNeeded: bigint;
  accounts: AccountTotal[];
  /** Undefined if nobody has ever earned anything from the pool and no root is on-chain: then the Safe posts nothing. */
  tree: PoolTree | undefined;
};
export type Payout = { periods: PeriodResult[]; pools: Record<PoolName, PoolResult> };

export function computePayout(
  events: PayoutEvent[],
  payroll: Payroll,
  dormancy: Dormancy,
  calendar: Calendar,
  period: number,
): Payout {
  const income = incomePerPeriod(events, calendar, period);
  const days = countDays(events, dormancy, calendar, period);
  const earned = { network: new Map<Address, bigint>(), builder: new Map<Address, bigint>() };

  const periods: PeriodResult[] = [];
  let left: BuilderMoney = { fromClients: 0n, topUps: 0n };
  income.forEach(({ network, builder }, i) => {
    const counted = days[i] ?? new Map<Address, number>();
    const accounts = [...networkShares(network, counted)].map(([account, share]) => ({
      account,
      days: counted.get(account) ?? 0,
      share,
    }));
    const money = { fromClients: left.fromClients + builder.fromClients, topUps: left.topUps + builder.topUps };
    const paid = builderPeriod(money, payroll, calendar, i + 1);
    left = { fromClients: paid.left, topUps: paid.topUpsLeft };
    periods.push({ period: i + 1, network: { income: network, accounts }, builder: paid });
    for (const a of accounts) add(earned.network, a.account, a.share);
    for (const p of paid.people) add(earned.builder, p.account, p.regular + p.bonus);
  });

  return {
    periods,
    pools: {
      network: poolResult("network", events, earned.network, calendar.endTime(period)),
      builder: poolResult("builder", events, earned.builder, calendar.endTime(period)),
    },
  };
}

/** What the Safe can add to the Builder Pool now, and what each part is for. */
export type BuilderTopUp = {
  /** Undefined unless overpaid accounts leave the pool short. Then the contract refuses the root until this is added. */
  overpaid: { amount: bigint; hold: Hold } | undefined;
  /** What more it takes to pay regular pay in full, for each period that has no root yet. */
  regularPay: { period: number; amount: bigint }[];
};

/**
 * A top-up made now pays the regular pay of periods without a root first, oldest first. So money for overpaid accounts
 * must also be held in the payroll file; otherwise the Safe would have to fund the whole payroll before any of it
 * covers them. The part for regular pay is found by adding what is missing and calculating again until nothing is:
 * filling one period moves its rounding remainder, which can change the next one by a few base units.
 */
export function builderTopUp(
  events: PayoutEvent[],
  payroll: Payroll,
  dormancy: Dormancy,
  calendar: Calendar,
  period: number,
  now: number,
): BuilderTopUp {
  const closed = closedThrough(events, calendar);
  const compute = (amount: bigint, hold: Hold | undefined) => {
    const topUp: PayoutEvent = { time: now, name: "topUp", pool: "builder", amount };
    const file = hold === undefined ? payroll : { ...payroll, heldForOverpaid: holdFrom(payroll, hold) };
    return computePayout([...events, topUp], file, dormancy, calendar, period);
  };

  let overpaid: BuilderTopUp["overpaid"];
  let result = compute(0n, undefined);
  if (result.pools.builder.topUpNeeded > 0n) {
    // Hold all that is still to be recovered. Client money can't stand in for it: the next period spends that.
    const toRecover = sum(result.pools.builder.accounts.map((a) => a.toRecover));
    // Top-ups already in the pool count towards it. But if regular pay fell short, all that is left besides held money
    // is a rounding remainder, and holding that would lower someone's pay by a base unit.
    const open = result.periods.slice(closed);
    const short = open.some((p) => p.builder.shortfall > 0n);
    const inPool = (short ? open[0]?.builder.held : result.periods.at(-1)?.builder.topUpsLeft) ?? 0n;
    overpaid = { amount: toRecover - inPool, hold: { fromPeriod: closed + 1, amount: toRecover } };
    result = compute(overpaid.amount, overpaid.hold);
  }

  const regularPay = new Map<number, bigint>();
  for (let round = 0, amount = overpaid?.amount ?? 0n; ; ++round) {
    const short = result.periods.filter((p) => p.period > closed && p.builder.shortfall > 0n);
    if (short.length === 0) break;
    if (round > period) throw new Error("could not work out the top-up for regular pay");
    for (const { period: p, builder } of short) {
      regularPay.set(p, (regularPay.get(p) ?? 0n) + builder.shortfall);
      amount += builder.shortfall;
    }
    result = compute(amount, overpaid?.hold);
  }
  return { overpaid, regularPay: [...regularPay].map(([p, a]) => ({ period: p, amount: a })) };
}

/** The payroll file's holds with `hold` in place of any from its period on. */
export function holdFrom(payroll: Payroll, hold: Hold): Hold[] {
  return [...payroll.heldForOverpaid.filter((h) => h.fromPeriod < hold.fromPeriod), hold];
}

/** The last period the Builder Pool has a root for, or 0. */
export function closedThrough(events: PayoutEvent[], calendar: Calendar): number {
  return events.reduce(
    (last, e) =>
      e.name === "rootPosted" && e.pool === "builder" ? Math.max(last, calendar.periodOfTime(e.periodEnd) - 1) : last,
    0,
  );
}

/** What each period adds to each pool's payouts. Network Pool top-ups are not shared out in the MVP. */
function incomePerPeriod(
  events: PayoutEvent[],
  calendar: Calendar,
  periods: number,
): { network: bigint; builder: BuilderMoney }[] {
  const income = Array.from({ length: periods }, () => ({ network: 0n, builder: { fromClients: 0n, topUps: 0n } }));
  let closed = 0; // The last period the Builder Pool has a root for, so far.
  for (const event of events) {
    if (event.name === "payment") {
      const period = calendar.periodOfTime(event.time);
      if (period < 1) throw new Error(`a client paid at ${formatTime(event.time)}, before period 1 started`);
      const target = income[period - 1];
      if (target !== undefined) {
        target.network += event.networkAmount;
        target.builder.fromClients += event.builderAmount;
      }
    } else if (event.name === "topUp" && event.pool === "builder") {
      // A top-up counts for the oldest period that has ended without a root, or else for the period it arrives in.
      // Before period 1 it counts for period 1.
      const arrives = Math.max(1, calendar.periodOfTime(event.time));
      const target = income[Math.min(arrives, closed + 1) - 1];
      if (target !== undefined) target.builder.topUps += event.amount;
    } else if (event.name === "rootPosted" && event.pool === "builder") {
      closed = Math.max(closed, calendar.periodOfTime(event.periodEnd) - 1);
    }
  }
  return income;
}

function poolResult(
  pool: PoolName,
  events: PayoutEvent[],
  earned: ReadonlyMap<Address, bigint>,
  periodEnd: number,
): PoolResult {
  let received = 0n;
  const claims = new Map<Address, bigint>();
  for (const event of events) {
    if (event.name === "payment") received += pool === "network" ? event.networkAmount : event.builderAmount;
    else if (event.name === "topUp" && event.pool === pool) received += event.amount;
    else if (event.name === "claimed" && event.pool === pool) claims.set(event.account, event.cumulative);
  }

  const accounts = [...new Set([...earned.keys(), ...claims.keys()])]
    .toSorted((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1))
    .map((account) => {
      const e = earned.get(account) ?? 0n;
      const c = claims.get(account) ?? 0n;
      const toRecover = c > e ? c - e : 0n;
      return { account, earned: e, claimed: c, cumulative: e + toRecover, toRecover };
    })
    .filter((a) => a.cumulative > 0n);
  const total = sum(accounts.map((a) => a.cumulative));
  return {
    received,
    claimed: sum(claims.values()),
    total,
    topUpNeeded: total > received ? total - received : 0n,
    accounts,
    tree: poolTree(pool, events, accounts, total, periodEnd),
  };
}

function poolTree(
  pool: PoolName,
  events: PayoutEvent[],
  accounts: AccountTotal[],
  total: bigint,
  periodEnd: number,
): PoolTree | undefined {
  if (accounts.length > 0) return buildTree(pool, accounts, total, periodEnd);
  // A correction left nobody with anything, but the root on-chain still lets people claim. The contract refuses an empty
  // root, so this one holds a single leaf that nobody can use: the zero address, with nothing to claim.
  const replaces = events.some((e) => e.name === "rootPosted" && e.pool === pool);
  return replaces ? buildTree(pool, [{ account: zeroAddress, cumulative: 0n }], 0n, periodEnd) : undefined;
}

function add(totals: Map<Address, bigint>, account: Address, amount: bigint): void {
  totals.set(account, (totals.get(account) ?? 0n) + amount);
}
