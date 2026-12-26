/** The input files: a mistake in one of them stops the script instead of moving money. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import type { Address, PublicClient } from "viem";

import { Calendar } from "../src/calendar.ts";
import { readChain } from "../src/chain.ts";
import { decodeLogs } from "../src/events.ts";
import { checkDormancyDates, parseConfig, parseDormancy, parsePayroll } from "../src/files.ts";
import { ANA, BEN, at, calendar, date, dormancyText, node, payrollText } from "./helpers.ts";

const payroll = (text: string) => () => parsePayroll(text, calendar);
const term = (fromPeriod: number) => ({ fromPeriod, level: "1.000", workClass: "Full Time" });

test("period 1 must start on a Monday that exists", () => {
  assert.throws(() => new Calendar("2027-01-05"), /not a Monday/);
  assert.throws(() => new Calendar("2027-02-30"), /not a date/);
  assert.throws(() => new Calendar("4 January 2027"), /not a date/);
});

test("payroll: levels run from 1.000 to 6.999, as text with three decimals", () => {
  for (const level of ["1.000", "6.999"]) assert.doesNotThrow(payroll(payrollText([{ account: ANA, level }])));
  for (const level of ["0.999", "7.000", "2.5", "25"]) {
    assert.throws(payroll(payrollText([{ account: ANA, level }])), /level must be text/);
  }
  assert.throws(payroll(payrollText([{ account: ANA }]).replace('"1.000"', "1.5")), /level must be text/);
});

test("payroll: work classes, departure types and field names must be exact", () => {
  assert.throws(payroll(payrollText([{ account: ANA, workClass: "full time" }])), /must be one of/);
  const departure = { date: date(1, 5), type: "quit" };
  assert.throws(payroll(payrollText([{ account: ANA, departure }])), /must be one of/);
  assert.throws(payroll(payrollText([{ account: ANA }]).replace("startDate", "start")), /startDate is missing/);
  const typo = { account: ANA, departed: "2027-01-08" };
  assert.throws(payroll(payrollText([typo])), /unknown field departed/);
});

test("payroll: an account must be valid and belong to one person", () => {
  assert.throws(payroll(payrollText([{ account: ANA }, { account: ANA }])), /listed for two people/);
  const wallet = (fromPeriod: number, account: string) => ({ fromPeriod, account });
  const moved = { accounts: [wallet(1, BEN), wallet(2, ANA)] };
  assert.throws(payroll(payrollText([{ account: ANA }, moved])), /listed for two people/);
  assert.throws(payroll(payrollText([{ accounts: [wallet(2, ANA)] }])), /nothing applies in period 1/);
  assert.throws(payroll(payrollText([{ accounts: [wallet(1, ANA), wallet(1, BEN)] }])), /in period order/);
  assert.throws(payroll(payrollText([{ account: "0x1234" }])), /not a valid address/);
  assert.throws(payroll(payrollText([{ account: `0x${"0".repeat(40)}` }])), /not a valid address/);
  // One letter in the wrong case breaks the checksum.
  const typo = ANA.replace("A", "a") as typeof ANA;
  assert.throws(payroll(payrollText([{ account: typo }])), /not a valid address/);
  // Without capital letters there is no checksum to catch a wrong character.
  assert.throws(payroll(payrollText([{ account: ANA.toLowerCase() as Address }])), /must have its capital letters/);
});

test("payroll: histories must cover the first period and be in order", () => {
  assert.throws(payroll(payrollText([], [{ fromPeriod: 2, usdcPerHour: "20" }])), /nothing applies in period 1/);
  assert.throws(payroll(payrollText([{ account: ANA, terms: [term(2)] }])), /nothing applies in period 1/);
  assert.doesNotThrow(payroll(payrollText([{ account: ANA, startDate: date(2, 3), terms: [term(2)] }])));
  assert.throws(payroll(payrollText([{ account: ANA, terms: [term(1), term(3), term(2)] }])), /in period order/);
  assert.throws(payroll(payrollText([{ account: ANA, terms: [term(1), term(1)] }])), /in period order/);
});

test("payroll: nobody leaves before they start", () => {
  const person = { account: ANA, startDate: date(1, 5), departure: { date: date(1, 4), type: "layoff" } };
  assert.throws(payroll(payrollText([person])), /before the start date/);
});

test("payroll: the base rate has at most six decimals", () => {
  const rate = (usdcPerHour: string) => parsePayroll(payrollText([], [{ fromPeriod: 1, usdcPerHour }]), calendar);
  assert.equal(rate("20").baseRates[0]?.perHour, 20_000_000n);
  assert.equal(rate("20.5").baseRates[0]?.perHour, 20_500_000n);
  assert.throws(() => rate("20.1234567"), /must be text/);
  assert.throws(() => rate("-20"), /must be text/);
});

test("payroll: amounts held for overpaid accounts are optional and in period order", () => {
  const held = (list: { fromPeriod: number; usdc: string }[]) => payroll(payrollText([], undefined, list));
  assert.deepEqual(held([{ fromPeriod: 4, usdc: "925.714286" }])().heldForOverpaid, [
    { fromPeriod: 4, amount: 925_714_286n },
  ]);
  assert.throws(held([{ fromPeriod: 4, usdc: "1" }, { fromPeriod: 4, usdc: "2" }]), /in period order/);
  assert.throws(held([{ fromPeriod: 4, usdc: "-1" }]), /must be text/);
  assert.throws(held([{ fromPeriod: 4, usdc: "1,000" }]), /must be text/);
  const empty = payrollText([]).replace("{", '{ "heldForOverpaid": null,');
  assert.throws(payroll(empty), /heldForOverpaid must be a list/);
});

test("a typing mistake says which file it is in", () => {
  const files = { config: parseConfig, dormancy: parseDormancy, payroll: (text: string) => parsePayroll(text, calendar) };
  for (const [name, parse] of Object.entries(files)) {
    assert.throws(() => parse('{ "format": "x", }'), new RegExp(`^Error: ${name}: this is not valid JSON\\. .*position`));
    assert.throws(() => parse('\uFEFF{ "format": "x" }'), new RegExp(`^Error: ${name}: the file starts with a byte order mark`));
  }
});

test("a field that appears twice is refused, because JSON would silently keep the last one", () => {
  const twice = payrollText([{ account: ANA }]).replace('"startDate":', '"startDate":"2020-01-01","startDate" :');
  assert.throws(payroll(twice), /^Error: payroll: a field appears twice/);
  assert.throws(() => parseDormancy('{ "format": "skypier-dormancy-1", "days": [{}], "days": [] }'), /^Error: dormancy: a field appears twice/);
  assert.throws(() => parseConfig(JSON.stringify(goodConfig).replace("{", '{ "chainId": 1,')), /^Error: config: a field appears twice/);
  // Text that only looks like a field is fine.
  assert.throws(payroll(JSON.stringify({ format: 'a": b', baseRates: [], people: [] })), /format must be skypier-payroll-1/);
});

test("dormancy list: ids and dates must be valid, and an entry appears once", () => {
  const entry = { nodeId: node(1), date: date(1, 5) };
  assert.equal(parseDormancy(dormancyText([entry])).size, 1);
  assert.throws(() => parseDormancy(dormancyText([entry, entry])), /repeats/);
  assert.throws(() => parseDormancy(dormancyText([{ ...entry, nodeId: "0x12" }])), /32-byte/);
  assert.throws(() => parseDormancy(dormancyText([{ ...entry, date: "2027-1-8" }])), /not a date/);

  const check = (day: string, now: number) => () =>
    checkDormancyDates(parseDormancy(dormancyText([{ ...entry, date: day }])), calendar, now);
  assert.doesNotThrow(check(date(1, 1), at(1, 2)));
  assert.doesNotThrow(check(date(1, 14), at(2, 1, 0)));
  assert.throws(check(date(0, 14), at(2, 1)), /2027-01-03 is before period 1/);
  // Whether a node missed every check of a day is known only once that day is over.
  assert.throws(check(date(2, 1), at(2, 1, 86_399)), /2027-01-18 isn't over yet/);
});

const goodConfig = {
  chainId: 84532,
  paymentPool: ANA,
  skypierVPN: BEN,
  fromBlock: 1,
  logBlockRange: 1000,
  period1Start: "2027-01-04",
};

test("config: every setting is required and checked", () => {
  assert.doesNotThrow(() => parseConfig(JSON.stringify(goodConfig)));
  assert.throws(() => parseConfig(JSON.stringify({ ...goodConfig, fromBlock: undefined })), /fromBlock is missing/);
  assert.throws(() => parseConfig(JSON.stringify({ ...goodConfig, logBlockRange: 0 })), /logBlockRange must be/);
});

test("the same log twice stops the script", () => {
  const log = { address: ANA, blockNumber: 1, logIndex: 0, time: 0, topics: [], data: "0x" as const };
  assert.throws(() => decodeLogs([log, log], { paymentPool: ANA, skypierVPN: BEN }), /appears twice/);
});

test("mainnet, and an RPC for another chain than the config's, are refused before anything is read", async () => {
  const client = (chainId: number) => ({ getChainId: async () => chainId }) as PublicClient;
  await assert.rejects(readChain(client(8453), { ...goodConfig, chainId: 8453 }, 0), /8453 is refused/);
  await assert.rejects(readChain(client(1), goodConfig, 0), /serves chain 1, the config says 84532/);
});

test("the example files are valid", () => {
  const example = (name: string) => readFileSync(`examples/${name}.example.json`, "utf8");
  const { period1Start } = parseConfig(example("config"));
  assert.equal(parsePayroll(example("payroll"), new Calendar(period1Start)).people.length, 3);
  assert.equal(parseDormancy(example("dormancy")).size, 2);
});
