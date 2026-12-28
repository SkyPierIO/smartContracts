/** Reads the contracts' logs up to the last finalized block, and checks the result against the contracts' own views. */
import type { Hex, PublicClient } from "viem";
import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, getAddress, parseAbi, toEventSelector } from "viem";

import { formatTime } from "./calendar.ts";
import type { PayoutEvent, PoolName, RawLog } from "./events.ts";
import { OPERATOR_ROLE, POOLS } from "./events.ts";
import type { Config } from "./files.ts";
import type { PoolResult } from "./payout.ts";
import { Registry } from "./registry.ts";

/**
 * Base Sepolia, and a local test chain. On mainnet the script must refuse files the Safe hasn't signed (Decision log,
 * 2026-12-22). That check isn't built yet, so mainnet is refused altogether.
 */
const ALLOWED_CHAINS = [84532, 31337];

const POOL_VIEWS = parseAbi([
  "function poolLedger(uint8 pool) view returns (bytes32 root, uint256 totalReceived, uint256 totalClaimed, uint256 rootTotal, uint48 lastPeriodEnd)",
  "function claimedOf(uint8 pool, address account) view returns (uint256)",
  "function paused() view returns (bool)",
]);
const VPN_VIEWS = parseAbi([
  "function validatedNodeCount(address operator) view returns (uint256)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "struct Node { address operator; uint8 status; uint48 registeredAt; uint48 validatedAt; uint48 deactivatedAt; address validator; address nodeKey; }",
  "function nodeOf(bytes32 nodeId) view returns (Node)",
]);
/** SkypierVPN's NodeStatus, by number. */
const NODE_STATUS = ["none", "pending", "validated", "deactivated"];

export type ChainData = {
  chainId: number;
  /** The last finalized block when the script ran. */
  block: { number: number; hash: Hex; time: number };
  logs: RawLog[];
};

export async function readChain(
  client: PublicClient,
  config: Config,
  periodEnd: number,
  say: (line: string) => void = () => {},
): Promise<ChainData> {
  const chainId = await client.getChainId();
  if (chainId !== config.chainId) throw new Error(`the RPC serves chain ${chainId}, the config says ${config.chainId}`);
  if (!ALLOWED_CHAINS.includes(chainId)) {
    throw new Error(`chain ${chainId} is refused: the check of the Safe's signature on the files isn't built yet`);
  }

  const last = await client.getBlock({ blockTag: "finalized" });
  const block = { number: Number(last.number), hash: last.hash, time: Number(last.timestamp) };
  await checkAddresses(client, config, block.number);
  if (block.time < periodEnd) {
    throw new Error(
      `the last finalized block is from ${formatTime(block.time)}; ` +
        `the period ends at ${formatTime(periodEnd)}. Try again later`,
    );
  }

  const requests = Math.ceil((block.number - config.fromBlock + 1) / config.logBlockRange);
  say(`Reading blocks ${config.fromBlock} to ${block.number} in ${requests} requests. This can take a while.`);
  const found = [];
  for (let from = config.fromBlock; from <= block.number; from += config.logBlockRange) {
    const to = Math.min(from + config.logBlockRange - 1, block.number);
    const logs = await client.getLogs({
      address: [config.paymentPool, config.skypierVPN],
      fromBlock: BigInt(from),
      toBlock: BigInt(to),
    });
    for (const log of logs) found.push(log); // push(...logs) fails when one answer holds more than about 120,000.
  }

  checkSetup(found, config);

  const times = new Map<number, number>();
  for (const number of new Set(found.map((log) => Number(log.blockNumber)))) {
    times.set(number, Number((await client.getBlock({ blockNumber: BigInt(number) })).timestamp));
  }
  const logs = found.map((log) => {
    const blockNumber = Number(log.blockNumber);
    return {
      address: getAddress(log.address),
      blockNumber,
      logIndex: log.logIndex,
      time: times.get(blockNumber) as number,
      topics: log.topics,
      data: log.data,
    };
  });
  return { chainId, block, logs };
}

const INITIALIZED = toEventSelector("Initialized(uint64)");

/**
 * Each contract logs its own setup once, as version 1, when it is deployed. An upgrade logs a higher version. If the
 * setup is missing, the first operators can be missing too. Nothing else would show that, and the others would get their pay.
 */
export function checkSetup(logs: Pick<RawLog, "address" | "topics" | "data">[], config: Pick<Config, "paymentPool" | "skypierVPN" | "fromBlock">): void {
  for (const name of ["paymentPool", "skypierVPN"] as const) {
    const isSetup = ({ address, topics, data }: (typeof logs)[number]) =>
      getAddress(address) === config[name] && topics[0] === INITIALIZED && BigInt(data) === 1n;
    if (logs.some(isSetup)) continue;
    throw new Error(
      `no setup event of ${name} since block ${config.fromBlock}. fromBlock must be the block it was deployed in, or earlier. ` +
        "If it is, the RPC left out the event: use another provider",
    );
  }
}

/** Finds a wrong address in the config before the long read. */
async function checkAddresses(client: PublicClient, config: Config, block: number): Promise<void> {
  const at = { blockNumber: BigInt(block) };
  const { paymentPool, skypierVPN } = config;
  const wrong = (contract: string, address: string) => (error: unknown) => {
    const answer = (e: unknown) =>
      e instanceof ContractFunctionRevertedError || e instanceof ContractFunctionZeroDataError;
    if (!(error instanceof BaseError) || error.walk(answer) === null) throw error;
    throw new Error(`config: there is no ${contract} at ${address}`);
  };
  await client
    .readContract({ ...at, address: paymentPool, abi: POOL_VIEWS, functionName: "poolLedger", args: [0] })
    .catch(wrong("PaymentPool", paymentPool));
  await client
    .readContract({ ...at, address: skypierVPN, abi: VPN_VIEWS, functionName: "nodeOf", args: [OPERATOR_ROLE] })
    .catch(wrong("SkypierVPN", skypierVPN));
}

/**
 * Compares what the events add up to with what the contracts say at the same block. A difference means events are
 * missing or misread, so it stops the script.
 */
export async function checkAgainstContracts(
  client: PublicClient,
  config: Config,
  block: number,
  events: PayoutEvent[],
  pools: Record<PoolName, PoolResult>,
): Promise<void> {
  const blockNumber = BigInt(block);
  const poolView = { address: config.paymentPool, abi: POOL_VIEWS, blockNumber } as const;
  const vpnView = { address: config.skypierVPN, abi: VPN_VIEWS, blockNumber } as const;

  for (const name of ["network", "builder"] as const) {
    const pool = POOLS[name];
    const [root, received, claimed, rootTotal, lastPeriodEnd] = await client.readContract({
      ...poolView,
      functionName: "poolLedger",
      args: [pool],
    });
    const posted = lastRoot(events, name);
    same(`${name} pool: received`, pools[name].received, received);
    same(`${name} pool: claimed`, pools[name].claimed, claimed);
    same(`${name} pool: root`, posted?.root ?? `0x${"0".repeat(64)}`, root);
    same(`${name} pool: total of the root`, posted?.total ?? 0n, rootTotal);
    same(`${name} pool: last period end`, posted?.periodEnd ?? 0, lastPeriodEnd);
    for (const { account, claimed: expected } of pools[name].accounts) {
      // Who claimed is public. Asking for anyone else would tell the RPC provider who is on the payroll.
      if (expected === 0n) continue;
      const actual = await client.readContract({ ...poolView, functionName: "claimedOf", args: [pool, account] });
      same(`${name} pool: claimed by ${account}`, expected, actual);
    }
  }

  const registry = new Registry();
  for (const event of events) registry.apply(event);
  for (const operator of registry.operatorsSeen) {
    same(
      `validated nodes of ${operator}`,
      BigInt(registry.validatedNodeCount(operator)),
      await client.readContract({ ...vpnView, functionName: "validatedNodeCount", args: [operator] }),
    );
    same(
      `whether ${operator} is approved`,
      registry.approved.has(operator),
      await client.readContract({ ...vpnView, functionName: "hasRole", args: [OPERATOR_ROLE, operator] }),
    );
  }
  for (const [nodeId, node] of registry.nodes) {
    const actual = await client.readContract({ ...vpnView, functionName: "nodeOf", args: [nodeId] });
    same(`node ${nodeId}: status`, node.status, NODE_STATUS[actual.status]);
    // The times show a lost event even when the status ends up right.
    for (const step of ["registeredAt", "validatedAt", "deactivatedAt"] as const) {
      same(`node ${nodeId}: ${step}`, node[step], actual[step]);
    }
  }
}

/** Takes the parts of the RPC address that can be a key out of a text. */
export function hideKey(text: string, rpcUrl: string): string {
  if (!URL.canParse(rpcUrl)) return text;
  const { href, username, password, pathname, searchParams } = new URL(rpcUrl);
  const parts = [rpcUrl, href, username, password, ...pathname.split("/"), ...searchParams.values()];
  return parts.filter((p) => p.length >= 8).reduce((hidden, part) => hidden.replaceAll(part, "[hidden]"), text);
}

/** Whether payments and claims were stopped at `block`. */
export async function isPaused(client: PublicClient, config: Config, block: number): Promise<boolean> {
  return client.readContract({
    address: config.paymentPool,
    abi: POOL_VIEWS,
    functionName: "paused",
    blockNumber: BigInt(block),
  });
}

export type PostedRoot = { root: Hex; total: bigint; periodEnd: number };

/** The root a pool has now, from its events. */
export function lastRoot(events: PayoutEvent[], pool: PoolName): PostedRoot | undefined {
  return events.findLast((e) => e.name === "rootPosted" && e.pool === pool) as
    | Extract<PayoutEvent, { name: "rootPosted" }>
    | undefined;
}

function same<T>(what: string, fromEvents: T, fromContract: T): void {
  if (fromEvents !== fromContract) {
    throw new Error(`${what}: the events give ${fromEvents}, the contract says ${fromContract}`);
  }
}
