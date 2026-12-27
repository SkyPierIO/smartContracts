/**
 * Computes one payout and writes it to a new folder. It holds no key and sends no transaction: the Safe posts the roots.
 *
 *   RPC_URL=https://... node src/main.ts --config <file> --payroll <file> --dormancy <file> --period <n> --out <folder>
 *     [--previous <folder of the last period's final run>]
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";

import { BaseError, createPublicClient, http } from "viem";

import { Calendar, formatTime } from "./calendar.ts";
import type { PostedRoot } from "./chain.ts";
import { checkAgainstContracts, hideKey, isPaused, lastRoot, readChain } from "./chain.ts";
import { claimFiles } from "./claims.ts";
import type { PoolName } from "./events.ts";
import { decodeLogs } from "./events.ts";
import type { Config } from "./files.ts";
import { checkDormancyDates, parseConfig, parseDormancy, parsePayroll } from "./files.ts";
import { readPrevious, writeFolder, writeReportOnly } from "./folder.ts";
import { whyPause } from "./pause.ts";
import { builderTopUp, checkHolds, closedThrough, computePayout, overpaidAccounts } from "./payout.ts";
import { changesSince, checkNoneLost, paidThrough } from "./previous.ts";
import { notYet, usdc, writeReport } from "./report.ts";

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      config: { type: "string" },
      payroll: { type: "string" },
      dormancy: { type: "string" },
      period: { type: "string" },
      out: { type: "string" },
      previous: { type: "string" },
    },
  });
  const rpcUrl = process.env.RPC_URL;
  if (rpcUrl === undefined || rpcUrl === "") throw new Error("set RPC_URL to the RPC address of the chain");
  // Checked here, because viem's own message would show the address, and with it any key.
  if (!/^https?:\/\//.test(rpcUrl) || !URL.canParse(rpcUrl)) throw new Error("RPC_URL must start with https://");
  const out = outsideRepo(required(values.out, "--out"), "--out");
  const period = Number(required(values.period, "--period"));
  if (!Number.isSafeInteger(period) || period < 1) throw new Error("--period must be a whole number, 1 or more");

  // Checked before the long read, not after it.
  if (existsSync(out)) throw new Error(`--out: ${out} exists already. Give every run a new folder`);
  if (!existsSync(dirname(out))) throw new Error(`--out: the folder ${dirname(out)} doesn't exist`);

  const configText = readFileSync(required(values.config, "--config"), "utf8");
  const payrollText = readFileSync(outsideRepo(required(values.payroll, "--payroll"), "--payroll"), "utf8");
  const dormancyText = readFileSync(outsideRepo(required(values.dormancy, "--dormancy"), "--dormancy"), "utf8");
  const config = parseConfig(configText);
  const calendar = new Calendar(config.period1Start);
  const payroll = parsePayroll(payrollText, calendar);
  const dormancy = parseDormancy(dormancyText);
  const previous = values.previous === undefined ? undefined : readPrevious(outsideRepo(values.previous, "--previous"));

  if (previous !== undefined) sameDeployment(parseConfig(previous.config), config);

  // Some providers need more than the usual 10 seconds for a large block range.
  const client = createPublicClient({ transport: http(rpcUrl, { timeout: 60_000 }) });
  const chain = await readChain(client, config, calendar.endTime(period), console.error);
  if (previous !== undefined) checkNoneLost(previous, chain);
  checkDormancyDates(dormancy, calendar, chain.block.time);
  const events = decodeLogs(chain.logs, config);
  const payout = computePayout(events, payroll, dormancy, calendar, period);
  await checkAgainstContracts(client, config, chain.block.number, events, payout.pools);

  const inputs = { config: configText, payroll: payrollText, dormancy: dormancyText };
  const changes = previous && changesSince(previous, payout, inputs);
  const posted = { network: lastRoot(events, "network"), builder: lastRoot(events, "builder") };
  notOlderThan(posted, calendar, period);
  // Another folder's lines say nothing about the root on-chain. What to do about that folder is in the report. A total or a
  // period end that was typed wrong doesn't make it another folder.
  const isPrevious = changes?.toPost.builder?.root === posted.builder?.root;
  checkHolds(payroll, previous !== undefined && isPrevious ? parsePayroll(previous.payroll, calendar) : undefined, closedThrough(events, calendar), period);
  const paused = await isPaused(client, config, chain.block.number);
  const pauseFirst = paused ? undefined : whyPause(posted, changes, payout);
  const claims = claimFiles(payout, config, period);
  const topUp = builderTopUp(events, payroll, dormancy, calendar, period, chain.block.time);
  const report = writeReport({
    period,
    calendar,
    config,
    block: chain.block,
    fileHashes: { payroll: sha256(payrollText), dormancy: sha256(dormancyText) },
    payout,
    claimFiles: claims.length,
    posted,
    paused,
    pauseFirst,
    topUp,
    overpaid: overpaidAccounts(payout, paidThrough(events, calendar, changes)),
    people: payroll.people,
    changes,
  });

  if (pauseFirst !== undefined) {
    writeReportOnly(out, report);
    throw new Error(`nothing from this run may be posted. ${out} holds only report.md, which says why and what to do`);
  }
  writeFolder(out, { ...inputs, chain, period, payout, claims, report });

  const reason = notYet({ payout, topUp, posted });
  if (reason !== undefined) console.log(`Don't post anything from this run. ${reason}, see report.md`);
  for (const [name, pool] of reason === undefined ? Object.entries(payout.pools) : []) {
    console.log(
      pool.tree === undefined
        ? `${name}: no root, nobody has earned anything yet`
        : `${name}: root ${pool.tree.root}, total ${usdc(pool.total)} USDC`,
    );
  }
  console.log(`Wrote ${out}. Read report.md, then run: python3 check/recalculate.py ${out}`);
}

/** Another start date or contract than last time would recalculate every period and ask the Safe for money. */
function sameDeployment(before: Config, now: Config): void {
  for (const key of ["chainId", "paymentPool", "skypierVPN", "period1Start"] as const) {
    if (before[key] === now[key]) continue;
    throw new Error(`config: ${key} is ${now[key]}, but the --previous payout used ${before[key]}. These never change`);
  }
}

/** The contract refuses a period end before the last one, so nothing calculated for an older period can be posted. */
function notOlderThan(posted: Record<PoolName, PostedRoot | undefined>, calendar: Calendar, period: number): void {
  for (const root of Object.values(posted)) {
    if (root === undefined || root.periodEnd <= calendar.endTime(period)) continue;
    const latest = calendar.periodOfTime(root.periodEnd) - 1;
    throw new Error(
      `a root with period end ${formatTime(root.periodEnd)} is already on-chain, so the contract refuses one for ` +
        `period ${period}. ` +
        (latest > period
          ? `To correct an older period, fix the file and run the latest one, ${latest}: every run recalculates all periods`
          : `That period end was typed too late. The payout of period ${latest + 1} replaces it`),
    );
  }
}

const REPO = realpathSync(join(import.meta.dirname, "../.."));

/** This repo is public. Pay data inside it is one `git add .` away from being published. */
function outsideRepo(path: string, name: string): string {
  const fromRepo = relative(REPO, realPath(resolve(path)));
  if (isAbsolute(fromRepo) || fromRepo.split(sep)[0] === "..") return path;
  throw new Error(`${name}: ${path} is inside the public repo. Pay data belongs in the private repo, in another folder`);
}

/** The path without symbolic links, also if its last part doesn't exist yet. */
function realPath(path: string): string {
  return existsSync(path) ? realpathSync(path) : join(realPath(dirname(path)), basename(path));
}

function required(value: string | undefined, name: string): string {
  if (value === undefined) throw new Error(`${name} is missing`);
  return value;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** An RPC error's full message shows the RPC address, which often holds a private key. The provider's own words can too. */
function describe(error: unknown): string {
  if (error instanceof BaseError) return hideKey(`${error.shortMessage} ${error.details ?? ""}`.trim(), process.env.RPC_URL ?? "");
  return error instanceof Error ? error.message : String(error);
}

main().catch((error: unknown) => {
  console.error(`Stopped: ${describe(error)}`);
  process.exitCode = 1;
});
