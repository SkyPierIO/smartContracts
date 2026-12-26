/** What changed since the previous payout, from the folder that payout wrote. */
import { getAddress } from "viem";
import type { Address, Hex } from "viem";

import type { PostedRoot } from "./chain.ts";
import type { PoolName } from "./events.ts";
import type { Payout } from "./payout.ts";

/** A payout folder's files, as text. */
export type Previous = { result: string; config: string; payroll: string; dormancy: string };

/** The parts of an earlier result.json this script reads. Amounts are text there. */
type EarlierResult = {
  pools: Record<PoolName, { tree?: { root: Hex; totalCumulative: string; periodEnd: number }; accounts: { account: Address; cumulative: string }[] }>;
  periods: {
    period: number;
    network: { accounts: { account: Address; share: string }[] };
    builder: { people: { account: Address; regular: string; bonus: string }[] };
  }[];
};

/** The parts of a payroll file that are compared here. */
type PayrollFile = {
  baseRates: unknown[];
  heldForOverpaid?: unknown[];
  people: { accounts: { account: string }[] }[];
};

export type Changes = {
  /** What the previous payout said to post, to compare with what is on-chain. */
  toPost: Record<PoolName, PostedRoot | undefined>;
  files: string[];
  /** The last period the previous payout covered. */
  coveredThrough: number;
  /** Every wallet in the previous payroll file. */
  staffAccounts: Address[];
  /** Amounts for periods that were already paid and are now different. */
  pastAmounts: { pool: PoolName; period: number; account: Address; before: bigint; now: bigint }[];
  /**
   * Accounts that can still claim more under the previous root than under the new one. The new amount is never below
   * what an account has claimed, so a lower amount means it hasn't claimed all of the old one.
   */
  lowered: { pool: PoolName; account: Address; before: bigint; now: bigint }[];
};

export function changesSince(previous: Previous, payout: Payout, files: Omit<Previous, "result">): Changes {
  const earlier = JSON.parse(previous.result) as EarlierResult;
  const pools = ["network", "builder"] as const;
  const toPost = (pool: PoolName) => {
    const tree = earlier.pools[pool].tree;
    return tree && { root: tree.root, total: BigInt(tree.totalCumulative), periodEnd: tree.periodEnd };
  };
  return {
    toPost: { network: toPost("network"), builder: toPost("builder") },
    files: [
      ...configChanges(previous.config, files.config),
      ...payrollChanges(previous.payroll, files.payroll),
      ...dormancyChanges(previous.dormancy, files.dormancy),
    ],
    coveredThrough: Math.max(...earlier.periods.map((p) => p.period)),
    staffAccounts: (JSON.parse(previous.payroll) as PayrollFile).people.flatMap((p) =>
      p.accounts.map((a) => getAddress(a.account)),
    ),
    pastAmounts: pools.flatMap((pool) =>
      earlier.periods.flatMap(({ period }) => {
        const before = amounts(earlier.periods, pool, period);
        const now = amounts(payout.periods, pool, period);
        return union(before, now)
          .map((account) => ({
            pool,
            period,
            account,
            before: before.get(account) ?? 0n,
            now: now.get(account) ?? 0n,
          }))
          .filter((c) => c.before !== c.now);
      }),
    ),
    lowered: pools.flatMap((pool) =>
      earlier.pools[pool].accounts
        .map(({ account, cumulative }) => ({
          pool,
          account,
          before: BigInt(cumulative),
          now: payout.pools[pool].accounts.find((a) => a.account === account)?.cumulative ?? 0n,
        }))
        .filter((a) => a.now < a.before),
    ),
  };
}

type Amount = string | bigint;
type PeriodAmounts = {
  period: number;
  network: { accounts: { account: Address; share: Amount }[] };
  builder: { people: { account: Address; regular: Amount; bonus: Amount }[] };
};

function amounts(periods: PeriodAmounts[], pool: PoolName, period: number): Map<Address, bigint> {
  const found = periods.find((p) => p.period === period);
  if (found === undefined) return new Map();
  return pool === "network"
    ? new Map(found.network.accounts.map((a) => [a.account, BigInt(a.share)]))
    : new Map(found.builder.people.map((p) => [p.account, BigInt(p.regular) + BigInt(p.bonus)]));
}

function configChanges(before: string, now: string): string[] {
  const a = JSON.parse(before) as Record<string, unknown>;
  const b = JSON.parse(now) as Record<string, unknown>;
  return Object.keys(b)
    // How the logs are read doesn't change what they say, and the second admin's provider may need another value.
    .filter((key) => key !== "logBlockRange" && a[key] !== b[key])
    .map((key) => `config, ${key}: ${a[key]} → ${b[key]}`);
}

function payrollChanges(before: string, now: string): string[] {
  const a = JSON.parse(before) as PayrollFile;
  const b = JSON.parse(now) as PayrollFile;
  const changes: string[] = [];
  if (JSON.stringify(a.baseRates) !== JSON.stringify(b.baseRates)) {
    changes.push(`base rates: ${JSON.stringify(a.baseRates)} → ${JSON.stringify(b.baseRates)}`);
  }
  const [wasHeld, isHeld] = [a, b].map((file) => JSON.stringify(file.heldForOverpaid ?? []));
  if (wasHeld !== isHeld) changes.push(`held for overpaid accounts: ${wasHeld} → ${isHeld}`);
  // A person is known by their first wallet, which never changes. In lower case, because the file may use either.
  const byAccount = (file: PayrollFile) => new Map(file.people.map((p) => [p.accounts[0]?.account.toLowerCase(), p]));
  const old = byAccount(a);
  const current = byAccount(b);
  for (const account of union(old, current)) {
    const was = JSON.stringify(old.get(account));
    const is = JSON.stringify(current.get(account));
    if (was === undefined) changes.push(`payroll, added: ${is}`);
    else if (is === undefined) changes.push(`payroll, removed: ${was}`);
    else if (was !== is) changes.push(`payroll, changed: ${was} → ${is}`);
  }
  return changes;
}

function dormancyChanges(before: string, now: string): string[] {
  const entries = (text: string) =>
    new Set(
      (JSON.parse(text) as { days: { nodeId: string; date: string }[] }).days.map(
        (d) => `${d.date}, node ${d.nodeId.toLowerCase()}`,
      ),
    );
  const old = entries(before);
  const current = entries(now);
  return [
    ...[...current].filter((e) => !old.has(e)).map((e) => `dormancy list, added: ${e}`),
    ...[...old].filter((e) => !current.has(e)).map((e) => `dormancy list, removed: ${e}`),
  ];
}

function union<K>(a: ReadonlyMap<K, unknown>, b: ReadonlyMap<K, unknown>): K[] {
  return [...new Set([...a.keys(), ...b.keys()])];
}
