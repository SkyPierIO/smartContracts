/** Network Pool shares (spec §4 and §6). Expected amounts are worked out by hand in the comments. */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { PayoutEvent } from "../src/events.ts";
import { ANA, BEN, CAM, USDC, activeFrom, at, date, network, node, nodeFrom, payment, run, topUp } from "./helpers.ts";

const income = payment(at(1, 3), USDC(700));
const all = activeFrom(at(0, 10), ANA, node(1)); // Active since before period 1.
const deactivated = (time: number, n: number) => ({ time, name: "nodeDeactivated" as const, nodeId: node(n) });

test("14 days and 7 days of 700 earn 350 and 175, and 175 stays", () => {
  // One full share is 700 / 2 = 350. 7 of 14 days is half of it.
  const p = run(1, [income, ...all, ...activeFrom(at(1, 8), BEN, node(2))]);
  assert.deepEqual(network(p, 1), { [ANA]: USDC(350), [BEN]: USDC(175) });
  assert.equal(p.pools.network.total, USDC(525));
});

test("an operator validated before period 1 earns all 14 days", () => {
  assert.deepEqual(network(run(1, [income, ...all]), 1), { [ANA]: USDC(700) });
});

test("active from day 4 earns 11/14 of a full share", () => {
  // Days 4 to 14 are 11 days: 700 x 11 / 14 = 550.
  assert.deepEqual(network(run(1, [income, ...activeFrom(at(1, 4), ANA, node(1))]), 1), { [ANA]: USDC(550) });
});

test("the day an operator becomes active counts, the day it stops doesn't", () => {
  // Days 4 to 9 are 6 days: 700 x 6 / 14 = 300.
  const p = run(1, [income, ...activeFrom(at(1, 4), ANA, node(1)), deactivated(at(1, 10), 1)]);
  assert.deepEqual(network(p, 1), { [ANA]: USDC(300) });
});

test("validated and deactivated on the same day: no day counts and nobody else's share shrinks", () => {
  const p = run(1, [income, ...all, ...activeFrom(at(1, 6, 100), BEN, node(2)), deactivated(at(1, 6, 200), 2)]);
  assert.deepEqual(network(p, 1), { [ANA]: USDC(700) });
});

test("deactivated five minutes into day 1 earns 0", () => {
  const p = run(1, [income, ...all, ...activeFrom(at(0, 10), BEN, node(2)), deactivated(at(1, 1, 300), 2)]);
  assert.deepEqual(network(p, 1), { [ANA]: USDC(700) });
});

test("stopping and starting again on one day counts that day once", () => {
  const again = [
    deactivated(at(1, 5, 100), 1),
    { time: at(1, 5, 200), name: "nodeRegistered" as const, nodeId: node(1), operator: ANA },
    { time: at(1, 5, 300), name: "nodeValidated" as const, nodeId: node(1) },
  ];
  const p = run(1, [income, ...all, ...again]);
  assert.equal(p.periods[0]?.network.accounts[0]?.days, 14);
});

test("a change at exactly 00:00 belongs to the day that starts then", () => {
  // Deactivated at the last instant before day 8 starts: day 7 is lost. At 00:00 of day 8: day 7 counts.
  const days = (time: number) =>
    run(1, [income, ...all, deactivated(time, 1)]).periods[0]?.network.accounts[0]?.days;
  assert.equal(days(at(1, 8, -1)), 6);
  assert.equal(days(at(1, 8, 0)), 7);
});

test("shares are per account, not per node", () => {
  const p = run(1, [income, ...all, ...nodeFrom(at(0, 11), ANA, node(3)), ...activeFrom(at(0, 11), BEN, node(2))]);
  assert.deepEqual(network(p, 1), { [ANA]: USDC(350), [BEN]: USDC(350) });
});

test("a Pending node that is deactivated doesn't cancel another node's validation", () => {
  const pending = { time: at(1, 2), name: "nodeRegistered" as const, nodeId: node(9), operator: ANA };
  const p = run(1, [income, ...all, pending, deactivated(at(1, 3), 9)]);
  assert.deepEqual(network(p, 1), { [ANA]: USDC(700) });
});

test("losing OPERATOR_ROLE stops pay; getting it back restarts it with no new validation", () => {
  // Removed on day 3, back on day 10: days 1, 2 and 10 to 14 count. 700 x 7 / 14 = 350.
  const p = run(1, [
    income,
    ...all,
    { time: at(1, 3), name: "operatorRemoved", operator: ANA },
    { time: at(1, 10), name: "operatorApproved", operator: ANA },
  ]);
  assert.deepEqual(network(p, 1), { [ANA]: USDC(350) });
});

test("dormant on days 8 to 14: 700 between three pays 233.33, 233.33 and 116.67, less rounding", () => {
  // 700 / 3 = 233.333333(3), rounded down. Half of it is 116.666666(6), rounded down.
  const dormant = [8, 9, 10, 11, 12, 13, 14].map((day) => ({ nodeId: node(3), date: date(1, day) }));
  const three = [...all, ...activeFrom(at(0, 10), BEN, node(2)), ...activeFrom(at(0, 10), CAM, node(3))];
  const p = run(1, [income, ...three], { dormant });
  assert.deepEqual(network(p, 1), { [ANA]: 233_333_333n, [BEN]: 233_333_333n, [CAM]: 116_666_666n });
});

test("one dormant node and one available node: the day counts in full", () => {
  const p = run(1, [income, ...all, ...nodeFrom(at(0, 11), ANA, node(2))], {
    dormant: [{ nodeId: node(1), date: date(1, 5) }],
  });
  assert.equal(p.periods[0]?.network.accounts[0]?.days, 14);
});

test("both nodes dormant: the day doesn't count, and the next one does", () => {
  const p = run(1, [income, ...all, ...nodeFrom(at(0, 11), ANA, node(2))], {
    dormant: [1, 2].map((n) => ({ nodeId: node(n), date: date(1, 5) })),
  });
  assert.equal(p.periods[0]?.network.accounts[0]?.days, 13);
});

test("an operator dormant all period has no counted day and doesn't shrink the others' shares", () => {
  const dormant = Array.from({ length: 14 }, (_, i) => ({ nodeId: node(2), date: date(1, i + 1) }));
  const p = run(1, [income, ...all, ...activeFrom(at(0, 10), BEN, node(2))], { dormant });
  assert.deepEqual(network(p, 1), { [ANA]: USDC(700) });
});

test("a node id in the dormancy list that was never registered stops the script", () => {
  assert.throws(() => run(1, [income, ...all], { dormant: [{ nodeId: node(7), date: date(1, 5) }] }), /never registered/);
});

test("a step the contract doesn't allow means that an event is missing, and stops the script", () => {
  const time = at(1, 4);
  const register = { time, name: "nodeRegistered" as const, nodeId: node(1), operator: ANA };
  const validate = { time, name: "nodeValidated" as const, nodeId: node(1) };
  const approve = { time, name: "operatorApproved" as const, operator: ANA };
  const remove = { time, name: "operatorRemoved" as const, operator: ANA };
  const stop = deactivated(time, 1);
  const refused: [PayoutEvent[], RegExp][] = [
    [[register], /registered without an approved operator/],
    [[approve, register, register], /registered twice/],
    [[approve, register, validate, register], /registered twice/],
    [[approve, { ...approve, operator: BEN }, register, stop, { ...register, operator: BEN }], /changed operator/],
    [[approve, validate], /never registered/],
    [[approve, register, validate, validate], /validated while validated/],
    [[approve, register, stop, validate], /validated while deactivated/],
    [[approve, register, remove, validate], /validated without an approved operator/],
    [[approve, stop], /never registered/],
    [[approve, register, stop, stop], /deactivated twice/],
    [[approve, approve], /approved twice/],
    [[remove], /removed without being approved/],
  ];
  for (const [events, problem] of refused) {
    assert.throws(() => run(1, events), (e: Error) => problem.test(e.message) && /Use another provider/.test(e.message));
  }
  // Everything the contract allows still works, also after the operator lost the role.
  const whole = [approve, register, stop, register, validate, stop, register, validate, remove, stop, approve, register];
  assert.doesNotThrow(() => run(1, whole));
});

test("a payment at exactly 00:00 on the boundary belongs to the new period", () => {
  const events = [payment(at(2, 1, -1), USDC(10)), payment(at(2, 1, 0), USDC(3)), ...all];
  assert.deepEqual(network(run(2, events), 1), { [ANA]: USDC(10) });
  assert.deepEqual(network(run(2, events), 2), { [ANA]: USDC(3) });
});

test("leftovers and top-ups are not shared out", () => {
  // Period 1: nobody is active, so all 700 stays. Period 2 shares only its own 14, not the 700 or the 500 top-up.
  const p = run(2, [
    income,
    topUp(at(1, 5), "network", USDC(500)),
    payment(at(2, 2), USDC(14)),
    ...activeFrom(at(2, 1), ANA, node(1)),
  ]);
  assert.deepEqual(network(p, 1), {});
  assert.deepEqual(network(p, 2), { [ANA]: USDC(14) });
});

test("a payment before period 1 stops the script", () => {
  assert.throws(() => run(1, [payment(at(1, 1, -1), USDC(5))]), /before period 1/);
  assert.doesNotThrow(() => run(1, [payment(at(1, 1, 0), USDC(5))]));
});
