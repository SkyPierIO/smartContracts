/** Merkle trees in the format PaymentPool checks: leaves of (uint8 pool, address account, uint256 cumulative). */
import { StandardMerkleTree } from "@openzeppelin/merkle-tree";
import type { Address, Hex } from "viem";

import type { PoolName } from "./events.ts";
import { POOLS } from "./events.ts";

export type PoolTree = {
  /** The four arguments of setMerkleRoot. */
  pool: number;
  root: Hex;
  totalCumulative: bigint;
  periodEnd: number;
  /** What each account needs to claim. */
  claims: { account: Address; cumulativeAmount: bigint; proof: Hex[] }[];
};

export function buildTree(
  pool: PoolName,
  accounts: { account: Address; cumulative: bigint }[],
  totalCumulative: bigint,
  periodEnd: number,
): PoolTree {
  const id = POOLS[pool];
  const tree = StandardMerkleTree.of(
    accounts.map((a) => [id, a.account, a.cumulative]),
    ["uint8", "address", "uint256"],
  );
  return {
    pool: id,
    root: tree.root as Hex,
    totalCumulative,
    periodEnd,
    claims: accounts.map((a, i) => ({
      account: a.account,
      cumulativeAmount: a.cumulative,
      proof: tree.getProof(i) as Hex[],
    })),
  };
}
