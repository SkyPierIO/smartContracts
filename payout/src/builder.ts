/** The Builder Pool's payments for one period: regular pay first, then bonuses (spec §4, "Builder Pool order"). */
import type { Address } from "viem";

import type { Calendar } from "./calendar.ts";
import { PERIOD_DAYS } from "./calendar.ts";
import type { Payroll, Person, Term, WorkClass } from "./files.ts";
import { heldIn, inForce } from "./files.ts";

/** Paid days in a full period. */
const WORK_DAYS: Record<WorkClass, bigint> = { "Full Time": 9n, "Full Time Flex": 7n, "Part Time": 5n };
const HOURS_PER_DAY = 8n;
const LEVEL_SCALE = 1000n;
/** 78 weeks of pay after a layoff, counted from the day after the departure date. */
const LAYOFF_DAYS = 546;

export type PersonPay = { account: Address; owed: bigint; regular: bigint; bonus: bigint };
/** The pool's money for a period. Top-ups are kept apart because they pay regular pay only, never bonuses. */
export type BuilderMoney = { fromClients: bigint; topUps: bigint };
export type BuilderPeriod = {
  /** What the pool can pay with: the period's income and top-ups, plus what earlier periods left, less `held`. */
  available: bigint;
  /** Top-ups held for overpaid accounts, as the payroll file says. They pay nobody. */
  held: bigint;
  /** All regular pay owed. */
  owed: bigint;
  /** What is missing to pay it in full. */
  shortfall: bigint;
  people: PersonPay[];
  /** Client money that stays in the pool for the next period. */
  left: bigint;
  topUpsUsed: bigint;
  /** Top-ups not spent, including `held`. */
  topUpsLeft: bigint;
};

/**
 * Regular pay uses client money first, then top-ups that aren't held for overpaid accounts. Bonuses share only the
 * client money that is left. If top-ups paid bonuses too, one that covers an overpaid account would be paid out again
 * and never close the gap.
 *
 * Rounding: regular pay is one division per person, rounded down. In a shortfall each person gets
 * owed × available ÷ all owed, rounded down. A bonus is the pot × weight ÷ all weights, rounded down. What rounding
 * leaves of a shortfall stays in the pool and pays nobody later. If the next period could spend it, one more base unit
 * from an outsider could shift it and lower someone's total.
 */
export function builderPeriod(
  { fromClients, topUps }: BuilderMoney,
  payroll: Payroll,
  calendar: Calendar,
  period: number,
): BuilderPeriod {
  const { perHour } = inForce(payroll.baseRates, period);
  const rows = payroll.people.flatMap((person) => {
    const covered = daysIn(calendar, period, person.startDay, lastPaidDay(person));
    if (covered === 0) return [];
    const term = inForce(person.terms, period);
    return [
      {
        account: inForce(person.accounts, period).account,
        owed: regularPay(perHour, term, covered),
        weight: bonusWeight(term, bonusDays(person, calendar, period)),
      },
    ];
  });
  const reserve = heldIn(payroll, period);
  const held = topUps < reserve ? topUps : reserve;
  const available = fromClients + topUps - held;
  const owed = sum(rows.map((r) => r.owed));
  const shortfall = owed > available ? owed - available : 0n;
  const pot = fromClients > owed ? fromClients - owed : 0n;
  const totalWeight = sum(rows.map((r) => r.weight));

  const people = rows.map(({ account, owed: due, weight }) => ({
    account,
    owed: due,
    regular: shortfall > 0n ? (due * available) / owed : due,
    bonus: totalWeight > 0n ? (pot * weight) / totalWeight : 0n,
  }));
  if (shortfall > 0n) {
    return { available, held, owed, shortfall, people, left: 0n, topUpsUsed: topUps - held, topUpsLeft: held };
  }
  const paid = sum(people.map((p) => p.regular + p.bonus));
  const topUpsUsed = paid > fromClients ? paid - fromClients : 0n;
  const left = fromClients - (paid - topUpsUsed);
  return { available, held, owed, shortfall, people, left, topUpsUsed, topUpsLeft: topUps - topUpsUsed };
}

/** Base rate × 8 hours × level × days per period × calendar days covered ÷ 14. */
function regularPay(perHour: bigint, term: Term, covered: number): bigint {
  return (
    (perHour * HOURS_PER_DAY * term.levelMilli * WORK_DAYS[term.workClass] * BigInt(covered)) /
    (LEVEL_SCALE * BigInt(PERIOD_DAYS))
  );
}

/** Infinity for someone who is still here. */
export function lastPaidDay({ departure }: Person): number {
  if (departure === undefined) return Infinity;
  return departure.type === "layoff" ? departure.day + LAYOFF_DAYS : departure.day;
}

/**
 * Level × days per period × calendar days employed. The spec's ÷ 9 and ÷ 14 are the same for everyone, so they cancel
 * out when the weight is divided by the total weight.
 */
function bonusWeight(term: Term, employed: number): bigint {
  return term.levelMilli * WORK_DAYS[term.workClass] * BigInt(employed);
}

/**
 * Days that count towards a bonus. Someone who leaves voluntarily or is dismissed gets no bonus for the period they
 * leave in (Decision log, 2026-12-22). Someone laid off keeps the days they were employed. After a layoff only badges
 * count, and the MVP has none.
 */
function bonusDays(person: Person, calendar: Calendar, period: number): number {
  const { departure, startDay } = person;
  const hasLeft = departure !== undefined && departure.day <= calendar.lastDay(period);
  if (hasLeft && departure.type !== "layoff") return 0;
  return daysIn(calendar, period, startDay, departure?.day ?? Infinity);
}

/** Calendar days of `period` from `first` to `last`, both included. */
function daysIn(calendar: Calendar, period: number, first: number, last: number): number {
  const from = Math.max(first, calendar.startDay(period));
  const to = Math.min(last, calendar.lastDay(period));
  return Math.max(0, to - from + 1);
}

export function sum(values: Iterable<bigint>): bigint {
  let total = 0n;
  for (const v of values) total += v;
  return total;
}
