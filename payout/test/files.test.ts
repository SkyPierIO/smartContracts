/** The input files: a mistake in one of them stops the script instead of moving money. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import type { Address, PublicClient } from "viem";
import { encodeEventTopics, parseAbi, toHex } from "viem";

import { Calendar } from "../src/calendar.ts";
import { checkAgainstContracts, hideKey, readChain } from "../src/chain.ts";
import { decodeLogs } from "../src/events.ts";
import { computePayout } from "../src/payout.ts";
import { checkDormancyDates, parseConfig, parseDormancy, parsePayroll } from "../src/files.ts";
import { ANA, BEN, CAM, USDC, activeFrom, at, calendar, claimed, date, dormancyText, node, payment, payrollText, posted } from "./helpers.ts";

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
  assert.throws(() => parseDormancy(dormancyText([entry]).replace("dormancy-1", "dormancy-2")), /format must be skypier-dormancy-1/);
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
  assert.throws(() => parseConfig(JSON.stringify({ ...goodConfig, fromBlock: 1.5 })), /fromBlock must be a whole number/);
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

test("one RPC answer can hold very many events", async () => {
  const [initialized] = encodeEventTopics({ abi: parseAbi(["event Initialized(uint64 version)"]) });
  const log = (address: Address, logIndex: number) => ({ address, blockNumber: 1n, logIndex, topics: [initialized], data: toHex(1, { size: 32 }) });
  const logs = [log(BEN, 0), ...Array.from({ length: 150_000 }, (_, i) => log(ANA, i + 1))];
  const client = {
    getChainId: async () => goodConfig.chainId,
    getBlock: async () => ({ number: 1n, hash: node(1), timestamp: 100n }),
    getLogs: async () => logs,
    readContract: async () => undefined,
  } as unknown as PublicClient;
  assert.equal((await readChain(client, { ...goodConfig, fromBlock: 1, logBlockRange: 10 }, 0)).logs.length, 150_001);
});

test("every answer of the contracts is compared, and the RPC isn't told who is on the payroll", async () => {
  // ANA runs a node and has claimed 3 of the 10 in the Network Pool. BEN is on staff and has claimed 5. CAM hasn't claimed.
  const root = { ...posted(at(2, 1), "builder", 1, USDC(20)), root: node(7) } as ReturnType<typeof posted>;
  const claims = [claimed(at(2, 2), "network", ANA, USDC(3)), claimed(at(2, 2), "builder", BEN, USDC(5))];
  const events = [...activeFrom(at(1, 1), ANA, node(1)), payment(at(1, 2), USDC(10), USDC(3_000)), root, ...claims];
  const staff = parsePayroll(payrollText([{ account: BEN }, { account: CAM }]), calendar);
  const { pools } = computePayout(events, staff, parseDormancy(dormancyText([])), calendar, 1);
  const step = at(1, 1);
  const answers: Record<string, unknown> = {
    "poolLedger 0": [node(0), USDC(10), USDC(3), 0n, 0],
    "poolLedger 1": [node(7), USDC(3_000), USDC(5), USDC(20), calendar.endTime(1)],
    [`claimedOf 0,${ANA}`]: USDC(3),
    [`claimedOf 1,${BEN}`]: USDC(5),
    [`validatedNodeCount ${ANA}`]: 1n,
    [`hasRole ${ANA}`]: true,
    [`nodeOf ${node(1)}`]: { status: 2, registeredAt: step, validatedAt: step, deactivatedAt: 0 },
  };
  const check = async (changed: Record<string, unknown> = {}) => {
    const asked: string[] = [];
    const readContract = async ({ functionName, args }: { functionName: string; args: unknown[] }) => {
      const question = `${functionName} ${functionName === "hasRole" ? args[1] : args}`;
      asked.push(question);
      return { ...answers, ...changed }[question];
    };
    await checkAgainstContracts({ readContract } as unknown as PublicClient, goodConfig as Parameters<typeof checkAgainstContracts>[1], 1, events, pools);
    return asked;
  };
  assert.ok(pools.builder.accounts.some((a) => a.account === CAM));
  assert.deepEqual((await check()).toSorted(), Object.keys(answers).toSorted());

  const ledger = answers["poolLedger 1"] as unknown[];
  const problems = [/builder pool: root: /, /builder pool: received/, /builder pool: claimed: /, /builder pool: total of the root/, /builder pool: last period end/];
  for (const [i, problem] of problems.entries()) {
    await assert.rejects(check({ "poolLedger 1": ledger.with(i, i === 0 ? node(8) : i === 4 ? 1 : 1n) }), problem);
  }
  await assert.rejects(check({ [`claimedOf 1,${BEN}`]: USDC(4) }), new RegExp(`builder pool: claimed by ${BEN}`));
  await assert.rejects(check({ [`validatedNodeCount ${ANA}`]: 2n }), /validated nodes of/);
  await assert.rejects(check({ [`hasRole ${ANA}`]: false }), /is approved/);
  const right = answers[`nodeOf ${node(1)}`] as Record<string, number>;
  for (const field of ["status", "registeredAt", "validatedAt", "deactivatedAt"]) {
    await assert.rejects(check({ [`nodeOf ${node(1)}`]: { ...right, [field]: 3 } }), new RegExp(`node ${node(1)}: ${field}`));
  }
});

test("a key in the RPC address is hidden in the provider's own words", () => {
  const says = "Forbidden: KEY12345678 is not allowed on /v2";
  const hidden = "Forbidden: [hidden] is not allowed on /v2";
  for (const url of ["https://rpc.example/v2/KEY12345678", "https://rpc.example/?apikey=KEY12345678", "https://KEY12345678:x@rpc.example", "https://user:KEY12345678@rpc.example/"]) {
    assert.equal(hideKey(says, url), hidden, url);
    assert.equal(hideKey(`fetch ${url} failed`, url), "fetch [hidden] failed");
  }
  assert.equal(hideKey(says, "https://sepolia.base.org"), says);
  assert.equal(hideKey(says, "not an address"), says);
});

test("the example files are valid", () => {
  const example = (name: string) => readFileSync(`examples/${name}.example.json`, "utf8");
  const { period1Start } = parseConfig(example("config"));
  assert.equal(parsePayroll(example("payroll"), new Calendar(period1Start)).people.length, 3);
  assert.equal(parseDormancy(example("dormancy")).size, 2);
});
