/** The contract events the payout needs, decoded from raw logs and put in chain order. */
import { decodeEventLog, keccak256, parseAbi, stringToHex, toEventSelector } from "viem";
import type { Address, Hex } from "viem";

/** Pool numbers as the contract and the Merkle leaves use them. */
export const POOLS = { network: 0, builder: 1 } as const;
export type PoolName = keyof typeof POOLS;

/** A log as the chain reader saves it: nothing decoded, so the Python check can decode it on its own. */
export type RawLog = {
  address: Address;
  blockNumber: number;
  logIndex: number;
  /** The block's time, in Unix seconds. */
  time: number;
  topics: Hex[];
  data: Hex;
};

export type PayoutEvent = { time: number } & (
  | { name: "payment"; networkAmount: bigint; builderAmount: bigint }
  | { name: "topUp"; pool: PoolName; amount: bigint }
  | { name: "rootPosted"; pool: PoolName; root: Hex; total: bigint; periodEnd: number }
  | { name: "claimed"; pool: PoolName; account: Address; amount: bigint; cumulative: bigint }
  | { name: "nodeRegistered"; nodeId: Hex; operator: Address }
  | { name: "nodeValidated"; nodeId: Hex }
  | { name: "nodeDeactivated"; nodeId: Hex }
  | { name: "operatorApproved"; operator: Address }
  | { name: "operatorRemoved"; operator: Address }
);

export const OPERATOR_ROLE = keccak256(stringToHex("OPERATOR_ROLE"));

const POOL_EVENTS = parseAbi([
  "event AccessPurchased(address indexed payer, uint256 units, uint256 amount, uint256 networkAmount, uint256 builderAmount, uint48 newExpiry)",
  "event PoolFunded(uint8 indexed pool, address indexed from, uint256 amount)",
  "event MerkleRootSet(uint8 indexed pool, bytes32 root, uint256 totalCumulative, uint48 periodEnd)",
  "event Claimed(uint8 indexed pool, address indexed account, uint256 amount, uint256 cumulativeClaimed)",
]);
const VPN_EVENTS = parseAbi([
  "event NodeRegistered(bytes32 indexed nodeId, address indexed operator, bytes peerId, address nodeKey)",
  "event NodeValidated(bytes32 indexed nodeId, address indexed operator, address indexed validator)",
  "event NodeDeactivated(bytes32 indexed nodeId, address indexed operator, address indexed by)",
  "event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)",
  "event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender)",
]);
const POOL_TOPICS = new Set(POOL_EVENTS.map(toEventSelector));
const VPN_TOPICS = new Set(VPN_EVENTS.map(toEventSelector));

/** Decodes the logs that matter, sorted by block number and log index. Other logs are ignored. */
export function decodeLogs(logs: RawLog[], contracts: { paymentPool: Address; skypierVPN: Address }): PayoutEvent[] {
  const sorted = logs.toSorted((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
  sorted.forEach((log, i) => {
    const previous = sorted[i - 1];
    if (previous?.blockNumber === log.blockNumber && previous.logIndex === log.logIndex) {
      throw new Error(`log ${log.logIndex} of block ${log.blockNumber} appears twice`);
    }
  });
  return sorted.flatMap((log) => {
    const topic = log.topics[0];
    if (topic === undefined) return [];
    if (log.address === contracts.paymentPool && POOL_TOPICS.has(topic)) return [poolEvent(log)];
    if (log.address === contracts.skypierVPN && VPN_TOPICS.has(topic)) return vpnEvent(log);
    return [];
  });
}

function poolEvent({ topics, data, time }: RawLog): PayoutEvent {
  const e = decodeEventLog({ abi: POOL_EVENTS, topics: topics as [Hex, ...Hex[]], data });
  switch (e.eventName) {
    case "AccessPurchased":
      return { time, name: "payment", networkAmount: e.args.networkAmount, builderAmount: e.args.builderAmount };
    case "PoolFunded":
      return { time, name: "topUp", pool: poolName(e.args.pool), amount: e.args.amount };
    case "MerkleRootSet":
      return {
        time,
        name: "rootPosted",
        pool: poolName(e.args.pool),
        root: e.args.root,
        total: e.args.totalCumulative,
        periodEnd: e.args.periodEnd,
      };
    case "Claimed":
      return {
        time,
        name: "claimed",
        pool: poolName(e.args.pool),
        account: e.args.account,
        amount: e.args.amount,
        cumulative: e.args.cumulativeClaimed,
      };
  }
}

function vpnEvent({ topics, data, time }: RawLog): PayoutEvent[] {
  const e = decodeEventLog({ abi: VPN_EVENTS, topics: topics as [Hex, ...Hex[]], data });
  switch (e.eventName) {
    case "NodeRegistered":
      return [{ time, name: "nodeRegistered", nodeId: e.args.nodeId, operator: e.args.operator }];
    case "NodeValidated":
      return [{ time, name: "nodeValidated", nodeId: e.args.nodeId }];
    case "NodeDeactivated":
      return [{ time, name: "nodeDeactivated", nodeId: e.args.nodeId }];
    case "RoleGranted":
      return e.args.role === OPERATOR_ROLE ? [{ time, name: "operatorApproved", operator: e.args.account }] : [];
    case "RoleRevoked":
      // Whoever sent it: renounceRole emits this event too.
      return e.args.role === OPERATOR_ROLE ? [{ time, name: "operatorRemoved", operator: e.args.account }] : [];
  }
}

function poolName(pool: number): PoolName {
  return pool === POOLS.network ? "network" : "builder";
}
