/** The whole calculation: from events and files to each account's lifetime total and one tree per pool. */
import { zeroAddress } from "viem";
import type { Address } from "viem";

import type { BuilderMoney, BuilderPeriod } from "./builder.ts";
import { builderPeriod, sum } from "./builder.ts";
import type { Calendar } from "./calendar.ts";
import { formatTime } from "./calendar.ts";
import type { PayoutEvent, PoolName } from "./events.ts";
import type { Dormancy, Hold, Payroll } from "./files.ts";
import { heldIn } from "./files.ts";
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

/** Money for the Builder Pool, and the `heldForOverpaid` entry it needs. No entry if the payroll file is right already. */
export type TopUp = { amount: bigint; hold: Hold | undefined };

/** What the Safe can add to the Builder Pool now. The two are alternatives: `regularPay` includes `overpaid`. */
export type BuilderTopUp = {
  /** Holds exactly what is still to be recovered, and changes nobody's pay. Undefined if the pool and the file do so already. */
  overpaid: TopUp | undefined;
  /** Pays regular pay in full in every period without a root. Undefined if none is short. `parts` is what each needs. */
  regularPay: (TopUp & { parts: { period: number; amount: bigint }[] }) | undefined;
};

/**
 * A top-up made now pays the regular pay of periods without a root first, oldest first. So money for overpaid accounts
 * must also be held in the payroll file; otherwise the Safe would have to fund the whole payroll before any of it
 * covers them. Full regular pay can itself recover some of what was overpaid, so then less has to be held.
 */
export function builderTopUp(
  events: PayoutEvent[],
  payroll: Payroll,
  dormancy: Dormancy,
  calendar: Calendar,
  period: number,
  now: number,
): BuilderTopUp {
  const first = closedThrough(events, calendar) + 1; // The first period without a root.
  const toRecover = ({ pools }: Payout) => sum(pools.builder.accounts.map((a) => a.toRecover));
  const topUp = (amount: bigint, held: bigint): TopUp => {
    const isHeld = payroll.heldForOverpaid.every((h) => h.fromPeriod < first || h.amount === held);
    return { amount, hold: isHeld && heldIn(payroll, first) === held ? undefined : { fromPeriod: first, amount: held } };
  };

  const result = computePayout(events, payroll, dormancy, calendar, period);
  // Top-ups left in the pool count, also those that arrived after `period`. Client money can't stand in for them, because
  // the next period spends it.
  const later = first > period ? sum(incomePerPeriod(events, calendar, first).slice(period).map((i) => i.builder.topUps)) : 0n;
  const inPool = (result.periods.at(-1)?.builder.topUpsLeft ?? 0n) + later;
  const compute = (held: bigint, amount: bigint) => {
    const added: PayoutEvent = { time: now, name: "topUp", pool: "builder", amount };
    const file = { ...payroll, heldForOverpaid: holdFrom(payroll, { fromPeriod: first, amount: held }) };
    return computePayout([...events, added], file, dormancy, calendar, period);
  };
  const open = result.periods.slice(first - 1);
  const short = open.some((p) => p.builder.shortfall > 0n);
  const excess = toRecover(result);
  let held = excess;
  if (short && excess <= inPool && open.some((p) => heldIn(payroll, p.period) > excess)) {
    // Money held for longer than needed is free for regular pay. That also pays the overpaid accounts, so then even less
    // has to be held. Look for the amount where both agree; otherwise every run would ask for a slightly lower one.
    let tooLow = -1n;
    while (held - tooLow > 1n) {
      const middle = (held + tooLow) / 2n;
      if (toRecover(compute(middle, 0n)) <= middle) held = middle;
      else tooLow = middle;
    }
  }
  const cover = topUp(excess > inPool ? excess - inPool : 0n, held);
  const overpaid = cover.amount > 0n || cover.hold !== undefined ? cover : undefined;
  if (!short) return { overpaid, regularPay: undefined };

  // With all the pay these periods owe added and nothing held, everyone is paid in full. That shows what full pay takes.
  const added = sum(open.map((p) => p.builder.owed));
  const full = compute(0n, added);
  const paid = full.periods.slice(first - 1);
  const stillToRecover = toRecover(full);
  // The top-ups there already cover overpaid accounts first, then the oldest period.
  const before = (paid.at(-1)?.builder.topUpsLeft ?? 0n) + sum(paid.map((p) => p.builder.topUpsUsed)) - added;
  let spare = before - stillToRecover;
  let amount = spare < 0n ? -spare : 0n;
  const parts: { period: number; amount: bigint }[] = [];
  for (const { period: p, builder } of paid) {
    const free = spare > 0n ? spare : 0n;
    if (builder.topUpsUsed > free) parts.push({ period: p, amount: builder.topUpsUsed - free });
    spare = free - builder.topUpsUsed;
  }
  amount += sum(parts.map((p) => p.amount));
  return { overpaid, regularPay: { ...topUp(amount, stillToRecover), parts } };
}

/** The payroll file's holds with `hold` in place of any from its period on. */
export function holdFrom(payroll: Payroll, hold: Hold): Hold[] {
  return [...payroll.heldForOverpaid.filter((h) => h.fromPeriod < hold.fromPeriod), hold];
}

/** The last period the Builder Pool has a root for, or 0. */
export function closedThrough(events: PayoutEvent[], calendar: Calendar): number {
  return events.reduce(
    (last, e) => (e.name === "rootPosted" && e.pool === "builder" ? Math.max(last, coveredBy(e, calendar)) : last),
    0,
  );
}

/**
 * The last period a root covers. The Safe types the period end by hand, and the contract accepts any time. One that isn't
 * the end of a period stands for the period it falls in, or for the last one that was over when the root was posted.
 */
function coveredBy({ time, periodEnd }: { time: number; periodEnd: number }, calendar: Calendar): number {
  return Math.min(calendar.periodOfTime(periodEnd - 1), calendar.periodOfTime(time) - 1);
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
      closed = Math.max(closed, coveredBy(event, calendar));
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
