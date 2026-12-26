/** Shared test data. Period 1 starts on Monday 2027-01-04. Day 1 is the first day of a period. */
import { getAddress } from "viem";
import type { Address, Hex } from "viem";

import { Calendar, DAY_SECONDS, formatDay } from "../src/calendar.ts";
import type { PayoutEvent, PoolName } from "../src/events.ts";
import { parseDormancy, parsePayroll } from "../src/files.ts";
import { computePayout } from "../src/payout.ts";

export const calendar = new Calendar("2027-01-04");
const address = (byte: string): Address => getAddress(`0x${byte.repeat(20)}`);
export const ANA = address("a1");
export const BEN = address("b2");
export const CAM = address("c3");
export const node = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;

/** A whole number of USDC in base units. */
export const USDC = (whole: number): bigint => BigInt(whole) * 1_000_000n;

/** The Unix time `seconds` into day `day` (1 to 14) of `period`. */
export const at = (period: number, day: number, seconds = 43_200): number =>
  calendar.startTime(period) + (day - 1) * DAY_SECONDS + seconds;

/** The date of day `day` of `period`. */
export const date = (period: number, day: number): string => formatDay(calendar.startDay(period) + day - 1);

/** Approves `operator`, with one validated node from `time` on. */
export const activeFrom = (time: number, operator: Address, nodeId: Hex): PayoutEvent[] => [
  { time, name: "operatorApproved", operator },
  ...nodeFrom(time, operator, nodeId),
];

/** Another validated node, for an operator who is approved already. */
export const nodeFrom = (time: number, operator: Address, nodeId: Hex): PayoutEvent[] => [
  { time, name: "nodeRegistered", nodeId, operator },
  { time, name: "nodeValidated", nodeId },
];

export const payment = (time: number, networkAmount: bigint, builderAmount = 0n): PayoutEvent => ({
  time,
  name: "payment",
  networkAmount,
  builderAmount,
});
export const topUp = (time: number, pool: PoolName, amount: bigint): PayoutEvent => ({
  time,
  name: "topUp",
  pool,
  amount,
});
export const posted = (time: number, pool: PoolName, period: number, total = 0n): PayoutEvent => ({
  time,
  name: "rootPosted",
  pool,
  root: node(1),
  total,
  periodEnd: calendar.endTime(period),
});
export const claimed = (time: number, pool: PoolName, account: Address, cumulative: bigint): PayoutEvent => ({
  time,
  name: "claimed",
  pool,
  account,
  amount: cumulative,
  cumulative,
});

export type TestPerson = {
  account?: Address;
  accounts?: { fromPeriod: number; account: string }[];
  startDate?: string;
  terms?: { fromPeriod: number; level: string; workClass: string }[];
  level?: string;
  workClass?: string;
  departure?: { date: string; type: string };
};

export type TestHold = { fromPeriod: number; usdc: string };

/**
 * A payroll file's text. Unless the test says otherwise, people have one wallet and start on 2026-06-01 as Full Time at
 * level 1.000.
 */
export const payrollText = (
  people: TestPerson[],
  baseRates = [{ fromPeriod: 1, usdcPerHour: "20" }],
  heldForOverpaid: TestHold[] | undefined = undefined,
): string =>
  JSON.stringify({
    heldForOverpaid,
    format: "skypier-payroll-1",
    baseRates,
    people: people.map(({ account, level = "1.000", workClass = "Full Time", ...p }) => ({
      accounts: [{ fromPeriod: 1, account }],
      startDate: "2026-06-01",
      terms: [{ fromPeriod: 1, level, workClass }],
      ...p,
    })),
  });

export const dormancyText = (days: { nodeId: Hex; date: string }[]): string =>
  JSON.stringify({ format: "skypier-dormancy-1", days });

/** Runs the whole calculation the way the command does, from file texts and events. Events may be in any order. */
export const run = (
  period: number,
  events: PayoutEvent[],
  { people = [] as TestPerson[], dormant = [] as { nodeId: Hex; date: string }[], baseRates = undefined as
    | { fromPeriod: number; usdcPerHour: string }[]
    | undefined, held = undefined as TestHold[] | undefined } = {},
) =>
  computePayout(
    events.toSorted((a, b) => a.time - b.time),
    parsePayroll(payrollText(people, baseRates, held), calendar),
    parseDormancy(dormancyText(dormant)),
    calendar,
    period,
  );

/** Earnings per account in one period of a run. */
export const network = (payout: ReturnType<typeof run>, period: number) =>
  Object.fromEntries((payout.periods[period - 1]?.network.accounts ?? []).map((a) => [a.account, a.share]));
export const builder = (payout: ReturnType<typeof run>, period: number) =>
  Object.fromEntries((payout.periods[period - 1]?.builder.people ?? []).map((p) => [p.account, [p.regular, p.bonus]]));

/** A small seeded generator (mulberry32), so a failure can be repeated from its seed. */
export function random(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (max: number) => Math.floor(next() * max);
  const pick = <T>(list: readonly T[]): T => list[int(list.length)] as T;
  return { int, pick, chance: (p: number) => next() < p };
}
