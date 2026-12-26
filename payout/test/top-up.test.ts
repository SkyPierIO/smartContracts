/**
 * What the report asks the Safe to add, judged by what happens next. Amounts are a few base units, so every possible hold
 * can be tried. A step is good if the pool can still pay everyone's lifetime total after the next period has spent every
 * unit that the payroll file doesn't hold. The amounts and holds are found by trying, not by the reasoning in
 * `builderTopUp`.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Address } from "viem";

import type { PayoutEvent } from "../src/events.ts";
import type { Hold } from "../src/files.ts";
import { heldIn, parseDormancy, parsePayroll } from "../src/files.ts";
import type { Payout } from "../src/payout.ts";
import { builderTopUp, computePayout, holdFrom } from "../src/payout.ts";
import { ANA, BEN, CAM, at, calendar, claimed, date, dormancyText, payment, payrollText, posted, random, topUp } from "./helpers.ts";

const NONE = parseDormancy(dormancyText([]));
const MOST = 200; // Holds to try. Few histories have more top-ups than this.
const SEEDS = Number(process.env.TOP_UP_SEEDS ?? 100);

function history(seed: number) {
  const { int, chance, pick } = random(seed);
  const closed = int(3);
  const period = Math.max(1, closed + int(4)); // Up to three periods without a root, or a correction of a posted one.
  const people = [ANA, BEN, CAM].filter(() => chance(0.8)).map((account) => {
    const start = int(period + 1);
    const leaves = chance(0.3);
    return {
      account,
      // Mostly the last days of a period, so that a few units can pay someone in full.
      startDate: date(start, chance(0.7) ? 12 + int(3) : 1 + int(14)),
      terms: [{ fromPeriod: 1, level: `${1 + int(3)}.${int(10)}00`, workClass: pick(["Full Time", "Full Time Flex", "Part Time"]) }],
      ...(leaves && { departure: { date: date(start + 1, chance(0.7) ? 1 + int(3) : 1 + int(14)), type: pick(["voluntary", "layoff"]) } }),
    };
  });
  const events: PayoutEvent[] = [];
  for (let p = 1; p <= period; ++p) {
    if (chance(0.6)) events.push(payment(at(p, 2 + int(12)), 0n, BigInt(int(17))));
    if (chance(0.5)) events.push(topUp(at(p, 2 + int(12)), "builder", BigInt(1 + int(chance(0.3) ? 60 : 16))));
  }
  for (let p = 1; p <= closed; ++p) events.push(posted(at(p + 1, 1, 7_200), "builder", p));
  if (closed > 0) for (const who of [ANA, BEN, CAM]) if (chance(0.5)) events.push(claimed(at(closed + 1, 1, 9_000), "builder", who, BigInt(1 + int(chance(0.3) ? 50 : 14))));
  if (chance(0.4)) events.push(payment(at(period + 1, 1, 10_000), 0n, BigInt(int(17))));
  if (chance(0.3)) events.push(topUp(at(period + 1, 1, 10_000), "builder", BigInt(1 + int(16))));
  events.sort((a, b) => a.time - b.time);
  // Lines that rise, fall, hold too much, or are missing.
  const periods = Array.from({ length: period + 1 }, (_, i) => i + 1).filter(() => chance(0.4));
  const tooMuch = chance(0.3) ? 60 : 0;
  const held = periods.map((fromPeriod) => ({ fromPeriod, usdc: `0.${String(tooMuch + int(30)).padStart(6, "0")}` }));
  // An hourly rate of one base unit: full time at level 1.000 pays 72 of them per period, part time for a few days 3.
  const rates = [{ fromPeriod: 1, usdcPerHour: "0.000001" }];
  const payroll = parsePayroll(payrollText(people, rates, held), calendar);
  return { period, first: closed + 1, events, payroll };
}

test(`each top-up in the report is enough whatever others add, and nearly nothing smaller is, on ${SEEDS} tiny histories`, () => {
  const seen = { money: 0, lineOnly: 0, lowered: 0, inFull: 0, inFullByLine: 0, fallingLine: 0, severalPeriods: 0, posted: 0 };
  // The last three reach corners that most histories don't.
  for (const seed of [...Array.from({ length: SEEDS }, (_, i) => i + 1), 165, 237, 618]) {
    const { period, first, events, payroll } = history(seed);
    const now = at(period + 1, 1, 20_000);
    const file = (hold: Hold | undefined) => (hold === undefined ? payroll : { ...payroll, heldForOverpaid: holdFrom(payroll, hold) });
    const money = (amount: bigint): PayoutEvent[] => [...events, topUp(now, "builder", amount)];
    const seenBefore = new Map<string, Payout>();
    const pay = (amount: bigint, hold: Hold | undefined): Payout => {
      const key = `${amount} ${hold?.fromPeriod} ${hold?.amount}`;
      const payout = seenBefore.get(key) ?? computePayout(money(amount), file(hold), NONE, calendar, period);
      seenBefore.set(key, payout);
      return payout;
    };
    const flat = (amount: bigint) => ({ fromPeriod: first, amount });
    const survives = (amount: bigint, hold: Hold | undefined, allow = 0n) => {
      const { pools, periods } = pay(amount, hold);
      const { left = 0n, topUpsLeft = 0n } = periods.at(-1)?.builder ?? {};
      const arrived = (name: "payment" | "topUp") =>
        events.filter((e) => e.time >= calendar.endTime(period) && e.name === name && (name === "payment" || first > period));
      const clients = arrived("payment").reduce((t, e) => t + (e.name === "payment" ? e.builderAmount : 0n), 0n);
      // Once `period` has a root, a top-up that arrived after it is for the next one. `money` adds one now.
      const topUps = arrived("topUp").reduce((t, e) => t + (e.name === "topUp" ? e.amount : 0n), first > period ? amount : 0n);
      const kept = topUpsLeft + topUps < heldIn(file(hold), period + 1) ? topUpsLeft + topUps : heldIn(file(hold), period + 1);
      const spent = left + clients + topUpsLeft + topUps - kept;
      return pools.builder.received - spent + allow >= pools.builder.total;
    };
    const everyHold = Array.from({ length: MOST }, (_, i) => flat(BigInt(i)));
    const totals = (p: Payout) => new Map<Address, bigint>(p.pools.builder.accounts.map((a) => [a.account, a.earned]));
    const noLower = (a: Payout, b: Payout) => [...totals(b)].every(([who, earned]) => (totals(a).get(who) ?? 0n) >= earned);
    const inFull = (p: Payout) => p.periods.every((q) => q.period < first || q.builder.shortfall === 0n);

    const { overpaid, regularPay } = builderTopUp(events, payroll, NONE, calendar, period, now, 1n);
    const open = Array.from({ length: Math.max(0, period - first + 1) }, (_, i) => heldIn(payroll, first + i));
    const falls = open.some((h, i) => h < (open[i - 1] ?? 0n));
    const highest = open.reduce((a, b) => (a > b ? a : b), 0n);
    // One new entry can't keep a falling line as it is. If the report changes that line, everyone counts from its highest amount.
    const start = pay(0n, falls && overpaid !== undefined ? flat(highest) : undefined);
    const fail = (why: string) => `seed ${seed}: ${why}`;

    // Rounding can leave a unit per person and period. The amounts must not count on it, because someone else's money can
    // turn it into pay, so they may be that much higher than the least that works today. And a line that someone typed
    // may be that much too low before the report asks for anything.
    const spare = BigInt(payroll.people.length * period);
    const allow = overpaid === undefined ? spare : 0n;
    const step = overpaid ?? { amount: 0n, hold: undefined };
    const done = pay(step.amount, step.hold);
    assert.ok(survives(step.amount, step.hold, allow), fail("not enough for overpaid accounts"));
    // Raising a line can take back such a unit.
    const less = [...totals(start)].reduce((t, [who, x]) => t + (x > (totals(done).get(who) ?? 0n) ? x - (totals(done).get(who) ?? 0n) : 0n), 0n);
    assert.ok(less <= (overpaid?.tooLow ? spare : 0n), fail("someone gets less"));
    assert.equal(builderTopUp(money(step.amount), file(step.hold), NONE, calendar, period, now, 1n).overpaid, undefined, fail("asked twice"));
    const others = [topUp(now, "builder", 1n), topUp(now, "builder", 2n), topUp(now, "builder", 5n), payment(now, 0n, 3n)];
    const holdsUp = (amount: bigint, hold: Hold | undefined) =>
      others.every((extra) => {
        const { pools } = computePayout([...money(amount), extra], file(hold), NONE, calendar, period);
        const again = builderTopUp([...money(amount), extra], file(hold), NONE, calendar, period, now, 1n).overpaid;
        return pools.builder.topUpNeeded <= (overpaid === undefined || overpaid.tooLow ? spare : 0n) && (again === undefined || (again.amount <= allow && !again.tooLow));
      });
    assert.ok(holdsUp(step.amount, step.hold), fail("someone else's money makes it fall short"));
    const total = (p: Payout) => [...totals(p).values()].reduce((t, x) => t + x, 0n);
    if (step.amount > spare + 1n) {
      ++seen.money;
      const amount = step.amount - spare - 1n;
      const cheaper = everyHold.some((h) => survives(amount, h) && noLower(pay(amount, h), start));
      assert.ok(!cheaper, fail("less money is enough"));
    }
    if (step.amount === 0n && !falls) {
      // No hold pays people clearly more without leaving the pool short.
      const better = everyHold.filter((h) => total(pay(0n, h)) > total(done) + 2n * spare && survives(0n, h) && holdsUp(0n, h));
      assert.deepEqual(better, [], fail("too much is held"));
      if (overpaid !== undefined) ++seen[overpaid.tooLow ? "lineOnly" : "lowered"];
    }
    if (falls) ++seen.fallingLine;
    if (first < period) ++seen.severalPeriods;
    if (first > period) ++seen.posted;

    assert.equal(regularPay === undefined, inFull(start), fail("says wrongly whether regular pay is short"));
    if (regularPay === undefined) continue;
    ++seen[regularPay.amount > 0n ? "inFull" : "inFullByLine"];
    const { amount, hold, parts } = regularPay;
    assert.ok(survives(amount, hold) && inFull(pay(amount, hold)), fail("not everyone is paid in full"));
    const left = builderTopUp(money(amount), file(hold), NONE, calendar, period, now, 1n);
    assert.deepEqual(left, { overpaid: undefined, regularPay: undefined }, fail("asked again after full pay"));
    assert.ok(holdsUp(amount, hold), fail("someone else's money makes full pay fall short"));
    if (amount > spare) {
      const cheaper = everyHold.some((h) => survives(amount - spare - 1n, h) && inFull(pay(amount - spare - 1n, h)));
      assert.ok(!cheaper, fail("less money pays everyone"));
    }
    // Each part is for a period that is short, and with the overpaid accounts' part they make up the amount.
    assert.ok(parts.every((p) => p.amount > 0n && p.period >= first && p.period <= period), fail("a wrong part"));
    assert.ok(parts.reduce((total, p) => total + p.amount, 0n) <= amount, fail("parts add up to more"));
  }
  // The two rarest cases have their own tests in payout.test.ts, so a small run may miss them.
  const { lineOnly: _, inFullByLine: __, ...common } = seen;
  for (const [what, count] of Object.entries(common)) assert.ok(count >= 3, `only ${count} histories have: ${what}`);
});
