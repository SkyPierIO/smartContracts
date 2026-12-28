/** The whole calculation: from events and files to each account's lifetime total and one tree per pool. */
import { formatUnits, zeroAddress } from "viem";
import type { Address } from "viem";

import type { BuilderMoney, BuilderPeriod } from "./builder.ts";
import { builderPeriod, sum } from "./builder.ts";
import type { Calendar } from "./calendar.ts";
import { DAY_SECONDS, PERIOD_DAYS, formatTime } from "./calendar.ts";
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
export type Cover = TopUp & {
  /** The file holds too little of the top-ups that are there, so the next period would spend what covers overpaid accounts. */
  tooLow: boolean;
  /** How much more regular pay the new entry pays, if the file holds too much. */
  morePay: bigint;
};

/** What the Safe can add to the Builder Pool now. The two are alternatives: `regularPay` includes `overpaid`. */
export type BuilderTopUp = {
  /** Covers overpaid accounts without lowering anyone's pay. Undefined if the pool and the file do so already. */
  overpaid: Cover | undefined;
  /** Pays regular pay in full in every period without a root. Undefined if none is short. `parts` is what each needs. */
  regularPay: (TopUp & { parts: { period: number; amount: bigint }[] }) | undefined;
};

/** Less than this isn't worth another run. Otherwise a tiny top-up from anyone would ask for one. */
const CENT = 10_000n;

/**
 * A top-up made now pays the regular pay of periods without a root first, oldest first. So money for overpaid accounts
 * must also be held in the payroll file; otherwise the Safe would have to fund the whole payroll before any of it
 * covers them.
 *
 * The amounts don't count on what rounding leaves in the pool. One more base unit from anyone can turn such a remainder
 * into pay, and the contract would then refuse the root.
 *
 * Lines that `checkHolds` refuses give wrong advice here.
 */
export function builderTopUp(
  events: PayoutEvent[],
  payroll: Payroll,
  dormancy: Dormancy,
  calendar: Calendar,
  period: number,
  now: number,
  worthARun = CENT,
): BuilderTopUp {
  const first = closedThrough(events, calendar) + 1; // The first period without a root.
  const compute = (held: bigint, amount: bigint) => {
    const added: PayoutEvent = { time: now, name: "topUp", pool: "builder", amount };
    const file = { ...payroll, heldForOverpaid: holdFrom(payroll, { fromPeriod: first, amount: held }) };
    return computePayout([...events, added], file, dormancy, calendar, period);
  };
  // What arrived for later periods: client money belongs to them, top-ups can still be held.
  const later = incomePerPeriod(events, calendar, Math.max(first, calendar.periodOfTime(now)))
    .slice(period)
    .map((i) => i.builder);
  const openPeriods = ({ periods }: Payout) => periods.slice(first - 1).map((p) => p.builder);
  const isShort = (payout: Payout) => openPeriods(payout).some((p) => p.shortfall > 0n);
  const earned = ({ pools }: Payout) => sum(pools.builder.accounts.map((a) => a.earned));
  const toRecover = ({ pools }: Payout) => sum(pools.builder.accounts.map((a) => a.toRecover));
  const topUpsLeft = ({ periods }: Payout) =>
    (periods.at(-1)?.builder.topUpsLeft ?? 0n) + sum(later.map((l) => l.topUps));
  /** How much more all lifetime totals, and the client money the next period spends, are than the pool has received. */
  const gap = ({ periods, pools: { builder } }: Payout) =>
    builder.total + (periods.at(-1)?.builder.left ?? 0n) + sum(later.map((l) => l.fromClients)) - builder.received;
  const next = heldIn(payroll, period + 1);
  const small = worthARun + BigInt(payroll.people.length * period); // A unit per person and period can be rounding.
  const tooLittleHeld = (payout: Payout) => topUpsLeft(payout) + gap(payout) - next >= small;
  const topUp = (amount: bigint, held: bigint): TopUp => {
    const isHeld = payroll.heldForOverpaid.every((h) => h.fromPeriod < first || h.amount === held);
    return { amount, hold: isHeld && heldIn(payroll, first) === held ? undefined : { fromPeriod: first, amount: held } };
  };

  const result = computePayout(events, payroll, dormancy, calendar, period);
  const isWrong = gap(result) > 0n || tooLittleHeld(result);
  const excess = toRecover(result);
  const missing = gap(result) > 0n ? excess - topUpsLeft(result) : 0n;

  let overpaid: BuilderTopUp["overpaid"];
  if (isWrong) overpaid = { ...topUp(missing, excess), tooLow: min(excess, topUpsLeft(result)) - next >= small, morePay: 0n };
  if (isShort(result)) {
    // Holding less pays people more, and never less, so the gap only grows. Look for the least that leaves none. Everyone
    // who isn't overpaid can still get one base unit more per period from someone else's top-up, so leave room for that.
    const room = (payout: Payout) => {
      const over = new Set(payout.pools.builder.accounts.filter((a) => a.toRecover > 0n).map((a) => a.account));
      return BigInt(openPeriods(payout).flatMap((p) => p.people).filter((p) => !over.has(p.account)).length);
    };
    const highest = heldIn(payroll, period); // Lines never fall between open periods.
    const start = isWrong ? excess : min(highest, topUpsLeft(compute(highest, 0n)));
    const enough = (h: bigint) => {
      const payout = compute(h, missing);
      return gap(payout) + room(payout) <= 0n;
    };
    // If nobody is overpaid any more once all is freed, nothing has to be held.
    const least = toRecover(compute(0n, missing)) === 0n ? 0n : lowest(-1n, start, enough);
    const best = compute(least, missing);
    if (earned(best) - earned(result) >= worthARun) {
      const rounded = min(start, ((least + worthARun - 1n) / worthARun) * worthARun);
      const held = isShort(best) ? rounded : max(least, toRecover(best));
      overpaid = { ...topUp(missing, held), tooLow: missing === 0n && held - next >= small, morePay: earned(compute(held, missing)) - earned(result) };
    }
  }
  // Nothing to gain now, but a line that is too high would also swallow a later top-up for regular pay.
  if (overpaid === undefined && next - excess >= small) {
    const lowersAll = openPeriods(result).every((_, i) => heldIn(payroll, first + i) >= excess);
    overpaid = { amount: 0n, hold: { fromPeriod: lowersAll ? first : period + 1, amount: excess }, tooLow: false, morePay: 0n };
  }
  if (!isShort(result)) return { overpaid, regularPay: undefined };

  // With all the pay these periods owe added and nothing held, everyone is paid in full. That shows what full pay takes.
  const added = sum(openPeriods(result).map((p) => p.owed));
  const full = compute(0n, added);
  const stillToRecover = toRecover(full);
  // The top-ups there already cover overpaid accounts first, then the oldest period.
  const before = topUpsLeft(full) + sum(openPeriods(full).map((p) => p.topUpsUsed)) - added;
  let spare = max(0n, before - stillToRecover);
  const parts: { period: number; amount: bigint }[] = [];
  openPeriods(full).forEach(({ topUpsUsed }, i) => {
    if (topUpsUsed > spare) parts.push({ period: first + i, amount: topUpsUsed - spare });
    spare = max(0n, spare - topUpsUsed);
  });
  const amount = max(0n, stillToRecover - before) + sum(parts.map((p) => p.amount));
  return { overpaid, regularPay: { ...topUp(amount, stillToRecover), parts } };
}

/** The lowest number above `below` that is good. `from` is good, and so is every number between it and the lowest. */
function lowest(below: bigint, from: bigint, good: (n: bigint) => boolean): bigint {
  while (from - below > 1n) {
    const middle = (from + below) / 2n;
    if (good(middle)) from = middle;
    else below = middle;
  }
  return from;
}

const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);
const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);

/** The payroll file's holds with `hold` in place of any from its period on. */
export function holdFrom(payroll: Payroll, hold: Hold): Hold[] {
  return [...payroll.heldForOverpaid.filter((h) => h.fromPeriod < hold.fromPeriod), hold];
}

/**
 * Stops at `heldForOverpaid` lines that can only be a mistake. `posted` is the payroll file that the root on-chain was made
 * with, if that is known.
 *
 * Holding more in a period that has a root would lower pay that was posted. So would holding less, if a later period has
 * a root too: that one may have paid out the money. In the last period with a root, holding less corrects a mistake. Lines
 * that fall between two periods without a root would keep money from the first and give it to the second, though the oldest
 * period is paid first.
 */
export function checkHolds(payroll: Payroll, posted: Payroll | undefined, closed: number, period: number): void {
  for (let p = 1; p <= period; ++p) {
    const held = heldIn(payroll, p);
    const before = p <= closed ? heldIn(posted ?? payroll, p) : heldIn(payroll, p - 1);
    if (held > before ? p <= closed : held < before && p < closed) {
      throw new Error(
        `payroll: heldForOverpaid is ${formatUnits(held, 6)} for period ${p}, but was ${formatUnits(before, 6)} when its root was ` +
          `posted. That can lower pay that was already posted. Leave period ${p} as it was, and start the new line at ` +
          `period ${closed + 1}`,
      );
    }
    if (p > closed + 1 && held < before) {
      throw new Error(
        `payroll: heldForOverpaid falls from ${formatUnits(before, 6)} to ${formatUnits(held, 6)} in period ${p}, but period ` +
          `${p - 1} has no root yet. Use one amount from period ${closed + 1} on, the highest one. The report says if it can be lower`,
      );
    }
  }
}

/** The last period a pool has a root for, or 0. */
export function closedThrough(events: PayoutEvent[], calendar: Calendar, pool: PoolName = "builder"): number {
  return events.reduce(
    (last, e) => (e.name === "rootPosted" && e.pool === pool ? Math.max(last, coveredBy(e, calendar)) : last),
    0,
  );
}

export type Overpaid = {
  pool: PoolName;
  account: Address;
  claimed: bigint;
  /** What the pay it claimed is worth now. */
  earned: bigint;
  /** What this payout takes out of the account's other pay. With `toRecover`, all that it has claimed too much. */
  taken: bigint;
  toRecover: bigint;
};

/** Which pay a claim was for: all of the first `periods` periods, and `rest` of the one after them. */
export type ClaimedPay = { periods: number; rest: bigint };

/**
 * Everyone who has claimed more than that pay is worth now. What is left to recover after this payout doesn't show that:
 * pay the account hasn't claimed yet, posted already or new, can cover the excess in one go.
 */
export function overpaidAccounts(
  { periods, pools }: Payout,
  claimedPay: (pool: PoolName, account: Address, claimed: bigint) => ClaimedPay,
): Overpaid[] {
  const pay = {
    network: (p: PeriodResult | undefined, account: Address) => p?.network.accounts.find((a) => a.account === account)?.share,
    builder: (p: PeriodResult | undefined, account: Address) => {
      const found = p?.builder.people.find((a) => a.account === account);
      return found && found.regular + found.bonus;
    },
  };
  return (["network", "builder"] as const).flatMap((pool) =>
    pools[pool].accounts.flatMap(({ account, claimed, toRecover }) => {
      if (claimed === 0n) return [];
      const { periods: whole, rest } = claimedPay(pool, account, claimed);
      const earned =
        sum(periods.slice(0, whole).map((p) => pay[pool](p, account) ?? 0n)) + min(rest, pay[pool](periods[whole], account) ?? 0n);
      return claimed > earned ? [{ pool, account, claimed, earned, taken: claimed - earned - toRecover, toRecover }] : [];
    }),
  );
}

/**
 * The last period a root covers. The Safe types the period end by hand, and the contract accepts any time, so a wrong one
 * stands for the nearest period end that was over when the root was posted.
 */
function coveredBy({ time, periodEnd }: { time: number; periodEnd: number }, calendar: Calendar): number {
  const nearest = Math.round((periodEnd - calendar.startTime(1)) / (PERIOD_DAYS * DAY_SECONDS));
  return Math.min(Math.max(1, nearest), calendar.periodOfTime(time) - 1);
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
