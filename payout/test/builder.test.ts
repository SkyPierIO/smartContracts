/** Builder Pool order, shortfall, departures and top-ups (spec §4). Expected amounts are worked out by hand. */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { TestPerson } from "./helpers.ts";
import { ANA, BEN, CAM, USDC, at, builder, claimed, date, payment, posted, run, topUp } from "./helpers.ts";

const pay = (period: number, whole: number) => payment(at(period, 2), 0n, USDC(whole));
/** Runs period 1 with this Builder Pool income. */
const one = (whole: number, people: TestPerson[]) => run(1, [pay(1, whole)], { people });

test("regular pay per period: 160 x level x 9, 7 or 5 days", () => {
  // 160 x 2.5 x 9 = 3,600. 160 x 1.5 x 7 = 1,680. 160 x 1 x 5 = 800. Together 6,080, so no bonus.
  const p = one(6_080, [
    { account: ANA, level: "2.500" },
    { account: BEN, level: "1.500", workClass: "Full Time Flex" },
    { account: CAM, workClass: "Part Time" },
  ]);
  assert.deepEqual(builder(p, 1), { [ANA]: [USDC(3_600), 0n], [BEN]: [USDC(1_680), 0n], [CAM]: [USDC(800), 0n] });
});

test("bonuses share what is left by level x days, after regular pay", () => {
  // Owed 3,600 + 800 = 4,400 of 5,500, so the pot is 1,100. Weights 2.5 x 9/9 and 1 x 5/9, or 22.5 to 5.
  // 1,100 x 22.5 / 27.5 = 900 and 1,100 x 5 / 27.5 = 200.
  const p = one(5_500, [
    { account: ANA, level: "2.500" },
    { account: BEN, workClass: "Part Time" },
  ]);
  assert.deepEqual(builder(p, 1), { [ANA]: [USDC(3_600), USDC(900)], [BEN]: [USDC(800), USDC(200)] });
});

test("someone who starts on day 8 is paid for 7 days and has half the bonus weight", () => {
  // 1,440 x 7/14 = 720. Owed 2,160 of 5,160, so the pot is 3,000. Weights 14 to 7: 2,000 and 1,000.
  const p = one(5_160, [{ account: ANA }, { account: BEN, startDate: date(1, 8) }]);
  assert.deepEqual(builder(p, 1), { [ANA]: [USDC(1_440), USDC(2_000)], [BEN]: [USDC(720), USDC(1_000)] });
});

test("the start date is a paid day: starting on day 14 pays 1/14", () => {
  // 1,440 / 14 = 102.857142(8), rounded down. Not started yet: nothing.
  const p = one(0, [{ account: ANA, startDate: date(1, 14) }, { account: BEN, startDate: date(2, 1) }]);
  assert.equal(p.periods[0]?.builder.owed, 102_857_142n);
});

for (const type of ["voluntary", "for cause"]) {
  test(`${type}: paid up to and including the departure date, then nothing, and no bonus`, () => {
    // Level 2.5 leaves on day 5: 3,600 x 5 / 14 = 1,285.714285(7), rounded down. CAM takes the whole bonus pot.
    const p = run(2, [pay(1, 10_000), pay(2, 2_000)], {
      people: [{ account: ANA, level: "2.500", departure: { date: date(1, 5), type } }, { account: CAM }],
    });
    assert.deepEqual(builder(p, 1)[ANA], [1_285_714_285n, 0n]);
    // 10,000 - 1,285.714285 - 1,440 = 7,274.285715.
    assert.deepEqual(builder(p, 1)[CAM], [USDC(1_440), 7_274_285_715n]);
    assert.deepEqual(builder(p, 2), { [CAM]: [USDC(1_440), USDC(560)] });
    // Leaving on the last day of a period gives full pay, and still no bonus.
    const last = run(1, [pay(1, 10_000)], { people: [{ account: ANA, departure: { date: date(1, 14), type } }, { account: CAM }] });
    assert.deepEqual(builder(last, 1), { [ANA]: [USDC(1_440), 0n], [CAM]: [USDC(1_440), USDC(7_120)] });
  });
}

test("laid off on day 5: regular pay continues without a break; bonus weight only for the 5 days employed", () => {
  // Period 1: both owed 1,440. The pot is 1,900; weights 5 to 14 give 500 and 1,400.
  // Period 2: ANA still gets 1,440 but no bonus.
  const p = run(2, [pay(1, 4_780), pay(2, 3_000)], {
    people: [{ account: ANA, departure: { date: date(1, 5), type: "layoff" } }, { account: BEN }],
  });
  assert.deepEqual(builder(p, 1), { [ANA]: [USDC(1_440), USDC(500)], [BEN]: [USDC(1_440), USDC(1_400)] });
  assert.deepEqual(builder(p, 2), { [ANA]: [USDC(1_440), 0n], [BEN]: [USDC(1_440), USDC(120)] });
});

test("78 weeks after a layoff, pay ends pro rata", () => {
  // 546 days are exactly 39 periods, so someone laid off on day 5 of period 1 is last paid on day 5 of period 40.
  // Level 2.5: 3,600 x 5 / 14 = 1,285.714285(7), rounded down. Period 41: nothing.
  const p = run(41, Array.from({ length: 41 }, (_, i) => pay(i + 1, 3_600)), {
    people: [{ account: ANA, level: "2.500", departure: { date: date(1, 5), type: "layoff" } }],
  });
  assert.deepEqual(builder(p, 39)[ANA], [USDC(3_600), 0n]);
  assert.deepEqual(builder(p, 40)[ANA], [1_285_714_285n, 0n]);
  assert.deepEqual(builder(p, 41), {});
});

test("a departure date in a later period changes nothing yet", () => {
  const p = one(2_000, [{ account: ANA, departure: { date: date(2, 1), type: "voluntary" } }]);
  assert.deepEqual(builder(p, 1), { [ANA]: [USDC(1_440), USDC(560)] });
});

test("a raise, a new work class and a new base rate apply from the start of their period, not before", () => {
  // Period 1: 160 x 1 x 9 = 1,440. Period 2: 25 x 8 x 2 x 5 = 2,000.
  const p = run(2, [pay(1, 1_440), pay(2, 2_000)], {
    baseRates: [
      { fromPeriod: 1, usdcPerHour: "20" },
      { fromPeriod: 2, usdcPerHour: "25" },
    ],
    people: [
      {
        account: ANA,
        terms: [
          { fromPeriod: 1, level: "1.000", workClass: "Full Time" },
          { fromPeriod: 2, level: "2.000", workClass: "Part Time" },
        ],
      },
    ],
  });
  assert.deepEqual(builder(p, 1), { [ANA]: [USDC(1_440), 0n] });
  assert.deepEqual(builder(p, 2), { [ANA]: [USDC(2_000), 0n] });
});

test("a new wallet gets the pay from its period on; earlier pay stays with the old wallet", () => {
  const wallets = [
    { fromPeriod: 1, account: BEN },
    { fromPeriod: 2, account: CAM },
  ];
  const p = run(2, [pay(1, 1_440), pay(2, 1_640), claimed(at(2, 1), "builder", BEN, USDC(1_000))], {
    people: [{ accounts: wallets }],
  });
  assert.deepEqual(p.pools.builder.accounts.map((a) => [a.account, a.cumulative]), [
    [BEN, USDC(1_440)],
    [CAM, USDC(1_640)],
  ]);
  assert.equal(p.pools.builder.topUpNeeded, 0n);
});

test("shortfall: everyone gets the same percentage, no bonuses, and nothing is carried forward", () => {
  // Owed 3,600 + 800 = 4,400, the pool has 3,300: 75%. Period 2 owes 4,400 again, not 5,500.
  const people = [
    { account: ANA, level: "2.500" },
    { account: BEN, workClass: "Part Time" },
  ];
  const p = run(2, [pay(1, 3_300), pay(2, 4_400)], { people });
  assert.deepEqual(builder(p, 1), { [ANA]: [USDC(2_700), 0n], [BEN]: [USDC(600), 0n] });
  assert.equal(p.periods[0]?.builder.shortfall, USDC(1_100));
  assert.equal(p.periods[1]?.builder.owed, USDC(4_400));
  assert.deepEqual(builder(p, 2), { [ANA]: [USDC(3_600), 0n], [BEN]: [USDC(800), 0n] });
});

test("shortfall rounding: each amount is rounded down and the remainder stays in the pool", () => {
  // Three people owed 1,440 each share 100 USDC: 33.333333 each. The 0.000001 left pays nobody later.
  const p = run(2, [pay(1, 100), pay(2, 100)], { people: [{ account: ANA }, { account: BEN }, { account: CAM }] });
  assert.deepEqual(builder(p, 1)[CAM], [33_333_333n, 0n]);
  assert.equal(p.periods[0]?.builder.left, 0n);
  assert.equal(p.periods[1]?.builder.available, USDC(100));
});

test("money added while two periods are open never lowers what anyone gets", () => {
  // ANA, BEN and CAM share a shortfall 1 : 1 : 3. The pool gets 4 base units in period 1 and 3 in period 2.
  // Period 1: 4 x 3/5 = 2.4 for CAM and 0.8 for each of the others. Period 2: 1.8 and 0.6.
  const people = [{ account: ANA }, { account: BEN }, { account: CAM, level: "3.000" }];
  const events = [payment(at(1, 2), 0n, 4n), payment(at(2, 2), 0n, 3n)];
  const before = run(2, events, { people });
  assert.deepEqual(before.periods.map((p) => p.builder.people.map((x) => x.regular)), [[0n, 0n, 2n], [0n, 0n, 1n]]);
  // One more unit fills period 1 to 5: exactly 1, 1 and 3. If period 2 could spend what period 1 left over before,
  // it would now have 2 units less, and CAM's total would go down from 5 to 4.
  const after = run(2, [...events, topUp(at(3, 1), "builder", 1n)], { people });
  assert.deepEqual(after.periods.map((p) => p.builder.people.map((x) => x.regular)), [[1n, 1n, 3n], [0n, 0n, 1n]]);
});

test("nobody has bonus weight: the pot stays for the next period", () => {
  // Only a laid-off person in period 1. BEN starts in period 2 and gets the 560 left plus period 2's own 500.
  const p = run(2, [pay(1, 2_000), pay(2, 3_380)], {
    people: [
      { account: ANA, departure: { date: "2026-12-01", type: "layoff" } },
      { account: BEN, startDate: date(2, 1) },
    ],
  });
  assert.equal(p.periods[0]?.builder.left, USDC(560));
  assert.deepEqual(builder(p, 2), { [ANA]: [USDC(1_440), 0n], [BEN]: [USDC(1_440), USDC(1_060)] });
});

test("owed 10,000, the pool has 8,000, the Safe adds 2,000 before the first root: full pay", () => {
  // 160 x 5 x 9 = 7,200 and 160 x 3.5 x 5 = 2,800.
  const people = [
    { account: ANA, level: "5.000" },
    { account: BEN, level: "3.500", workClass: "Part Time" },
  ];
  const events = [pay(1, 8_000), topUp(at(2, 2), "builder", USDC(2_000)), posted(at(2, 3), "builder", 1)];
  const p = run(1, events, { people });
  assert.deepEqual(builder(p, 1), { [ANA]: [USDC(7_200), 0n], [BEN]: [USDC(2_800), 0n] });
});

test("a top-up after the first root counts for the period it arrives in, also when the root is posted again", () => {
  const p = run(2, [
    pay(1, 100),
    posted(at(2, 2), "builder", 1),
    topUp(at(2, 3), "builder", USDC(50)),
    posted(at(2, 4), "builder", 1),
  ]);
  assert.equal(p.periods[0]?.builder.available, USDC(100));
  assert.equal(p.periods[1]?.builder.available, USDC(150));
});

test("a Network Pool root doesn't close the Builder Pool's period", () => {
  const p = run(1, [pay(1, 100), posted(at(2, 2), "network", 1), topUp(at(2, 3), "builder", USDC(50))]);
  assert.equal(p.periods[0]?.builder.available, USDC(150));
});

test("a top-up during a period, or before period 1, counts for that period or period 1", () => {
  const p = run(1, [topUp(at(0, 1), "builder", USDC(7)), topUp(at(1, 9), "builder", USDC(5))]);
  assert.equal(p.periods[0]?.builder.available, USDC(12));
});

test("payouts are late by two periods: a top-up goes to the oldest period without a root", () => {
  const p = run(3, [topUp(at(4, 1), "builder", USDC(9)), posted(at(3, 1), "builder", 1)]);
  assert.deepEqual(p.periods.map((x) => x.builder.available), [0n, USDC(9), USDC(9)]);
});

test("a top-up pays regular pay only: what isn't needed stays for a later shortfall, never for bonuses", () => {
  // Period 1: owed 1,440, clients paid 1,000 and the Safe adds 740. 440 is used and 300 stays.
  // Period 2: clients paid 1,640, so the bonus is 200, not 500. Period 3: clients paid 1,200, so 240 of the 300 is used.
  const p = run(3, [pay(1, 1_000), topUp(at(1, 9), "builder", USDC(740)), pay(2, 1_640), pay(3, 1_200)], {
    people: [{ account: ANA }],
  });
  assert.deepEqual([1, 2, 3].map((n) => builder(p, n)[ANA]), [
    [USDC(1_440), 0n],
    [USDC(1_440), USDC(200)],
    [USDC(1_440), 0n],
  ]);
  assert.deepEqual(p.periods.map((x) => x.builder.topUpsLeft), [USDC(300), USDC(300), USDC(60)]);
});
