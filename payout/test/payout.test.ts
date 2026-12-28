/** Lifetime totals, corrections, trees, and what the report says about them (spec §4). */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import type { Address, Hex } from "viem";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, keccak256, parseAbi, parseAbiParameters, toFunctionSelector, toHex, zeroAddress } from "viem";

import type { PostedRoot } from "../src/chain.ts";
import { checkSetup } from "../src/chain.ts";
import { claimFiles } from "../src/claims.ts";
import type { PayoutEvent } from "../src/events.ts";
import type { Payroll } from "../src/files.ts";
import { parseDormancy, parsePayroll } from "../src/files.ts";
import { whyPause } from "../src/pause.ts";
import type { BuilderTopUp, TopUp } from "../src/payout.ts";
import { builderTopUp, checkHolds, closedThrough, overpaidAccounts } from "../src/payout.ts";
import { changesSince, checkNoneLost, claimedPay } from "../src/previous.ts";
import type { ReportInput } from "../src/report.ts";
import { usdc, warnings, writeReport } from "../src/report.ts";
import type { PoolTree } from "../src/tree.ts";
import { buildTree } from "../src/tree.ts";
import type { TestHold, TestPerson } from "./helpers.ts";
import {
  ANA,
  BEN,
  CAM,
  USDC,
  activeFrom,
  at,
  builder,
  calendar,
  claimed,
  date,
  dormancyText,
  node,
  payment,
  payrollText,
  posted,
  run,
  topUp,
} from "./helpers.ts";

const active = activeFrom(at(0, 10), ANA, node(1));

test("the tree matches the contract's known-answer test (test_MerkleLeafFormat, test_MerkleLeafBindsPool)", () => {
  const a = "0x00000000000000000000000000000000000A11cE";
  const b = "0x0000000000000000000000000000000000000B0b";
  const two = [
    { account: a, cumulative: 1_000_000n },
    { account: b, cumulative: 2_500_000n },
  ] as const;
  const leafA = "0xcfa477783ebf125a9c2ccbd5e952400c1dd390d04e1e880c048785e900719c97";
  const leafB = "0x9fd7d2e80c058ed700bae96ad7aff8137afc7b7b2ad868771b1281e3355f0b65";

  const tree = buildTree("network", [...two], 3_500_000n, 0);
  assert.equal(tree.root, "0x35152e7fd0bc3b32cb610677d212333ef886da827e57a2f631413dae139a012c");
  // In a tree of two, each proof is the other leaf.
  assert.deepEqual(tree.claims.map((c) => c.proof), [[leafB], [leafA]]);
  assert.equal(buildTree("network", [...two].reverse(), 3_500_000n, 0).root, tree.root);
  // In a tree of one, the root is the leaf. The Builder leaf differs because it holds the pool number.
  assert.equal(
    buildTree("builder", [two[0]], 1_000_000n, 0).root,
    "0xfbb621558980b7a649b6bcb7242de13e4f8375af55a5701ffe3ef9eb5a56c38d",
  );
});

test("each person's claim file holds only their own amounts, from every pool that owes them something", () => {
  // Network Pool: ANA and BEN earn 50 each. Builder Pool: ANA is owed 1,440 and there are 100, so she gets 100.
  // BEN has claimed all of his. ANA has claimed 20 of her Network Pool share.
  const p = run(
    1,
    [
      ...activeFrom(at(0, 9), ANA, node(1)),
      ...activeFrom(at(0, 9), BEN, node(2)),
      payment(at(1, 2), USDC(100), USDC(100)),
      claimed(at(2, 1), "network", ANA, USDC(20)),
      claimed(at(2, 1), "network", BEN, USDC(50)),
    ],
    { people: [{ account: ANA }] },
  );
  const config = { chainId: 84532, paymentPool: node(9).slice(0, 42) as Address } as ReportInput["config"];
  const files = claimFiles(p, config, 1);
  assert.deepEqual(files.map((f) => [f.account, f.amount]), [[ANA, "130.000000 USDC"]]); // 50 - 20 + 100
  const [file] = files;
  assert.deepEqual(file?.claims.map((c) => [c.pool, c.cumulativeAmount]), [[0, USDC(50)], [1, USDC(100)]]);
  assert.deepEqual(file?.claims[0]?.proof, p.pools.network.tree?.claims.find((c) => c.account === ANA)?.proof);

  // The transaction makes exactly these claims.
  const abi = parseAbi([
    "struct ClaimRequest { uint8 pool; uint256 cumulativeAmount; bytes32[] proof; }",
    "function claimMany(ClaimRequest[] requests) returns (uint256 total)",
  ]);
  assert.equal(file?.transaction.to, config.paymentPool);
  assert.deepEqual(decodeFunctionData({ abi, data: file?.transaction.data as Hex }).args, [file?.claims]);
});

test("the report says what to do after posting: check, then send each person only their own file", () => {
  const events = [payment(at(1, 2), 0n, USDC(2_000))];
  const input = reportInput(1, events, [{ account: ANA }]);
  const text = writeReport({ ...input, posted: { network: undefined, builder: undefined } });
  assert.match(text, /\*\*Network Pool: post nothing\.\*\* Nobody has earned anything from this pool yet/);
  const after = text.split("## After posting")[1]?.split("## ")[0] ?? "";
  assert.match(after, /run the script again.*\n- Then send each person their own file from `claims\/` in this folder, privately \(3 in all\)/);

  // Once the root is on-chain with the right values, the report says that instead of giving them again.
  const done = writeReport(input);
  assert.match(done, /\*\*Builder Pool: post nothing\.\*\* The root on-chain is this one/);
  assert.match(done, /Everything was posted right\. Now send each person their own file/);
  assert.doesNotMatch(done, /setMerkleRoot|## After posting/);
  // With only one of two roots on-chain, the other is still to be posted.
  const both = run(1, [...events, ...active, payment(at(1, 2), USDC(10))], { people: [{ account: ANA }] });
  const { root, totalCumulative } = both.pools.builder.tree as PoolTree;
  const builderOnly = { network: undefined, builder: { root, total: totalCumulative, periodEnd: calendar.endTime(1) } };
  const half = writeReport({ ...input, payout: both, posted: builderOnly });
  assert.match(half, /\*\*Network Pool\*\*: `setMerkleRoot`/);
  assert.match(half, /Builder Pool: post nothing/);
  assert.match(half, /## After posting/);
  assert.doesNotMatch(half, /Everything was posted right/);
  // One wrong value, and it gives them again.
  const right = input.posted.builder as PostedRoot;
  for (const wrong of [{ root: node(5) }, { total: right.total + 1n }, { periodEnd: calendar.endTime(0) }]) {
    assert.match(writeReport({ ...input, posted: { ...input.posted, builder: { ...right, ...wrong } } }), /setMerkleRoot/);
  }
});

test("a period adds to the lifetime total", () => {
  const p = run(2, [payment(at(1, 2), USDC(10)), payment(at(2, 2), USDC(4)), ...active]);
  assert.equal(p.pools.network.tree?.claims[0]?.cumulativeAmount, USDC(14));
  assert.equal(p.pools.network.tree?.periodEnd, calendar.endTime(2));
});

test("nobody has ever earned anything: no tree", () => {
  const p = run(1, [payment(at(1, 2), USDC(10), USDC(5))]);
  assert.equal(p.pools.network.tree, undefined);
  assert.equal(p.pools.builder.tree, undefined);
});

test("a correction leaves nobody with anything: an empty root replaces the one on-chain", () => {
  const events = [payment(at(1, 2), USDC(10)), posted(at(2, 1), "network", 1, USDC(10))];
  const p = run(1, events);
  // Without it, the root on-chain would keep paying what nobody has earned. Nobody can claim as the zero address.
  assert.deepEqual(p.pools.network.accounts, []);
  assert.equal(p.pools.network.tree?.totalCumulative, 0n);
  assert.deepEqual(p.pools.network.tree?.claims, [{ account: zeroAddress, cumulativeAmount: 0n, proof: [] }]);
  const leaf = encodeAbiParameters(parseAbiParameters("uint8, address, uint256"), [0, zeroAddress, 0n]);
  assert.equal(p.pools.network.tree?.root, keccak256(keccak256(leaf)));
  assert.equal(p.pools.builder.tree, undefined); // No root there, so nothing to replace.
  const config = { chainId: 84532, paymentPool: ANA } as ReportInput["config"];
  assert.deepEqual(claimFiles(p, config, 1), []);
  // The report says whether the root on-chain still pays anyone. One period later it is the empty one already.
  const report = (root: Hex) => writeReport({ ...reportInput(1, builderPay, [{ account: ANA }]), payout: p, posted: { network: { root, total: 0n, periodEnd: 1 }, builder: undefined } });
  assert.match(report(node(1)), /This root replaces the one on-chain, which still lets people claim\./);
  assert.match(report(p.pools.network.tree?.root as Hex), /The root on-chain pays nobody either\. This is the same one, with the right total and period end\./);
});

test("claimed 1,200 but earned 1,000: the tree keeps 1,200, and earning 1,000 more gives 800 to claim", () => {
  const events = [
    payment(at(1, 2), USDC(1_000)),
    topUp(at(1, 3), "network", USDC(500)),
    ...active,
    claimed(at(2, 1), "network", ANA, USDC(1_200)),
    payment(at(2, 2), USDC(1_000)),
  ];
  const first = run(1, events).pools.network;
  assert.deepEqual(first.accounts, [
    { account: ANA, earned: USDC(1_000), claimed: USDC(1_200), cumulative: USDC(1_200), toRecover: USDC(200) },
  ]);
  const second = run(2, events).pools.network;
  assert.equal(second.tree?.claims[0]?.cumulativeAmount, USDC(2_000));
  assert.equal(second.accounts[0]?.toRecover, 0n);
});

test("overpaid by 200 with no spare money: others keep their full amount and the Safe must add 200", () => {
  // BEN should never have been paid. ANA earned all 1,440 the pool took in; BEN claimed 200 of it.
  const p = run(1, [payment(at(1, 2), 0n, USDC(1_440)), claimed(at(2, 1), "builder", BEN, USDC(200))], {
    people: [{ account: ANA }],
  }).pools.builder;
  assert.deepEqual(p.accounts.map((a) => [a.account, a.cumulative]), [
    [ANA, USDC(1_440)],
    [BEN, USDC(200)],
  ]);
  assert.equal(p.total, USDC(1_640));
  assert.equal(p.topUpNeeded, USDC(200));
});

test("a top-up that covers an overpayment closes the gap, and stays closed in the next period", () => {
  // BEN left on day 5 but was paid for all of period 1: 1,440 claimed, 1,440 x 5 / 14 = 514.285714 earned.
  // ANA's corrected total for the two periods is all the rest, so the pool is 925.714286 short.
  const people = [{ account: ANA }, { account: BEN, departure: { date: date(1, 5), type: "voluntary" } }];
  const events = [
    payment(at(1, 2), 0n, USDC(3_000)),
    posted(at(2, 1), "builder", 1),
    claimed(at(2, 2), "builder", BEN, USDC(1_440)),
    payment(at(2, 3), 0n, USDC(2_000)),
  ];
  const before = run(2, events, { people });
  assert.equal(before.pools.builder.topUpNeeded, 925_714_286n);
  events.push(topUp(at(3, 1), "builder", 925_714_286n));
  const after = run(2, events, { people });
  assert.equal(after.pools.builder.topUpNeeded, 0n);
  assert.equal(after.pools.builder.tree?.root, before.pools.builder.tree?.root);
  events.push(posted(at(3, 2), "builder", 2), payment(at(3, 3), 0n, USDC(2_000)));
  assert.equal(run(3, events, { people }).pools.builder.topUpNeeded, 0n);
});

test("23.68 overpaid while the pool is short: the Safe adds 23.68, not the whole payroll", () => {
  // Both owed 4,320 for a full period; BEN left on day 5 and is owed 1,542.857142. Clients paid 100 in each period.
  // Period 1 pays BEN 100 x 1,542.857142 / 5,862.857142 = 26.315789(4), and he has claimed 50: 23.684211 too much.
  const people = [
    { account: ANA, level: "3.000" },
    { account: BEN, level: "3.000", departure: { date: date(1, 5), type: "voluntary" } },
  ];
  const events = [
    payment(at(1, 2), 0n, USDC(100)),
    posted(at(2, 1), "builder", 1),
    claimed(at(2, 2), "builder", BEN, USDC(50)),
    payment(at(2, 3), 0n, USDC(100)),
  ];
  const { overpaid } = topUpFor(2, events, people);
  assert.deepEqual(money(overpaid), { amount: 23_684_211n, hold: { fromPeriod: 2, amount: 23_684_211n } });

  const paid = [...events, topUp(at(3, 1), "builder", 23_684_211n)];
  const held = [{ fromPeriod: 2, usdc: "23.684211" }];
  const p = run(2, paid, { people, held });
  assert.equal(p.pools.builder.topUpNeeded, 0n);
  assert.deepEqual(p.periods[1]?.builder.people, run(2, events, { people }).periods[1]?.builder.people);
  // Without the line in the payroll file, the money goes to ANA's regular pay and the gap stays. She then has 73.684210
  // and 123.684211, and BEN 50. That is 247.368421, and the pool got 223.684211.
  assert.equal(run(2, paid, { people }).pools.builder.topUpNeeded, 23_684_210n);
  // It stays held in a later short period, until an entry frees it.
  const later = [...paid, posted(at(3, 2), "builder", 2), payment(at(3, 3), 0n, USDC(100))];
  assert.equal(run(3, later, { people, held }).periods[2]?.builder.people[0]?.regular, USDC(100));
  const freed = [...held, { fromPeriod: 3, usdc: "0" }];
  assert.equal(run(3, later, { people, held: freed }).periods[2]?.builder.people[0]?.regular, 123_684_211n);
});

test("money already in the pool lowers what the Safe is asked to add", () => {
  // Clients pay ANA's 1,440 in both periods, and 100 of top-ups is unspent. BEN should never have been paid and has
  // claimed 300: 200 more is needed, and all 300 must be held.
  const events = [
    payment(at(1, 2), 0n, USDC(1_440)),
    topUp(at(1, 3), "builder", USDC(100)),
    posted(at(2, 1), "builder", 1),
    claimed(at(2, 2), "builder", BEN, USDC(300)),
    payment(at(2, 3), 0n, USDC(1_440)),
  ];
  assert.deepEqual(money(topUpFor(2, events, [{ account: ANA }]).overpaid), {
    amount: USDC(200),
    hold: { fromPeriod: 2, amount: USDC(300) },
  });
});

test("the same events in the same files give the same roots, also after a later period has started", () => {
  const events = [payment(at(1, 2), USDC(700), USDC(3_000)), ...active, ...activeFrom(at(1, 8), BEN, node(2))];
  const later = [payment(at(2, 2), USDC(9), USDC(9)), ...activeFrom(at(2, 3), BEN, node(3))];
  const people = [{ account: ANA }];
  const first = run(1, events, { people }).pools;
  const again = run(1, [...events, ...later], { people }).pools;
  assert.equal(again.network.tree?.root, first.network.tree?.root);
  assert.equal(again.builder.tree?.root, first.builder.tree?.root);
});

const asJson = (value: unknown) => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));

/** The amount and the line of a top-up. */
const money = (step: TopUp | undefined) => step && { amount: step.amount, hold: step.hold };
const steps = ({ overpaid, regularPay }: BuilderTopUp) => ({ overpaid: money(overpaid), regularPay });

const topUpFor = (period: number, events: PayoutEvent[], people: TestPerson[], held?: TestHold[]) =>
  builderTopUp(
    events,
    parsePayroll(payrollText(people, undefined, held), calendar),
    parseDormancy(dormancyText([])),
    calendar,
    period,
    at(period + 1, 2),
  );

/** What the report is made from, for a run of `period`. */
/** As if every claim was for the first `periods` periods. */
const firstPeriods = (periods: number) => () => ({ periods, rest: 0n });

function reportInput(period: number, events: PayoutEvent[], people: TestPerson[], previousPeople?: TestPerson[]): ReportInput {
  const before = run(period, events, { people: previousPeople ?? people });
  const payout = run(period, events, { people });
  const { root, totalCumulative: total } = before.pools.builder.tree as PoolTree;
  return {
    period,
    calendar,
    config: { chainId: 84532, paymentPool: ANA, skypierVPN: BEN, fromBlock: 0, logBlockRange: 1, period1Start: "" },
    block: { number: 1, hash: node(1), time: at(2, 2) },
    fileHashes: { payroll: "aa", dormancy: "bb" },
    payout,
    claimFiles: 3,
    posted: { network: undefined, builder: { root, total, periodEnd: calendar.endTime(period) } },
    paused: false,
    pauseFirst: undefined,
    topUp: topUpFor(period, events, people),
    overpaid: overpaidAccounts(payout, firstPeriods(period)),
    people: parsePayroll(payrollText(people), calendar).people,
    changes:
      previousPeople &&
      changesSince(
        {
          result: asJson(before),
          config: '{"period1Start":"2027-01-04"}',
          payroll: payrollText(previousPeople),
          dormancy: dormancyText([]),
        },
        payout,
        {
          config: '{"period1Start":"2027-01-04"}',
          payroll: payrollText(people),
          dormancy: dormancyText([{ nodeId: node(1), date: date(1, 5) }]),
        },
      ),
  };
}
const builderPay = [payment(at(1, 2), 0n, USDC(3_000))];

test("the report gives the exact shortfall, and how to cover it while that is still possible", () => {
  // Owed 3,600, the pool has 3,000.
  const people = [{ account: ANA, level: "2.500" }];
  const input = { ...reportInput(1, builderPay, people, people), posted: { network: undefined, builder: undefined } };
  const open = warnings(input).join("\n");
  assert.match(open, /shortfall: 600\.000000 USDC/);
  assert.match(open, /add 600\.000000 USDC \(600\.000000 for period 1\): approve .*fundPool with pool 1 and 600000000 base units/);
  // Once the period has a root, a top-up counts for a later period, so the report must not ask for one.
  const closed = warnings(reportInput(1, [...builderPay, posted(at(2, 1), "builder", 1)], people)).join("\n");
  assert.match(closed, /shortfall: 600\.000000 USDC.*already posted/);
  assert.doesNotMatch(closed, /fundPool/);
});

test("nobody paid in period 1, so it has no root: the report asks for both periods' pay in one amount", () => {
  // ANA is owed 1,440 for each period. Clients paid 440 in period 2. A top-up fills period 1 first.
  const events = [payment(at(2, 2), 0n, USDC(440))];
  const people = [{ account: ANA }];
  assert.deepEqual(steps(topUpFor(2, events, people)), {
    overpaid: undefined,
    regularPay: {
      amount: USDC(2_440),
      hold: undefined,
      parts: [
        { period: 1, amount: USDC(1_440) },
        { period: 2, amount: USDC(1_000) },
      ],
    },
  });
  const paid = run(2, [...events, topUp(at(3, 1), "builder", USDC(2_440))], { people });
  assert.equal(paid.pools.builder.total, USDC(2_880));
});

test("someone overpaid is owed regular pay: one top-up pays it in full, and that also recovers the excess", () => {
  // ANA was entered with a start two weeks too early and claimed 1,440 for period 1. She and BEN started on day 8: 720
  // each. Period 2 owes both 1,440 and clients paid nothing. Only covering her takes the 720 she got too much. Full pay
  // takes 2,880: she has then earned 2,160, more than she claimed, so nothing has to be held. Both together would be
  // 720 too much.
  const people = [ANA, BEN].map((account) => ({ account, startDate: date(1, 8) }));
  const events = [
    payment(at(1, 2), 0n, USDC(1_440)),
    posted(at(2, 1), "builder", 1),
    claimed(at(2, 2), "builder", ANA, USDC(1_440)),
  ];
  assert.deepEqual(steps(topUpFor(2, events, people)), {
    overpaid: { amount: USDC(720), hold: { fromPeriod: 2, amount: USDC(720) } },
    regularPay: { amount: USDC(2_880), hold: undefined, parts: [{ period: 2, amount: USDC(2_880) }] },
  });
  const inFull = run(2, [...events, topUp(at(3, 1), "builder", USDC(2_880))], { people }).pools.builder;
  assert.deepEqual([inFull.total, inFull.received, inFull.topUpNeeded], [USDC(4_320), USDC(4_320), 0n]);
  // After the first top-up, 2,160 more pays everyone, if the hold is lowered to 0.
  const covered = [...events, topUp(at(3, 1), "builder", USDC(720))];
  assert.deepEqual(steps(topUpFor(2, covered, people, [{ fromPeriod: 2, usdc: "720" }])), {
    overpaid: undefined,
    regularPay: { amount: USDC(2_160), hold: { fromPeriod: 2, amount: 0n }, parts: [{ period: 2, amount: USDC(2_160) }] },
  });
  const text = warnings({ ...reportInput(2, events, people), topUp: topUpFor(2, events, people) }).join("\n");
  assert.match(text, /add 2,880\.000000 USDC \(2,880\.000000 for period 2\).*\*\*Do this instead of the step above, not as well/);
});

test("correcting a posted period: a top-up that arrived since then counts, and client money doesn't", () => {
  // Period 1 paid ANA 1,440. BEN should never have been paid and has claimed 600. In period 2, 500 was added.
  const base = [
    payment(at(1, 2), 0n, USDC(1_440)),
    posted(at(2, 1), "builder", 1),
    claimed(at(2, 2), "builder", BEN, USDC(600)),
  ];
  const people = [{ account: ANA }];
  const hold = { fromPeriod: 2, amount: USDC(600) };
  assert.deepEqual(money(topUpFor(1, [...base, topUp(at(2, 3), "builder", USDC(500))], people).overpaid), { amount: USDC(100), hold });
  // Period 2's clients paid as much as is missing, or a bit less: either way that money belongs to period 2.
  for (const [paid, refused] of [[600_000_000n, false], [599_999_999n, true]] as const) {
    const events = [...base, payment(at(2, 3), 0n, paid)];
    assert.deepEqual(money(topUpFor(1, events, people).overpaid), { amount: USDC(600), hold });
    const input = reportInput(1, events, people);
    assert.equal(input.payout.pools.builder.topUpNeeded > 0n, refused);
    assert.match(warnings(input).join("\n"), refused ? /contract will refuse this root/ : /accepts this root, but the next payout spends/);
  }
});

test("client money that waits for the next period doesn't cover overpaid accounts", () => {
  // ANA was laid off in period 1 and is still paid 1,440. Clients paid 2,000 in period 2, and nobody can get a bonus, so
  // 560 waits for period 3. BEN has claimed 500 that he never earned. The contract accepts the root, thanks to the 560.
  const people = [{ account: ANA, departure: { date: date(1, 14), type: "layoff" } }];
  const events = [
    payment(at(1, 2), 0n, USDC(1_440)),
    posted(at(2, 1), "builder", 1),
    claimed(at(2, 2), "builder", BEN, USDC(500)),
    payment(at(2, 3), 0n, USDC(2_000)),
  ];
  assert.equal(run(2, events, { people }).pools.builder.topUpNeeded, 0n);
  assert.deepEqual(steps(topUpFor(2, events, people)), {
    overpaid: { amount: USDC(500), hold: { fromPeriod: 2, amount: USDC(500) } },
    regularPay: undefined,
  });
});

test("the line for overpaid accounts is forgotten: the report asks for it, not for the money again", () => {
  // BEN claimed 500 that he never earned. Period 2 owes ANA 1,440 and clients paid 1,000. The Safe added 500 + 440.
  const people = [{ account: ANA }];
  const events = [
    payment(at(1, 2), 0n, USDC(1_440)),
    posted(at(2, 1), "builder", 1),
    claimed(at(2, 2), "builder", BEN, USDC(500)),
    payment(at(2, 3), 0n, USDC(1_000)),
    topUp(at(3, 1), "builder", USDC(940)),
  ];
  const line = { amount: 0n, hold: { fromPeriod: 2, amount: USDC(500) } };
  assert.deepEqual(steps(topUpFor(2, events, people)), { overpaid: line, regularPay: undefined });
  const input = { ...reportInput(2, events, people), posted: { network: undefined, builder: undefined } };
  assert.match(warnings(input).join("\n"), /must hold 500\.000000 USDC for overpaid accounts, but it holds less.*`\{ "fromPeriod": 2, "usdc": "500\.000000" \}`/);
  // Until then, nothing may be posted.
  const report = writeReport(input);
  assert.match(report, /\*\*Nothing from this run\.\*\* `heldForOverpaid` in the payroll file must be raised first/);
  assert.doesNotMatch(report, /setMerkleRoot|## After posting/);
  assert.deepEqual(topUpFor(2, events, people, [{ fromPeriod: 2, usdc: "500" }]), { overpaid: undefined, regularPay: undefined });
});

test("a tiny top-up from an outsider can't hold up a payout", () => {
  // ANA, BEN and CAM are owed 1,440 each for period 2 and clients paid 100: 33.333333 each, and 0.000001 is left over.
  // ANA claimed 1,540 for period 1, 100 too much, so 66.666667 is still to be recovered. The contract would accept
  // 66.666666, because of what is left over. But then 0.000002 from anyone gives each 0.000001 more, and it refuses.
  const people = [ANA, BEN, CAM].map((account) => ({ account }));
  const events = [
    payment(at(1, 2), 0n, USDC(4_320)),
    posted(at(2, 1), "builder", 1),
    claimed(at(2, 2), "builder", ANA, USDC(1_540)),
    payment(at(2, 3), 0n, USDC(100)),
  ];
  const needed = 66_666_667n;
  assert.deepEqual(money(topUpFor(2, events, people).overpaid), { amount: needed, hold: { fromPeriod: 2, amount: needed } });
  const held = [{ fromPeriod: 2, usdc: "66.666667" }];
  const refused = (amount: bigint, extra: bigint) =>
    run(2, [...events, topUp(at(3, 1), "builder", amount), topUp(at(3, 1), "builder", extra)], { people, held }).pools.builder.topUpNeeded;
  for (const extra of [0n, 1n, 2n, 3n, 1_000n]) {
    assert.equal(refused(needed, extra), 0n);
    const all = [...events, topUp(at(3, 1), "builder", needed), topUp(at(3, 1), "builder", extra)];
    assert.equal(topUpFor(2, all, people, held).overpaid, undefined, `${extra} from an outsider asks for another run`);
  }
});

test("a line that lowers a posted period's pay stops the script, and so does one that falls between two open periods", () => {
  const lines = (...held: [number, string][]) =>
    parsePayroll(payrollText([{ account: ANA }], undefined, held.map(([fromPeriod, usdc]) => ({ fromPeriod, usdc }))), calendar);
  const check = (now: Payroll, before: Payroll | undefined, closed: number, period: number) => () => checkHolds(now, before, closed, period);
  // Period 2 has a root. It held nothing, so the line may start in period 3, but not in period 2.
  const changed = /heldForOverpaid is 720 for period 2, but was 0 when its root was posted.*start the new line at period 3$/;
  assert.throws(check(lines([2, "720"]), lines(), 2, 3), changed);
  assert.throws(check(lines([2, "720"]), lines(), 2, 2), changed);
  assert.throws(check(lines([1, "0.5"], [2, "0"]), lines(), 2, 3), /is 0\.5 for period 1, but was 0 when/);
  // Holding less corrects a mistake: it only pays more.
  assert.doesNotThrow(check(lines([2, "720"]), lines([2, "7200"]), 2, 2));
  // But not once period 3 has a root too, because the 6,480 may have paid people there.
  assert.throws(check(lines([2, "720"]), lines([2, "7200"], [3, "720"]), 3, 4), /is 720 for period 2, but was 7200 when.*start the new line at period 4$/);
  assert.doesNotThrow(check(lines([3, "720"]), lines(), 2, 3));
  assert.doesNotThrow(check(lines([2, "720"]), lines(), 1, 2));
  assert.doesNotThrow(check(lines([1, "720"], [2, "720.0"]), lines([1, "720"]), 2, 3));
  assert.doesNotThrow(check(lines([2, "720"]), undefined, 2, 3)); // The report says "Stop" when that folder is missing.
  // Periods 2 and 3 have no root.
  const falls = lines([2, "1000"], [3, "0"]);
  assert.throws(check(falls, lines(), 1, 3), /falls from 1000 to 0 in period 3, but period 2 has no root yet\. Use one amount from period 2 on/);
  assert.doesNotThrow(check(falls, falls, 2, 3)); // Period 2 is posted.
  assert.doesNotThrow(check(falls, lines(), 1, 2)); // Period 3 isn't paid yet.
  assert.doesNotThrow(check(lines([1, "9"], [2, "0"], [3, "5"]), lines([1, "9"]), 1, 3));
});

/** CAM claimed 2,160 for period 1, corrected to 1,440: 720 too much. ANA is owed 1,440 in every period. */
const TWO = [{ account: ANA }, { account: CAM, departure: { date: date(1, 14), type: "voluntary" } }];
const tooMuch = [
  payment(at(1, 2), 0n, USDC(3_600)),
  posted(at(2, 1), "builder", 1, USDC(3_600)),
  claimed(at(2, 1, 50_000), "builder", CAM, USDC(2_160)),
  claimed(at(2, 1, 50_000), "builder", ANA, USDC(1_440)),
];
const reportFor = (events: PayoutEvent[], held: TestHold[] | undefined, builderRoot?: PostedRoot) => {
  const payout = run(2, events, { people: TWO, held });
  return writeReport({ ...reportInput(2, events, TWO), payout, topUp: topUpFor(2, events, TWO, held), posted: { network: undefined, builder: builderRoot } });
};

test("money for overpaid accounts that can wait: before the posting or not at all, because a line for a posted period changes its pay", () => {
  // Period 2 has 1,000 from clients and 1,000 of top-ups. 440 of those pay ANA, 560 are left, and 160 is missing. The 720
  // that clients paid after period 2 covers that for now.
  const events = [...tooMuch, payment(at(2, 3), 0n, USDC(1_000)), topUp(at(2, 5), "builder", USDC(1_000)), payment(at(3, 1, 10), 0n, USDC(720))];
  const hold = { fromPeriod: 2, amount: USDC(720) };
  assert.deepEqual(topUpFor(2, events, TWO).overpaid, { amount: USDC(160), hold, tooLow: true, morePay: 0n });
  // The file doesn't hold the 560 either, so waiting would cost the Safe 720 in place of 160.
  assert.match(reportFor(events, undefined), /\*\*Do the following before you post\.\*\* Otherwise the next payout also spends the top-ups/);
  assert.match(reportFor(events, undefined), /setMerkleRoot/);
  // Found after period 2 was posted, the line starts in period 3. The 560 still can't wait for the payout after it.
  const { root, totalCumulative: total, periodEnd } = run(2, events, { people: TWO }).pools.builder.tree as PoolTree;
  const late = [...events, posted(at(3, 1, 20), "builder", 2, total)];
  assert.deepEqual(topUpFor(2, late, TWO).overpaid, { amount: USDC(160), hold: { ...hold, fromPeriod: 3 }, tooLow: true, morePay: 0n });
  assert.match(reportFor(late, undefined, { root, total, periodEnd }), /\*\*Do the following before the next payout\.\*\*/);
  // Without any top-ups there, it can wait, but then the line must wait too.
  const none = [...tooMuch, payment(at(2, 3), 0n, USDC(1_440)), payment(at(3, 1, 10), 0n, USDC(720))];
  assert.deepEqual(topUpFor(2, none, TWO).overpaid, { amount: USDC(720), hold, tooLow: false, morePay: 0n });
  assert.match(reportFor(none, undefined), /\*\*Either do the following before you post, or post now and do none of it:\*\*/);
  // If the line is there already, only money is missing, and that changes nobody's pay at any time.
  const line = [{ fromPeriod: 2, usdc: "720" }];
  assert.deepEqual(topUpFor(2, none, TWO, line).overpaid, { amount: USDC(720), hold: undefined, tooLow: false, morePay: 0n });
  const some = [...none, topUp(at(3, 1, 11), "builder", USDC(100))];
  assert.deepEqual(topUpFor(2, some, TWO, line).overpaid, { amount: USDC(620), hold: undefined, tooLow: false, morePay: 0n });
  assert.match(reportFor(none, line), /The Safe can add it now or then\./);
  // This is why: posted first, then the money and the line of period 2. ANA's posted 1,440 would drop to 1,280.
  const after = [...events, posted(at(3, 1, 20), "builder", 2), topUp(at(3, 1, 30), "builder", USDC(160))];
  assert.equal(builder(run(2, after, { people: TWO, held: line }), 2)[ANA]?.[0], USDC(1_280));
  assert.equal(builder(run(2, after, { people: TWO, held: [{ fromPeriod: 3, usdc: "720" }] }), 2)[ANA]?.[0], USDC(1_440));
  assert.equal(topUpFor(2, after, TWO, [{ fromPeriod: 3, usdc: "720" }]).overpaid, undefined);
});

test("money for overpaid accounts that also frees pay can't wait until after the posting", () => {
  // ANA has claimed 720 too much, and earns it back in period 2 if she is paid. The file holds 720, but only 500 is there.
  const people = [{ account: ANA }];
  const events = [
    payment(at(1, 2), 0n, USDC(1_440)),
    posted(at(2, 1), "builder", 1),
    claimed(at(2, 2), "builder", ANA, USDC(2_160)),
    topUp(at(2, 5), "builder", USDC(500)),
    payment(at(3, 1, 10), 0n, USDC(1_440)),
  ];
  const held = [{ fromPeriod: 2, usdc: "720" }];
  const asked = topUpFor(2, events, people, held);
  assert.deepEqual(asked.overpaid, { amount: USDC(220), hold: { fromPeriod: 2, amount: 0n }, tooLow: false, morePay: USDC(720) });
  const text = warnings({ ...reportInput(2, events, people), payout: run(2, events, { people, held }), topUp: asked }).join("\n");
  assert.match(text, /\*\*Do the following before you post\.\*\* It also gives 720\.000000 USDC more regular pay now\. If you post without that/);
  // Without a line, she is paid 500 now, and the 220 still has to come before the posting.
  const noLine = topUpFor(2, events, people);
  assert.deepEqual(noLine.overpaid, { amount: USDC(220), hold: undefined, tooLow: false, morePay: USDC(220) });
  const short = warnings({ ...reportInput(2, events, people), topUp: noLine }).join("\n");
  assert.match(short, /\*\*Do the following before you post\.\*\* It also gives 220\.000000 USDC/);
});

test("money that arrives after a right posting doesn't take it back, also without the line for it", () => {
  const events = [...tooMuch, payment(at(2, 3), 0n, USDC(1_440)), payment(at(3, 1, 10), 0n, USDC(720))];
  const { root, totalCumulative: total, periodEnd } = run(2, events, { people: TWO }).pools.builder.tree as PoolTree;
  const later = [...events, posted(at(3, 1, 20), "builder", 2, total), topUp(at(3, 1, 30), "builder", USDC(720))];
  const text = reportFor(later, undefined, { root, total, periodEnd });
  assert.match(text, /must hold 720\.000000 USDC.*`\{ "fromPeriod": 3, "usdc": "720\.000000" \}`/);
  assert.match(text, /Everything was posted right\. Now send/);
  assert.doesNotMatch(text, /Nothing from this run/);
});

test("a line that rises between two open periods, and holds too much in the last one, is lowered to what is needed", () => {
  // BEN claimed 500 that he never earned. Top-ups of 2,440 pay ANA's 1,440 in period 2, and period 3 holds the other 1,000.
  const people = [{ account: ANA }];
  const events = [payment(at(1, 2), 0n, USDC(1_440)), posted(at(2, 1), "builder", 1), claimed(at(2, 2), "builder", BEN, USDC(500)), topUp(at(2, 5), "builder", USDC(2_440))];
  const { overpaid } = topUpFor(3, events, people, [{ fromPeriod: 2, usdc: "0" }, { fromPeriod: 3, usdc: "1000" }]);
  // 500, and room for a base unit from someone else, rounded up to a cent.
  assert.deepEqual(money(overpaid), { amount: 0n, hold: { fromPeriod: 2, amount: USDC(500) + 10_000n } });
  assert.equal(overpaid?.morePay, USDC(500) - 10_000n);
  // With pay in full there is nothing to gain, but the line would swallow a later top-up.
  const full = topUpFor(3, [...events, payment(at(4, 1), 0n, 1n), topUp(at(4, 1, 5), "builder", USDC(940))], people, [{ fromPeriod: 2, usdc: "0" }, { fromPeriod: 3, usdc: "500" }]);
  assert.deepEqual(full, { overpaid: undefined, regularPay: undefined });
  const idle = topUpFor(2, events.slice(0, 2), people.slice(1), [{ fromPeriod: 2, usdc: "0" }, { fromPeriod: 3, usdc: "9" }]);
  assert.deepEqual(money(idle.overpaid), { amount: 0n, hold: { fromPeriod: 2, amount: 0n } });
});

test("a line that holds too much never stops the script, and is lowered in the period being paid", () => {
  // Nobody is overpaid and the pool is empty, but the file still holds 2,500. ANA is owed 1,440.
  const people = [{ account: ANA }];
  const lower = { fromPeriod: 1, amount: 0n };
  assert.deepEqual(steps(topUpFor(1, [], people, [{ fromPeriod: 1, usdc: "2500" }])), {
    overpaid: { amount: 0n, hold: lower },
    regularPay: { amount: USDC(1_440), hold: lower, parts: [{ period: 1, amount: USDC(1_440) }] },
  });
  // The pool has 2,000 of top-ups, all held: no new money is needed.
  const events = [topUp(at(1, 3), "builder", USDC(2_000))];
  const { overpaid, regularPay } = topUpFor(1, events, people, [{ fromPeriod: 1, usdc: "2500" }]);
  assert.deepEqual(regularPay, { amount: 0n, hold: lower, parts: [] });
  const text = warnings({ ...reportInput(1, builderPay, people), topUp: { overpaid, regularPay } }).join("\n");
  assert.match(text, /holds more for overpaid accounts than the 0\.000000 USDC.*1,440\.000000 USDC more regular pay now.*`\{ "fromPeriod": 1, "usdc": "0\.000000" \}`/);
  assert.match(text, /the pool has enough top-ups: end/);
  assert.match(text, /If you post without that, these people don't get it later/);
  // That is advice. It doesn't stop the payout, because anyone could then hold it up with a small top-up.
  const report = writeReport({ ...reportInput(1, builderPay, people), topUp: { overpaid, regularPay }, posted: { network: undefined, builder: undefined } });
  assert.match(report, /setMerkleRoot/);
});

test("freeing held money also pays the overpaid account: the report gives the final amount at once", () => {
  // ANA claimed 1,000 that she never earned in period 1, and the Safe's 1,000 is all held. In period 2 she and BEN are
  // each owed 1,440 and clients paid 400: 200 each, so 800 is still to be recovered. Freeing the other 200 pays her 100
  // more, so 700 is left, and so on. It settles at 600: 400 is free, she has earned 400 and BEN 400. The amount is
  // rounded up to a cent: 600.01 is held, 399.99 is free, and each has earned 200 + 199.995.
  const people = [{ account: ANA, startDate: date(2, 1) }, { account: BEN, startDate: date(2, 1) }];
  const events = [
    topUp(at(1, 1), "builder", USDC(1_000)),
    posted(at(2, 1), "builder", 1),
    claimed(at(2, 2), "builder", ANA, USDC(1_000)),
    payment(at(2, 3), 0n, USDC(400)),
  ];
  const { overpaid } = topUpFor(2, events, people, [{ fromPeriod: 1, usdc: "1000" }]);
  const morePay = overpaid?.morePay ?? 0n; // Before rounding up, so at most a cent more than 399.99.
  assert.ok(morePay >= 399_990_000n && morePay <= USDC(400), String(morePay));
  assert.deepEqual(overpaid, { amount: 0n, hold: { fromPeriod: 2, amount: 600_010_000n }, tooLow: false, morePay });
  const held = [{ fromPeriod: 1, usdc: "1000" }, { fromPeriod: 2, usdc: "600.01" }];
  assert.equal(topUpFor(2, events, people, held).overpaid, undefined);
  assert.deepEqual(builder(run(2, events, { people, held }), 2), { [ANA]: [399_995_000n, 0n], [BEN]: [399_995_000n, 0n] });
  // With 1,000 more in the pool, freeing all of it pays each 1,200: more than ANA has to make up for.
  const more = [topUp(at(1, 1), "builder", USDC(1_000)), ...events];
  const nothing = { amount: 0n, hold: { fromPeriod: 2, amount: 0n } };
  assert.deepEqual(money(topUpFor(2, more, people, [{ fromPeriod: 1, usdc: "2000" }]).overpaid), nothing);
});

test("no root is given while the Safe must top up first", () => {
  const events = [...builderPay, claimed(at(2, 1), "builder", BEN, USDC(200)), ...active, payment(at(1, 3), USDC(10))];
  const input = reportInput(1, events, [{ account: ANA }]);
  const text = writeReport({ ...input, posted: { network: undefined, builder: undefined } });
  assert.match(text, /## What the Safe posts\n\n\*\*Nothing from this run\.\*\* The Safe must top up first/);
  assert.doesNotMatch(text, /setMerkleRoot|## After posting/);
});

test("a period end typed one second early, or a day late, still closes the period", () => {
  const people = [{ account: ANA }];
  const root = (time: number, periodEnd: number): PayoutEvent => ({ ...posted(time, "builder", 1), periodEnd }) as PayoutEvent;
  for (const [time, periodEnd, covers] of [
    [at(2, 1), calendar.endTime(1), 1],
    [at(2, 1), calendar.endTime(1) - 1, 1],
    [at(2, 3), calendar.endTime(1) + 86_400, 1],
    [at(3, 1), calendar.endTime(2) - 1, 2],
    // Posted two periods late: period 2 still has no root.
    [at(3, 1), calendar.endTime(1), 1],
    [at(3, 1), calendar.endTime(1) - 1, 1],
    [at(3, 1), calendar.endTime(1) + 1, 1],
    [at(3, 1), calendar.endTime(1) + 6 * 86_400, 1],
    // The start of period 1 instead of its end.
    [at(2, 1), calendar.startTime(1), 1],
  ] as const) {
    assert.equal(closedThrough([root(time, periodEnd)], calendar), covers);
  }
  // The pool is 440 short for period 1. The 440 that arrive after its root count for period 2.
  const events = [payment(at(1, 2), 0n, USDC(1_000)), root(at(2, 1), calendar.endTime(1) - 1), topUp(at(2, 3), "builder", USDC(440))];
  assert.deepEqual(run(2, events, { people }).periods.map((p) => p.builder.available), [USDC(1_000), USDC(440)]);
});

test("only one pool's root was posted: the next run isn't refused, because that pool doesn't change", () => {
  // Period 1 is posted. Period 2's run gives two roots, but the Safe posts the Network Pool's and tops up the other.
  const people = [{ account: ANA }];
  const files = { config: "{}", payroll: payrollText(people), dormancy: dormancyText([]) };
  const onChain = (p: ReturnType<typeof run>, pool: "network" | "builder") => {
    const { root, totalCumulative: total, periodEnd } = p.pools[pool].tree as PoolTree;
    return { root, total, periodEnd };
  };
  const first = [...active, payment(at(1, 2), USDC(700), USDC(1_440))];
  const one = run(1, first, { people });
  const second = [...first, posted(at(2, 1), "network", 1), posted(at(2, 1), "builder", 1), payment(at(2, 2), USDC(700), USDC(1_000))];
  const two = run(2, second, { people });
  const again = run(2, [...second, posted(at(3, 1), "network", 2), topUp(at(3, 1), "builder", USDC(440))], { people });
  const now = { network: onChain(two, "network"), builder: onChain(one, "builder") };
  assert.equal(whyPause(now, changesSince({ result: asJson(one), ...files }, again, files), again), undefined);
  // That says nothing about the other pool: there someone can still be lowered, or have an unknown root.
  const lower = run(2, second, { people: [{ account: ANA, level: "1.000" }, { account: BEN }] });
  assert.equal(lower.pools.network.tree?.root, two.pools.network.tree?.root);
  const lowered = changesSince({ result: asJson(one), ...files }, lower, { ...files, payroll: payrollText([...people, { account: BEN }]) });
  assert.match(whyPause(now, lowered, lower) ?? "", /This payout lowers what \S+ can claim from the Builder Pool/);
  const unknown = { ...now, builder: { ...now.builder, root: node(5) } };
  assert.match(whyPause(unknown, changesSince({ result: asJson(one), ...files }, again, files), again) ?? "", /Builder Pool: the root on-chain/);
  // If the Network Pool's amounts do change, nobody can tell.
  const other = run(2, [...second, payment(at(2, 3), USDC(7))], { people });
  assert.match(whyPause(now, changesSince({ result: asJson(one), ...files }, other, files), other) ?? "", /Network Pool: the root on-chain/);
});

test("past days that are gone from the dormancy list stop the admin", () => {
  // The list holds only this period's days. BEN's node was dormant on two days of period 1, which would now be paid.
  const old = [4, 3].map((day) => ({ nodeId: node(2), date: date(1, day) }));
  const files = { config: "{}", payroll: payrollText([]), dormancy: dormancyText([{ nodeId: node(2), date: date(2, 1) }]) };
  const payout = run(2, [payment(at(1, 2), USDC(700)), ...active]);
  const changes = changesSince({ result: asJson(payout), ...files, dormancy: dormancyText(old) }, payout, files);
  const input = { ...reportInput(1, builderPay, [{ account: ANA }]), payout, changes };
  assert.match(warnings(input)[0] ?? "", /^\*\*Stop:\*\* 2 dormant day\(s\).* are gone, the earliest: 2027-01-06, node/);
  assert.match(warnings({ ...input, pauseFirst: "Because." })[0] ?? "", /^\*\*Stop:\*\* 2 dormant/);
  const kept = { ...files, dormancy: dormancyText([...old, { nodeId: node(2), date: date(2, 1) }]) };
  const right = changesSince({ result: asJson(payout), ...files, dormancy: dormancyText(old) }, payout, kept);
  assert.doesNotMatch(warnings({ ...input, changes: right }).join("\n"), /Stop:/);
});

test("an event that the previous payout read can't be missing now", () => {
  const log = (blockNumber: number, logIndex = 0) => ({ address: ANA, blockNumber, logIndex, time: 0, topics: [node(1)], data: "0xab" as const });
  const chain = (number: number, ...logs: ReturnType<typeof log>[]) => ({ chainId: 84532, block: { number, hash: node(1), time: 0 }, logs });
  const previous = { chain: JSON.stringify(chain(9, log(5), log(5, 1), log(8))) };
  assert.doesNotThrow(() => checkNoneLost(previous, chain(20, log(5), log(5, 1), log(8), log(15))));
  assert.throws(() => checkNoneLost(previous, chain(20, log(5), log(8), log(15))), /^Error: 1 events .* first from block 5\..*another provider/);
  assert.throws(() => checkNoneLost(previous, chain(20, log(5), log(5, 1), { ...log(8), data: "0xac" as "0xab" })), /block 8/);
  assert.throws(() => checkNoneLost(previous, chain(20, log(5), log(5, 1), { ...log(8), topics: [node(2)] })), /block 8/);
  assert.throws(() => checkNoneLost(previous, chain(20, log(5), log(5, 1), { ...log(8), address: BEN })), /block 8/);
  // Another provider may write the same event with other capitals.
  const capitals = { ...log(8), data: "0xAB" as "0xab" };
  assert.doesNotThrow(() => checkNoneLost(previous, chain(20, log(5), log(5, 1), capitals)));
  // An RPC that is behind the last one may not know the newest claims and top-ups. The same block is fine.
  assert.throws(() => checkNoneLost(previous, chain(8, log(5), log(5, 1), log(8))), /last finalized block is 8, but the previous payout read up to 9\..*try again later/);
  assert.doesNotThrow(() => checkNoneLost(previous, chain(9, log(5), log(5, 1), log(8))));
});

test("while PaymentPool is paused, the report ends the posting with unpause, and claims wait for it", () => {
  const input = { ...reportInput(1, builderPay, [{ account: ANA }], [{ account: ANA }]), paused: true };
  assert.match(writeReport(input), /Everything was posted right\. Once PaymentPool is unpaused, send each person/);
  const text = writeReport({ ...input, posted: { network: undefined, builder: undefined } });
  assert.match(text, /\| periodEnd \|[^\n]*\n\n\*\*Then `unpause`\*\*, last in the same Safe transaction/);
  assert.match(text, /Nobody can claim before that, also if you leave the roots as they are/);
  assert.doesNotMatch(writeReport({ ...input, paused: false, posted: { network: undefined, builder: undefined } }), /unpause/);
  // The folder on-chain is lost, so only the pause still protects people who can claim.
  assert.match(warnings({ ...input, changes: undefined })[0] ?? "", /^\*\*Stop:\*\* a root is already on-chain but no previous/);
});

test("the claim call that the README tells people to look for is the contract's", () => {
  const readme = readFileSync("README.md", "utf8");
  assert.match(readme, new RegExp(`starts with \`${toFunctionSelector("claimMany((uint8,uint256,bytes32[])[])")}\``));
});

test("the report lists file changes, past amounts that changed, and who can still claim the old amount", () => {
  // ANA was entered at level 2.000 (2,880 + a 120 bonus) and is corrected to 1.000 (1,440 + 1,560).
  // BEN was missing: with him, both are owed 1,440 and share the 120 left.
  const input = reportInput(1, builderPay, [{ account: ANA }, { account: BEN }], [{ account: ANA, level: "2.000" }]);
  assert.deepEqual(input.changes?.pastAmounts, [
    { pool: "builder", period: 1, account: ANA, before: USDC(3_000), now: USDC(1_500) },
    { pool: "builder", period: 1, account: BEN, before: 0n, now: USDC(1_500) },
  ]);
  assert.deepEqual(input.changes?.lowered, [
    { pool: "builder", account: ANA, before: USDC(3_000), now: USDC(1_500) },
  ]);
  assert.deepEqual(input.changes?.files.map((c) => c.split(":")[0]), [
    "payroll, changed",
    "payroll, added",
    "dormancy list, added",
  ]);
  const found = warnings({ ...input, paused: true }).join("\n");
  assert.match(found, /Amounts that the previous payout gave for its periods have changed/);
  assert.match(found, /This payout lowers what \S+ can claim from the Builder Pool in all from 3,000\.000000 to 1,500\.000000\. It was calculated while PaymentPool was paused/);
  assert.match(found, /unpause it in the same Safe transaction as the roots, after them/);
  assert.doesNotMatch(found, /isn't what the previous payout folder/);
});

test("a payout that lowers an amount, or could without anyone seeing it, needs a pause", () => {
  const level = (level: string) => [{ account: ANA, level }];
  const { posted, changes, payout } = reportInput(1, builderPay, level("1.000"), level("1.000"));
  assert.equal(whyPause(posted, changes, payout), undefined);
  const none = { network: undefined, builder: undefined };
  // Nothing on-chain, so nobody can claim yet: the first payout, or a folder that was never posted.
  assert.equal(whyPause(none, undefined, payout), undefined);
  assert.equal(whyPause(none, changes, payout), undefined);

  // ANA earns 1,440 at level 1.000 and gets the other 1,560 as a bonus either way, so only BEN's arrival lowers her.
  const both = [...level("1.000"), { account: BEN }];
  const lower = reportInput(1, builderPay, both, level("1.000"));
  assert.match(whyPause(lower.posted, lower.changes, lower.payout) ?? "", /lowers what \S+ can claim .* from 3,000\.000000 to 1,500\.000000/);
  // Corrected one period later, when clients paid 6,000 more: she then has 1,500 + 3,000, so whatever she claims in
  // between is covered.
  const later = run(2, [...builderPay, payment(at(2, 2), 0n, USDC(6_000))], { people: both });
  const files = { config: "{}", dormancy: dormancyText([]) };
  const before = { ...files, payroll: payrollText(level("1.000")), result: asJson(payout) };
  assert.equal(later.pools.builder.accounts.find((a) => a.account === ANA)?.cumulative, USDC(4_500));
  assert.equal(whyPause(posted, changesSince(before, later, { ...files, payroll: payrollText(both) }), later), undefined);

  // Nobody can tell: no previous folder, or another root on-chain than the one in it. A wrong total alone is no reason.
  const right = posted.builder as PostedRoot;
  const other = { ...none, builder: { ...right, root: node(5) } };
  assert.match(whyPause(posted, undefined, payout) ?? "", /no `--previous` folder was given/);
  assert.match(whyPause(other, changes, payout) ?? "", /Builder Pool: the root on-chain/);
  assert.match(whyPause({ network: right, builder: right }, changes, payout) ?? "", /Network Pool: the root on-chain/);
  assert.equal(whyPause({ ...none, builder: { ...right, total: right.total + 1n } }, changes, payout), undefined);
});

test("the report of a payout that needs a pause holds nothing to post, and names a deleted leaver first", () => {
  const input = reportInput(1, builderPay, [{ account: ANA }], [{ account: ANA, level: "2.000" }, { account: BEN }]);
  const refused = { ...input, pauseFirst: "Because." };
  const found = warnings(refused);
  assert.equal(found.length, 2);
  assert.match(found[0] ?? "", /^\*\*Stop:/);
  assert.match(found[1] ?? "", /^\*\*Post nothing yet\.\*\* Because\. To go on with this run, first check .*pause PaymentPool/);
  const text = writeReport(refused);
  assert.match(text, /## What the Safe posts\n\n\*\*Nothing from this run\.\*\*\n\n## Overpaid accounts/);
  assert.doesNotMatch(text, new RegExp(input.payout.pools.builder.tree?.root as string));
  assert.match(writeReport(input), new RegExp(input.payout.pools.builder.tree?.root as string));
});

test("the report stops the admin when someone is gone from the payroll file", () => {
  // BEN's wallet was edited to another one, or he was deleted: either way his past pay is given to others.
  const before = [{ account: ANA }, { account: BEN }];
  const gone = warnings(reportInput(1, builderPay, [{ account: ANA }], before))[0] ?? "";
  assert.match(gone, new RegExp(`^\\*\\*Stop:\\*\\* ${BEN} was in the payroll file`));
  // Without the previous folder, his claim on-chain gives it away.
  const claimedBefore = [...builderPay, claimed(at(2, 1), "builder", BEN, USDC(200))];
  assert.match(warnings(reportInput(1, claimedBefore, [{ account: ANA }]))[0] ?? "", /Stop:/);
  // A new wallet added the right way raises no alarm.
  const moved = [{ accounts: [{ fromPeriod: 1, account: BEN }, { fromPeriod: 2, account: ANA }] }];
  assert.doesNotMatch(warnings(reportInput(1, builderPay, moved, [{ account: BEN }])).join("\n"), /Stop:/);
});

test("money arrives between the run and the posting: the report says the posting was right", () => {
  // The pool has 1,000. Someone adds 0.01 after the run, just before its root is posted, so it counts for period 1.
  const people = [{ account: ANA }];
  const files = { config: "{}", payroll: payrollText(people), dormancy: dormancyText([]) };
  const paid = payment(at(1, 2), 0n, USDC(1_000));
  const before = run(1, [paid], { people });
  const { root, totalCumulative: total, periodEnd } = before.pools.builder.tree as PoolTree;
  const cent = topUp(at(2, 1, 100), "builder", 10_000n);
  const payout = run(1, [paid, cent, posted(at(2, 1, 200), "builder", 1, total)], { people });
  assert.equal(payout.pools.builder.total, USDC(1_000) + 10_000n);
  const report = (onChain: PostedRoot | undefined, now = payout, period = 1) => {
    const changes = changesSince({ result: asJson(before), ...files }, now, files);
    return writeReport({ ...reportInput(1, [paid], people), period, payout: now, changes, posted: { network: undefined, builder: onChain } });
  };
  const right = { root, total, periodEnd };
  const low = { overpaid: { amount: 0n, hold: { fromPeriod: 1, amount: 1n }, tooLow: true, morePay: 0n }, regularPay: undefined };
  const changed = changesSince({ result: asJson(before), ...files }, payout, files);
  const blocked = writeReport({ ...reportInput(1, [paid], people), payout, changes: changed, topUp: low, posted: { network: undefined, builder: right } });
  assert.match(blocked, /previous folder was posted right\*\*, so its claim files can be sent\.\n\n\*\*Nothing from this run/);
  assert.match(report(right), /previous folder was posted right\*\*, so its claim files can be sent.* leave it: the next payout adds the/);
  // Not if a value was wrong, if nothing is on-chain, or for the next period's payout.
  assert.doesNotMatch(report({ ...right, total: total - 1n }), /posted right\*\*/);
  assert.doesNotMatch(report(undefined), /posted right\*\*/);
  assert.doesNotMatch(report(right, run(2, [paid, cent], { people }), 2), /posted right\*\*/);
  // Nor if the previous run had nothing to post, and a corrected file now gives someone pay.
  const nothing = { ...files, result: asJson(run(1, [paid])) };
  const first = { ...reportInput(1, [paid], people), payout: before, changes: changesSince(nothing, before, files) };
  assert.doesNotMatch(writeReport({ ...first, posted: { network: undefined, builder: undefined } }), /posted right\*\*/);
  // Nobody can claim during a pause.
  const inPause = writeReport({ ...reportInput(1, [paid], people), payout, paused: true, changes: changesSince({ result: asJson(before), ...files }, payout, files), posted: { network: undefined, builder: right } });
  assert.match(inPause, /so its claim files can be sent once PaymentPool is unpaused\./);
  // Nor if someone's amount goes down: the old root would keep paying it.
  assert.doesNotMatch(report(right, run(1, [payment(at(1, 2), 0n, USDC(900))], { people })), /posted right\*\*/);
  // Nor for a correction: those claim files hold the wrong amounts.
  const fixed = [{ account: ANA, level: "2.000" }];
  const corrected = { ...files, payroll: payrollText(fixed) };
  const changes = changesSince({ result: asJson(before), ...files }, payout, corrected);
  const correction = { ...reportInput(1, [paid], people), payout, changes, posted: { network: undefined, builder: right } };
  assert.doesNotMatch(writeReport(correction), /posted right\*\*/);
});

test("the report shows everyone's amounts for each period the previous payout didn't cover", () => {
  const events = [1, 2, 3].map((period) => payment(at(period, 2), 0n, USDC(2_000)));
  const people = [{ account: ANA }];
  const files = { config: "{}", payroll: payrollText(people), dormancy: dormancyText([]) };
  const now = run(3, events, { people });
  const shown = (previousPeriod: number | undefined) => {
    const previous = previousPeriod && { result: asJson(run(previousPeriod, events, { people })), ...files };
    const input = { ...reportInput(3, events, people), changes: previous ? changesSince(previous, now, files) : undefined };
    return [...writeReport(input).matchAll(/## Builder Pool, period (\d)/g)].map((m) => Number(m[1]));
  };
  assert.deepEqual(shown(3), [3]); // A correction
  assert.deepEqual(shown(2), [3]);
  assert.deepEqual(shown(1), [2, 3]); // Period 2's payday was skipped.
  assert.deepEqual(shown(undefined), [1, 2, 3]);
});

test("the report lists a changed setting", () => {
  const files = { payroll: payrollText([]), dormancy: dormancyText([]) };
  const payout = run(1, []);
  const before = { ...files, result: asJson(payout), config: '{"chainId":84532,"period1Start":"2027-01-04"}' };
  const now = { ...files, config: '{"chainId":84532,"period1Start":"2027-01-11"}' };
  assert.deepEqual(changesSince(before, payout, now).files, ["config, period1Start: 2027-01-04 → 2027-01-11"]);
});

test("the report says when the previous folder isn't the payout that was posted, or is missing", () => {
  const input = reportInput(1, builderPay, [{ account: ANA }], [{ account: ANA }]);
  assert.deepEqual(warnings(input), []);
  // One wrong value is enough, because someone copies all of them into the Safe by hand.
  const right = input.posted.builder as PostedRoot;
  for (const wrong of [{ root: node(5) }, { total: right.total + 1n }, { periodEnd: calendar.endTime(0) }]) {
    const posted = { ...input.posted, builder: { ...right, ...wrong } };
    assert.match(warnings({ ...input, posted })[0] ?? "", /isn't what the previous payout folder says to post/);
  }
  assert.match(warnings({ ...input, posted: { network: undefined, builder: undefined } })[0] ?? "", /no root is on-chain yet, but the previous payout folder has one to post\. That is right if you ran the script again before posting/);
  // A pool that has nothing on-chain and nothing to post needs no word.
  assert.equal(warnings({ ...input, posted: { network: undefined, builder: undefined } }).length, 1);
  assert.match(warnings({ ...input, changes: undefined })[0] ?? "", /^\*\*Stop:.*no previous payout folder was given/);
  // Before the first root too: a run that posted nothing also has a folder to compare with.
  const nothingPosted = { network: undefined, builder: undefined };
  assert.match(warnings({ ...input, changes: undefined, posted: nothingPosted })[0] ?? "", /right only for the very first payout/);
});

test("the report says when a root has an odd period end", () => {
  const input = reportInput(1, builderPay, [{ account: ANA }], [{ account: ANA }]);
  const withEnd = (periodEnd: number) => {
    const builder = { ...(input.posted.builder as PostedRoot), periodEnd };
    return warnings({ ...input, posted: { ...input.posted, builder } }).join("\n");
  };
  assert.match(withEnd(calendar.endTime(1) - 5), /not the end of a period/);
});

test("the report lists an overpaid staff account, the amount to recover, that nothing comes back, and the top-up", () => {
  const events = [...builderPay, claimed(at(2, 1), "builder", BEN, USDC(200)), posted(at(2, 1), "builder", 1)];
  const text = writeReport(reportInput(1, [...events, ...active], [{ account: ANA }], [{ account: ANA }]));
  assert.match(text, new RegExp(`Builder Pool \\| ${BEN} \\| 200.000000 \\| 0.000000 \\| 0.000000 \\| 200.000000`));
  assert.match(text, /isn't in the payroll file, so no pay goes to it/);
  assert.match(text, /approve PaymentPool to spend 200000000 .*fundPool with pool 1 and 200000000 base units.*`\{ "fromPeriod": 2, "usdc": "200\.000000" \}`/);
  assert.match(text, /\*\*Nothing from this run\.\*\* The Safe must top up first/);
});

test("the report asks for a notice before a payout takes back what staff claimed too much", () => {
  // Each period pays 1,440 at level 1.000. ANA was at level 2.000 by mistake: she claimed 2,880 for period 1.
  const pay = [1, 2, 3].map((period) => payment(at(period, 2), 0n, USDC(1_440)));
  const report = (period: number, claim: number, paid: number, people: TestPerson[] = [{ account: ANA }]) => {
    const payout = run(period, [...pay, topUp(at(1, 3), "builder", USDC(9_000)), claimed(at(2, 1), "builder", ANA, USDC(claim))], { people });
    const overpaid = overpaidAccounts(payout, firstPeriods(paid));
    const input = { ...reportInput(period, pay, people), payout, overpaid };
    const found = warnings(input);
    return {
      notice: found.filter((w) => w.startsWith("**Give notice before you post:**")),
      later: found.some((w) => /comes out of their next pay/.test(w)),
      row: /\| Builder Pool \| (0x[^\n]*) \|\n/.exec(writeReport(input).split("## Overpaid accounts")[1]?.split("##")[0] ?? "")?.[1],
    };
  };
  const row = (...amounts: string[]) => [ANA, ...amounts.map((a) => `${a}.000000`)].join(" | ");
  // Corrected at once: period 1 is posted, so nothing is taken yet.
  assert.deepEqual(report(1, 2_880, 1), { notice: [], later: true, row: row("2,880", "1,440", "0", "1,440") });
  // Corrected at the next payday: her pay for period 2 covers part of it, all of it, or more than all.
  const part = report(2, 4_000, 1);
  assert.match(part.notice[0] ?? "", new RegExp(`takes back .*: 1,440\\.000000 USDC from ${ANA}\\. Each of them must first get the notice the law requires`));
  assert.deepEqual({ ...part, notice: 1 }, { notice: 1, later: true, row: row("4,000", "1,440", "1,440", "1,120") });
  for (const [claim, taken] of [[2_880, "1,440"], [1_500, "60"]] as const) {
    const all = report(2, claim, 1);
    assert.match(all.notice[0] ?? "", new RegExp(`: ${taken}\\.000000 USDC from ${ANA}`));
    assert.deepEqual({ ...all, notice: 1 }, { notice: 1, later: false, row: row(claim.toLocaleString("en"), "1,440", taken, "0") });
  }
  // After a skipped payday, the pay of both periods covers it.
  assert.equal(report(3, 4_000, 1).row, row("4,000", "1,440", "2,560", "0"));
  // Nobody was overpaid, also if part of what was claimed is a bonus.
  assert.deepEqual(report(2, 1_440, 1), { notice: [], later: false, row: undefined });
  const bonus = run(2, [payment(at(1, 2), 0n, USDC(3_000)), claimed(at(2, 1), "builder", ANA, USDC(3_000))], { people: [{ account: ANA }] });
  assert.deepEqual(overpaidAccounts(bonus, firstPeriods(1)), []);
  // Everyone it takes from is named, and nobody else.
  const two = [{ account: ANA }, { account: BEN }, { account: CAM }];
  const events = [ANA, BEN].map((account) => claimed(at(2, 1), "builder", account, USDC(1_000)));
  const payout = run(2, [payment(at(1, 2), 0n, USDC(300)), payment(at(2, 2), 0n, USDC(12_000)), ...events], { people: two });
  const both = warnings({ ...reportInput(2, pay, two), payout, overpaid: overpaidAccounts(payout, firstPeriods(1)) });
  assert.match(both.join("\n"), new RegExp(`: 900\\.000000 USDC from ${ANA}, 900\\.000000 USDC from ${BEN}\\.`));
});

test("an operator's overpayment is listed too, but only staff need the notice", () => {
  const events = [...active, payment(at(1, 2), USDC(10)), payment(at(2, 2), USDC(10)), claimed(at(2, 1), "network", ANA, USDC(24))];
  const payout = run(2, events);
  const overpaid = overpaidAccounts(payout, firstPeriods(1));
  assert.deepEqual(overpaid, [{ pool: "network", account: ANA, claimed: USDC(24), earned: USDC(10), taken: USDC(10), toRecover: USDC(4) }]);
  assert.doesNotMatch(warnings({ ...reportInput(2, builderPay, [{ account: ANA }]), payout, overpaid }).join("\n"), /notice/);
});

/** ANA's row in the overpaid list, in whole USDC, the way the command finds it. Without `before` there is no previous folder. */
const anaOverpaid = (period: number, events: PayoutEvent[], now: TestPerson[], before?: { period: number; people: TestPerson[] }) => {
  const payout = run(period, events, { people: now });
  const files = (people: TestPerson[]) => ({ config: "{}", payroll: payrollText(people), dormancy: dormancyText([]) });
  const changes = before && changesSince({ ...files(before.people), result: asJson(run(before.period, events, before)) }, payout, files(now));
  const found = overpaidAccounts(payout, claimedPay(events.toSorted((a, b) => a.time - b.time), calendar, changes)).find((a) => a.pool === "builder" && a.account === ANA);
  return found && [found.claimed, found.earned, found.taken, found.toRecover].map((n) => Number(n / 1_000_000n));
};
/** The Builder Pool's root of a run, posted at `time`. */
const rootOf = (time: number, period: number, events: PayoutEvent[], people: TestPerson[], periodEnd = calendar.endTime(period)): PayoutEvent => {
  const { root, totalCumulative: total } = run(period, events, { people }).pools.builder.tree as PoolTree;
  return { time, name: "rootPosted", pool: "builder", root, total, periodEnd };
};
/** ANA at level 2.000 earns 2,880 a period, at 1.000 1,440. Top-ups pay regular pay only, so there is no bonus. */
const [twice, once] = ["2.000", "1.000"].map((level) => [{ account: ANA, level }]) as [TestPerson[], TestPerson[]];
const enough = [topUp(at(1, 1), "builder", USDC(50_000))];

test("an overpayment is found also if posted pay isn't claimed yet", () => {
  // ANA claimed 2,880 for period 1; 1,440 was right. Period 2 is posted at the wrong level too, and she hasn't claimed it.
  const first = [...enough, rootOf(at(2, 1), 1, enough, twice), claimed(at(2, 2), "builder", ANA, USDC(2_880))];
  assert.deepEqual(anaOverpaid(2, first, once, { period: 1, people: twice }), [2_880, 1_440, 1_440, 0]); // Found before that posting
  const second = [...first, rootOf(at(3, 1), 2, enough, twice)];
  const before = { period: 2, people: twice };
  assert.deepEqual(anaOverpaid(2, second, once, before), [2_880, 1_440, 1_440, 0]); // Found right after it: her pay for period 2 goes
  assert.deepEqual(anaOverpaid(3, second, once, before), [2_880, 1_440, 1_440, 0]); // Found at the next payday, with no pause
  // If only the unclaimed period was wrong, nothing is taken back.
  const terms = [{ fromPeriod: 1, level: "2.000", workClass: "Full Time" }, { fromPeriod: 2, level: "1.000", workClass: "Full Time" }];
  assert.equal(anaOverpaid(2, second, [{ account: ANA, terms }], before), undefined);
  // The report asks for the notice, also in the run that is refused until the pause.
  const payout = run(2, second, { people: once });
  const changes = changesSince({ config: "{}", payroll: payrollText(twice), dormancy: dormancyText([]), result: asJson(run(2, second, before)) }, payout, { config: "{}", payroll: payrollText(once), dormancy: dormancyText([]) });
  const overpaid = overpaidAccounts(payout, claimedPay(second, calendar, changes));
  const input = { ...reportInput(2, second, once), payout, changes, overpaid };
  const taken = `this payout takes back what staff claimed too much: 1,440\\.000000 USDC from ${ANA}\\. Each of them must first get the notice the law requires\\.`;
  const refused = warnings({ ...input, pauseFirst: "Because." });
  assert.equal(refused.length, 2);
  assert.match(refused[1] ?? "", new RegExp(`^\\*\\*Give notice before you pause:\\*\\* as calculated now, ${taken} Waiting for that during a pause would stop client payments`));
  const paused = warnings({ ...input, paused: true }).join("\n");
  assert.match(paused, new RegExp(`Give notice before you post:\\*\\* ${taken} If someone hasn't had it, don't post\\. If PaymentPool is paused only for this payout, unpause it`));
  assert.match(paused, /Keep it paused until these roots are posted\.\*\* If you unpause first, don't post them/);
  assert.match(warnings(input).join("\n"), new RegExp(`${taken} If someone hasn't had it, wait with the posting\\.`));
});

test("what an earlier payout took back isn't listed again", () => {
  // ANA claimed 4,320 for period 1 (level 3.000). At level 1.000, periods 2 and 3 pay it back.
  const threefold = [{ account: ANA, level: "3.000" }];
  const events = [...enough, rootOf(at(2, 1), 1, enough, threefold), claimed(at(2, 2), "builder", ANA, USDC(4_320))];
  assert.deepEqual(anaOverpaid(2, events, once, { period: 1, people: threefold }), [4_320, 1_440, 1_440, 1_440]);
  events.push(rootOf(at(3, 1), 2, events, once));
  assert.deepEqual(anaOverpaid(2, events, once, { period: 2, people: once }), [4_320, 2_880, 0, 1_440]); // The check after posting
  assert.deepEqual(anaOverpaid(3, events, once, { period: 2, people: once }), [4_320, 2_880, 1_440, 0]);
  events.push(rootOf(at(4, 1), 3, events, once));
  assert.equal(anaOverpaid(3, events, once, { period: 3, people: once }), undefined);
  assert.equal(anaOverpaid(4, events, once, { period: 3, people: once }), undefined);
  // A claim can end inside a period: 4,320 is all of period 1 and 1,440 of period 2, which paid 2,880.
  const higher = [...enough, claimed(at(3, 2), "builder", ANA, USDC(4_320)), rootOf(at(3, 1), 2, enough, twice)].toSorted((a, b) => a.time - b.time);
  const level = (second: string) => [{ account: ANA, terms: [{ fromPeriod: 1, level: "2.000", workClass: "Full Time" }, { fromPeriod: 2, level: second, workClass: "Full Time" }] }];
  assert.equal(anaOverpaid(2, higher, level("1.000"), { period: 2, people: twice }), undefined);
  // Part Time pays 800, so 640 of that part is missing, and there is nothing else to take it from.
  assert.deepEqual(anaOverpaid(2, higher, [{ account: ANA, terms: [{ fromPeriod: 1, level: "2.000", workClass: "Full Time" }, { fromPeriod: 2, level: "1.000", workClass: "Part Time" }] }], { period: 2, people: twice }), [4_320, 3_680, 0, 640]);
});

test("which pay a claim was for: the oldest first, by the amounts in the previous folder", () => {
  const term = (fromPeriod: number, level: string) => ({ fromPeriod, level, workClass: "Full Time" });
  const paid = (people: TestPerson[], claim: number) => [...enough, rootOf(at(3, 1), 2, enough, people), claimed(at(3, 2), "builder", ANA, USDC(claim))];
  // ANA starts in period 2, so period 1 paid her nothing. 2,880 was for period 2, and 1,440 was right.
  const late = (level: string) => [{ account: ANA, startDate: date(2, 1), level }];
  assert.deepEqual(anaOverpaid(2, paid(late("2.000"), 2_880), late("1.000"), { period: 2, people: late("2.000") }), [2_880, 1_440, 0, 1_440]);
  // She claimed periods 1 and 2. One was too high, the other too low by more: she is still owed something, so nothing is taken back.
  const events = paid(twice, 5_760);
  const mixed = [{ account: ANA, terms: [term(1, "1.000"), term(2, "4.000")] }];
  assert.equal(anaOverpaid(2, events, mixed, { period: 2, people: twice }), undefined);
  // Each pool has its own claims. ANA earned 10 and then 20 as an operator, and nothing as staff.
  const operator = [...active, payment(at(1, 2), USDC(10)), payment(at(2, 2), USDC(20))];
  const payout = run(2, operator);
  const files = { config: "{}", payroll: payrollText([]), dormancy: dormancyText([]) };
  const { root, totalCumulative: total, periodEnd } = payout.pools.network.tree as PoolTree;
  const onChain: PayoutEvent[] = [...operator, { time: at(3, 1), name: "rootPosted", pool: "network", root, total, periodEnd }];
  const forWhich = claimedPay(onChain, calendar, changesSince({ ...files, result: asJson(payout) }, payout, files));
  assert.deepEqual(forWhich("network", ANA, USDC(10)), { periods: 1, rest: 0n });
  assert.deepEqual(forWhich("network", ANA, USDC(25)), { periods: 1, rest: USDC(15) });
  assert.deepEqual(forWhich("network", ANA, USDC(99)), { periods: 2, rest: 0n });
});

test("without the folder that was posted, a claim counts for the periods up to its root", () => {
  const first = [...enough, rootOf(at(2, 1), 1, enough, twice), claimed(at(2, 2), "builder", ANA, USDC(2_880)), rootOf(at(3, 1), 2, enough, twice)];
  assert.deepEqual(anaOverpaid(3, first, once), [2_880, 1_440, 1_440, 0]);
  // The same with a folder whose root isn't on-chain. Its amounts are right already, so they would hide the overpayment.
  assert.deepEqual(anaOverpaid(3, first, once, { period: 2, people: once }), [2_880, 1_440, 1_440, 0]);
  // With the folder, a period end that was typed wrong doesn't matter: period 2's root has period 1's end here.
  const typo = [...enough, rootOf(at(3, 1), 2, enough, once, calendar.endTime(1)), claimed(at(3, 2), "builder", ANA, USDC(2_880))];
  assert.equal(anaOverpaid(3, typo, once, { period: 2, people: once }), undefined);
  // Only this account's claims from this pool count.
  const others = [claimed(at(3, 2), "builder", BEN, 1n), claimed(at(3, 3), "network", ANA, 1n)];
  assert.deepEqual(anaOverpaid(3, [...first, ...others], once), [2_880, 1_440, 1_440, 0]);
});

test("where the line that lowers held money starts, when two open periods hold different amounts", () => {
  // Period 1 has a root. BEN has claimed 50 that he never earned, so 50 must be held.
  const pay = [1, 2, 3].map((period) => payment(at(period, 2), 0n, USDC(1_440)));
  const events = [...pay, posted(at(2, 1), "builder", 1), claimed(at(2, 1), "builder", BEN, USDC(50)), topUp(at(2, 2), "builder", USDC(500))];
  const line = (second: string, third: string) =>
    topUpFor(3, events, [{ account: ANA }], [{ fromPeriod: 2, usdc: second }, { fromPeriod: 3, usdc: third }]).overpaid;
  const lowerTo50 = (fromPeriod: number) => ({ amount: 0n, hold: { fromPeriod, amount: USDC(50) }, tooLow: false, morePay: 0n });
  assert.deepEqual(line("60", "100"), lowerTo50(2));
  // From period 2 on it would hold more there than now, so it starts after this payout.
  assert.deepEqual(line("10", "100"), lowerTo50(4));
});

test("the report warns when an overpaid wallet is replaced, because nothing is taken from the new one", () => {
  // ANA was at level 2.000 by mistake and claimed 2,880 for period 1. At level 1.000 she earned 1,440, the same each period.
  const events = [payment(at(1, 2), 0n, USDC(1_440)), claimed(at(2, 1), "builder", ANA, USDC(2_880)), topUp(at(3, 1), "builder", USDC(9_000))];
  const wallets = (...accounts: [number, Address][]) => ({ accounts: accounts.map(([fromPeriod, account]) => ({ fromPeriod, account })) });
  const found = (people: TestPerson[], more: PayoutEvent[] = []) => {
    const all = warnings(reportInput(1, [...events, ...more], people));
    return { nextPay: all.some((w) => /comes out of their next pay/.test(w)), gone: all.filter((w) => /won't come back by itself/.test(w)) };
  };
  // Not replaced; or the overpaid wallet is the one in use, also after a change and back.
  for (const person of [wallets([1, ANA]), wallets([1, ANA], [2, BEN], [4, ANA]), wallets([1, CAM], [2, ANA])]) {
    assert.deepEqual(found([person]), { nextPay: true, gone: [] });
  }
  // Replaced from the next period on: her next pay goes to BEN.
  const replaced = found([wallets([1, ANA], [2, BEN])]);
  assert.equal(replaced.nextPay, false);
  assert.equal(replaced.gone.length, 1);
  assert.match(replaced.gone[0] ?? "", new RegExp(`${ANA} still has 1,440\\.000000 USDC to recover\\. From period 2 on .* goes to ${BEN}`));
  // Replaced later: her next pay still goes to ANA. After two changes, the first one counts.
  const later = found([wallets([1, ANA], [3, BEN], [5, CAM])]);
  assert.equal(later.nextPay, true);
  assert.match(later.gone[0] ?? "", new RegExp(`From period 3 on .* goes to ${BEN}`));
  // Someone else who is overpaid as well still pays it back.
  const both = found([wallets([1, ANA], [2, BEN]), wallets([1, CAM])], [claimed(at(2, 1), "builder", CAM, USDC(2_000))]);
  assert.equal(both.nextPay, true);
  assert.equal(both.gone.length, 1);
  // A new wallet alone is no reason to warn.
  assert.deepEqual(warnings(reportInput(1, [payment(at(1, 2), 0n, USDC(2_880))], [wallets([1, ANA], [2, BEN])])).filter((w) => w.includes(BEN)), []);

  // What the warning says is true: the new wallet gets full pay. If it starts later, as advised, the old one pays all back.
  const pay = [1, 2, 3].map((period) => payment(at(period, 2), 0n, USDC(1_440)));
  const all = [...pay, claimed(at(2, 1), "builder", ANA, USDC(2_880))];
  const accounts = (change: number) => run(3, all, { people: [wallets([1, ANA], [change, BEN])] }).pools.builder.accounts;
  const amounts = (change: number) => accounts(change).map((a) => [a.account, a.cumulative, a.toRecover]);
  assert.deepEqual(amounts(2), [[ANA, USDC(2_880), USDC(1_440)], [BEN, USDC(2_880), 0n]]);
  assert.deepEqual(amounts(3), [[ANA, USDC(2_880), 0n], [BEN, USDC(1_440), 0n]]);
});

test("a setup event of either contract that is missing stops the script", () => {
  const contracts = { paymentPool: ANA, skypierVPN: BEN, fromBlock: 7 };
  const [topic] = encodeEventTopics({ abi: parseAbi(["event Initialized(uint64 version)"]) });
  const log = (address: Address, version?: number) => ({
    address,
    topics: [version === undefined ? node(1) : (topic as Hex)],
    data: toHex(version ?? 1, { size: 32 }),
  });
  const setup = [log(ANA, 1), log(BEN, 1)];
  checkSetup(setup, contracts);
  checkSetup([...setup, log(ANA, 2), log(BEN)], contracts); // Upgraded later, and other events
  const pool = /no setup event of paymentPool since block 7\. fromBlock must be the block it was deployed in, or earlier/;
  for (const [logs, problem] of [
    [[], pool],
    [[log(ANA), log(BEN, 1)], pool], // Other events of the contract are not enough,
    [[log(ANA, 2), log(BEN, 1)], pool], // nor is an upgrade,
    [[log(CAM, 1), log(BEN, 1)], pool], // nor another contract's setup.
    [[log(ANA, 1), log(BEN), log(BEN, 2)], /no setup event of skypierVPN since block 7/],
  ] as const) {
    assert.throws(() => checkSetup([...logs], contracts), problem);
  }
});

test("the Network Pool can be short too: the report says how much the Safe must add", () => {
  // ANA earned all 10. BEN's node was never real, and he has claimed 4.
  const events = [...active, payment(at(1, 2), USDC(10), USDC(3_000)), claimed(at(2, 1), "network", BEN, USDC(4))];
  const text = warnings(reportInput(1, events, [{ account: ANA }])).join("\n");
  assert.match(text, /Network Pool: the contract will refuse this root.*fundPool with pool 0 and 4000000 base units/);
  const report = writeReport({ ...reportInput(1, events, [{ account: ANA }]), posted: { network: undefined, builder: undefined } });
  assert.match(report, /\*\*Nothing from this run\.\*\* The Safe must top up first/);
});

test("amounts are written with all six decimals", () => {
  assert.equal(usdc(0n), "0.000000");
  assert.equal(usdc(1n), "0.000001");
  assert.equal(usdc(1_285_714_285n), "1,285.714285");
  assert.equal(usdc(1_234_567_000_000n), "1,234,567.000000");
});

test("the report says when an overpaid person's pay ends, because the rest won't come back by itself", () => {
  // ANA claimed 2,880 for period 1; 1,440 was right.
  const events = [payment(at(1, 2), 0n, USDC(1_440)), claimed(at(2, 1), "builder", ANA, USDC(2_880)), topUp(at(3, 1), "builder", USDC(9_000))];
  const found = (person: TestPerson) => {
    const all = warnings(reportInput(1, events, [person]));
    return { nextPay: all.some((w) => /comes out of their next pay/.test(w)), settle: all.filter((w) => w.startsWith("**Settle this with the person:**")).join(), wallet: all.some((w) => /Check when the new wallet starts/.test(w)) };
  };
  const left = (type: string, day: string) => ({ account: ANA, departure: { type, date: day } });
  // Gone on the last day of the period being paid: no next pay.
  for (const type of ["voluntary", "for cause"]) {
    const { nextPay, settle } = found(left(type, date(1, 14)));
    assert.equal(nextPay, false);
    assert.match(settle, new RegExp(`${ANA} still has 1,440\\.000000 USDC to recover, but the last paid day was ${date(1, 14)}\\. What is left after that won't come back by itself\\.`));
  }
  // One day later there is a last pay, and after a layoff 78 weeks of it.
  assert.deepEqual(found(left("voluntary", date(2, 1))).nextPay, true);
  assert.match(found(left("voluntary", date(2, 1))).settle, new RegExp(`the last paid day is ${date(2, 1)}\\. What is left after that`));
  assert.equal(found(left("layoff", date(1, 14))).nextPay, true);
  assert.match(found(left("layoff", date(1, 14))).settle, /the last paid day is 2028-07-16\./);
  // Not in the file at all.
  const gone = found({ account: BEN });
  assert.equal(gone.nextPay, false);
  assert.match(gone.settle, /isn't in the payroll file, so no pay goes to it\. That won't come back by itself\./);
  // Someone who left before a new wallet would start needs no word about it. Someone who leaves later does.
  const accounts = [{ fromPeriod: 1, account: ANA }, { fromPeriod: 3, account: BEN }];
  assert.deepEqual([date(2, 14), date(3, 1)].map((day) => found({ accounts, departure: { type: "voluntary", date: day } }).wallet), [false, true]);
  // Still here: nothing to settle.
  assert.deepEqual(found({ account: ANA }), { nextPay: true, settle: "", wallet: false });
  // The table says it too, for operators as well. Only if something is left to recover.
  const row = (toRecover: bigint) => ({ pool: "network" as const, account: ANA, claimed: 2n, earned: 1n, taken: 1n - toRecover, toRecover });
  const table = (...left: bigint[]) => writeReport({ ...reportInput(1, events, [{ account: ANA }]), overpaid: left.map(row) });
  assert.match(table(0n, 1n), /If that wallet earns nothing any more, it won't come back by itself/);
  assert.doesNotMatch(table(0n), /If that wallet earns nothing/);
});

test("an earlier run for this payday as the previous folder: the report says which folder to give", () => {
  const { posted, changes, payout } = reportInput(1, builderPay, [{ account: ANA }], [{ account: ANA }]);
  const other = { ...posted, builder: { ...(posted.builder as PostedRoot), root: node(5) } };
  assert.match(whyPause(other, changes, { pools: { ...payout.pools } }) ?? "", /such as an earlier run for this payday that wasn't posted, give the one that was posted last\. If the Safe meant to post this folder's root/);
});

test("the shortfall text names held money too, and the step for overpaid accounts says if it also pays more", () => {
  // ANA claimed 200 she never earned. The pool has 1,000 from clients and 200 held; BEN is owed 1,440.
  const events = [payment(at(1, 2), 0n, USDC(1_000)), topUp(at(1, 3), "builder", USDC(200))];
  const text = (held?: TestHold[]) => {
    const payout = run(1, events, { people: [{ account: BEN }], held });
    return warnings({ ...reportInput(1, events, [{ account: BEN }]), payout }).join("\n");
  };
  assert.match(text([{ fromPeriod: 1, usdc: "200" }]), /Regular pay owed is 1,440\.000000, the pool has 1,000\.000000 for it, besides 200\.000000 held for overpaid accounts\. As calculated/);
  assert.match(text(), /the pool has 1,200\.000000 for it\. As calculated/);
  // The contract refuses the root.
  const input = reportInput(1, builderPay, [{ account: ANA }], [{ account: ANA }]);
  const builder = { ...input.payout.pools.builder, topUpNeeded: 5n };
  const step = (morePay: bigint) =>
    warnings({ ...input, payout: { ...input.payout, pools: { ...input.payout.pools, builder } }, topUp: { overpaid: { amount: 5n, hold: undefined, tooLow: false, morePay }, regularPay: undefined } }).join("\n");
  assert.match(step(USDC(3)), /will refuse this root .* than they earned\. That also gives 3\.000000 USDC more regular pay now\. First check/);
  assert.match(step(0n), /than they earned\. First check/);
});

test("the text for a line that is too high, and for a full top-up, fits what it does", () => {
  const input = reportInput(1, builderPay, [{ account: ANA }], [{ account: ANA }]);
  const hold = { fromPeriod: 2, amount: USDC(7) };
  const high = (morePay: bigint) => warnings({ ...input, topUp: { overpaid: { amount: 0n, hold, tooLow: false, morePay }, regularPay: undefined } }).join("\n");
  assert.match(high(0n), /To free the rest for a later shortfall, .*, and run the script again\.$/);
  assert.match(high(1n), /To free the rest for 0\.000001 USDC more regular pay now, .*If you post without that, these people don't get it later/);
  const full = (amount: bigint) =>
    warnings({ ...input, topUp: { overpaid: undefined, regularPay: { amount, hold, parts: [{ period: 1, amount: USDC(5) }] } } }).join("\n");
  assert.match(full(USDC(5) + 1n), /can add 5\.000001 USDC \(5\.000000 for period 1, 0\.000001 for overpaid accounts\): .* before you post the root, and end `heldForOverpaid`/);
  assert.match(full(USDC(5)), /can add 5\.000000 USDC \(5\.000000 for period 1\):/);
});

test("the report shows a single warning, and says so if there is none", () => {
  const input = reportInput(1, builderPay, [{ account: ANA }], [{ account: ANA }]);
  const section = (i: ReportInput) => writeReport(i).split("## Read this before signing\n\n")[1]?.split("\n\n##")[0];
  assert.equal(section(input), "Nothing unusual found.");
  assert.match(section({ ...input, paused: true }) ?? "", /^- PaymentPool is paused/);
});
