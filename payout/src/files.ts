/**
 * The three input files. A mistake in one of them moves money, so anything unexpected stops the script: an unknown
 * field, a missing field, a wrong type, a date that doesn't exist.
 */
import { getAddress, isAddress, isHex } from "viem";
import type { Address, Hex } from "viem";

import type { Calendar } from "./calendar.ts";
import { DAY_SECONDS, formatDay, parseDate } from "./calendar.ts";

export const WORK_CLASSES = ["Full Time", "Full Time Flex", "Part Time"] as const;
export type WorkClass = (typeof WORK_CLASSES)[number];

export const DEPARTURE_TYPES = ["voluntary", "layoff", "for cause"] as const;
export type DepartureType = (typeof DEPARTURE_TYPES)[number];

/** Public settings of one deployment. */
export type Config = {
  chainId: number;
  paymentPool: Address;
  skypierVPN: Address;
  /** The block the contracts were deployed in, or any earlier one. */
  fromBlock: number;
  /** How many blocks to ask the RPC for at a time. */
  logBlockRange: number;
  /** The Monday period 1 starts on. */
  period1Start: string;
};

/** The wallet that earns a person's pay, from a period on. */
export type Wallet = { fromPeriod: number; account: Address };
export type Term = { fromPeriod: number; levelMilli: bigint; workClass: WorkClass };
export type BaseRate = { fromPeriod: number; perHour: bigint };
export type Person = {
  accounts: Wallet[];
  startDay: number;
  terms: Term[];
  departure: { day: number; type: DepartureType } | undefined;
};
/** How much of the Builder Pool's top-ups is held for overpaid accounts, from a period on. */
export type Hold = { fromPeriod: number; amount: bigint };
export type Payroll = { baseRates: BaseRate[]; people: Person[]; heldForOverpaid: Hold[] };

/** Node ids (lower case) that were dormant, by day number. */
export type Dormancy = Map<number, Set<Hex>>;

export function parseConfig(text: string): Config {
  const o = object(json(text, "config"), "config", [
    "chainId",
    "paymentPool",
    "skypierVPN",
    "fromBlock",
    "logBlockRange",
    "period1Start",
  ]);
  return {
    chainId: wholeNumber(o.chainId, "chainId", 1),
    paymentPool: address(o.paymentPool, "paymentPool"),
    skypierVPN: address(o.skypierVPN, "skypierVPN"),
    fromBlock: wholeNumber(o.fromBlock, "fromBlock", 0),
    logBlockRange: wholeNumber(o.logBlockRange, "logBlockRange", 1),
    period1Start: string(o.period1Start, "period1Start"),
  };
}

export function parsePayroll(text: string, calendar: Calendar): Payroll {
  const o = object(json(text, "payroll"), "payroll", ["format", "baseRates", "people"], ["heldForOverpaid"]);
  if (o.format !== "skypier-payroll-1") throw new Error("payroll: format must be skypier-payroll-1");

  const baseRates = array(o.baseRates, "baseRates").map((value, i) => {
    const at = `baseRates[${i}]`;
    const rate = object(value, at, ["fromPeriod", "usdcPerHour"]);
    return {
      fromPeriod: wholeNumber(rate.fromPeriod, `${at}.fromPeriod`, 1),
      perHour: usdc(rate.usdcPerHour, `${at}.usdcPerHour`),
    };
  });
  checkHistory(baseRates, 1, "baseRates");

  const people = array(o.people, "people").map((value, i) => person(value, `people[${i}]`, calendar));
  const seen = new Set<Address>();
  for (const person of people) {
    for (const account of new Set(person.accounts.map((a) => a.account))) {
      if (seen.has(account)) throw new Error(`payroll: ${account} is listed for two people`);
      seen.add(account);
    }
  }

  const heldForOverpaid = array(o.heldForOverpaid === undefined ? [] : o.heldForOverpaid, "heldForOverpaid").map((value, i) => {
    const at = `heldForOverpaid[${i}]`;
    const hold = object(value, at, ["fromPeriod", "usdc"]);
    return {
      fromPeriod: wholeNumber(hold.fromPeriod, `${at}.fromPeriod`, 1),
      amount: usdc(hold.usdc, `${at}.usdc`),
    };
  });
  checkOrder(heldForOverpaid, "heldForOverpaid");
  return { baseRates, people, heldForOverpaid };
}

export function parseDormancy(text: string): Dormancy {
  const o = object(json(text, "dormancy"), "dormancy", ["format", "days"]);
  if (o.format !== "skypier-dormancy-1") throw new Error("dormancy: format must be skypier-dormancy-1");
  const dormancy: Dormancy = new Map();
  array(o.days, "days").forEach((value, i) => {
    const at = `days[${i}]`;
    const entry = object(value, at, ["nodeId", "date"]);
    const nodeId = string(entry.nodeId, `${at}.nodeId`).toLowerCase();
    if (!isHex(nodeId) || nodeId.length !== 66) throw new Error(`${at}.nodeId is not a 32-byte hex value`);
    const day = parseDate(string(entry.date, `${at}.date`));
    const nodes = dormancy.get(day) ?? new Set();
    if (nodes.has(nodeId)) throw new Error(`${at} repeats an earlier entry`);
    dormancy.set(day, nodes.add(nodeId));
  });
  return dormancy;
}

/** A date that can't be right would be ignored, and the node's operator paid for that day. */
export function checkDormancyDates(dormancy: Dormancy, calendar: Calendar, now: number): void {
  for (const day of dormancy.keys()) {
    if (day < calendar.firstDay) throw new Error(`dormancy list: ${formatDay(day)} is before period 1`);
    if ((day + 1) * DAY_SECONDS > now) throw new Error(`dormancy list: ${formatDay(day)} isn't over yet at the last finalized block`);
  }
}

/** What is held in `period`: nothing before the first entry. */
export function heldIn(payroll: Payroll, period: number): bigint {
  return payroll.heldForOverpaid.findLast((h) => h.fromPeriod <= period)?.amount ?? 0n;
}

/** The entry that applies in `period`: the last one that started in or before it. */
export function inForce<T extends { fromPeriod: number }>(history: T[], period: number): T {
  const entry = history.findLast((e) => e.fromPeriod <= period);
  if (entry === undefined) throw new Error(`nothing applies in period ${period}`);
  return entry;
}

function person(value: unknown, at: string, calendar: Calendar): Person {
  const o = object(value, at, ["accounts", "startDate", "terms"], ["departure"]);
  const startDay = parseDate(string(o.startDate, `${at}.startDate`));
  const firstPeriod = Math.max(1, calendar.periodOfDay(startDay));
  const accounts = array(o.accounts, `${at}.accounts`).map((v, i) => {
    const walletAt = `${at}.accounts[${i}]`;
    const wallet = object(v, walletAt, ["fromPeriod", "account"]);
    return {
      fromPeriod: wholeNumber(wallet.fromPeriod, `${walletAt}.fromPeriod`, 1),
      account: checksummed(wallet.account, `${walletAt}.account`),
    };
  });
  checkHistory(accounts, firstPeriod, `${at}.accounts`);
  const terms = array(o.terms, `${at}.terms`).map((v, i) => {
    const termAt = `${at}.terms[${i}]`;
    const term = object(v, termAt, ["fromPeriod", "level", "workClass"]);
    return {
      fromPeriod: wholeNumber(term.fromPeriod, `${termAt}.fromPeriod`, 1),
      levelMilli: level(term.level, `${termAt}.level`),
      workClass: oneOf(term.workClass, WORK_CLASSES, `${termAt}.workClass`),
    };
  });
  checkHistory(terms, firstPeriod, `${at}.terms`);

  let departure: Person["departure"];
  if (o.departure !== undefined) {
    const d = object(o.departure, `${at}.departure`, ["date", "type"]);
    departure = {
      day: parseDate(string(d.date, `${at}.departure.date`)),
      type: oneOf(d.type, DEPARTURE_TYPES, `${at}.departure.type`),
    };
    if (departure.day < startDay) throw new Error(`${at}: the departure date is before the start date`);
  }
  return { accounts, startDay, terms, departure };
}

/** A history must cover its first period and list its entries oldest first, one per period. */
function checkHistory(history: { fromPeriod: number }[], firstPeriod: number, at: string): void {
  const first = history[0];
  if (first === undefined || first.fromPeriod > firstPeriod) {
    throw new Error(`${at}: nothing applies in period ${firstPeriod}`);
  }
  checkOrder(history, at);
}

function checkOrder(history: { fromPeriod: number }[], at: string): void {
  history.slice(1).forEach(({ fromPeriod }, i) => {
    if (fromPeriod <= (history[i]?.fromPeriod ?? 0)) throw new Error(`${at}: entries must be in period order`);
  });
}

/** A level such as "2.500", in thousandths. */
function level(value: unknown, at: string): bigint {
  if (typeof value !== "string" || !/^[1-6]\.\d{3}$/.test(value)) {
    throw new Error(`${at} must be text from "1.000" to "6.999"`);
  }
  return BigInt(value.replace(".", ""));
}

/** A USDC amount such as "20" or "20.50", in base units (6 decimals). */
function usdc(value: unknown, at: string): bigint {
  const parts = typeof value === "string" ? /^(\d+)(?:\.(\d{1,6}))?$/.exec(value) : null;
  if (parts === null) throw new Error(`${at} must be text such as "20" or "20.50"`);
  return BigInt(parts[1] + (parts[2] ?? "").padEnd(6, "0"));
}

function address(value: unknown, at: string): Address {
  // A mixed-case address must have a valid checksum, which catches typing mistakes.
  if (typeof value !== "string" || !isAddress(value) || BigInt(value) === 0n) {
    throw new Error(`${at} is not a valid address`);
  }
  return getAddress(value);
}

/** An address in lower case hides a typing mistake, and pay for a wrong wallet can't be claimed by anyone. */
function checksummed(value: unknown, at: string): Address {
  const account = address(value, at);
  if (value !== account) throw new Error(`${at} must have its capital letters, the way a wallet shows it`);
  return account;
}

/** Three files are edited by hand, so a typing mistake must say which one it is in. */
function json(text: string, file: string): unknown {
  if (text.startsWith("\uFEFF")) throw new Error(`${file}: the file starts with a byte order mark. Save it as plain UTF-8`);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`${file}: this is not valid JSON. ${(error as Error).message}`);
  }
  // JSON allows a field twice and keeps the last one, which could hide a mistake. Text followed by a colon is a field.
  const written = [...text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/g)].filter(([, colon]) => colon !== undefined).length;
  if (written !== countFields(value)) throw new Error(`${file}: a field appears twice in the same place`);
  return value;
}

function countFields(value: unknown): number {
  if (typeof value !== "object" || value === null) return 0;
  const own = Array.isArray(value) ? 0 : Object.keys(value).length;
  return Object.values(value).reduce((total: number, v) => total + countFields(v), own);
}

function object(value: unknown, at: string, required: string[], optional: string[] = []): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${at} must be an object`);
  const missing = required.find((key) => !(key in value));
  if (missing !== undefined) throw new Error(`${at}: ${missing} is missing`);
  const unknown = Object.keys(value).find((key) => !required.includes(key) && !optional.includes(key));
  if (unknown !== undefined) throw new Error(`${at}: unknown field ${unknown}`);
  return value as Record<string, unknown>;
}

function array(value: unknown, at: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${at} must be a list`);
  return value;
}

function string(value: unknown, at: string): string {
  if (typeof value !== "string") throw new Error(`${at} must be text`);
  return value;
}

function wholeNumber(value: unknown, at: string, min: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw new Error(`${at} must be a whole number, ${min} or more`);
  }
  return value;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], at: string): T {
  const found = allowed.find((a) => a === value);
  if (found === undefined) throw new Error(`${at} must be one of: ${allowed.join(", ")}`);
  return found;
}
