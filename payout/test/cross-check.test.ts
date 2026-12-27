/**
 * Runs the TypeScript calculation and the Python check on the same made-up histories, from raw logs on. The histories
 * are random but repeatable, and lean towards awkward cases: changes at exactly 00:00, several in one second, late and
 * repeated roots, top-ups on both sides of a root, shortfalls, and accounts that claimed too much.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { encodeAbiParameters, keccak256, numberToHex, pad, parseAbiParameters, stringToHex, toEventSelector, getAddress } from "viem";
import type { Address, Hex } from "viem";

import type { PayoutEvent, RawLog } from "../src/events.ts";
import { OPERATOR_ROLE, decodeLogs } from "../src/events.ts";
import { parseConfig, parseDormancy, parsePayroll } from "../src/files.ts";
import { claimFiles } from "../src/claims.ts";
import { writeFolder } from "../src/folder.ts";
import { builderTopUp, closedThrough, computePayout, holdFrom } from "../src/payout.ts";
import type { TopUp } from "../src/payout.ts";
import type { TestPerson } from "./helpers.ts";
import { ANA, BEN, CAM, at, calendar, date, dormancyText, node, payrollText, random } from "./helpers.ts";

const POOL: Address = "0x1111111111111111111111111111111111111111";
const VPN: Address = "0x2222222222222222222222222222222222222222";
const PEOPLE = [ANA, BEN, CAM];
const config = JSON.stringify({ paymentPool: POOL, skypierVPN: VPN, period1Start: "2027-01-04", chainId: 31337, fromBlock: 0, logBlockRange: 1 });

const uint = (n: bigint | number): Hex => numberToHex(n, { size: 32 });
const topic = (signature: string): Hex => toEventSelector(`event ${signature}`);

/** A history the contracts could have produced, with its files. */
function history(seed: number, periods: number) {
  const { int, pick, chance } = random(seed);
  // In every tenth history all nodes are dormant all the time, though a Network Pool root was posted.
  const nobodyEarns = seed % 10 === 7;
  const logs: RawLog[] = [];
  const emit = (address: Address, time: number, topics: Hex[], data: Hex = "0x") =>
    logs.push({ address, time, topics, data, blockNumber: Math.floor(time / 2), logIndex: logs.length });

  const postRoot = (pool: number, time: number, period: number) => {
    // Now and then the Safe types a period end that isn't one.
    const right = calendar.endTime(period);
    const off = [-1, 1, -6 * 86_400, 6 * 86_400, 9 * 86_400, 7 * 86_400, -7 * 86_400][time % 20] ?? 0;
    const typed = Math.min(right + off, time);
    const data = [uint(1), uint(1), uint(typed)].map((x) => x.slice(2)).join("");
    emit(POOL, time, [topic("MerkleRootSet(uint8 indexed, bytes32, uint256, uint48)"), uint(pool)], `0x${data}`);
  };

  // Times in order, starting two weeks before period 1. A third are at a midnight and some repeat the last one.
  // Every fifth history is nearly empty.
  const times = Array.from({ length: seed % 5 === 0 ? 12 : 160 }, () => at(int(periods + 2), 1 + int(14), chance(0.3) ? 0 : int(86_400)));
  times.sort((a, b) => a - b);

  const status = new Map<Hex, "pending" | "validated" | "off">();
  const approved = new Set<Address>();
  const claimed = [new Map<Address, bigint>(), new Map<Address, bigint>()];
  const lastPosted = [0, 0];

  times.forEach((t, i) => {
    const time = chance(0.15) ? (times[i - 1] ?? t) : t;
    times[i] = time;
    const kind = int(10);
    if (kind < 4) {
      const n = int(6);
      const [id, owner] = [node(n + 1), PEOPLE[n % 3] as Address];
      const now = status.get(id);
      const by = pad(owner);
      if (now === undefined || now === "off") {
        if (!approved.has(owner)) return;
        const data = encodeAbiParameters(parseAbiParameters("bytes, address"), ["0x1234", owner]);
        emit(VPN, time, [topic("NodeRegistered(bytes32 indexed, address indexed, bytes, address)"), id, by], data);
        status.set(id, "pending");
      } else if (now === "pending" && approved.has(owner) && chance(0.8)) {
        emit(VPN, time, [topic("NodeValidated(bytes32 indexed, address indexed, address indexed)"), id, by, by]);
        status.set(id, "validated");
      } else if (chance(0.5)) {
        emit(VPN, time, [topic("NodeDeactivated(bytes32 indexed, address indexed, address indexed)"), id, by, by]);
        status.set(id, "off");
      }
    } else if (kind === 4) {
      const who = pick(PEOPLE);
      const name = approved.has(who) ? "RoleRevoked" : "RoleGranted";
      if (name === "RoleRevoked" && chance(0.6)) return;
      const event = (name: string) => topic(`${name}(bytes32 indexed, address indexed, address indexed)`);
      emit(VPN, time, [event(name), OPERATOR_ROLE, pad(who), pad(who)]);
      // The same events for another role must be ignored.
      const other = keccak256(stringToHex("VALIDATOR_ROLE"));
      emit(VPN, time, [event(pick(["RoleGranted", "RoleRevoked"])), other, pad(who), pad(who)]);
      if (name === "RoleGranted") approved.add(who);
      else approved.delete(who);
    } else if (kind < 7) {
      if (time < at(1, 1, 0)) return;
      const amount = BigInt(int(9_000_000_000));
      const networkAmount = (amount * 7000n) / 10_000n;
      const data = [1n, amount, networkAmount, amount - networkAmount, 0n].map((n) => uint(n).slice(2)).join("");
      const event = topic("AccessPurchased(address indexed, uint256, uint256, uint256, uint256, uint48)");
      emit(POOL, time, [event, pad(ANA)], `0x${data}`);
    } else if (kind === 7) {
      const event = topic("PoolFunded(uint8 indexed, address indexed, uint256)");
      emit(POOL, time, [event, uint(int(2)), pad(ANA)], uint(1 + int(3_000_000_000)));
    } else if (kind === 8) {
      const pool = int(2);
      const ended = calendar.periodOfTime(time) - 1;
      const period = Math.max(lastPosted[pool] ?? 0, ended - int(2));
      if (period < 1) return;
      lastPosted[pool] = period;
      postRoot(pool, time, period);
    } else {
      const [pool, who] = [nobodyEarns ? 1 : int(2), pick(PEOPLE)];
      const amount = BigInt(1 + int(4_000_000_000));
      const total = (claimed[pool]?.get(who) ?? 0n) + amount;
      claimed[pool]?.set(who, total);
      const data: Hex = `0x${uint(amount).slice(2)}${uint(total).slice(2)}`;
      emit(POOL, time, [topic("Claimed(uint8 indexed, address indexed, uint256, uint256)"), uint(pool), pad(who)], data);
    }
  });

  if (nobodyEarns) postRoot(0, at(periods + 2, 1), periods);

  const people: TestPerson[] = PEOPLE.filter(() => chance(0.8)).map((account) => {
    const [startPeriod, startDay] = [int(periods + 1), 1 + int(14)];
    const terms = Array.from({ length: periods + 1 }, (_, i) => i + 1)
      .filter((fromPeriod) => fromPeriod === 1 || chance(0.4))
      .map((fromPeriod) => ({
        fromPeriod,
        level: `${1 + int(6)}.${String(int(1000)).padStart(3, "0")}`,
        workClass: pick(["Full Time", "Full Time Flex", "Part Time"]),
      }));
    // Some people move to a new wallet.
    const other = getAddress(`0x${account.slice(2, 4).toLowerCase().repeat(19)}ff`);
    const accounts = [
      { fromPeriod: 1, account },
      ...(chance(0.3) ? [{ fromPeriod: 2, account: other }] : []),
    ];
    // Some layoffs are 78 weeks old, so that the pay ends inside the periods.
    const longAgo = chance(0.3);
    const type = pick(["voluntary", "layoff", "for cause"]);
    if (longAgo) return { accounts, startDate: "2020-02-29", terms, departure: { date: date(int(periods) - 38, 1 + int(14)), type } };
    const person = { accounts, startDate: date(startPeriod, startDay), terms };
    return chance(0.5) ? { ...person, departure: { date: date(startPeriod + 1 + int(2), 1 + int(14)), type } } : person;
  });

  const dormant = [...status.keys()].flatMap((nodeId) =>
    Array.from({ length: periods * 14 }, (_, i) => date(1, i + 1))
      .filter(() => chance(0.2) || nobodyEarns)
      .map((day) => ({ nodeId, date: day })),
  );
  // Logs can arrive in any order.
  logs.sort((a, b) => a.data.length - b.data.length);
  return {
    logs,
    payroll: payrollText(
      people,
      [
        { fromPeriod: 1, usdcPerHour: "20" },
        { fromPeriod: 2, usdcPerHour: "20.123457" },
      ],
      chance(0.4) ? [{ fromPeriod: 2, usdc: `${int(3000)}.5` }] : undefined,
    ),
    dormancy: dormancyText(dormant),
  };
}

function compute(seed: number, period = 1 + (seed % 4)) {
  const { logs, payroll, dormancy } = history(seed, period);
  const events = decodeLogs(logs, { paymentPool: POOL, skypierVPN: VPN });
  const payout = computePayout(events, parsePayroll(payroll, calendar), parseDormancy(dormancy), calendar, period);
  const out = join(mkdtempSync(join(tmpdir(), "payout-")), "out");
  const chain = { chainId: 31337, block: { number: 0, hash: node(0), time: 0 }, logs };
  const claims = claimFiles(payout, parseConfig(config), period);
  writeFolder(out, { config, payroll, dormancy, chain, period, payout, claims, report: "" });
  return { out, payout };
}

const check = (out: string) => spawnSync("python3", ["check/recalculate.py", out], { encoding: "utf8" });

test("the Python check agrees on 60 random histories", () => {
  const seen = { shortfall: 0, bonus: 0, overpaid: 0, partDays: 0, noTree: 0, emptyRoot: 0 };
  for (let seed = 1; seed <= 60; ++seed) {
    const { out, payout } = compute(seed);
    const { status, stdout, stderr } = check(out);
    assert.equal(status, 0, `seed ${seed}: ${stdout}${stderr}`);
    const pools = Object.values(payout.pools);
    if (payout.periods.some((p) => p.builder.shortfall > 0n)) ++seen.shortfall;
    if (payout.periods.some((p) => p.builder.people.some((x) => x.bonus > 0n))) ++seen.bonus;
    if (pools.some((p) => p.accounts.some((a) => a.toRecover > 0n))) ++seen.overpaid;
    if (payout.periods.some((p) => p.network.accounts.some((a) => a.days < 14 && a.share > 0n))) ++seen.partDays;
    if (pools.some((p) => p.tree === undefined)) ++seen.noTree;
    if (pools.some((p) => p.tree?.totalCumulative === 0n)) ++seen.emptyRoot;
  }
  // The comparison means little if the histories never reach these cases.
  for (const [name, count] of Object.entries(seen)) assert.ok(count >= 3, `only ${count} histories have: ${name}`);
});

test("the Python check agrees on histories of 60 periods, past the end of a layoff's 78 weeks", () => {
  for (const seed of [4, 6, 8]) {
    const { out, payout } = compute(seed, 60);
    const { status, stdout, stderr } = check(out);
    assert.equal(status, 0, `seed ${seed}: ${stdout}${stderr}`);
    // Each has someone laid off early on: paid for 39 periods after that, and not in the last one.
    const paidIn = (period: number) => payout.periods[period - 1]?.builder.people.length ?? 0;
    assert.ok(paidIn(35) > paidIn(60), `seed ${seed}: nobody's 78 weeks ended`);
  }
});

test("either top-up the report asks for is exactly enough, on 300 histories", () => {
  const seen = { overpaid: 0, regularPay: 0, earlierPeriods: 0, nobodyLess: 0, both: 0, postedPeriod: 0 };
  for (let seed = 1; seed <= 300; ++seed) {
    const period = 1 + (seed % 4);
    const { logs, payroll, dormancy } = history(seed, period);
    const file = parsePayroll(payroll, calendar);
    const list = parseDormancy(dormancy);
    const events = decodeLogs(logs, { paymentPool: POOL, skypierVPN: VPN });
    const time = at(period + 2, 1);
    const first = closedThrough(events, calendar) + 1;
    /** What the pool looks like, and what is still asked for, after `step` with `less` money. */
    const after = ({ amount, hold }: TopUp, less = 0n) => {
      const updated = hold === undefined ? file : { ...file, heldForOverpaid: holdFrom(file, hold) };
      const all: PayoutEvent[] = [...events, { time, name: "topUp", pool: "builder", amount: amount - less }];
      const { pools, periods } = computePayout(all, updated, list, calendar, period);
      return { pools, periods, left: builderTopUp(all, updated, list, calendar, period, time), updated };
    };
    const before = after({ amount: 0n, hold: undefined });
    const earned = ({ pools }: typeof before) => new Map(pools.builder.accounts.map((a) => [a.account, a.earned]));
    const { overpaid, regularPay } = before.left;

    if (overpaid !== undefined) {
      ++seen.overpaid;
      if (first > period) ++seen.postedPeriod;
      const now = after(overpaid);
      assert.equal(now.pools.builder.topUpNeeded, 0n, `seed ${seed}`);
      assert.equal(now.left.overpaid, undefined, `seed ${seed}: asked twice`);
      if (overpaid.amount > BigInt(file.people.length * period + 1)) {
        // Less is asked for again, or comes out of someone's pay, except for a unit per person and period of rounding.
        const units = BigInt(file.people.length * period + 1);
        const less = after(overpaid, units);
        const lower = [...earned(before)].some(([who, amount]) => (earned(less).get(who) ?? 0n) < amount);
        assert.ok(less.left.overpaid !== undefined || lower, `seed ${seed}: asked for too much`);
      }
      // Nobody's pay goes down. `top-up.test.ts` covers a file that holds less in a later period than in an earlier one.
      ++seen.nobodyLess;
      for (const [who, amount] of earned(before)) assert.ok((earned(now).get(who) ?? 0n) >= amount, `seed ${seed}: ${who} gets less`);
    }
    if (regularPay !== undefined) {
      ++seen.regularPay;
      if (overpaid !== undefined && overpaid.amount > 0n) ++seen.both;
      if (regularPay.parts.some((p) => p.period < period)) ++seen.earlierPeriods;
      const now = after(regularPay);
      assert.deepEqual(now.left, { overpaid: undefined, regularPay: undefined }, `seed ${seed}`);
      assert.equal(now.pools.builder.topUpNeeded, 0n, `seed ${seed}`);
      assert.ok(now.periods.every((p) => p.period < first || p.builder.shortfall === 0n), `seed ${seed}`);
      if (regularPay.amount > 0n) {
        const { left } = after(regularPay, 1n);
        assert.equal(left.regularPay?.amount ?? left.overpaid?.amount, 1n, `seed ${seed}: asked for too much`);
      }
    }
  }
  for (const [what, count] of Object.entries(seen)) assert.ok(count >= 3, `only ${count} histories have: ${what}`);
});

test("money from an outsider never lowers what anyone can claim, on 300 random histories", () => {
  let raised = 0;
  for (let seed = 1; seed <= 300; ++seed) {
    const period = 1 + (seed % 4);
    const { logs, payroll, dormancy } = history(seed, period);
    const events = decodeLogs(logs, { paymentPool: POOL, skypierVPN: VPN });
    const total = (extra: bigint) => {
      const topUp = { time: at(period + 2, 1), name: "topUp", pool: "builder", amount: extra } as const;
      return computePayout([...events, topUp], parsePayroll(payroll, calendar), parseDormancy(dormancy), calendar, period).pools.builder;
    };
    const before = total(0n);
    for (const extra of [1n, 3n, 1_000_003n]) {
      const after = new Map(total(extra).accounts.map((a) => [a.account, a.cumulative]));
      for (const { account, cumulative } of before.accounts) {
        assert.ok((after.get(account) ?? 0n) >= cumulative, `seed ${seed}: ${extra} more lowers ${account}`);
        if ((after.get(account) ?? 0n) > cumulative) ++raised;
      }
    }
  }
  assert.ok(raised > 50, `only ${raised} amounts changed at all`);
});

test("the Python check refuses a result that was changed", () => {
  const { out } = compute(3);
  const file = join(out, "result.json");
  const good = JSON.parse(readFileSync(file, "utf8"));
  const changes: [string, (r: typeof good) => void][] = [
    ["an amount in the tree", (r) => (r.pools.network.tree.claims[0].cumulativeAmount += "0")],
    ["the root", (r) => (r.pools.network.tree.root = node(1))],
    ["a proof", (r) => r.pools.network.tree.claims[0].proof.push(node(1))],
    ["a share", (r) => (r.periods[0].network.income += "1")],
    ["the amount to recover", (r) => (r.pools.network.accounts[0].toRecover += "1")],
    ["what an account earned", (r) => (r.pools.network.accounts[0].earned += "1")],
    ["what an account claimed", (r) => (r.pools.network.accounts[0].claimed += "1")],
    ["a pool's total", (r) => (r.pools.network.total += "1")],
    ["what a pool has paid", (r) => (r.pools.network.claimed += "1")],
    ["all regular pay owed", (r) => (r.periods[0].builder.owed += "1")],
    ["the top-ups used", (r) => (r.periods[0].builder.topUpsUsed += "1")],
  ];
  for (const [what, change] of changes) {
    const bad = structuredClone(good);
    change(bad);
    writeFileSync(file, JSON.stringify(bad));
    const { status, stdout } = check(out);
    assert.equal(status, 1, what);
    assert.match(stdout, /DIFFERENT/, what);
  }
  writeFileSync(file, JSON.stringify(good));
  assert.equal(check(out).status, 0);

  const [first, second] = readdirSync(join(out, "claims")).map((name) => join(out, "claims", name)) as [string, string];
  const [own, other] = [readFileSync(first, "utf8"), readFileSync(second, "utf8")];
  const wrong: [string, string][] = [
    ["someone else's file", other],
    ["another amount", own.replace(/"amount": "/, '$&1')],
    ["a changed transaction", own.replace(/"data": "0x(........)/, '"data": "0x00000000')],
    ["a field that doesn't belong there", own.replace("{", '{ "alsoPaid": [],')],
  ];
  for (const [what, text] of wrong) {
    writeFileSync(first, text);
    const { status, stdout } = check(out);
    assert.equal(status, 1, what);
    assert.match(stdout, /DIFFERENT {2}claim file of/, what);
  }
  rmSync(first);
  assert.match(check(out).stdout, /DIFFERENT {2}who gets a claim file/);
});
