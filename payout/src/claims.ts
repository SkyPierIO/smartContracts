/** One file per person with what they need to claim, and nothing about anyone else's pay. */
import type { Address, Hex } from "viem";
import { encodeFunctionData, parseAbi } from "viem";

import { sum } from "./builder.ts";
import type { Config } from "./files.ts";
import type { Payout } from "./payout.ts";
import { usdc } from "./report.ts";

const abi = parseAbi([
  "struct ClaimRequest { uint8 pool; uint256 cumulativeAmount; bytes32[] proof; }",
  "function claimMany(ClaimRequest[] requests) returns (uint256 total)",
]);

export type ClaimFile = {
  account: Address;
  period: number;
  /** What the claim pays if the account claims nothing in between, for example "1,285.714285 USDC". */
  amount: string;
  chainId: number;
  /** One entry per pool that owes the account something. */
  claims: { pool: number; cumulativeAmount: bigint; proof: Hex[] }[];
  /** The whole claim as one transaction. Only `account` can send it: the contract pays the sender. */
  transaction: { to: Address; data: Hex };
};

export function claimFiles(payout: Payout, config: Config, period: number): ClaimFile[] {
  const byAccount = new Map<Address, { unclaimed: bigint; claim: ClaimFile["claims"][number] }[]>();
  for (const { tree, accounts } of Object.values(payout.pools)) {
    const claimed = new Map(accounts.map((a) => [a.account, a.claimed]));
    for (const { account, cumulativeAmount, proof } of tree?.claims ?? []) {
      const unclaimed = cumulativeAmount - (claimed.get(account) ?? 0n);
      if (unclaimed === 0n) continue;
      const claim = { pool: tree?.pool as number, cumulativeAmount, proof };
      byAccount.set(account, [...(byAccount.get(account) ?? []), { unclaimed, claim }]);
    }
  }
  return [...byAccount].map(([account, owed]) => {
    const claims = owed.map((o) => o.claim);
    return {
      account,
      period,
      amount: `${usdc(sum(owed.map((o) => o.unclaimed)))} USDC`,
      chainId: config.chainId,
      claims,
      transaction: {
        to: config.paymentPool,
        data: encodeFunctionData({ abi, functionName: "claimMany", args: [claims] }),
      },
    };
  });
}
