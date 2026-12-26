/** The folder one payout is written to. It holds everything the Python check and the next payout need. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { ChainData } from "./chain.ts";
import type { ClaimFile } from "./claims.ts";
import type { Payout } from "./payout.ts";
import type { Previous } from "./previous.ts";

export type FolderContent = {
  /** The three input files, exactly as they were read. */
  config: string;
  payroll: string;
  dormancy: string;
  chain: ChainData;
  period: number;
  payout: Payout;
  claims: ClaimFile[];
  report: string;
};

export function writeFolder(out: string, content: FolderContent): void {
  mkdirSync(out); // Fails if the folder exists, so no payout is ever overwritten.
  const save = (name: string, text: string) => writeFileSync(join(out, name), text);
  save("config.json", content.config);
  save("payroll.json", content.payroll);
  save("dormancy.json", content.dormancy);
  save("chain.json", json(content.chain));
  save("result.json", json({ period: content.period, ...content.payout }));
  save("report.md", content.report);
  mkdirSync(join(out, "claims"));
  for (const claim of content.claims) save(join("claims", `${claim.account}.json`), json(claim));
}

/** For a run that may not be posted: no roots, proofs or claim files, and nothing a later run could build on. */
export function writeReportOnly(out: string, report: string): void {
  mkdirSync(out);
  writeFileSync(join(out, "report.md"), report);
}

export function readPrevious(folder: string): Previous {
  if (!existsSync(join(folder, "result.json"))) {
    throw new Error(`--previous: ${folder} holds no result.json. Give the folder that was posted last, not a refused run`);
  }
  const read = (name: string) => readFileSync(join(folder, name), "utf8");
  return {
    result: read("result.json"),
    config: read("config.json"),
    payroll: read("payroll.json"),
    dormancy: read("dormancy.json"),
    chain: read("chain.json"),
  };
}

/** JSON with every bigint written as text, because JSON numbers lose digits above 2^53. */
function json(value: unknown): string {
  return JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n";
}
