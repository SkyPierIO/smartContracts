/**
 * Months of operation: clients pay, nodes come and go, people claim, the files get corrected late, the Safe tops up what
 * the report asks for (or not), and each period's roots are posted. After every step the rules that must always hold are
 * checked against a small model of PaymentPool. Repeatable from the seed.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Address, Hex } from "viem";

import type { PayoutEvent, PoolName } from "../src/events.ts";
import type { Dormancy, Payroll } from "../src/files.ts";
import { heldIn, parseDormancy, parsePayroll } from "../src/files.ts";
import type { Payout } from "../src/payout.ts";
import { builderTopUp, checkHolds, closedThrough, computePayout, holdFrom } from "../src/payout.ts";
import { usdc } from "../src/report.ts";
import type { TestHold, TestPerson } from "./helpers.ts";
import { ANA, BEN, CAM, activeFrom, at, calendar, claimed, date, dormancyText, node, payment, payrollText, random, topUp } from "./helpers.ts";

const POOLS = ["network", "builder"] as const;
const PERIODS = 10;
const SEEDS = Number(process.env.SIMULATION_SEEDS ?? 30);

/** PaymentPool's ledger and the checks of setMerkleRoot and claim. */
class PoolModel {
  received = 0n;
  paid = 0n;
  tree = new Map<Address, bigint>();
  readonly claimedBy = new Map<Address, bigint>();

  post(accounts: { account: Address; cumulative: bigint }[], total: bigint): void {
    assert.ok(total <= this.received, "TotalExceedsReceived");
    assert.ok(total >= this.paid, "TotalBelowClaimed");
    this.tree = new Map(accounts.map((a) => [a.account, a.cumulative]));
  }

  /** What `account` gets. Everyone must always be able to claim, whoever claimed before. */
  claim(account: Address): bigint {
    const amount = (this.tree.get(account) ?? 0n) - (this.claimedBy.get(account) ?? 0n);
    if (amount <= 0n) return 0n;
    assert.ok(amount <= this.received - this.paid, "InsufficientPoolBalance");
    this.paid += amount;
    this.claimedBy.set(account, this.tree.get(account) ?? 0n);
    return amount;
  }
}

type Person = TestPerson & { accounts: { fromPeriod: number; account: Address }[] };
type Files = { people: Person[]; dormant: { nodeId: Hex; date: string }[]; held: TestHold[] };

function simulate(seed: number, generous: boolean) {
  const { int, chance, pick } = random(seed);
  const pools = { network: new PoolModel(), builder: new PoolModel() };
  const events: PayoutEvent[] = [];
  const wallets = Array.from({ length: 8 }, (_, i) => `0x${(i + 16).toString(16).repeat(20)}` as Address);
  const seen = { corrections: 0, overpaid: 0, shortfalls: 0, covered: 0, freed: 0, posts: 0, nobodyEarned: 0 };

  [ANA, BEN, CAM].forEach((operator, i) => events.push(...activeFrom(at(int(3), 1 + int(14)), operator, node(i + 1))));
  const files: Files = {
    dormant: [],
    held: [],
    people: [0, 1, 2, 3].map((i) => ({
      accounts: [{ fromPeriod: 1, account: wallets[i] as Address }],
      startDate: date(chance(0.6) ? 0 : 1 + int(4), 1 + int(14)),
      terms: [{ fromPeriod: 1, level: `${1 + int(3)}.${int(10)}00`, workClass: pick(["Full Time", "Full Time Flex", "Part Time"]) }],
    })),
  };
  const read = (): [Payroll, Dormancy] => [
    parsePayroll(payrollText(files.people, undefined, files.held), calendar),
    parseDormancy(dormancyText(files.dormant)),
  ];

  const add = (pool: PoolName, time: number, amount: bigint) => {
    events.push(topUp(time, pool, amount));
    pools[pool].received += amount;
  };
  const someClaims = (time: number, share: number) => {
    for (const name of POOLS) {
      for (const account of pools[name].tree.keys()) {
        if (chance(share) && pools[name].claim(account) > 0n) {
          events.push(claimed(time, name, account, pools[name].claimedBy.get(account) ?? 0n));
        }
      }
    }
  };

  let previous: Payout | undefined;
  let lastPayroll: Payroll | undefined;
  for (let period = 1; period <= PERIODS; ++period) {
    // During the period: payments, some claims, an operator that stops or a dormant week.
    for (let i = int(4); i > 0; --i) {
      const [networkAmount, builderAmount] = [BigInt(int(9e9)), BigInt(int(9e9))];
      events.push(payment(at(period, 1 + int(14)), networkAmount, builderAmount));
      pools.network.received += networkAmount;
      pools.builder.received += builderAmount;
    }
    someClaims(at(period, 14, 80_000), 0.6);
    if (chance(0.2)) {
      const day = 1 + int(7);
      const nodeId = node(1 + int(3));
      for (let d = day; d < day + 7; ++d) {
        if (!files.dormant.some((x) => x.nodeId === nodeId && x.date === date(period, d))) {
          files.dormant.push({ nodeId, date: date(period, d) });
        }
      }
    }
    // Someone gets a new wallet from next period on, or leaves today.
    const person = pick(files.people);
    const spare = wallets.find((w) => files.people.every((p) => p.accounts.every((a) => a.account !== w)));
    if (chance(0.15) && spare !== undefined && person.accounts.at(-1)?.fromPeriod !== period + 1) {
      person.accounts.push({ fromPeriod: period + 1, account: spare });
    }

    let corrected = false;
    if (chance(0.25)) {
      // Found out late: someone had already left, up to three periods ago.
      const late = pick(files.people);
      const day = date(Math.max(1, period - int(4)), 1 + int(14));
      if (late.departure === undefined && day >= (late.startDate ?? "")) {
        late.departure = { date: day, type: pick(["voluntary", "layoff", "for cause"]) };
        corrected = true;
        ++seen.corrections;
      }
    }

    if (chance(0.15)) {
      // Found out late: a level was too high from the start. They stay, so later pay makes up for it.
      const term = pick(files.people).terms?.[0];
      if (term !== undefined && term.level !== "1.000") {
        term.level = "1.000";
        corrected = true;
        ++seen.corrections;
      }
    }

    // After the period: run, top up if asked, run again, post.
    const now = at(period + 1, 1, 3_600);
    // Sometimes clients pay before the script runs. That money belongs to the next period.
    if (chance(0.3)) {
      const amount = BigInt(int(5e8));
      events.push(payment(now - 60, 0n, amount));
      pools.builder.received += amount;
    }
    // In chain order; events of one second stay in the order they were made.
    const inOrder = () => events.toSorted((a, b) => a.time - b.time);
    const compute = () => computePayout(inOrder(), ...read(), calendar, period);
    checkHolds(read()[0], lastPayroll, closedThrough(inOrder(), calendar), period);
    let payout = compute();
    const asked = builderTopUp(inOrder(), ...read(), calendar, period, now);
    if (payout.periods.at(-1)?.builder.shortfall !== 0n) ++seen.shortfalls;
    if (payout.pools.network.topUpNeeded > 0n) add("network", now, payout.pools.network.topUpNeeded);
    // One of the two, never both: full regular pay covers overpaid accounts too.
    const step = (generous ? asked.regularPay : undefined) ?? asked.overpaid;
    if (step !== undefined) {
      if (step.amount > 0n) {
        // Less isn't enough, except for a unit per person and period of rounding.
        const [file, list] = read();
        const units = BigInt(file.people.length * period + 1);
        const least = step.amount > units ? step.amount - units : 0n;
        const held = step.hold === undefined ? file : { ...file, heldForOverpaid: holdFrom(file, step.hold) };
        const less = [...inOrder(), topUp(now, "builder", least)];
        const left = builderTopUp(less, held, list, calendar, period, now);
        const missing = (step === asked.regularPay ? left.regularPay?.amount : undefined) ?? left.overpaid?.amount ?? 0n;
        // Without full regular pay, it can also come out of someone's pay.
        const earned = (p: Payout) => new Map(p.pools.builder.accounts.map((a) => [a.account, a.earned]));
        const then = earned(computePayout(less, held, list, calendar, period));
        const lower = step === asked.overpaid && [...earned(payout)].some(([who, amount]) => (then.get(who) ?? 0n) < amount);
        assert.ok(step.amount <= units || missing > 0n || lower, `period ${period}: asked for too much`);
        add("builder", now, step.amount);
      }
      if (step.hold !== undefined) {
        if (step.hold.amount < heldIn(read()[0], step.hold.fromPeriod)) ++seen.freed;
        files.held = holdFrom(read()[0], step.hold).map((h) => ({
          fromPeriod: h.fromPeriod,
          usdc: usdc(h.amount).replaceAll(",", ""),
        }));
      }
      if (asked.overpaid !== undefined) ++seen.covered;
    }
    const left = builderTopUp(inOrder(), ...read(), calendar, period, now);
    assert.equal(left.overpaid, undefined, `period ${period}: one step wasn't enough`);
    if (generous) assert.equal(left.regularPay, undefined, `period ${period}: one top-up doesn't pay regular pay in full`);
    payout = compute();
    for (const name of POOLS) {
      const { topUpNeeded, received, accounts } = payout.pools[name];
      assert.equal(topUpNeeded, 0n, `${name}, period ${period}: one top-up wasn't enough`);
      assert.equal(received, pools[name].received);
      if (accounts.some((a) => a.toRecover > 0n)) ++seen.overpaid;
    }
    if (previous !== undefined && !corrected) unchanged(previous, payout, period, generous);

    for (const name of POOLS) {
      const { tree, total, accounts } = payout.pools[name];
      if (tree === undefined) {
        ++seen.nobodyEarned;
        continue;
      }
      pools[name].post(accounts, total);
      ++seen.posts;
      const periodEnd = calendar.endTime(period);
      events.push({ time: now + 60, name: "rootPosted", pool: name, root: tree.root, total, periodEnd });
    }
    someClaims(now + 120, 0.5);
    previous = payout;
    lastPayroll = read()[0];
  }

  // At the end everyone claims all that their last tree gives them. `claim` fails if the pool can't pay someone.
  someClaims(at(PERIODS + 2, 1), 1);
  return seen;
}

/** Without a corrected file, no paid period may change: not by later payments, top-ups, claims or new wallets. */
function unchanged(before: Payout, now: Payout, period: number, generous: boolean): void {
  for (const [i, old] of before.periods.entries()) {
    const current = now.periods[i];
    assert.deepEqual(current?.network.accounts, old.network.accounts, `period ${i + 1} changed in period ${period}`);
    // A period that nobody could be paid for has no root, so a later top-up may still pay it.
    if (generous && old.builder.people.every((p) => p.regular === 0n)) continue;
    assert.deepEqual(current?.builder.people, old.builder.people, `period ${i + 1} changed in period ${period}`);
  }
}

for (const generous of [true, false]) {
  test(`${SEEDS} simulated operations of ${PERIODS} periods; the Safe ${generous ? "always covers" : "never covers"} a shortfall`, () => {
    const total: Record<string, number> = {};
    for (let seed = 1; seed <= SEEDS; ++seed) {
      try {
        for (const [key, value] of Object.entries(simulate(seed, generous))) total[key] = (total[key] ?? 0) + value;
      } catch (error) {
        throw new Error(`seed ${seed}: ${error instanceof Error ? error.message : error}`, { cause: error });
      }
    }
    for (const [key, value] of Object.entries(total)) assert.ok(value >= 3, `only ${value} ${key}`);
  });
}
